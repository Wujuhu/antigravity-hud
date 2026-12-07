import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import {
  applyPluginUpdate,
  checkForUpdates,
  compareSemver,
  computeUpdateRetryDelayMs,
  createUpdateCheckRunner,
  isAllowedDownloadUrl,
  readInstalledVersion,
  recordUpdateCheck,
  validateRepoSlug,
} from '../sidecars/agy_hud/backend/updater.mjs';
import {
  ensureLauncherSyncedToCurrentVersion,
  readLauncherSyncState,
  syncInstalledLauncher,
} from '../sidecars/agy_hud/backend/sync_launcher.mjs';
import { createConfigStore } from '../sidecars/agy_hud/backend/config.mjs';

test('validateRepoSlug accepts valid GitHub slugs/URLs and rejects unsafe inputs', () => {
  assert.equal(validateRepoSlug('alice/agy-hud'), 'alice/agy-hud');
  assert.equal(validateRepoSlug('https://github.com/alice/agy-hud.git'), 'alice/agy-hud');
  assert.equal(validateRepoSlug('https://github.com/alice/agy-hud.git/'), 'alice/agy-hud');
  assert.equal(validateRepoSlug('not a repo'), '');
  assert.equal(validateRepoSlug('../evil/path'), '');
});

test('compareSemver orders semantic versions accurately', () => {
  assert.equal(compareSemver('1.1.0', '1.0.0'), 1);
  assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.2', '1.2.0'), -1);
  assert.equal(compareSemver('2.0.0', '1.9.9'), 1);
});

test('isAllowedDownloadUrl enforces HTTPS GitHub host allowlist', () => {
  assert.equal(isAllowedDownloadUrl('https://github.com/alice/agy-hud/releases/download/v1.1.0/agy-hud.zip'), true);
  assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/alice/agy-hud/zipball/v1.1.0'), true);
  assert.equal(isAllowedDownloadUrl('http://github.com/alice/agy-hud/archive.zip'), false);
  assert.equal(isAllowedDownloadUrl('https://evil.example.com/release.zip'), false);
});

test('checkForUpdates detects newer GitHub release via mocked fetch', async () => {
  const unconfigured = await checkForUpdates({ repoSlug: '', currentVersion: '1.0.0' });
  assert.equal(unconfigured.configured, false);
  assert.equal(unconfigured.hasUpdate, false);

  const res = await checkForUpdates({
    repoSlug: 'alice/agy-hud',
    currentVersion: '1.0.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v1.2.0',
        html_url: 'https://github.com/alice/agy-hud/releases/tag/v1.2.0',
        body: 'Added weekly estimate and auto update',
        assets: [
          {
            name: 'agy-hud-v1.2.0.zip',
            browser_download_url: 'https://github.com/alice/agy-hud/releases/download/v1.2.0/agy-hud-v1.2.0.zip',
          },
        ],
      }),
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.hasUpdate, true);
  assert.equal(res.latestVersion, '1.2.0');
  assert.match(res.downloadUrl, /agy-hud-v1\.2\.0\.zip$/);
});

