/**
 * AGY HUD Sidecar Entrypoint.
 *
 * Runs as an Antigravity UI sidecar (aux_pane settings panel) and pushes
 * customizable live telemetry to the host composer bar via CDP when enabled.
 */

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_UPDATE_REPO_SLUG,
  PILL_ITEM_CATALOG,
  POPOVER_SECTION_CATALOG,
  createConfigStore,
} from './backend/config.mjs';
import { createQuotaClient } from './backend/quota.mjs';
import { collectLiveSnapshot } from './backend/telemetry_aggregator.mjs';
import {
  discoverCdpTargets,
  extractConversationIdFromUrl,
  pushExpressionToTargets,
  removeExpressionFromInjectedPorts,
} from './backend/cdp_bridge.mjs';
import { createLauncherReconciler } from './backend/launcher_check.mjs';
import {
  buildHudInjectExpression,
  buildHudRemoveExpression,
} from './hud/hud_runtime.mjs';
import {
  buildWeeklyQuotaEstimates,
  isValidConversationId,
  scanWeeklyLocalUsage,
} from './backend/weekly_usage.mjs';
import { createQuotaAnchorStore } from './backend/quota_anchors.mjs';
import { createUsageLedgerStore } from './backend/usage_ledger.mjs';
import {
  applyPluginUpdate,
  checkForUpdates,
  compareSemver,
  createUpdateCheckRunner,
  isSameUpdateCandidate,
  readInstalledVersion,
  recordUpdateCheck,
  validateRepoSlug,
} from './backend/updater.mjs';
import { ensureLauncherSyncedToCurrentVersion, syncInstalledLauncher } from './backend/sync_launcher.mjs';
import {
  RATE_SYNC_INTERVAL_MS,
  createRateSyncStore,
} from './backend/rate_sync.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..', '..');
const RUNNING_VERSION = readInstalledVersion(PLUGIN_ROOT);
const PANEL_DIR = join(__dirname, 'panel');
const NO_STORE = { 'Cache-Control': 'no-store' };
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const LEDGER_FULL_SYNC_INTERVAL_MS = 60 * 1000;
const UPDATE_SHUTDOWN_TIMEOUT_MS = 20_000;

const configStore = createConfigStore();
const quotaClient = createQuotaClient();
const quotaAnchorStore = createQuotaAnchorStore(configStore.dataDir);
const usageLedgerStore = createUsageLedgerStore(configStore.dataDir);
const rateSyncStore = createRateSyncStore(configStore.dataDir);
rateSyncStore.loadCachedSync();
const launcherReconciler = createLauncherReconciler({
  platform: process.platform,
  dataDir: configStore.dataDir,
});

let activeConversationId = '';
let latestSnapshot = null;
let latestCdpStatus = {
  connected: false,
  port: configStore.get().cdpPort,
  injectedCount: 0,
  anchorFound: false,
  error: '尚未同步',
};
let latestLauncherInfo = null;
let latestLauncherStatus = null;
let lastWeeklyComputedAtMs = null;
let latestUpdateStatus = {
  revision: Date.now(),
  candidateGeneration: Date.now() * 1000,
  lastCheck: null,
  availableUpdate: null,
  applying: false,
  appliedVersion: '',
  applyError: '',
};
let syncInFlightPromise = null;
let applyInFlightPromise = null;
let applyPreparationController = null;
let configTransitions = Promise.resolve();
let cdpOperations = Promise.resolve();
let cdpGeneration = 0;
const injectedCdpPorts = new Set();
let shutdownPromise = null;
let shuttingDown = false;
let standaloneServer = null;
let pollTimer = null;
let ledgerTimer = null;
let updateTimer = null;
let rateSyncTimer = null;

function queueCdpOperation(operation) {
  const running = cdpOperations.then(operation);
  cdpOperations = running.catch(() => {});
  return running;
}

function removeInjectedHud(port) {
  return queueCdpOperation(() => removeExpressionFromInjectedPorts({
    port,
    injectedPorts: injectedCdpPorts,
    expression: buildHudRemoveExpression(),
  }));
}

function pausedCdpStatus(port) {
  return {
    connected: false,
    port,
    injectedCount: 0,
    anchorFound: false,
    detectedConversationId: '',
    error: '已在设置中暂停 CDP 注入',
  };
}

