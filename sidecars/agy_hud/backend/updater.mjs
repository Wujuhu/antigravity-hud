/**
 * Self-update checker & zero-dependency applier adapted from
 * aishadiaodeqishui/agy-monitor (backend/updater.mjs, MIT License).
 *
 * Checks GitHub Releases API for newer versions and optionally applies updates
 * in-place to the installed plugin directory while preserving user settings.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateStagedRuntime } from './update_payload.mjs';

const execFileAsync = promisify(execFile);

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export function validateRepoSlug(raw = '') {
  const s = String(raw || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/g, '');
  if (!REPO_SLUG_RE.test(s)) return '';
  return s;
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function isAllowedDownloadUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return u.protocol === 'https:' && ALLOWED_DOWNLOAD_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function readInstalledVersion(pluginRoot) {
  try {
    const raw = fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return String(parsed?.version || '1.0.0').trim();
  } catch {
    return '1.0.0';
  }
}

async function fetchJsonWithTimeout(fetchImpl, url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agy-hud-updater/1.0',
      },
    });
    if (!res.ok) {
      const err = new Error(`GitHub API HTTP ${res.status}`);
      err.status = res.status;
      err.retryAfter = res.headers?.get?.('retry-after');
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForUpdates({
  repoSlug = '',
  currentVersion = '1.0.0',
  fetchImpl = globalThis.fetch,
  nowMs = Date.now(),
} = {}) {
  const slug = validateRepoSlug(repoSlug);
  if (!slug) {
    return {
      ok: false,
      configured: false,
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      downloadUrl: '',
      releaseUrl: '',
      releaseNotes: '',
      publishedAt: '',
      checkedAtMs: nowMs,
      error: '尚未配置 GitHub 仓库地址（格式：owner/repo）',
    };
  }

  try {
    const apiUrl = `https://api.github.com/repos/${slug}/releases/latest`;
    const release = await fetchJsonWithTimeout(fetchImpl, apiUrl);
    const latestVersion = String(release?.tag_name || release?.name || '').replace(/^v/i, '').trim();
    if (!latestVersion) {
      throw new Error('Release 未包含有效版本号');
    }

    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const zipAsset = assets.find((a) => /\.zip$/i.test(String(a?.name || '')) && isAllowedDownloadUrl(a?.browser_download_url));
    const downloadUrl =
      (zipAsset && zipAsset.browser_download_url) ||
      (isAllowedDownloadUrl(release?.zipball_url) ? release.zipball_url : '');

    const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;

    return {
      ok: true,
      configured: true,
      repoSlug: slug,
      currentVersion,
      latestVersion,
      hasUpdate,
      releaseUrl: release?.html_url || `https://github.com/${slug}/releases/latest`,
      releaseNotes: typeof release?.body === 'string' ? release.body.slice(0, 600) : '',
      publishedAt: release?.published_at || '',
      downloadUrl,
      checkedAtMs: nowMs,
      error: '',
    };
  } catch (err) {
    const httpStatus = Number(err?.status) || null;
    const unavailable = httpStatus === 404;
    return {
      ok: false,
      configured: true,
      repoSlug: slug,
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      downloadUrl: '',
      releaseUrl: '',
      releaseNotes: '',
      publishedAt: '',
      checkedAtMs: nowMs,
      httpStatus,
      ...parseRetryAfter(err?.retryAfter, nowMs),
      retryable: !unavailable,
      error: unavailable
        ? '无法获取最新 Release（HTTP 404）。请确认仓库可访问且已发布 Release。'
        : err instanceof Error ? err.message : String(err),
    };
  }
}

export const UPDATE_RETRY_DELAYS_MS = Object.freeze([
  10_000,
  20_000,
  30_000,
  60_000,
  120_000,
  300_000,
]);
const RATE_LIMIT_MIN_RETRY_MS = 300_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function parseRetryAfter(rawHeader, nowMs) {
  const value = String(rawHeader ?? '').trim();
  if (/^\d+$/.test(value)) {
    const delayMs = Number(value) * 1000;
    return { retryAfterMs: Number.isFinite(delayMs) ? delayMs : null, retryAfterAtMs: null };
  }
  const date = /^[A-Za-z]{3}/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(date)
    ? { retryAfterMs: Math.max(0, date - nowMs), retryAfterAtMs: date }
    : { retryAfterMs: null, retryAfterAtMs: null };
}

export function computeUpdateRetryDelayMs(consecutiveFailures = 1, { httpStatus = null, retryAfterMs = null } = {}) {
  const idx = Math.max(0, Math.min(UPDATE_RETRY_DELAYS_MS.length - 1, Math.trunc(Number(consecutiveFailures) || 1) - 1));
  const baseDelay = UPDATE_RETRY_DELAYS_MS[idx];
  if (Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.max(baseDelay, retryAfterMs);
  }
  if (httpStatus === 403 || httpStatus === 429) {
    return Math.max(baseDelay, RATE_LIMIT_MIN_RETRY_MS);
  }
  return baseDelay;
}

export function recordUpdateCheck(updateStatus, lastCheck) {
  let { availableUpdate, applyError } = updateStatus;
  if (lastCheck.ok) {
    const nextUpdate = lastCheck.hasUpdate && lastCheck.downloadUrl
      ? {
          repoSlug: String(lastCheck.repoSlug || '').toLowerCase(),
          latestVersion: lastCheck.latestVersion,
          downloadUrl: lastCheck.downloadUrl,
          releaseUrl: lastCheck.releaseUrl,
        }
      : null;
    if (!nextUpdate || !isSameUpdateCandidate(availableUpdate, nextUpdate)) applyError = '';
    availableUpdate = nextUpdate;
  } else if (lastCheck.httpStatus === 404 || lastCheck.configured === false) {
    availableUpdate = null;
    applyError = '';
  }
  return { ...updateStatus, lastCheck, availableUpdate, applyError };
}

export function isSameUpdateCandidate(a, b) {
  return Boolean(a && b && a.repoSlug === b.repoSlug && a.latestVersion === b.latestVersion && a.downloadUrl === b.downloadUrl);
}

/**
 * Coalesced update-check runner that automatically retries failed checks
 * (e.g. `fetch failed`, timeouts, transient network/5xx errors, 403/429 rate
 * limits) with bounded backoff until a definitive result (`ok: true`, latest
 * or update available) is obtained.
 *
 * Invalid/unconfigured repository slugs and unavailable release endpoints end
 * the current retry cycle.
 */
