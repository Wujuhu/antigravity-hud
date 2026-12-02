/**
 * Quota Cycle Anchor store for accurate 5-hour & weekly token/cost extrapolation.
 *
 * 5h and weekly anchors are tracked under strictly isolated keys (`<group>:5h`
 * vs `<group>`) with independent cycle durations (5h vs 7d) so resetting one
 * bucket can NEVER pollute or reset the other bucket's baseline.
 *
 * State machine per bucket handles all real-world quota lifecycles:
 *   1. Idle Full (`idleFull: true`): when remainingFraction >= 0.9999, countdown
 *      has not started yet; we stay idle without false reset triggers even if
 *      `resetTime` is empty or sliding.
 *   2. Cycle Activation (`idleFull -> active`): on first real consumption (< 0.9999),
 *      `cycleStartMs` locks onto the exact activation moment (`resetTimeMs - windowMs`).
 *   3. Natural Reset vs. Official Early Full Reset (official resets always restore
 *      to 100%, never partial mid-cycle top-ups).
 *   4. Two-sample confirmation for unexpected mid-cycle jumps to 100% so transient
 *      single-sample RPC glitches never wipe an active baseline.
 *
 * Background updates perform O(1) numeric comparisons only and never read
 * transcript files.
 */

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './config.mjs';

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

const ANCHOR_SCHEMA_VERSION = 4;
const FULL_THRESHOLD = 0.9999;
const START_DRIFT_HEAL_MS = 5 * 60 * 1000; // Heal full-anchor cycleStartMs drifting > 5m behind resetTime - window
const WEEKLY_RESET_SHIFT_MS = 60 * 60 * 1000; // > 1 hour jump in weekly resetTime
const FIVE_HOUR_RESET_SHIFT_MS = 15 * 60 * 1000; // > 15 min jump in 5h resetTime
// Only treat a large (>= 20%) upward jump without resetTime shift as an official manual top-up;
// smaller bounces (e.g. 0.5%-10% during 5h bucket resets or backend pre-charge reconciliation)
// must NOT wipe the current cycle baseline.
const MANUAL_RESET_RISE_THRESHOLD = 0.20;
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

function isSameCycleReset(a, b, resetShiftMs) {
  return a != null && b != null && Math.abs(Number(a) - Number(b)) <= resetShiftMs;
}

function stripPending(anchor) {
  if (!anchor || typeof anchor !== 'object' || !('pendingTransition' in anchor)) {
    return anchor;
  }
  const { pendingTransition: _pending, ...clean } = anchor;
  return clean;
}

function shouldHealFalseManualReset({ prev, frac, resetTimeMs, windowMs, resetShiftMs, nowMs }) {
  if (!prev || prev.idleFull || resetTimeMs === null) return false;
  if (Number(prev.v || 1) >= ANCHOR_SCHEMA_VERSION) return false;
  if (prev.reason !== 'manual_reset') return false;
  if (Number(prev.anchorFraction ?? 1) < FULL_THRESHOLD) return false;
  if (prev.resetTimeMs !== null && !isSameCycleReset(resetTimeMs, prev.resetTimeMs, resetShiftMs)) {
    return false;
  }
  const inferredStart = resetTimeMs - windowMs;
  const prevStart = Number(prev.cycleStartMs || 0);
  if (!(inferredStart <= nowMs && prevStart > inferredStart + START_DRIFT_HEAL_MS)) {
    return false;
  }
  // A transient 1.0 glitch mid-cycle locks cycleStartMs near nowMs with anchorFraction=1
  // while remainingFraction immediately falls back to a deeply used level (>= 20% used).
  const usedFrac = 1 - frac;
  const observedSpanMs = Math.max(0, Number(prev.lastObservedAtMs || nowMs) - prevStart);
  return usedFrac >= MANUAL_RESET_RISE_THRESHOLD && observedSpanMs < windowMs * 0.25;
}