async function syncOnce({ forceQuota = false } = {}) {
  if (shuttingDown) return latestSnapshot;
  if (syncInFlightPromise) return syncInFlightPromise;
  syncInFlightPromise = (async () => {
    try {
      const config = configStore.get();
      const generation = cdpGeneration;
      const canInject = () => {
        const liveConfig = configStore.get();
        return !shuttingDown && liveConfig.cdpEnabled && generation === cdpGeneration && liveConfig.cdpPort === config.cdpPort;
      };

      // Fetch quota once per sync cycle (cached internally by quotaClient).
      const quotaSummary = await quotaClient.getQuotaSummary({ force: forceQuota }).catch(() => null);

      const snapCache = new Map();
      const touchedConvIds = new Set();
      const getSnapshotForConv = async (convId, allowFallbackRecent) => {
        if (convId) touchedConvIds.add(convId);
        const cacheKey = `${convId || ''}|${allowFallbackRecent ? '1' : '0'}`;
        if (snapCache.has(cacheKey)) return snapCache.get(cacheKey);
        const snap = await collectLiveSnapshot({
          conversationId: convId,
          allowFallbackRecent,
          quotaClient,
          quotaSummaryOverride: quotaSummary,
          config,
          forceQuota: false,
          includeWeeklyEstimate: false,
        });
        snapCache.set(cacheKey, snap);
        return snap;
      };

      let primarySnapshot = null;

      if (config.cdpEnabled && canInject()) {
        const discovery = await discoverCdpTargets(config.cdpPort, { timeoutMs: 1500 });
        if (canInject() && discovery.ok && discovery.targets.length > 0) {
          let lastTargetSnap = null;
          // A disable queues its final removal behind any evaluation already sent to CDP.
          const status = await queueCdpOperation(() => pushExpressionToTargets({
            port: discovery.port || config.cdpPort,
            targetsOverride: discovery.targets,
            injectedPorts: injectedCdpPorts,
            shouldEvaluate: canInject,
            buildExpressionForTarget: async (target, targetConvId) => {
              // If target URL is an Antigravity loopback web app without /c/<uuid>, it's a fresh/home view
              const lowUrl = String(target.url || '').toLowerCase();
              const isWebAppHome =
                !targetConvId &&
                (lowUrl.startsWith('https://127.0.0.1:') ||
                  lowUrl.startsWith('https://localhost:') ||
                  lowUrl.startsWith('http://127.0.0.1:') ||
                  lowUrl.startsWith('http://localhost:'));
              const convToUse = targetConvId || (isWebAppHome ? '' : activeConversationId);
              const allowFallback = !isWebAppHome;
              const snap = await getSnapshotForConv(convToUse, allowFallback);
              if (!canInject()) return '';
              lastTargetSnap = snap;
              return buildHudInjectExpression(snap, config);
            },
          }));
          if (canInject()) {
            latestCdpStatus = status;
            if (status.detectedConversationId) activeConversationId = status.detectedConversationId;
            primarySnapshot = lastTargetSnap;
          }
        } else if (canInject()) {
          latestCdpStatus = {
            connected: false,
            port: discovery.port || config.cdpPort,
            injectedCount: 0,
            anchorFound: false,
            detectedConversationId: '',
            error: discovery.error || 'CDP 调试端口未就绪',
          };
        }
      } else if (!config.cdpEnabled && generation === cdpGeneration) {
        latestCdpStatus = pausedCdpStatus(config.cdpPort);
      }

      if (!primarySnapshot) {
        primarySnapshot = await getSnapshotForConv(activeConversationId, true);
      }
      latestSnapshot = primarySnapshot;

      // O(1) in-memory anchor check captures resets even while the panel is closed.
      if (primarySnapshot?.quota?.available && Array.isArray(primarySnapshot.quota.groups)) {
        quotaAnchorStore.observe(primarySnapshot.quota.groups, Date.now(), {
          fetchedAtMs: primarySnapshot.quota.fetchedAtMs,
        });
      }

      // Archive active chat usage so deleted chats retain their quota consumption.
      const nowMs = Date.now();
      if (activeConversationId) touchedConvIds.add(activeConversationId);
      if (primarySnapshot?.conversationId) touchedConvIds.add(primarySnapshot.conversationId);
      for (const cid of touchedConvIds) {
        usageLedgerStore.syncConversationById(cid, nowMs);
      }
      if (!shuttingDown && latestCdpStatus?.connected) {
        await reconcileLauncherStatus();
      }

      return primarySnapshot;
    } finally {
      syncInFlightPromise = null;
    }
  })();
  return syncInFlightPromise;
}

