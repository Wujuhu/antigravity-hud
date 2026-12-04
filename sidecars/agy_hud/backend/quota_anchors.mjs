/**
 * Quota Cycle Anchor store for accurate 5-hour & weekly token/cost extrapolation.
 *
 * 5h and weekly anchors are tracked under strictly isolated keys (`<group>:5h`
 * vs `<group>`) with independent cycle durations (5h vs 7d) so resetting one
 * bucket can NEVER pollute or reset the other bucket's baseline.
 *
 * Design invariant (authoritative server window):
 *   - Official Antigravity resets ALWAYS restore a bucket to 100% (1.0) and start
 *     a fresh server countdown (`resetTimeMs = firstConsumptionAt + windowMs`) on
 *     the next consumption.
 *   - Whenever a bucket is active (`remainingFraction < 0.9999`) and the server
 *     provides a valid `resetTimeMs` with `resetTimeMs - windowMs <= nowMs`, the
 *     authoritative cycle start is ALWAYS `resetTimeMs - windowMs` with baseline
 *     `anchorFraction = 1.0`.
 *   - This makes the estimator completely immune to transient or sustained (even
 *     multi-minute) `1.0` RPC/offline glitches during an active cycle: as soon as
 *     real quota telemetry resumes with the unchanged server `resetTimeMs`, the
 *     anchor immediately aligns back to `resetTimeMs - windowMs`.
 *
 * Background updates perform O(1) numeric comparisons only and never read
 * transcript files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './config.mjs';

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const ANCHOR_SCHEMA_VERSION = 5;
const FULL_THRESHOLD = 0.9999;
const START_JITTER_TOLERANCE_MS = 60 * 1000; // Ignore <= 60s sub-minute jitter in inferred start
const WEEKLY_RESET_SHIFT_MS = 60 * 60 * 1000; // > 1 hour jump in weekly resetTime
const FIVE_HOUR_RESET_SHIFT_MS = 15 * 60 * 1000; // > 15 min jump in 5h resetTime
const PERSIST_DROP_DELTA = 0.002; // Persist monotonic progress only when moved >= 0.2%

export function anchorKeyFor(groupKey, windowKind = 'weekly') {
  const k = typeof groupKey === 'string' ? groupKey.trim() : '';
  if (!k) return '';
  return windowKind === '5h' ? `${k}:5h` : k;
}

function toFiniteFraction(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  if (Number.isFinite(Number(bucket.remainingFraction))) {
    return Math.max(0, Math.min(1, Number(bucket.remainingFraction)));
  }
  if (Number.isFinite(Number(bucket.remainingPctExact))) {
    return Math.max(0, Math.min(1, Number(bucket.remainingPctExact) / 100));
  }
  if (Number.isFinite(Number(bucket.remainingPct))) {
    return Math.max(0, Math.min(1, Number(bucket.remainingPct) / 100));
  }
  return null;
}

export function toResetTimeMs(bucket, nowMs = Date.now()) {
  if (!bucket || typeof bucket !== 'object') return null;
  if (Number.isFinite(Number(bucket.resetTimeMs)) && Number(bucket.resetTimeMs) > 0) {
    return Number(bucket.resetTimeMs);
  }
  if (typeof bucket.resetTime === 'string' && bucket.resetTime.trim()) {
    const parsed = Date.parse(bucket.resetTime);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (Number.isFinite(Number(bucket.remainingMs)) && Number(bucket.remainingMs) > 0) {
    return nowMs + Number(bucket.remainingMs);
  }
  return null;
}

function stripPending(anchor) {
  if (!anchor || typeof anchor !== 'object' || !('pendingTransition' in anchor)) {
    return anchor;
  }
  const { pendingTransition: _pending, ...clean } = anchor;
  return clean;
}

function updateSingleBucketAnchor({
  prev,
  bucket,
  windowMs,
  resetShiftMs,
  nowMs,
  sampleAtMs,
}) {
  const frac = toFiniteFraction(bucket);
  if (frac === null) {
    return { anchor: prev, changed: false, shouldPersist: false };
  }
  const resetTimeMs = toResetTimeMs(bucket, nowMs);
  const isFullNow = frac >= FULL_THRESHOLD;
  const effectiveSampleAtMs =
    Number.isFinite(Number(sampleAtMs)) && Number(sampleAtMs) > 0
      ? Number(sampleAtMs)
      : nowMs;

  // Case 0: Cold start (first time seeing this bucket)
  if (!prev) {
    if (isFullNow) {
      return {
        anchor: {
          v: ANCHOR_SCHEMA_VERSION,
          cycleStartMs: nowMs,
          resetTimeMs: null,
          anchorFraction: 1.0,
          lastFraction: frac,
          lastObservedAtMs: nowMs,
          idleFull: true,
          reason: 'idle_full',
        },
        changed: true,
        shouldPersist: true,
      };
    }
    const naturalStart =
      resetTimeMs !== null && resetTimeMs - windowMs <= nowMs
        ? resetTimeMs - windowMs
        : null;
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs: naturalStart ?? nowMs,
        resetTimeMs,
        anchorFraction: naturalStart !== null ? 1.0 : frac,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: naturalStart !== null ? 'natural_window' : 'first_seen',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Case 1: Currently full (countdown paused / waiting for first consumption)
  if (isFullNow) {
    if (prev.idleFull) {
      return {
        anchor: {
          ...stripPending(prev),
          lastFraction: frac,
          lastObservedAtMs: nowMs,
        },
        changed: false,
        shouldPersist: false,
      };
    }
    const oldResetReached =
      prev.resetTimeMs !== null && nowMs >= prev.resetTimeMs - 60_000;
    const resetTimeAdvanced =
      resetTimeMs !== null &&
      prev.resetTimeMs !== null &&
      resetTimeMs - prev.resetTimeMs > resetShiftMs;

    // Require a second independent sample before switching an unexpired active cycle
    // to idleFull so single-sample 1.0 RPC glitches never churn disk state.
    if (!oldResetReached && !resetTimeAdvanced) {
      const pending = prev.pendingTransition;
      if (!pending) {
        return {
          anchor: {
            ...prev,
            pendingTransition: {
              kind: 'manual_reset',
              firstObservedAtMs: nowMs,
              firstSampleAtMs: effectiveSampleAtMs,
            },
          },
          changed: false,
          shouldPersist: false,
        };
      }
      if (effectiveSampleAtMs === pending.firstSampleAtMs) {
        return { anchor: prev, changed: false, shouldPersist: false };
      }
      return {
        anchor: {
          v: ANCHOR_SCHEMA_VERSION,
          cycleStartMs: pending.firstObservedAtMs,
          resetTimeMs: null,
          prevResetTimeMs: prev.resetTimeMs ?? null,
          anchorFraction: 1.0,
          lastFraction: frac,
          lastObservedAtMs: nowMs,
          idleFull: true,
          reason: 'manual_reset',
        },
        changed: true,
        shouldPersist: true,
      };
    }

    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs: nowMs,
        resetTimeMs: null,
        prevResetTimeMs: prev.resetTimeMs ?? null,
        anchorFraction: 1.0,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: true,
        reason: oldResetReached ? 'natural_reset' : 'manual_reset',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Active consumption (< 0.9999): strip any unconfirmed single-sample full glitch.
  const basePrev =
    prev.pendingTransition && effectiveSampleAtMs !== prev.pendingTransition.firstSampleAtMs
      ? stripPending(prev)
      : prev;
  const effectiveResetMs = resetTimeMs !== null ? resetTimeMs : basePrev.resetTimeMs;
  const inferredStart =
    effectiveResetMs !== null && effectiveResetMs - windowMs <= nowMs
      ? effectiveResetMs - windowMs
      : null;

  // Case 2: Transitioning out of Idle Full on first real consumption.
  // Always align to the server's authoritative window start (`resetTimeMs - windowMs`)
  // whenever available so sustained 1.0 glitches can never truncate an active cycle.
  if (basePrev.idleFull) {
    const enteredFullAt = Number(basePrev.cycleStartMs || 0);
    const cycleStartMs =
      inferredStart !== null
        ? inferredStart
        : Math.max(enteredFullAt, Number(basePrev.lastObservedAtMs || enteredFullAt));
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs,
        resetTimeMs: effectiveResetMs,
        anchorFraction: 1.0,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: 'cycle_activated',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Case 3: Active cycle with server resetTime advancing to a new cycle (missed idleFull offline)
  const resetTimeAdvanced =
    resetTimeMs !== null &&
    basePrev.resetTimeMs !== null &&
    resetTimeMs - basePrev.resetTimeMs > resetShiftMs;

  if (resetTimeAdvanced) {
    const oldResetReached = nowMs >= basePrev.resetTimeMs - 60_000;
    const cycleStartMs = inferredStart !== null ? inferredStart : nowMs;
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs,
        resetTimeMs,
        anchorFraction: inferredStart !== null || frac >= 0.995 ? 1.0 : frac,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: oldResetReached ? 'natural_reset' : 'manual_reset',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Case 4: Active cycle inside current window — enforce authoritative window alignment.
  // If `cycleStartMs` drifted > 60s away from `resetTimeMs - windowMs` or anchorFraction
  // was previously corrupted (< 1.0), self-heal immediately back to the server window.
  const prevStart = Number(basePrev.cycleStartMs || 0);
  const startNeedsAlignment =
    inferredStart !== null && Math.abs(prevStart - inferredStart) > START_JITTER_TOLERANCE_MS;
  const baselineNeedsAlignment =
    inferredStart !== null && Number(basePrev.anchorFraction ?? 1) < FULL_THRESHOLD;
  const needsAlignment = startNeedsAlignment || baselineNeedsAlignment;

  const nextCycleStartMs = needsAlignment ? inferredStart : prevStart;
  const nextAnchorFraction = needsAlignment ? 1.0 : Number(basePrev.anchorFraction ?? 1.0);
  const nextReason = needsAlignment ? 'natural_window' : (basePrev.reason || 'natural_window');
  const drop = Number(basePrev.lastFraction ?? frac) - frac;

  const shouldPersist =
    needsAlignment ||
    drop >= PERSIST_DROP_DELTA ||
    effectiveResetMs !== basePrev.resetTimeMs ||
    Number(basePrev.v || 1) < ANCHOR_SCHEMA_VERSION;
  const changed =
    needsAlignment ||
    frac !== basePrev.lastFraction ||
    effectiveResetMs !== basePrev.resetTimeMs;

  return {
    anchor: {
      ...basePrev,
      v: ANCHOR_SCHEMA_VERSION,
      cycleStartMs: nextCycleStartMs,
      resetTimeMs: effectiveResetMs,
      anchorFraction: nextAnchorFraction,
      lastFraction: frac,
      lastObservedAtMs: nowMs,
      idleFull: false,
      reason: nextReason,
    },
    changed,
    shouldPersist,
  };
}

/**
 * Pure state transition: independently update weekly and 5h anchors from observed quota groups.
 * Returns `{ anchors, changed, shouldPersist }`.
 */