test('update and startup launcher sync migrates 9229 -> 0 and refreshes Windows & macOS launchers', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-sync-'));
  const dataDir = path.join(tmpRoot, 'data');
  const pluginDir = path.join(tmpRoot, 'plugin');
  const desktopDir = path.join(tmpRoot, 'Desktop');
  const appsDir = path.join(tmpRoot, 'Applications');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(desktopDir, { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ version: '1.1.1' }), 'utf8');

  try {
    await createConfigStore(dataDir).save({ cdpPort: 9229 });

    const winRes = await syncInstalledLauncher({
      dataDir,
      pluginDir,
      platform: 'win32',
      desktopDir,
      skipWscript: true,
    });
    assert.equal(winRes.port, 0);
    assert.equal(createConfigStore(dataDir).get().cdpPort, 0);
    assert.equal(readLauncherSyncState(dataDir).version, '1.1.1');

    const skipRes = await ensureLauncherSyncedToCurrentVersion({
      dataDir,
      pluginDir,
      currentVersion: '1.1.1',
      platform: 'win32',
      desktopDir,
      skipWscript: true,
    });
    assert.equal(skipRes.skipped, true);

    const macRes = await ensureLauncherSyncedToCurrentVersion({
      dataDir,
      pluginDir,
      currentVersion: '1.1.2',
      platform: 'darwin',
      desktopDir,
      applicationsDir: appsDir,
      skipDesktopShortcut: true,
    });
    assert.equal(macRes.skipped, false);
    assert.match(fs.readFileSync(macRes.launcher.scriptPath, 'utf8'), /PORT="0"/);

    let syncedVersion = '';
    const updRes = await applyPluginUpdate({
      downloadUrl: 'https://github.com/Wujuhu/antigravity-hud/releases/download/v1.1.1/agy-hud-v1.1.1.zip',
      targetPluginDir: pluginDir,
      dataDir,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => Buffer.alloc(256, 0x50).buffer,
      }),
      execFileImpl: async (_cmd, args) => {
        const destIdx = args.indexOf('-C') >= 0 ? args.indexOf('-C') + 1 : args.indexOf('-d') + 1;
        const root = path.join(args[destIdx], 'agy-hud');
        fs.mkdirSync(path.join(root, 'sidecars', 'agy_hud', 'backend'), { recursive: true });
        fs.mkdirSync(path.join(root, 'sidecars', 'agy_hud', 'panel'));
        fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ version: '1.1.1' }), 'utf8');
        fs.writeFileSync(path.join(root, 'sidecars', 'agy_hud', 'sidecar.json'), '{"command":"node","args":["main.mjs"]}', 'utf8');
        fs.writeFileSync(path.join(root, 'sidecars', 'agy_hud', 'main.mjs'), '// ok\n', 'utf8');
        fs.writeFileSync(path.join(root, 'sidecars', 'agy_hud', 'panel', 'index.html'), '<!doctype html>', 'utf8');
        return { stdout: '', stderr: '' };
      },
      syncLauncherImpl: async ({ newVersion }) => {
        syncedVersion = newVersion;
        return { ok: true, launcherPath: 'Antigravity (HUD).lnk' };
      },
    });
    assert.equal(updRes.launcherSynced, true);
    assert.equal(syncedVersion, '1.1.1');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('failed version commit rolls back staged sidecars and permits a clean retry', async (t) => {
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-update-rollback-'));
  t.after(() => fs.rmSync(pluginDir, { recursive: true, force: true }));
  const liveManifest = path.join(pluginDir, 'plugin.json');
  const liveSidecar = path.join(pluginDir, 'sidecars', 'agy_hud');
  const liveMain = path.join(liveSidecar, 'main.mjs');
  fs.mkdirSync(liveSidecar, { recursive: true });
  fs.writeFileSync(liveManifest, JSON.stringify({ version: '1.1.1' }), 'utf8');
  fs.writeFileSync(liveMain, '// old sidecar', 'utf8');

  const renameSync = fs.renameSync;
  let blockManifest = true;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (blockManifest && dest === liveManifest) {
      assert.equal(readInstalledVersion(pluginDir), '1.1.1');
      assert.equal(fs.readFileSync(liveMain, 'utf8'), '// new sidecar');
      throw new Error('manifest locked');
    }
    return renameSync(src, dest);
  });
  const options = {
    downloadUrl: 'https://github.com/alice/agy-hud/releases/download/v1.2.0/agy-hud.zip',
    targetPluginDir: pluginDir,
    platform: 'linux',
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(256) }),
    execFileImpl: async (_cmd, args) => {
      const source = args[args.indexOf('-d') + 1];
      const sidecar = path.join(source, 'sidecars', 'agy_hud');
      fs.mkdirSync(path.join(sidecar, 'panel'), { recursive: true });
      fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ version: '1.2.0' }), 'utf8');
      fs.writeFileSync(path.join(sidecar, 'sidecar.json'), '{"command":"node","args":["main.mjs"]}', 'utf8');
      fs.writeFileSync(path.join(sidecar, 'main.mjs'), '// new sidecar', 'utf8');
      fs.writeFileSync(path.join(sidecar, 'panel', 'index.html'), '<!doctype html>', 'utf8');
    },
  };

  await assert.rejects(applyPluginUpdate(options), /manifest locked/);
  assert.equal(readInstalledVersion(pluginDir), '1.1.1');
  assert.equal(fs.readFileSync(liveMain, 'utf8'), '// old sidecar');
  assert.deepEqual(fs.readdirSync(pluginDir).sort(), ['plugin.json', 'sidecars']);

  blockManifest = false;
  assert.equal((await applyPluginUpdate(options)).updatedVersion, '1.2.0');
  assert.equal(readInstalledVersion(pluginDir), '1.2.0');
  assert.equal(fs.readFileSync(liveMain, 'utf8'), '// new sidecar');
});

