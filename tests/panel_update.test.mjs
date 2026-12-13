import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { buildWeeklyQuotaEstimates } from '../sidecars/agy_hud/backend/weekly_usage.mjs';
import {
  compareSemver,
  createUpdateCheckRunner,
  isSameUpdateCandidate,
  recordUpdateCheck,
  validateRepoSlug,
} from '../sidecars/agy_hud/backend/updater.mjs';

const panelSource = readFileSync(new URL('../sidecars/agy_hud/panel/app.js', import.meta.url), 'utf8');
const candidate = { repoSlug: 'owner/repo', latestVersion: '2.0.0', downloadUrl: 'https://example.test/v2.zip' };

function payload(revision, availableUpdate, status) {
  return {
    config: { pillItems: [] },
    currentVersion: '1.0.0',
    cdpStatus: { connected: true },
    updateStatus: { revision, availableUpdate, candidateGeneration: 1, ...status },
  };
}

function openPanel() {
  const elements = new Map();
  const requests = [];
  let poll;
  const element = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map();
      elements.set(id, {
        classList: { toggle() {}, remove() {} },
        addEventListener: (type, callback) => listeners.set(type, callback),
        click: () => listeners.get('click')(),
      });
    }
    return elements.get(id);
  };
  runInNewContext(panelSource, {
    document: { getElementById: element, querySelectorAll: () => [], addEventListener() {} },
    fetch: (path) => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
    setInterval: (callback) => { poll = callback; },
  });
  return {
    apply: element('btnApplyUpdate'),
    check: element('btnCheckUpdate'),
    status: element('updateStatusText'),
    weekly: element('weeklyEstimateBody'),
    poll,
    take(path) {
      const request = requests.shift();
      assert.equal(request?.path, path);
      return async (body, status = 200) => {
        if (body instanceof Error) request.reject(body);
        else request.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
        await flush();
      };
    },
  };
}