export function updateAnchorsFromQuotaGroups(
  currentAnchors = {},
  quotaGroups = [],
  nowMs = Date.now(),
  { fetchedAtMs = null } = {},
) {
  const next = {};
  for (const [k, v] of Object.entries(currentAnchors || {})) {
    if (v && typeof v === 'object') next[k] = { ...v };
  }

  const sampleAtMs =
    Number.isFinite(Number(fetchedAtMs)) && Number(fetchedAtMs) > 0
      ? Number(fetchedAtMs)
      : nowMs;

  let changed = false;
  let shouldPersist = false;

  for (const grp of quotaGroups || []) {
    const key = typeof grp?.key === 'string' ? grp.key : '';
    if (!key) continue;

    // 1. Weekly bucket anchor (stored under `<key>`)
    if (grp.weekly) {
      const wkKey = anchorKeyFor(key, 'weekly');
      const res = updateSingleBucketAnchor({
        prev: next[wkKey] || null,
        bucket: grp.weekly,
        windowMs: SEVEN_DAYS_MS,
        resetShiftMs: WEEKLY_RESET_SHIFT_MS,
        nowMs,
        sampleAtMs,
      });
      if (res.anchor) next[wkKey] = res.anchor;
      if (res.changed) changed = true;
      if (res.shouldPersist) shouldPersist = true;
    }

    // 2. 5-hour bucket anchor (stored strictly independently under `<key>:5h`)
    if (grp.fiveHour) {
      const fhKey = anchorKeyFor(key, '5h');
      const res = updateSingleBucketAnchor({
        prev: next[fhKey] || null,
        bucket: grp.fiveHour,
        windowMs: FIVE_HOURS_MS,
        resetShiftMs: FIVE_HOUR_RESET_SHIFT_MS,
        nowMs,
        sampleAtMs,
      });
      if (res.anchor) next[fhKey] = res.anchor;
      if (res.changed) changed = true;
      if (res.shouldPersist) shouldPersist = true;
    }
  }

  return { anchors: next, changed, shouldPersist };
}