test('incomplete staged runtime keeps the installed version and dependencies intact', async (t) => {
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-update-deps-'));
  t.after(() => fs.rmSync(pluginDir, { recursive: true, force: true }));
  const liveSidecar = path.join(pluginDir, 'sidecars', 'agy_hud');
  fs.mkdirSync(path.join(liveSidecar, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), JSON.stringify({ version: '1.1.1' }), 'utf8');
  const liveDependency = path.join(liveSidecar, 'backend', 'settings.mjs');
  fs.writeFileSync(liveDependency, 'export const settings = 1;', 'utf8');

  const files = {
    'sidecar.json': '{"command":"node","args":["main.mjs"]}',
    'main.mjs': `import /* still a static import */ { settings } from './backend/init.mjs';
      // import './comment.mjs';
      throw new Error('validation must never execute staged code');`,
    'backend/init.mjs': `export {
      settings,
    } from './settings.mjs';`,
    'backend/settings.mjs': 'export const settings = 2;',
    'panel/index.html': `<!-- <script src="/unused.js"></script> -->
      <link href='/styles.css?v=2' rel='stylesheet'>
      <script type="module" src=./app.js></script>`,
    'panel/app.js': `import './components.js';`,
    'panel/components.js': '// no dependencies',
    'panel/styles.css': '@import url("./theme.css");',
    'panel/theme.css': 'body {}',
  };
  let omitted;
  const options = {
    downloadUrl: 'https://github.com/alice/agy-hud/releases/download/v1.2.0/agy-hud.zip',
    targetPluginDir: pluginDir,
    platform: 'linux',
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(256) }),
    execFileImpl: async (_cmd, args) => {
      const source = args[args.indexOf('-d') + 1];
      fs.writeFileSync(path.join(source, 'plugin.json'), JSON.stringify({ version: '1.2.0' }), 'utf8');
      for (const [name, content] of Object.entries(files)) {
        if (name === omitted) continue;
        const file = path.join(source, 'sidecars', 'agy_hud', name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
      }
    },
  };

  for (omitted of ['backend/settings.mjs', 'panel/index.html', 'panel/styles.css', 'panel/components.js', 'panel/theme.css']) {
    await assert.rejects(applyPluginUpdate(options), { message: new RegExp(omitted) });
    assert.equal(readInstalledVersion(pluginDir), '1.1.1');
    assert.equal(fs.readFileSync(liveDependency, 'utf8'), 'export const settings = 1;');
    assert.deepEqual(fs.readdirSync(pluginDir).sort(), ['plugin.json', 'sidecars']);
  }
  omitted = '';
  assert.equal((await applyPluginUpdate(options)).updatedVersion, '1.2.0');
  assert.equal(fs.readFileSync(liveDependency, 'utf8'), 'export const settings = 2;');
});