test('the panel shows weekly consumption verbatim at exhaustion and resumes estimates after reset', async () => {
  const panel = openPanel();
  const state = (remainingFraction) => ({
    ...payload(1, null),
    snapshot: {
      weeklyEstimate: buildWeeklyQuotaEstimates(
        { byGroup: { gemini: { tokens: 123_450_000, costUsd: 123.4 } } },
        [{ key: 'gemini', label: 'Gemini', weekly: { remainingFraction } }],
      ),
    },
  });
  await panel.take('/api/state')(state(0));
  assert.match(panel.weekly.innerHTML, /class="wk-row-est"[^>]*周额度估算">123\.45M · \$123\.4<\/span>/);
  panel.poll();
  await panel.take('/api/state')(state(0.5));
  assert.match(panel.weekly.innerHTML, /class="wk-row-est"[^>]*周额度估算">≈ 246\.90M · \$246\.8<\/span>/);
});

test('a delayed poll cannot restore an update or its error after a manual 404', async () => {
  const panel = openPanel();
  const stale = payload(1, candidate, { applyError: '安装失败' });
  await panel.take('/api/state')(stale);

  const checking = panel.check.click();
  const finishCheck = panel.take('/api/update/check');
  panel.poll();
  const finishPoll = panel.take('/api/state');
  await finishCheck(payload(2, null, { lastCheck: { httpStatus: 404, error: '未找到发布版本' } }));
  await checking;
  await finishPoll(stale);

  assert.equal(panel.apply.hidden, true);
  assert.equal(panel.status.textContent, '未找到发布版本');
});

test('a local apply error survives a transient check only for the same candidate', async () => {
  const panel = openPanel();
  await panel.take('/api/state')(payload(1, candidate));
  const applying = panel.apply.click();
  await panel.take('/api/update/apply')({ ok: false, error: '安装请求失败', state: payload(2, candidate) });
  await applying;
  assert.equal(panel.apply.textContent, '重试更新');

  const temporaryFailure = payload(3, candidate, { lastCheck: { httpStatus: 503, error: '服务暂不可用' } });
  for (const result of [temporaryFailure, new Error('网络连接已断开')]) {
    const checking = panel.check.click();
    await panel.take('/api/update/check')(result);
    await checking;
    assert.equal(panel.apply.textContent, '重试更新');
    assert.equal(panel.status.textContent, '安装请求失败');
  }

  panel.poll();
  await panel.take('/api/state')(payload(4, { ...candidate, downloadUrl: 'https://example.test/rebuilt.zip' }));
  assert.equal(panel.apply.textContent, '立即更新');
  assert.equal(panel.status.textContent, '有新版 v2.0.0');
});

test('confirming latest invalidates a pending local error even if the candidate reappears', async () => {
  const panel = openPanel();
  await panel.take('/api/state')(payload(1, candidate));
  const applying = panel.apply.click();
  const finishApply = panel.take('/api/update/apply');

  panel.poll();
  await panel.take('/api/state')(payload(2, null, { candidateGeneration: 2, lastCheck: { ok: true } }));
  panel.poll();
  await panel.take('/api/state')(payload(3, candidate, { candidateGeneration: 3 }));
  await finishApply({ ok: false, error: '迟到的安装错误' });
  await applying;

  assert.equal(panel.apply.textContent, '立即更新');
  assert.equal(panel.status.textContent, '有新版 v2.0.0');
});

test('an invalid poll preserves the local apply error and the latest update revision', async () => {
  const panel = openPanel();
  await panel.take('/api/state')(payload(1, candidate));
  const applying = panel.apply.click();
  await panel.take('/api/update/apply')({ ok: false, error: '安装请求失败', state: payload(2, candidate) });
  await applying;

  for (const [result, status] of [
    [{ ok: false, error: '服务异常' }, 500],
    [payload(undefined, null), 200],
    [payload('3', null), 200],
    [payload(4, null), 500],
    [payload(1, candidate, { applyError: '更早的错误' }), 200],
  ]) {
    panel.poll();
    await panel.take('/api/state')(result, status);
    assert.equal(panel.apply.textContent, '重试更新');
    assert.equal(panel.status.textContent, '安装请求失败');
  }
});

test('a late local apply error cannot attach to a new generation with the same download', async () => {
  const panel = openPanel();
  await panel.take('/api/state')(payload(1, candidate));
  const applying = panel.apply.click();
  const finishApply = panel.take('/api/update/apply');

  // Polling can miss the snapshot in which the candidate was absent.
  panel.poll();
  await panel.take('/api/state')(payload(3, candidate, { candidateGeneration: 3 }));
  await finishApply(new Error('迟到的安装错误'));
  await applying;

  assert.equal(panel.apply.textContent, '立即更新');
  assert.equal(panel.status.textContent, '有新版 v2.0.0');
});

test('the sidecar discards late install results after the same candidate is rediscovered', async () => {
  const main = readFileSync(new URL('../sidecars/agy_hud/main.mjs', import.meta.url), 'utf8');
  const initialStatus = main.slice(main.indexOf('let latestUpdateStatus ='), main.indexOf('let syncInFlightPromise'));
  const updateFunctions = main.slice(main.indexOf('function getNormalizedUpdateRepoSlug'), main.indexOf('function restartLedgerLoop'));
  const repoTransition = main.slice(main.indexOf('function handleUpdateConfigTransition'), main.indexOf('function persistConfig'));
  const outcomes = [];
  let installation;
  let repoSlug = candidate.repoSlug;
  const getConfig = () => ({ updateRepoSlug: repoSlug });
  // Exercise the update lifecycle with controlled I/O and no sidecar startup or disk writes.
  const { check, apply, status, transition } = runInNewContext(`${initialStatus}
    let shuttingDown = false, applyInFlightPromise = null, applyPreparationController = null;
    ${updateFunctions}
    ${repoTransition}
    ({ check: runUpdateCheck, apply: runApplyUpdate, status: () => latestUpdateStatus, transition: handleUpdateConfigTransition });`, {
    AbortController,
    PLUGIN_ROOT: '',
    configStore: { get: getConfig },
    compareSemver,
    createUpdateCheckRunner,
    isSameUpdateCandidate,
    recordUpdateCheck,
    validateRepoSlug,
    readInstalledVersion: () => '1.0.0',
    checkForUpdates: async () => outcomes.shift(),
    applyPluginUpdate: () => installation.promise,
    reconcileLauncherStatus: async () => {},
    restartUpdateLoop() {},
  });
  function switchRepo(nextRepo) {
    const prev = getConfig();
    repoSlug = nextRepo;
    transition(prev, getConfig());
  }

  const release = { ok: true, ...candidate };
  for (const clear of [{ ok: false, httpStatus: 404 }, { ok: true, latestVersion: '1.0.0' }, null]) {
    outcomes.push(release, release);
    await check();
    const original = status().candidateGeneration;
    await check();
    assert.equal(status().candidateGeneration, original);
    installation = Promise.withResolvers();
    const pending = apply();
    if (clear) {
      outcomes.push(clear);
      await check();
    } else {
      switchRepo('owner/other');
    }
    const cleared = status().candidateGeneration;
    assert.equal(status().availableUpdate, null);
    if (!clear) switchRepo(candidate.repoSlug);
    outcomes.push(release);
    await check();
    const rediscovered = status().candidateGeneration;
    const joined = apply();

    if (clear?.ok) installation.resolve({ updatedVersion: candidate.latestVersion });
    else installation.reject(new Error('迟到的安装错误'));
    const result = await pending;

    assert.equal(await joined, result);
    assert.equal(result.stale, true);
    assert.equal(result.error, undefined);
    assert.equal(status().applyError, '');
    assert.equal(status().appliedVersion, '');
    assert.equal(status().availableUpdate?.downloadUrl, candidate.downloadUrl);
    assert.equal(status().applying, false);
    assert.ok(original < cleared && cleared < rediscovered);
    assert.equal(status().candidateGeneration, rediscovered);
  }
});