function restartPollingLoop() {
  if (pollTimer) clearInterval(pollTimer);
  const configured = configStore.get().pollIntervalMs || 1200;
  const interval = Math.max(800, Math.min(configured, 1200));
  pollTimer = setInterval(() => {
    syncOnce().catch(() => {});
  }, interval);
  pollTimer.unref?.();
}

function getNormalizedUpdateRepoSlug(cfg = configStore.get()) {
  const raw = cfg?.updateRepoSlug || DEFAULT_UPDATE_REPO_SLUG;
  return (validateRepoSlug(raw) || String(raw || '').trim()).toLowerCase();
}

function setUpdateStatus(patch) {
  const revision = Math.max(Date.now(), latestUpdateStatus.revision + 1);
  const next = { ...latestUpdateStatus, ...patch, revision };
  const previousCandidate = latestUpdateStatus.availableUpdate;
  if (next.availableUpdate !== previousCandidate && !isSameUpdateCandidate(next.availableUpdate, previousCandidate)) {
    next.candidateGeneration += 1;
  }
  latestUpdateStatus = next;
}

const updateCheckRunner = createUpdateCheckRunner({
  checkOnce: async () => {
    const cfg = configStore.get();
    const rawRepo = cfg.updateRepoSlug || DEFAULT_UPDATE_REPO_SLUG;
    const reqRepoSlug = getNormalizedUpdateRepoSlug(cfg);
    const reqVersion = readInstalledVersion(PLUGIN_ROOT);
    const res = await checkForUpdates({
      repoSlug: rawRepo,
      currentVersion: reqVersion,
    });
    // Validate against normalized live config/version in case an install or repo change finished mid-flight
    const liveRepoSlug = getNormalizedUpdateRepoSlug(configStore.get());
    if (liveRepoSlug !== reqRepoSlug) {
      return { stale: true };
    }
    const liveVersion = readInstalledVersion(PLUGIN_ROOT);
    if (res.ok) {
      return {
        ...res,
        currentVersion: liveVersion,
        hasUpdate: compareSemver(res.latestVersion, liveVersion) > 0,
      };
    }
    return {
      ...res,
      currentVersion: liveVersion,
    };
  },
  onStatus: (status) => {
    setUpdateStatus(recordUpdateCheck(latestUpdateStatus, status));
  },
  onDefinitiveResult: (status, { allowAutoApply = false } = {}) => {
    if (shuttingDown || applyInFlightPromise) return;
    const liveCfg = configStore.get();
    const liveVersion = readInstalledVersion(PLUGIN_ROOT);
    const stillHasUpdate =
      status.ok &&
      status.downloadUrl &&
      compareSemver(status.latestVersion, liveVersion) > 0;
    if (allowAutoApply && liveCfg.autoCheckUpdate && liveCfg.autoApplyUpdate && stillHasUpdate) {
      // Fire asynchronously so an in-flight check never deadlocks waiting on a manual apply
      void runApplyUpdate();
    }
  },
});

async function runUpdateCheck({ allowAutoApply = false, source = 'manual' } = {}) {
  return updateCheckRunner.trigger({ allowAutoApply, source });
}