function shouldHealDriftedFullStart({ prev, resetTimeMs, windowMs, resetShiftMs, nowMs }) {
  if (!prev || prev.idleFull || resetTimeMs === null) return false;
  if (Number(prev.anchorFraction ?? 1) < FULL_THRESHOLD) return false;
  if (prev.reason !== 'cycle_activated' && prev.reason !== 'natural_window') return false;
  if (prev.resetTimeMs !== null && Math.abs(resetTimeMs - prev.resetTimeMs) > resetShiftMs) {
    return false;
  }
  const inferredStart = resetTimeMs - windowMs;
  const prevStart = Number(prev.cycleStartMs || 0);
  return inferredStart <= nowMs && prevStart > inferredStart + START_DRIFT_HEAL_MS;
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

  // Migration self-heal #1: recover any legacy v1-v3 `partial_topup` anchors back to
  // `natural_window` (official resets always restore to 100%, never partial top-ups).
  if (
    !isFullNow &&
    prev.reason === 'partial_topup' &&
    Number(prev.v || 1) < ANCHOR_SCHEMA_VERSION &&
    resetTimeMs !== null &&
    resetTimeMs - windowMs <= nowMs &&
    (prev.resetTimeMs === null || Math.abs(resetTimeMs - prev.resetTimeMs) <= resetShiftMs)
  ) {
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs: resetTimeMs - windowMs,
        resetTimeMs,
        anchorFraction: 1.0,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: 'natural_window',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Migration self-heal #2: recover v1/v2 full-baseline natural/activated anchors whose
  // `cycleStartMs` drifted later than `resetTimeMs - windowMs`, without touching
  // genuine `manual_reset` anchors or cross-cycle transitions.
  if (
    !isFullNow &&
    Number(prev.v || 1) < ANCHOR_SCHEMA_VERSION &&
    shouldHealDriftedFullStart({ prev, resetTimeMs, windowMs, resetShiftMs, nowMs })
  ) {
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs: resetTimeMs - windowMs,
        resetTimeMs,
        anchorFraction: 1.0,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: 'natural_window',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Migration self-heal #3: recover v1-v3 anchors falsely locked to `manual_reset`
  // when a single transient 1.0 sample interrupted an already-active cycle.
  if (
    !isFullNow &&
    shouldHealFalseManualReset({ prev, frac, resetTimeMs, windowMs, resetShiftMs, nowMs })
  ) {
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs: resetTimeMs - windowMs,
        resetTimeMs,
        anchorFraction: 1.0,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: 'natural_window',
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

    // Natural cycle expiry or authoritative server resetTime jump commits immediately.
    // An unexpected mid-cycle jump to 1.0 requires a second independent sample
    // (different `fetchedAtMs` / `sampleAtMs`) so single-sample RPC glitches never
    // overwrite an active cycle baseline, and once confirmed it never rolls back.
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

  // Case 2: Transitioning out of Idle Full on first real consumption.
  // Align to authoritative server cycle start (`resetTimeMs - windowMs`) unless this
  // was an in-cycle manual refill whose server resetTime did not advance at all.
  if (prev.idleFull) {
    const inferredStart = resetTimeMs !== null ? resetTimeMs - windowMs : null;
    const enteredFullAt = Number(prev.cycleStartMs || 0);
    const sameCycleManualRefill =
      prev.reason === 'manual_reset' &&
      isSameCycleReset(resetTimeMs, prev.prevResetTimeMs, resetShiftMs) &&
      inferredStart !== null &&
      inferredStart < enteredFullAt - 60_000;
    const cycleStartMs =
      !sameCycleManualRefill && inferredStart !== null && inferredStart <= nowMs
        ? inferredStart
        : Math.max(enteredFullAt, Number(prev.lastObservedAtMs || enteredFullAt));
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs,
        resetTimeMs,
        anchorFraction: 1.0,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: sameCycleManualRefill ? 'manual_reset' : 'cycle_activated',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Case 3: Active cycle — resetTime jumped forward (missed idle_full while offline)
  const resetTimeAdvanced =
    resetTimeMs !== null &&
    prev.resetTimeMs !== null &&
    resetTimeMs - prev.resetTimeMs > resetShiftMs;

  if (resetTimeAdvanced) {
    const oldResetReached = nowMs >= prev.resetTimeMs - 60_000;
    const inferredStart = resetTimeMs - windowMs;
    const prevObsMs = Number(prev.lastObservedAtMs || 0);

    if (oldResetReached) {
      const cycleStartMs =
        inferredStart >= prev.resetTimeMs - 60_000 && inferredStart <= nowMs
          ? inferredStart
          : Math.max(prev.resetTimeMs - 60_000, Math.min(nowMs, inferredStart));
      return {
        anchor: {
          v: ANCHOR_SCHEMA_VERSION,
          cycleStartMs,
          resetTimeMs,
          anchorFraction: 1.0,
          lastFraction: frac,
          lastObservedAtMs: nowMs,
          idleFull: false,
          reason: 'natural_reset',
        },
        changed: true,
        shouldPersist: true,
      };
    }

    const cycleStartMs =
      inferredStart > prevObsMs && inferredStart <= nowMs ? inferredStart : nowMs;
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs,
        resetTimeMs,
        anchorFraction: frac >= 0.995 || inferredStart > prevObsMs ? 1.0 : frac,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: 'manual_reset',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  // Case 4: Active cycle — official resets only ever restore to 100% (never partial top-ups).
  // If a pending 1.0 manual_reset was waiting for its 2nd independent sample and the user
  // already spent slightly from 100% before that 2nd sample arrived (still >= +20% above
  // the pre-reset level), confirm the 100% manual_reset immediately. Otherwise discard any
  // unconfirmed single-sample glitch and keep the existing cycle baseline intact.
  const pending = prev.pendingTransition;
  if (
    pending &&
    pending.kind === 'manual_reset' &&
    effectiveSampleAtMs !== pending.firstSampleAtMs &&
    frac > Number(prev.lastFraction ?? 1) + MANUAL_RESET_RISE_THRESHOLD
  ) {
    return {
      anchor: {
        v: ANCHOR_SCHEMA_VERSION,
        cycleStartMs: pending.firstObservedAtMs,
        resetTimeMs: resetTimeMs ?? prev.resetTimeMs,
        anchorFraction: 1.0,
        lastFraction: frac,
        lastObservedAtMs: nowMs,
        idleFull: false,
        reason: 'manual_reset',
      },
      changed: true,
      shouldPersist: true,
    };
  }

  const basePrev =
    pending && effectiveSampleAtMs !== pending.firstSampleAtMs
      ? stripPending(prev)
      : prev;
  const updatedReset = resetTimeMs !== null ? resetTimeMs : basePrev.resetTimeMs;
  const drop = Number(basePrev.lastFraction ?? frac) - frac;
  const shouldAlignNaturalStart = shouldHealDriftedFullStart({
    prev: basePrev,
    resetTimeMs: updatedReset,
    windowMs,
    resetShiftMs,
    nowMs,
  });
  const nextCycleStartMs = shouldAlignNaturalStart ? updatedReset - windowMs : basePrev.cycleStartMs;
  const shouldPersist =
    drop >= PERSIST_DROP_DELTA ||
    updatedReset !== basePrev.resetTimeMs ||
    shouldAlignNaturalStart ||
    Number(basePrev.v || 1) < ANCHOR_SCHEMA_VERSION;
  const changed =
    frac !== basePrev.lastFraction ||
    updatedReset !== basePrev.resetTimeMs ||
    shouldAlignNaturalStart;

  return {
    anchor: {
      ...basePrev,
      v: ANCHOR_SCHEMA_VERSION,
      cycleStartMs: nextCycleStartMs,
      resetTimeMs: updatedReset,
      lastFraction: frac,
      lastObservedAtMs: nowMs,
      idleFull: false,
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