export function createUpdateCheckRunner({
  checkOnce,
  onStatus = null,
  onDefinitiveResult = null,
  setTimer = (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimer = (t) => clearTimeout(t),
  now = () => Date.now(),
} = {}) {
  let inFlight = null;
  let retryTimer = null;
  let consecutiveFailures = 0;
  let rateLimitUntilMs = 0;
  let hasManualPending = false;
  let hasAutoPending = false;
  let pendingAutoApply = false;
  let configGeneration = 0;
  let inFlightGeneration = 0;
  let retriggerRequested = false;
  let stopped = false;
  let lastStatus = null;

  function cancelRetry() {
    if (retryTimer !== null) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
  }

  function cancelAutoRetry() {
    hasAutoPending = false;
    pendingAutoApply = false;
    if (!hasManualPending) {
      retriggerRequested = false;
      cancelRetry();
      if (lastStatus && lastStatus.retrying && !inFlight) {
        lastStatus = {
          ...lastStatus,
          retrying: false,
          nextRetryAtMs: null,
        };
        onStatus?.(lastStatus);
      }
    }
  }

  function followRetriggerAfter(priorPromise) {
    return priorPromise.then(() => {
      if (stopped) return lastStatus;
      // If another caller's continuation already launched the next-generation check, await it directly
      if (inFlight && inFlightGeneration === configGeneration) {
        return inFlight;
      }
      if (retriggerRequested && (hasManualPending || hasAutoPending)) {
        retriggerRequested = false;
        const nextSource = hasManualPending ? 'manual' : 'auto';
        return trigger({ source: nextSource, allowAutoApply: pendingAutoApply });
      }
      return lastStatus;
    });
  }

  function invalidateForConfigChange({ retrigger = false, allowAutoApply = false, source = 'auto' } = {}) {
    configGeneration += 1;
    rateLimitUntilMs = 0;
    consecutiveFailures = 0;
    lastStatus = null;
    cancelRetry();
    if (!retrigger) {
      hasManualPending = false;
      hasAutoPending = false;
      pendingAutoApply = false;
      retriggerRequested = false;
      return Promise.resolve(null);
    }
    if (inFlight) {
      retriggerRequested = true;
      if (source === 'manual') hasManualPending = true;
      else hasAutoPending = true;
      if (allowAutoApply) pendingAutoApply = true;
      return followRetriggerAfter(inFlight);
    }
    return trigger({ allowAutoApply, source });
  }

  function stop() {
    stopped = true;
    hasManualPending = false;
    hasAutoPending = false;
    pendingAutoApply = false;
    retriggerRequested = false;
    cancelRetry();
  }

  function scheduleRetry(retryAtMs) {
    if (stopped) return;
    cancelRetry();
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (stopped) return;
      if (now() < retryAtMs) {
        scheduleRetry(retryAtMs);
        return;
      }
      const nextSource = hasManualPending ? 'manual' : 'auto';
      void trigger({
        source: nextSource,
        allowAutoApply: pendingAutoApply,
      });
    }, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, retryAtMs - now())));
  }

  function trigger({ allowAutoApply = false, source = 'manual' } = {}) {
    if (stopped) {
      return Promise.resolve(lastStatus || { ok: false, configured: true, retrying: false, error: '已停止' });
    }

    const isManual = source !== 'auto';
    if (isManual) hasManualPending = true;
    else hasAutoPending = true;
    if (allowAutoApply) pendingAutoApply = true;

    if (inFlight) {
      // If the in-flight request belongs to a previous config generation (e.g. old repo A
      // while user already switched to repo B), wait for A to settle and run/await B so
      // callers awaiting `trigger()` always receive B's actual result.
      if (inFlightGeneration !== configGeneration) {
        retriggerRequested = true;
        return followRetriggerAfter(inFlight);
      }
      return inFlight;
    }

    // Enforce rate-limit cooldown (HTTP 403/429) across manual clicks and scheduled checks
    const curNow = now();
    if (rateLimitUntilMs > curNow) {
      if (retryTimer === null) {
        scheduleRetry(rateLimitUntilMs);
      }
      const waitingStatus = {
        ...(lastStatus || { ok: false, configured: true, error: 'GitHub API 限流等待中' }),
        retrying: true,
        retryAttempt: consecutiveFailures,
        nextRetryAtMs: rateLimitUntilMs,
      };
      lastStatus = waitingStatus;
      onStatus?.(waitingStatus);
      return Promise.resolve(waitingStatus);
    }

    cancelRetry();
    const myGen = configGeneration;
    inFlightGeneration = myGen;
    inFlight = (async () => {
      try {
        let res;
        try {
          res = await checkOnce({ source: isManual ? 'manual' : 'auto' });
        } catch (err) {
          res = {
            ok: false,
            configured: true,
            httpStatus: Number(err?.status) || null,
            ...parseRetryAfter(err?.retryAfter, now()),
            error: err instanceof Error ? err.message : String(err),
          };
        }

        if (stopped) {
          return lastStatus || res;
        }

        // Discard stale results from an older config generation (even on rapid A -> B -> A
        // transitions where the repo name matches again, preventing stale 429 cooldowns).
        if (myGen !== configGeneration || (res && res.stale)) {
          return lastStatus || res;
        }

        if (res && (res.ok || res.configured === false || res.retryable === false || res.httpStatus === 404)) {
          const shouldAutoApply = pendingAutoApply && Boolean(res.ok);
          consecutiveFailures = 0;
          rateLimitUntilMs = 0;
          hasManualPending = false;
          hasAutoPending = false;
          pendingAutoApply = false;
          const finalStatus = {
            ...res,
            retrying: false,
            retryAttempt: 0,
            nextRetryAtMs: null,
          };
          lastStatus = finalStatus;
          onStatus?.(finalStatus);
          if (res.ok && onDefinitiveResult) {
            onDefinitiveResult(finalStatus, { allowAutoApply: shouldAutoApply });
          }
          return lastStatus;
        }

        const httpStatus = res?.httpStatus ?? null;
        const completedAtMs = now();
        const retryAfterMs = Number.isFinite(res?.retryAfterAtMs)
          ? Math.max(0, res.retryAfterAtMs - completedAtMs)
          : res?.retryAfterMs ?? null;
        const nextFailureCount = consecutiveFailures + 1;
        const delayMs = computeUpdateRetryDelayMs(nextFailureCount, { httpStatus, retryAfterMs });
        const nextRetryAtMs = completedAtMs + delayMs;
        // Record the cooldown even if auto-check was disabled while the request was in flight.
        if (retryAfterMs !== null || httpStatus === 403 || httpStatus === 429) {
          rateLimitUntilMs = nextRetryAtMs;
        }

        // If an auto-only check failed after user turned off auto-check mid-flight, do not reschedule
        if (!hasManualPending && !hasAutoPending) {
          const stoppedStatus = {
            ...(res || { ok: false, configured: true, error: '检查更新失败' }),
            retrying: false,
            retryAttempt: nextFailureCount,
            nextRetryAtMs: null,
          };
          lastStatus = stoppedStatus;
          onStatus?.(stoppedStatus);
          return stoppedStatus;
        }

        consecutiveFailures = nextFailureCount;
        const failedStatus = {
          ...(res || { ok: false, configured: true, error: '检查更新失败' }),
          retrying: true,
          retryAttempt: consecutiveFailures,
          nextRetryAtMs,
        };
        lastStatus = failedStatus;
        onStatus?.(failedStatus);
        scheduleRetry(nextRetryAtMs);
        return failedStatus;
      } finally {
        inFlight = null;
      }
    })();

    return followRetriggerAfter(inFlight);
  }

  return {
    trigger,
    cancelRetry,
    cancelAutoRetry,
    invalidateForConfigChange,
    stop,
    getState: () => ({
      consecutiveFailures,
      retrying: retryTimer !== null,
      inFlight: inFlight !== null,
      rateLimitUntilMs,
      stopped,
    }),
  };
}