async function runApplyUpdate({ expectedCandidateGeneration } = {}) {
  if (shuttingDown) return { ok: false, error: '插件正在关闭' };
  if (
    typeof expectedCandidateGeneration === 'number' &&
    expectedCandidateGeneration !== latestUpdateStatus.candidateGeneration
  ) {
    return { ok: false, stale: true };
  }
  if (applyInFlightPromise) {
    return applyInFlightPromise;
  }

  // Resolve the verified candidate before taking the apply lock.
  const activeRepoSlug = getNormalizedUpdateRepoSlug();
  if (latestUpdateStatus.availableUpdate?.repoSlug !== activeRepoSlug) {
    await runUpdateCheck({ allowAutoApply: false, source: 'manual' });
  }
  if (shuttingDown) return { ok: false, error: '插件正在关闭' };
  if (applyInFlightPromise) {
    return applyInFlightPromise;
  }
  const candidate = latestUpdateStatus.availableUpdate;
  if (candidate?.repoSlug !== activeRepoSlug || getNormalizedUpdateRepoSlug() !== activeRepoSlug) {
    return { ok: false, error: latestUpdateStatus.lastCheck?.error || '未找到可下载的更新包' };
  }

  const candidateGeneration = latestUpdateStatus.candidateGeneration;
  applyPreparationController = new AbortController();
  setUpdateStatus({ applying: true, applyError: '' });
  applyInFlightPromise = (async () => {
    try {
      const applied = await applyPluginUpdate({
        downloadUrl: candidate.downloadUrl,
        targetPluginDir: PLUGIN_ROOT,
        dataDir: configStore.dataDir,
        syncLauncherImpl: ({ targetPluginDir, platform }) => syncInstalledLauncher({
          configStore,
          pluginDir: targetPluginDir,
          // The next startup will sync again with the newly installed generator.
          versionOverride: RUNNING_VERSION,
          platform,
        }),
        signal: applyPreparationController.signal,
      });
      if (!shuttingDown) await reconcileLauncherStatus().catch(() => {});
      if (candidateGeneration !== latestUpdateStatus.candidateGeneration) return { ok: false, stale: true };
      const pendingUpdate = latestUpdateStatus.availableUpdate;
      const hasNewerUpdate = pendingUpdate && compareSemver(pendingUpdate.latestVersion, applied.updatedVersion) > 0;
      setUpdateStatus({
        appliedVersion: applied.updatedVersion,
        launcherSynced: Boolean(applied.launcherSynced),
        availableUpdate: hasNewerUpdate ? pendingUpdate : null,
        applyError: '',
      });
      return { ok: true, applied };
    } catch (err) {
      if (candidateGeneration !== latestUpdateStatus.candidateGeneration) return { ok: false, stale: true };
      const error = err instanceof Error ? err.message : String(err);
      setUpdateStatus({ applyError: error });
      return { ok: false, error };
    } finally {
      setUpdateStatus({ applying: false });
      applyPreparationController = null;
      applyInFlightPromise = null;
    }
  })();
  return applyInFlightPromise;
}

function restartLedgerLoop() {
  if (ledgerTimer) clearInterval(ledgerTimer);
  ledgerTimer = setInterval(() => {
    if (shuttingDown) return;
    try {
      usageLedgerStore.syncAllConversations(Date.now());
    } catch {
      // Never crash background loop on transient fs errors
    }
  }, LEDGER_FULL_SYNC_INTERVAL_MS);
  ledgerTimer.unref?.();
}

function restartRateSyncLoop() {
  if (rateSyncTimer) clearInterval(rateSyncTimer);
  rateSyncTimer = setInterval(() => {
    rateSyncStore
      .syncRates({ force: false })
      .then((s) => {
        if (s?.ok) return syncOnce();
      })
      .catch(() => {});
  }, RATE_SYNC_INTERVAL_MS);
  rateSyncTimer.unref?.();
}

function restartUpdateLoop() {
  if (updateTimer) clearInterval(updateTimer);
  updateTimer = null;
  const cfg = configStore.get();
  if (!cfg.autoCheckUpdate || !(cfg.updateRepoSlug || DEFAULT_UPDATE_REPO_SLUG)) {
    updateCheckRunner.cancelAutoRetry();
    return;
  }
  updateTimer = setInterval(() => {
    runUpdateCheck({ allowAutoApply: true, source: 'auto' }).catch(() => {});
  }, UPDATE_CHECK_INTERVAL_MS);
  updateTimer.unref?.();
}

async function reconcileLauncherStatus() {
  const cfg = configStore.get();
  latestLauncherStatus = await launcherReconciler.reconcile({
    connected: Boolean(latestCdpStatus?.connected),
    cdpEnabled: Boolean(cfg.cdpEnabled),
    port: cfg.cdpPort,
  });
  const generated = launcherReconciler.getLastGeneratedInfo();
  if (generated) latestLauncherInfo = generated;
  return latestLauncherStatus;
}

