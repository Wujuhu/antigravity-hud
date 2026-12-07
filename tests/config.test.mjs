import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureLauncherSyncedToCurrentVersion } from '../sidecars/agy_hud/backend/sync_launcher.mjs';

import {
  DEFAULT_CDP_PORT,
  PILL_ITEM_CATALOG,
  POPOVER_SECTION_CATALOG,
  createConfigStore,
  createDefaultConfig,
  normalizeConfig,
} from '../sidecars/agy_hud/backend/config.mjs';

test('default config matches expected initial pill items and popover sections', () => {
  const cfg = createDefaultConfig();
  assert.equal(cfg.cdpPort, DEFAULT_CDP_PORT);
  assert.equal(cfg.cdpEnabled, true);
  assert.equal(cfg.contextDisplayFormat, 'percent');
  assert.equal(cfg.windowCapMode, 'auto');

  const enabledPillIds = cfg.pillItems.filter((x) => x.enabled).map((x) => x.id);
  assert.deepEqual(enabledPillIds, ['context', 'speed', 'quota']);
  assert.equal(cfg.pillItems.length, PILL_ITEM_CATALOG.length);
  assert.equal(cfg.popoverSections.length, POPOVER_SECTION_CATALOG.length);
});

test('normalizeConfig preserves custom order, deduplicates, drops unknown IDs, and appends missing catalog items', () => {
  const normalized = normalizeConfig({
    cdpPort: 99999,
    contextDisplayFormat: 'both',
    windowCapMode: '512000',
    pillItems: [
      { id: 'quota', enabled: true },
      { id: 'cache', enabled: true },
      { id: 'quota', enabled: false }, // duplicate should be ignored
      { id: 'invalid_metric', enabled: true }, // unknown should be dropped
      { id: 'context', enabled: true },
    ],
    popoverSections: [
      { id: 'quotaGroups', enabled: true }, // legacy key should migrate to 'quota'
      { id: 'speedAndCache', enabled: false },
    ],
  });

  assert.equal(normalized.cdpPort, 65535);
  assert.equal(normalized.contextDisplayFormat, 'both');
  assert.equal(normalized.windowCapMode, 512000);

  assert.deepEqual(
    normalized.pillItems.slice(0, 3),
    [
      { id: 'quota', enabled: true },
      { id: 'cache', enabled: true },
      { id: 'context', enabled: true },
    ],
  );
  // Missing items appended automatically
  assert.equal(normalized.pillItems.length, PILL_ITEM_CATALOG.length);

  assert.deepEqual(
    normalized.popoverSections.slice(0, 2),
    [
      { id: 'quota', enabled: true },
      { id: 'speedAndCache', enabled: false },
    ],
  );
  assert.equal(normalized.popoverSections.length, POPOVER_SECTION_CATALOG.length);
});

test('createConfigStore persists custom ordering atomically and supports reset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-cfg-'));
  try {
    const store = createConfigStore(tmpDir);
    const saved = await store.save({
      cdpPort: 9333,
      pillItems: [
        { id: 'speed', enabled: true },
        { id: 'context', enabled: true },
      ],
    });
    assert.equal(saved.cdpPort, 9333);
    assert.equal(saved.pillItems[0].id, 'speed');

    // Re-open fresh store pointing to same dir
    const store2 = createConfigStore(tmpDir);
    assert.equal(store2.get().cdpPort, 9333);
    assert.equal(store2.get().pillItems[0].id, 'speed');

    const resetCfg = await store2.reset();
    assert.equal(resetCfg.cdpPort, DEFAULT_CDP_PORT);
    assert.equal(resetCfg.pillItems[0].id, 'context');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('overlapping config saves and reset publish only after ordered disk writes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-cfg-order-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createConfigStore(tmpDir);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const writeFile = fsp.writeFile;
  t.mock.method(fsp, 'writeFile', async (...args) => {
    started.resolve();
    await release.promise;
    return writeFile(...args);
  }, { times: 1 });

  const firstSave = store.save({ cdpPort: 9333 });
  await started.promise;
  const reset = store.reset();
  const lastSave = store.save({ hoverDelayMs: 250 });
  const visiblePortDuringWrite = store.get().cdpPort;
  release.resolve();

  const [first, defaults, last] = await Promise.all([firstSave, reset, lastSave]);
  assert.equal(first.cdpPort, 9333);
  assert.equal(defaults.cdpPort, DEFAULT_CDP_PORT);
  assert.equal(visiblePortDuringWrite, DEFAULT_CDP_PORT);
  assert.equal(last.hoverDelayMs, 250);
  assert.deepEqual(store.get(), last);
  assert.deepEqual(createConfigStore(tmpDir).get(), last);
});

test('launcher migration uses the queued config after a concurrent reset and save', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-launcher-queue-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = createConfigStore(dataDir);
  await store.save({ cdpPort: 9229, hoverDelayMs: 420 });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const writeFile = fsp.writeFile;
  t.mock.method(fsp, 'writeFile', async (...args) => {
    started.resolve();
    await release.promise;
    return writeFile(...args);
  }, { times: 1 });

  const reset = store.reset();
  await started.promise;
  const save = store.save({ cdpPort: 9333 });
  const sync = ensureLauncherSyncedToCurrentVersion({
    dataDir, configStore: store, platform: 'linux', currentVersion: '1.2.3',
  });
  release.resolve();
  const [defaults, saved, launcher] = await Promise.all([reset, save, sync]);
  assert.equal(defaults.cdpPort, DEFAULT_CDP_PORT);
  assert.equal(launcher.port, 9333);
  assert.equal(saved.hoverDelayMs, defaults.hoverDelayMs);
  assert.deepEqual(createConfigStore(dataDir).get(), saved);
});