async function extractZipArchive(zipPath, extractDir, { platform, execFileImpl, signal }) {
  await fsp.mkdir(extractDir, { recursive: true });
  if (platform === 'win32') {
    try {
      await execFileImpl('tar.exe', ['-xf', zipPath, '-C', extractDir], { timeout: 25000, signal });
      return;
    } catch {
      signal?.throwIfAborted();
      await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
      await fsp.mkdir(extractDir, { recursive: true });
      await execFileImpl(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { timeout: 30000, signal },
      );
      return;
    }
  }
  try {
    await execFileImpl('unzip', ['-q', '-o', zipPath, '-d', extractDir], { timeout: 25000, signal });
  } catch {
    signal?.throwIfAborted();
    await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(extractDir, { recursive: true });
    await execFileImpl('python3', ['-m', 'zipfile', '-e', zipPath, extractDir], { timeout: 25000, signal });
  }
}

function resolveExtractedPluginRoot(extractDir) {
  if (fs.existsSync(path.join(extractDir, 'plugin.json'))) {
    return extractDir;
  }
  const entries = fs.readdirSync(extractDir, { withFileTypes: true });
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const cand = path.join(extractDir, e.name);
    if (fs.existsSync(path.join(cand, 'plugin.json'))) {
      return cand;
    }
  }
  return '';
}