async function generatePlatformLauncher() {
  const cfg = configStore.get();
  const res = await launcherReconciler.forceRegenerate({ port: cfg.cdpPort });
  latestLauncherStatus = {
    status: res.status,
    autoGenerated: res.autoGenerated,
    launcherPath: res.launcherPath,
    desktopShortcutPath: res.desktopShortcutPath,
    manualCommand: res.manualCommand,
    error: res.error,
  };
  if (res.info) latestLauncherInfo = res.info;
  return latestLauncherInfo || latestLauncherStatus;
}

function buildStatePayload({ includeWeekly = false, forceWeekly = false } = {}) {
  let weeklyEstimate = null;
  if (includeWeekly && !shuttingDown) {
    // On-demand calculation: runs ONLY when the sidecar UI panel is open and querying
    const quotaGroups = latestSnapshot?.quota?.groups || [];
    const anchors = quotaAnchorStore.observe(quotaGroups, Date.now(), {
      fetchedAtMs: latestSnapshot?.quota?.fetchedAtMs,
    });
    const weeklyUsage = scanWeeklyLocalUsage({
      anchors,
      quotaGroups,
      ledgerStore: usageLedgerStore,
      force: forceWeekly,
    });
    weeklyEstimate = buildWeeklyQuotaEstimates(weeklyUsage, quotaGroups, anchors);
    if (weeklyUsage?.scannedAtMs) {
      lastWeeklyComputedAtMs = weeklyUsage.scannedAtMs;
    } else if (!lastWeeklyComputedAtMs) {
      lastWeeklyComputedAtMs = Date.now();
    }
  }
  return {
    platform: process.platform,
    currentVersion: readInstalledVersion(PLUGIN_ROOT),
    config: configStore.get(),
    snapshot: latestSnapshot ? { ...latestSnapshot, weeklyEstimate } : null,
    weeklyComputedAtMs: lastWeeklyComputedAtMs,
    cdpStatus: latestCdpStatus,
    launcherInfo: latestLauncherInfo,
    launcherStatus: latestLauncherStatus,
    rateSyncStatus: rateSyncStore.getStatus(),
    updateStatus: latestUpdateStatus,
    catalogs: {
      pillItems: PILL_ITEM_CATALOG,
      popoverSections: POPOVER_SECTION_CATALOG,
    },
  };
}

function handleUpdateConfigTransition(prev, next) {
  const prevRepo = getNormalizedUpdateRepoSlug(prev);
  const nextRepo = getNormalizedUpdateRepoSlug(next);
  const liveCfg = configStore.get();
  const liveRepo = getNormalizedUpdateRepoSlug(liveCfg);
  const repoChanged = prevRepo !== nextRepo;

  // Always bump runner config generation BEFORE cancelling/restarting timers so
  // old repo A's status cannot leak back into repo B's UI panel.
  if (repoChanged) {
    setUpdateStatus({
      lastCheck: null,
      availableUpdate: null,
      appliedVersion: '',
      applyError: '',
    });
    updateCheckRunner
      .invalidateForConfigChange({
        retrigger: Boolean(liveCfg.autoCheckUpdate && liveRepo),
        allowAutoApply: true,
        source: 'auto',
      })
      .catch(() => {});
  }
  restartUpdateLoop();
  if (!repoChanged && !prev?.autoCheckUpdate && liveCfg.autoCheckUpdate && liveRepo) {
    runUpdateCheck({ allowAutoApply: true, source: 'auto' }).catch(() => {});
  }
}

function persistConfig(writeConfig) {
  const transition = configTransitions.then(async () => {
    const prev = configStore.get();
    const next = await writeConfig();
    handleUpdateConfigTransition(prev, next);
    if (prev.cdpEnabled !== next.cdpEnabled || prev.cdpPort !== next.cdpPort) {
      cdpGeneration += 1;
    }
    if (prev.cdpEnabled && (!next.cdpEnabled || prev.cdpPort !== next.cdpPort)) {
      if (!next.cdpEnabled) latestCdpStatus = pausedCdpStatus(next.cdpPort);
      await removeInjectedHud(prev.cdpPort).catch(() => {});
    }
    if (!shuttingDown) restartPollingLoop();
  });
  configTransitions = transition.catch(() => {});
  return transition;
}