test('staged updates use declared sidecar entries and reject unusable manifests, imports and classic scripts', async (t) => {
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-update-manifest-'));
  t.after(() => fs.rmSync(pluginDir, { recursive: true, force: true }));
  const oldMain = path.join(pluginDir, 'sidecars', 'agy_hud', 'main.mjs');
  fs.mkdirSync(path.dirname(oldMain), { recursive: true });
  fs.writeFileSync(oldMain, '// installed', 'utf8');
  fs.writeFileSync(path.join(pluginDir, 'plugin.json'), '{"version":"1.1.1"}', 'utf8');

  const core = 'sidecars/agy_hud/';
  const extra = 'sidecars/extra/';
  const files = {
    'plugin.json': JSON.stringify({ version: '1.2.0', sidecars: [`${extra}sidecar.json`] }),
    [`${core}sidecar.json`]: '{"command":"node","args":["runtime/start.mjs"]}',
    [`${core}runtime/start.mjs`]: `import { named as alias } from './dep.mjs';`,
    [`${core}runtime/dep.mjs`]: 'export const named = 1;',
    [`${core}panel/index.html`]: '<link rel="modulepreload" href="./app.js"><script src="./app.js"></script>',
    [`${core}panel/app.js`]: 'const text = "export const allowed = 1";',
    [`${extra}sidecar.json`]: '{"command":"node","args":["entry.mjs"]}',
    [`${extra}entry.mjs`]: 'export const extra = 1;',
  };
  const apply = (overrides = {}) => applyPluginUpdate({
    downloadUrl: 'https://github.com/alice/agy-hud/releases/download/v1.2.0/agy-hud.zip',
    targetPluginDir: pluginDir,
    platform: 'linux',
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(256) }),
    execFileImpl: async (_cmd, args) => {
      const source = args[args.indexOf('-d') + 1];
      for (const [name, contents] of Object.entries({ ...files, ...overrides })) {
        if (contents == null) continue;
        const file = path.join(source, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, contents, 'utf8');
      }
    },
  });

  for (const [name, contents, error] of [
    [`${core}sidecar.json`, null, /agy_hud\/sidecar\.json/],
    [`${core}sidecar.json`, '{', /agy_hud\/sidecar\.json/],
    [`${extra}sidecar.json`, null, /extra\/sidecar\.json/],
    [`${extra}sidecar.json`, '{', /extra\/sidecar\.json/],
    [`${core}runtime/start.mjs`, null, /runtime\/start\.mjs/],
    [`${core}runtime/dep.mjs`, 'export const other = 1;', /dep\.mjs.*named/],
    [`${core}panel/app.js`, 'export const moduleOnly = 1;', /app\.js.*export/],
    [`${core}panel/index.html`, '<script>export const broken = 1;</script>', /index\.html.*export/],
  ]) {
    await assert.rejects(apply({ [`${core}main.mjs`]: '// fallback', [name]: contents }), error);
    assert.equal(readInstalledVersion(pluginDir), '1.1.1');
    assert.equal(fs.readFileSync(oldMain, 'utf8'), '// installed');
    assert.deepEqual(fs.readdirSync(pluginDir).sort(), ['plugin.json', 'sidecars']);
  }
  // A module script may use export syntax, and the sidecar may run a different entry.
  assert.equal((await apply({
    [`${core}panel/index.html`]: `<script type="module" src="./app.js"></script>
      <script>const text = "export const allowed = 1";</script>
      <script type="module">export const inlineModule = 1;</script>`,
    [`${core}panel/app.js`]: 'export const moduleOnly = 1;',
  })).updatedVersion, '1.2.0');
  assert.equal(fs.existsSync(oldMain), false);
  assert.equal(fs.existsSync(path.join(pluginDir, core, 'runtime/start.mjs')), true);
  assert.equal(fs.existsSync(path.join(pluginDir, extra, 'entry.mjs')), true);
});