async function copyRecursive(src, dest, signal) {
  signal?.throwIfAborted();
  const stat = await fsp.lstat(src);
  if (stat.isDirectory()) {
    await fsp.mkdir(dest, { recursive: true });
    const entries = await fsp.readdir(src);
    for (const entry of entries) {
      await copyRecursive(path.join(src, entry), path.join(dest, entry), signal);
    }
    return;
  }
  if (!stat.isFile()) throw new Error(`更新包包含不支持的文件类型（${path.basename(src)}）`);
  await fsp.copyFile(src, dest);
}

async function installStagedFiles(extractedRoot, targetPluginDir, signal) {
  // Keep staged files and backups on the destination filesystem for atomic renames.
  const stageDir = await fsp.mkdtemp(path.join(targetPluginDir, '.agy-hud-update-'));
  const payloadDir = path.join(stageDir, 'new');
  const backupDir = path.join(stageDir, 'old');
  const versionFile = 'plugin.json';
  const items = ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'assets', 'sidecars'];
  let keepBackup = false;

  try {
    await fsp.mkdir(payloadDir);
    await fsp.mkdir(backupDir);
    const sourceEntries = new Set(await fsp.readdir(extractedRoot));
    const filesToInstall = items.filter((entry) => sourceEntries.has(entry));
    for (const entry of [...filesToInstall, versionFile]) {
      await copyRecursive(path.join(extractedRoot, entry), path.join(payloadDir, entry), signal);
    }

    const manifestPath = path.join(payloadDir, versionFile);
    const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));
    const version = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
    if (!/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
      throw new Error('更新包的 plugin.json 缺少有效版本号');
    }
    await validateStagedRuntime(payloadDir, manifest);
    signal?.throwIfAborted();

    // This short series of renames and any rollback runs before a signal handler
    // can interrupt it. Keep the original version manifest live until the last rename.
    const moves = [];
    try {
      for (const entry of filesToInstall) {
        const move = {
          source: path.join(payloadDir, entry),
          dest: path.join(targetPluginDir, entry),
          backup: path.join(backupDir, entry),
          backedUp: false,
          installed: false,
        };
        moves.push(move);
        try {
          fs.renameSync(move.dest, move.backup);
          move.backedUp = true;
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        fs.renameSync(move.source, move.dest);
        move.installed = true;
      }
      fs.renameSync(manifestPath, path.join(targetPluginDir, versionFile));
    } catch (err) {
      const rollbackErrors = [];
      for (const move of moves.reverse()) {
        try {
          if (move.installed) fs.renameSync(move.dest, move.source);
          if (move.backedUp) fs.renameSync(move.backup, move.dest);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        keepBackup = true;
        throw new AggregateError([err, ...rollbackErrors], `安装失败（${err.message}），部分文件恢复失败，备份保留在 ${backupDir}`);
      }
      throw err;
    }
    return version;
  } finally {
    if (!keepBackup) await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Download and apply an update zip safely into `targetPluginDir`. The sidecar
 * can provide its shared launcher sync callback. The default runs the newly
 * installed `sync_launcher.mjs` in a clean Node subprocess.
 */
export async function applyPluginUpdate({
  downloadUrl,
  targetPluginDir,
  dataDir = '',
  syncLauncher = true,
  syncLauncherImpl = null,
  fetchImpl = globalThis.fetch,
  execFileImpl = execFileAsync,
  platform = process.platform,
  signal,
} = {}) {
  if (!isAllowedDownloadUrl(downloadUrl)) {
    throw new Error('更新包下载地址不在受信任的 GitHub HTTPS 域名白名单中');
  }
  if (!targetPluginDir || !fs.existsSync(targetPluginDir)) {
    throw new Error('未找到有效的本地插件安装目录');
  }

  signal?.throwIfAborted();
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agy-hud-update-'));
  const zipPath = path.join(tmpDir, 'release.zip');
  const extractDir = path.join(tmpDir, 'extracted');

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let buf;
    try {
      const res = await fetchImpl(downloadUrl, {
        signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
        redirect: 'follow',
        headers: { 'User-Agent': 'agy-hud-updater/1.0' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      buf = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      signal?.throwIfAborted();
      const reason = controller.signal.aborted ? '请求超时' : err?.message || String(err);
      throw new Error(`下载更新包失败（${reason}）`, { cause: err });
    } finally {
      clearTimeout(timer);
    }

    if (buf.length < 128 || buf.length > 50 * 1024 * 1024) {
      throw new Error('更新包体积异常，已中止安装');
    }

    await fsp.writeFile(zipPath, buf, { signal });
    try {
      await extractZipArchive(zipPath, extractDir, { platform, execFileImpl, signal });
    } catch (err) {
      signal?.throwIfAborted();
      const reason = String(err?.stderr || err?.message || err).trim().slice(-500);
      throw new Error(`解压更新包失败（${reason}）`, { cause: err });
    }

    const extractedRoot = resolveExtractedPluginRoot(extractDir);
    if (!extractedRoot) {
      throw new Error('解压后的更新包缺少核心插件文件（plugin.json）');
    }

    const newVersion = await installStagedFiles(extractedRoot, targetPluginDir, signal);

    let launcherSynced = false;
    let launcherPath = '';
    let launcherSyncError = '';

    if (syncLauncher && dataDir) {
      const syncScript = path.join(
        targetPluginDir,
        'sidecars',
        'agy_hud',
        'backend',
        'sync_launcher.mjs',
      );
      try {
        if (typeof syncLauncherImpl === 'function') {
          const syncRes = await syncLauncherImpl({
            targetPluginDir,
            dataDir,
            newVersion,
            syncScript,
            platform,
          });
          launcherSynced = Boolean(syncRes?.ok !== false);
          launcherPath = String(syncRes?.launcherPath || '');
        } else if (fs.existsSync(syncScript)) {
          const { stdout } = await execFileImpl(
            process.execPath,
            [syncScript, '--data-dir', dataDir, '--plugin-dir', targetPluginDir, '--version', newVersion],
            {
              timeout: 15_000,
              windowsHide: true,
              env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            },
          );
          const parsed = stdout && stdout.trim() ? JSON.parse(stdout.trim()) : null;
          launcherSynced = Boolean(parsed?.ok !== false);
          launcherPath = String(parsed?.launcherPath || '');
        }
      } catch (err) {
        launcherSyncError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      ok: true,
      updatedVersion: newVersion,
      targetPluginDir,
      launcherSynced,
      launcherPath,
      launcherSyncError,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