async function handleApiRequest(method, urlPath, bodyObj = {}, queryConvId = '') {
  if (isValidConversationId(queryConvId)) activeConversationId = queryConvId;

  if (method === 'GET' && urlPath === '/api/state') {
    if (!latestSnapshot) {
      await syncOnce();
    }
    await reconcileLauncherStatus();
    return buildStatePayload({ includeWeekly: true, forceWeekly: false });
  }

  if (method === 'POST' && urlPath === '/api/refresh') {
    await syncOnce({ forceQuota: true });
    await reconcileLauncherStatus();
    return buildStatePayload({ includeWeekly: true, forceWeekly: true });
  }

  if (method === 'POST' && urlPath === '/api/config') {
    await persistConfig(() => configStore.save(bodyObj));
    await syncOnce();
    await reconcileLauncherStatus();
    return buildStatePayload({ includeWeekly: true });
  }

  if (method === 'POST' && urlPath === '/api/config/reset') {
    await persistConfig(() => configStore.reset());
    await syncOnce();
    await reconcileLauncherStatus();
    return buildStatePayload({ includeWeekly: true });
  }

  if (method === 'POST' && urlPath === '/api/update/check') {
    await Promise.all([
      runUpdateCheck({ allowAutoApply: false, source: 'manual' }),
      rateSyncStore.syncRates({ force: true }).catch(() => {}),
    ]);
    await syncOnce();
    return buildStatePayload({ includeWeekly: true, forceWeekly: true });
  }

  if (method === 'POST' && urlPath === '/api/update/apply') {
    const expectedCandidateGeneration = typeof bodyObj?.candidateGeneration === 'number'
      ? bodyObj.candidateGeneration
      : undefined;
    const result = await runApplyUpdate({ expectedCandidateGeneration });
    return { ...result, state: buildStatePayload({ includeWeekly: true }) };
  }

  if (method === 'POST' && urlPath === '/api/launcher/generate') {
    const info = await generatePlatformLauncher();
    return { ok: true, launcherInfo: info, state: buildStatePayload({ includeWeekly: true }) };
  }

  if (method === 'POST' && urlPath === '/api/cdp/remove') {
    const cfg = configStore.get();
    const res = await removeInjectedHud(cfg.cdpPort);
    return { ok: true, result: res };
  }

  return { ok: false, error: `Unknown endpoint: ${method} ${urlPath}` };
}