test('createUpdateCheckRunner retries failures, enforces 429 cooldown, respects cancelAutoRetry, and preserves merged auto-apply intent', async () => {
  assert.equal(computeUpdateRetryDelayMs(1), 10_000);
  assert.equal(computeUpdateRetryDelayMs(2), 20_000);
  assert.equal(computeUpdateRetryDelayMs(99), 300_000);
  assert.equal(computeUpdateRetryDelayMs(1, { httpStatus: 429 }), 300_000);

  let fakeNow = 1_000_000;
  const scheduled = [];
  const outcomes = [
    { ok: false, configured: true, error: 'fetch failed', httpStatus: null },
    { ok: false, configured: true, error: 'GitHub API HTTP 429', httpStatus: 429 },
    { ok: true, configured: true, hasUpdate: true, latestVersion: '1.2.0', downloadUrl: 'https://github.com/Wujuhu/antigravity-hud/releases/download/v1.2.0/agy-hud-v1.2.0.zip', error: '' },
  ];
  let calls = 0;
  let definitiveAutoApply = null;
  const statuses = [];

  const runner = createUpdateCheckRunner({
    checkOnce: async () => outcomes[calls++],
    onStatus: (s) => statuses.push(s),
    onDefinitiveResult: async (_status, opts) => {
      definitiveAutoApply = opts.allowAutoApply;
    },
    setTimer: (fn, ms) => {
      const handle = { fn, ms, cleared: false };
      scheduled.push(handle);
      return handle;
    },
    clearTimer: (h) => {
      if (h) h.cleared = true;
    },
    now: () => fakeNow,
  });

  // 1st attempt fails with fetch failed -> schedules 10s retry
  const r1 = await runner.trigger({ allowAutoApply: false, source: 'manual' });
  assert.equal(r1.ok, false);
  assert.equal(r1.retrying, true);
  assert.equal(scheduled[0].ms, 10_000);

  // 2nd attempt fails with HTTP 429 -> schedules 300s rate-limit cooldown
  fakeNow += 10_000;
  scheduled[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].ms, 300_000);

  // Another trigger during 429 cooldown must NOT bypass cooldown or issue an extra request,
  // but DOES preserve merged allowAutoApply intent for when cooldown expires
  fakeNow += 5_000;
  const duringCooldown = await runner.trigger({ allowAutoApply: true, source: 'auto' });
  assert.equal(calls, 2);
  assert.equal(duringCooldown.retrying, true);

  // 3rd attempt after cooldown expires succeeds -> delivers definitive result with preserved allowAutoApply=true and stops retrying
  fakeNow += 300_000;
  scheduled[1].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 3);
  assert.equal(definitiveAutoApply, true);
  assert.equal(runner.getState().retrying, false);
  assert.equal(runner.getState().consecutiveFailures, 0);

  // Auto-only retry is canceled by cancelAutoRetry()
  outcomes.push({ ok: false, configured: true, error: 'fetch failed', httpStatus: null });
  await runner.trigger({ allowAutoApply: true, source: 'auto' });
  assert.equal(runner.getState().retrying, true);
  runner.cancelAutoRetry();
  assert.equal(runner.getState().retrying, false);

  // An unavailable releases endpoint is a definitive error with no stale download URL.
  const res404 = await checkForUpdates({
    repoSlug: 'alice/empty-repo',
    currentVersion: '1.1.5',
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(res404.ok, false);
  assert.equal(res404.httpStatus, 404);
  assert.equal(res404.retryable, false);
  assert.equal(res404.hasUpdate, false);
  assert.equal(res404.downloadUrl, '');
});

test('update retry honors Retry-After beyond five minutes and stops after 404', async () => {
  let nowMs = 1_000_000;
  const pendingTimers = [];
  let count = 0;
  const runner = createUpdateCheckRunner({
    checkOnce: () => checkForUpdates({
      repoSlug: 'alice/agy-hud',
      nowMs,
      fetchImpl: async () => (++count === 1
        ? { ok: false, status: 429, headers: new Headers({ 'Retry-After': '900' }) }
        : { ok: false, status: 404 }),
    }),
    now: () => nowMs,
    setTimer: (_fn, ms) => pendingTimers.push(ms),
    clearTimer: () => {},
  });
  const limited = await runner.trigger();
  assert.equal(limited.retryAfterMs, 900_000);
  assert.equal(limited.nextRetryAtMs, nowMs + 900_000);
  nowMs += 600_000;
  await runner.trigger();
  assert.equal(count, 1);
  nowMs += 300_000;
  const unavailable = await runner.trigger();
  assert.equal(unavailable.retrying, false);
  assert.match(unavailable.error, /404/);
  assert.deepEqual(pendingTimers, [900_000]);
});