function serializeAnchorsForDisk(anchors = {}) {
  const out = {};
  for (const [k, v] of Object.entries(anchors || {})) {
    if (v && typeof v === 'object') out[k] = stripPending(v);
  }
  return out;
}

/**
 * Persistent disk-backed anchor store.
 */
export function createQuotaAnchorStore(dataDir) {
  const anchorFile = path.join(dataDir, 'quota_anchors.json');
  let anchors = null;

  function loadSync() {
    if (anchors !== null) return anchors;
    try {
      if (fs.existsSync(anchorFile)) {
        const parsed = JSON.parse(fs.readFileSync(anchorFile, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          anchors = parsed;
          return anchors;
        }
      }
    } catch {
      // Ignore corrupted anchor file and rebuild cleanly
    }
    anchors = {};
    return anchors;
  }

  function observe(quotaGroups = [], nowMs = Date.now(), opts = {}) {
    const current = loadSync();
    const res = updateAnchorsFromQuotaGroups(current, quotaGroups, nowMs, opts);
    anchors = res.anchors;
    if (res.shouldPersist) {
      atomicWriteJson(anchorFile, serializeAnchorsForDisk(anchors)).catch(() => {});
    }
    return anchors;
  }

  async function resetAll() {
    anchors = {};
    await atomicWriteJson(anchorFile, anchors);
    return anchors;
  }

  return {
    anchorFile,
    getAll: loadSync,
    observe,
    resetAll,
  };
}