async function waitBeforeExit(task, timeoutMs) {
  if (!task) return;
  let timer;
  try {
    await Promise.race([
      task.catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function gracefulShutdown() {
  if (shutdownPromise) {
    return shutdownPromise;
  }
  shuttingDown = true;
  shutdownPromise = (async () => {
    if (pollTimer) clearInterval(pollTimer);
    if (ledgerTimer) clearInterval(ledgerTimer);
    if (updateTimer) clearInterval(updateTimer);
    if (rateSyncTimer) clearInterval(rateSyncTimer);
    updateCheckRunner.stop();
    if (standaloneServer) {
      try {
        standaloneServer.close();
      } catch {
        // Ignore close error on shutdown
      }
    }
    // Abort preparation, but let an already committed installation finish launcher sync.
    applyPreparationController?.abort(new Error('插件关闭，更新准备已取消'));
    await Promise.all([
      waitBeforeExit(syncInFlightPromise, 400),
      waitBeforeExit(applyInFlightPromise, UPDATE_SHUTDOWN_TIMEOUT_MS),
    ]);
    try {
      await usageLedgerStore.flush({ budgetMs: 1000 });
    } catch (err) {
      console.error('[AGY HUD] Could not save pending usage during shutdown:', err.message);
    }
    try {
      usageLedgerStore.stop();
    } catch (err) {
      console.error('[AGY HUD] Could not preserve pending usage for restart:', err.message);
      process.exit(1);
    }
    process.exit(0);
  })();
  return shutdownPromise;
}

async function start() {
  restartPollingLoop();
  restartLedgerLoop();
  restartUpdateLoop();
  restartRateSyncLoop();
  // Keep Windows/macOS launchers synced automatically after upgrades from older versions
  ensureLauncherSyncedToCurrentVersion({
    configStore,
    pluginDir: PLUGIN_ROOT,
    currentVersion: readInstalledVersion(PLUGIN_ROOT),
  })
    .catch(() => {});
  syncOnce().catch(() => {});
  setTimeout(() => {
    if (!shuttingDown) usageLedgerStore.syncAllConversations(Date.now());
  }, 3000).unref?.();
  setTimeout(() => {
    if (shuttingDown) return;
    const liveCfg = configStore.get();
    if (liveCfg.autoCheckUpdate && (liveCfg.updateRepoSlug || DEFAULT_UPDATE_REPO_SLUG)) {
      runUpdateCheck({ allowAutoApply: true, source: 'auto' }).catch(() => {});
    }
    rateSyncStore
      .syncRates({ force: false })
      .then((s) => {
        if (s?.ok && !shuttingDown) return syncOnce();
      })
      .catch(() => {});
  }, 5000).unref?.();

  process.on('SIGINT', () => {
    void gracefulShutdown();
  });
  process.on('SIGTERM', () => {
    void gracefulShutdown();
  });

  // Try Antigravity's native sidecar_sdk first; fall back to standalone HTTP server for local preview/debug
  let sdk = null;
  try {
    sdk = await import('sidecar_sdk');
  } catch {
    sdk = null;
  }

  if (sdk?.SidecarApp && sdk?.Response) {
    const { SidecarApp, Response } = sdk;
    const app = new SidecarApp();

    app.page('/', () => new Response(readFileSync(join(PANEL_DIR, 'index.html'), 'utf8'), {
      contentType: 'text/html; charset=utf-8',
      headers: NO_STORE,
    }));

    const staticFiles = {
      '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
      '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
    };
    for (const [route, [file, contentType]] of Object.entries(staticFiles)) {
      app.api(
        route,
        () => new Response(readFileSync(join(PANEL_DIR, file), 'utf8'), { contentType, headers: NO_STORE }),
        'GET',
      );
    }

    app.api('/api/state', async (data) => {
      const conv = (typeof data?.conversationId === 'string' && data.conversationId.trim()) || app.config?.conversationId || '';
      return handleApiRequest('GET', '/api/state', {}, conv);
    }, 'GET');

    for (const postRoute of [
      '/api/refresh',
      '/api/config',
      '/api/config/reset',
      '/api/launcher/generate',
      '/api/cdp/remove',
      '/api/update/check',
      '/api/update/apply',
    ]) {
      app.api(postRoute, async (data) => {
        const conv = app.config?.conversationId || '';
        return handleApiRequest('POST', postRoute, data || {}, conv);
      }, 'POST');
    }

    app.run();
    return;
  }

  // Standalone HTTP server fallback (useful for local testing outside Antigravity)
  const port = Number(process.env.AGY_HUD_DEV_PORT || 47821);
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || '/', `http://127.0.0.1:${port}`);
      if (req.method === 'GET' && u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
        res.end(readFileSync(join(PANEL_DIR, 'index.html'), 'utf8'));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', ...NO_STORE });
        res.end(readFileSync(join(PANEL_DIR, 'styles.css'), 'utf8'));
        return;
      }
      if (req.method === 'GET' && u.pathname === '/app.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE });
        res.end(readFileSync(join(PANEL_DIR, 'app.js'), 'utf8'));
        return;
      }

      let body = {};
      if (req.method === 'POST') {
        const chunks = [];
        for await (const ch of req) chunks.push(ch);
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw.trim()) body = JSON.parse(raw);
      }

      const payload = await handleApiRequest(
        req.method || 'GET',
        u.pathname,
        body,
        u.searchParams.get('conversationId') || '',
      );
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
      res.end(JSON.stringify(payload));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    }
  });

  standaloneServer = server;
  server.listen(port, '127.0.0.1', () => {
    console.log(`[AGY HUD] Standalone preview server listening at http://127.0.0.1:${port}`);
  });
}

start().catch((err) => {
  console.error('[AGY HUD] Fatal startup error:', err);
  process.exitCode = 1;
});