test('update retry preserves a long Retry-After and waits across timer slices', async () => {
  const timerLimit = 2_147_483_647;
  const retryAfterSeconds = 2_200_000;
  let nowMs = 1_000_000;
  const deadlineMs = nowMs + retryAfterSeconds * 1000;
  const timers = [];
  let count = 0;
  const runner = createUpdateCheckRunner({
    checkOnce: () => checkForUpdates({
      repoSlug: 'alice/agy-hud',
      nowMs,
      fetchImpl: async () => (++count === 1
        ? { ok: false, status: 429, headers: new Headers({ 'Retry-After': String(retryAfterSeconds) }) }
        : { ok: false, status: 404 }),
    }),
    now: () => nowMs,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => {},
  });

  const limited = await runner.trigger();
  assert.equal(limited.retryAfterMs, retryAfterSeconds * 1000);
  assert.equal(limited.nextRetryAtMs, deadlineMs);
  assert.equal(runner.getState().rateLimitUntilMs, deadlineMs);
  assert.equal(timers[0].ms, timerLimit);
  nowMs += timerLimit;
  timers[0].fn();
  assert.equal(count, 1);
  assert.equal(timers[1].ms, deadlineMs - nowMs);
  nowMs += timers[1].ms;
  timers[1].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(count, 2);
  assert.equal(runner.getState().retrying, false);

  const date = new Date(nowMs + retryAfterSeconds * 1000).toUTCString();
  const dateRunner = createUpdateCheckRunner({
    checkOnce: () => checkForUpdates({
      repoSlug: 'alice/agy-hud',
      nowMs,
      fetchImpl: async () => {
        nowMs += 5_000;
        return { ok: false, status: 429, headers: new Headers({ 'Retry-After': date }) };
      },
    }),
    now: () => nowMs,
    setTimer: () => 1,
    clearTimer: () => {},
  });
  assert.equal((await dateRunner.trigger()).nextRetryAtMs, Date.parse(date));
});

test('panel keeps the install retry through a transient check and shows a later 404', async () => {
  const elements = new Map();
  const getElementById = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        classList: { remove() {}, toggle() {} },
        listeners: new Map(),
        addEventListener(type, fn) { this.listeners.set(type, fn); },
      });
    }
    return elements.get(id);
  };
  const state = { config: { pillItems: [] }, cdpStatus: { connected: true }, currentVersion: '1.1.1' };
  const availableUpdate = {
    repoSlug: 'alice/agy-hud',
    latestVersion: '1.2.0',
    downloadUrl: 'https://github.com/alice/agy-hud/releases/download/v1.2.0/agy-hud.zip',
    releaseUrl: 'https://github.com/alice/agy-hud/releases/tag/v1.2.0',
  };
  const found = recordUpdateCheck({}, { ok: true, hasUpdate: true, ...availableUpdate });
  const error = '解压更新包失败';
  const limited = { ok: false, httpStatus: 429, error: 'GitHub API HTTP 429', retrying: true };
  state.updateStatus = recordUpdateCheck({ ...found, applyError: error }, limited);
  assert.deepEqual(state.updateStatus, { lastCheck: limited, availableUpdate, applyError: error });

  const notFound = { ok: false, httpStatus: 404, error: '无法获取最新 Release（HTTP 404）' };
  const unavailable = {
    ...state,
    updateStatus: recordUpdateCheck(state.updateStatus, notFound),
  };
  assert.deepEqual(unavailable.updateStatus, { lastCheck: notFound, availableUpdate: null, applyError: '' });
  const upToDate = { ok: true, hasUpdate: false, latestVersion: '1.1.1' };
  assert.deepEqual(recordUpdateCheck(state.updateStatus, upToDate), { lastCheck: upToDate, availableUpdate: null, applyError: '' });
  Object.assign(state.updateStatus, { revision: 1, candidateGeneration: 1 });
  Object.assign(unavailable.updateStatus, { revision: 2, candidateGeneration: 2 });
  runInNewContext(fs.readFileSync(new URL('../sidecars/agy_hud/panel/app.js', import.meta.url), 'utf8'), {
    document: { getElementById, querySelectorAll: () => [], addEventListener() {} },
    setInterval() {},
    fetch: async (url) => ({
      ok: true,
      json: async () => url === '/api/update/apply' ? { ok: false, error, state: unavailable } : state,
    }),
  });
  await new Promise((resolve) => setImmediate(resolve));

  const button = elements.get('btnApplyUpdate');
  const status = elements.get('updateStatusText');
  assert.equal(button.hidden, false);
  assert.equal(button.textContent, '重试更新');
  assert.equal(status.textContent, error);
  await button.listeners.get('click')();
  assert.equal(button.hidden, true);
  assert.match(status.textContent, /HTTP 404/);
});
