import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  anchorKeyFor,
  updateAnchorsFromQuotaGroups,
} from '../sidecars/agy_hud/backend/quota_anchors.mjs';
import {
  aggregateWeeklySteps,
  buildWeeklyQuotaEstimates,
  estimateTurnCostUsd,
  normalizeModelRateKey,
  parseTranscriptStepsText,
  readTranscriptStepsWithMeta,
  resolveFiveHourCutoffs,
  resolveGroupCutoffs,
  resolveModelRates,
  scanWeeklyLocalUsage,
} from '../sidecars/agy_hud/backend/weekly_usage.mjs';
import { createUsageLedgerStore } from '../sidecars/agy_hud/backend/usage_ledger.mjs';

test('normalizeModelRateKey and resolveModelRates handle effort suffixes and model families', () => {
  assert.equal(normalizeModelRateKey('gemini-4-argon-high'), 'gemini-4-argon');
  assert.equal(normalizeModelRateKey('models/claude-sonnet-4-5-thinking'), 'claude-sonnet-4-5');
  assert.deepEqual(resolveModelRates('gemini-4-argon-xhigh'), { inPerM: 4, outPerM: 20, crPerM: 0.2 });
  assert.deepEqual(resolveModelRates('gemini-4-neon-high'), { inPerM: 3, outPerM: 15, crPerM: 0.15 });
});

test('estimateTurnCostUsd calculates actual cost and prompt cache savings accurately', () => {
  const { costUsd, cacheSavedUsd } = estimateTurnCostUsd('gemini-4-argon-high', 100_000, 900_000, 50_000);
  assert.ok(Math.abs(costUsd - 1.58) < 1e-6);
  assert.ok(Math.abs(cacheSavedUsd - 3.42) < 1e-6);
});

test('aggregateWeeklySteps supports per-group cycleStartMs cutoffs cleanly', () => {
  const t1 = Date.parse('2026-11-20T00:00:00.000Z');
  const t2 = Date.parse('2026-11-22T08:00:00.000Z');
  const manualResetAt = Date.parse('2026-11-22T06:00:00.000Z');

  const steps = [
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 1_000_000,
      cache_read_tokens: 0,
      output_tokens: 500_000,
      created_at: new Date(t1).toISOString(), // before gemini manual reset -> excluded
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 500_000,
      cache_read_tokens: 0,
      output_tokens: 250_000,
      created_at: new Date(t2).toISOString(), // after gemini manual reset -> included (750k, $4)
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-argon-high',
      input_tokens: 500_000,
      cache_read_tokens: 0,
      output_tokens: 100_000,
      created_at: new Date(t1).toISOString(), // argon did NOT reset -> included (600k, $4)
    },
  ];

  const agg = aggregateWeeklySteps(steps, 0, {
    gemini: manualResetAt,
    argon: Date.parse('2026-11-18T00:00:00.000Z'),
  });
  assert.equal(agg.byGroup.gemini.tokens, 750_000);
  assert.equal(agg.byGroup.gemini.costUsd, 5.25);
  assert.equal(agg.byGroup.argon.tokens, 600_000);
  assert.equal(agg.totalTokens, 1_350_000);
});

test('buildWeeklyQuotaEstimates triggers at >= 1% net change using exact floating-point remainingFraction', () => {
  const weeklyUsage = {
    windowDays: 7,
    scannedSessions: 4,
    totalTokens: 1_800_000,
    totalCostUsd: 3.6,
    totalCacheSavedUsd: 2.0,
    byGroup: {
      gemini: { tokens: 1_500_000, costUsd: 3.0, cacheSavedUsd: 1.5, turns: 10 },
      argon: { tokens: 300_000, costUsd: 0.6, cacheSavedUsd: 0.5, turns: 2 },
    },
  };

  // gemini: 1.5% exact delta (remainingFraction = 0.985) => 1.5M / 0.015 = 100M tok, $3 / 0.015 = $200
  // argon: 0.6% exact delta (remainingFraction = 0.994) => < 1%, skip extrapolation
  const est = buildWeeklyQuotaEstimates(weeklyUsage, [
    { key: 'gemini', label: 'Gemini', weekly: { remainingFraction: 0.985, remainingPct: 99 } },
    { key: 'argon', label: 'Argon', weekly: { remainingFraction: 0.994, remainingPct: 99 } },
  ]);

  assert.equal(est.hasExtrapolation, true);
  assert.equal(est.groups[0].weeklyUsedPct, 1.5);
  assert.equal(est.groups[0].estimatedTotalTokens, 100_000_000);
  assert.equal(est.groups[0].estimatedTotalCostUsd, 200);
  assert.equal(est.groups[1].estimatedTotalTokens, null);
});

test('an exhausted week reports the recorded cycle totals, independent of the starting fraction', () => {
  const usage = {
    byGroup: { gemini: { tokens: 123_450_000, costUsd: 123.4 } },
    byGroupFiveHour: { gemini: { tokens: 7_500_000, costUsd: 4.25 } },
  };
  const groups = [{ key: 'gemini', label: 'Gemini', weekly: { remainingFraction: 0 } }];
  for (const anchorFraction of [1, 0.6]) {
    const estimate = buildWeeklyQuotaEstimates(usage, groups, { gemini: { anchorFraction } });
    const [fiveHour, weekly] = estimate.groups[0].rows;
    assert.equal(fiveHour.estimatedTotalTokens, null);
    assert.equal(weekly.estimatedTotalTokens, 123_450_000);
    assert.equal(weekly.estimatedTotalCostUsd, 123.4);
    assert.equal(estimate.estimatedCombinedWeeklyTokens, 123_450_000);
    assert.equal(estimate.estimatedCombinedWeeklyCostUsd, 123.4);
  }
});

test('quota anchors simultaneously handle natural resets, official manual resets, and partial top-ups', () => {
  const now1 = Date.parse('2026-11-22T10:00:00.000Z');
  const reset1 = Date.parse('2026-11-26T10:00:00.000Z');

  // 1. Initial observation mid-cycle (remaining = 0.40)
  const step1 = updateAnchorsFromQuotaGroups(
    {},
    [{ key: 'gemini', weekly: { remainingFraction: 0.4, resetTimeMs: reset1 } }],
    now1,
  );
  assert.equal(step1.anchors.gemini.cycleStartMs, reset1 - SEVEN_DAYS_MS);
  assert.equal(step1.anchors.gemini.anchorFraction, 1.0);
  assert.equal(step1.anchors.gemini.reason, 'natural_window');

  // 2. Official manual full reset -> requires 2 independent samples before committing idleFull
  const now2 = Date.parse('2026-11-22T12:00:00.000Z');
  const step2Pending = updateAnchorsFromQuotaGroups(
    step1.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 1.0, resetTimeMs: null } }],
    now2,
  );
  assert.equal(step2Pending.anchors.gemini.idleFull, false);
  const step2 = updateAnchorsFromQuotaGroups(
    step2Pending.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 1.0, resetTimeMs: null } }],
    now2 + 30_000,
  );
  assert.equal(step2.anchors.gemini.idleFull, true);
  assert.equal(step2.anchors.gemini.cycleStartMs, now2);
  assert.equal(step2.anchors.gemini.resetTimeMs, null);
  assert.equal(step2.anchors.gemini.reason, 'manual_reset');

  // 2b. User stays idle for 2 days at 100% (even with a sliding/empty resetTime) -> no false disk write
  const now2Idle = Date.parse('2026-11-24T12:00:00.000Z');
  const step2Idle = updateAnchorsFromQuotaGroups(
    step2.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 1.0, resetTimeMs: now2Idle + SEVEN_DAYS_MS } }],
    now2Idle,
  );
  assert.equal(step2Idle.anchors.gemini.idleFull, true);
  assert.equal(step2Idle.shouldPersist, false);

  // 2c. User finally makes first real consumption at 14:00 -> countdown activates (14:00 + 7d)
  const activateAt = Date.parse('2026-11-24T14:00:00.000Z');
  const activatedReset = activateAt + SEVEN_DAYS_MS;
  const step2Active = updateAnchorsFromQuotaGroups(
    step2Idle.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.98, resetTimeMs: activatedReset } }],
    activateAt + 30_000,
  );
  assert.equal(step2Active.anchors.gemini.idleFull, false);
  assert.equal(step2Active.anchors.gemini.reason, 'cycle_activated');
  assert.equal(step2Active.anchors.gemini.cycleStartMs, activateAt);
  assert.equal(step2Active.anchors.gemini.anchorFraction, 1.0);
  assert.equal(step2Active.anchors.gemini.resetTimeMs, activatedReset);

  // 2d. Minor upward bounce (e.g. +2% when 5h quota resets while weekly did NOT reset)
  // must NOT wipe cycleStartMs or anchorFraction!
  const step2Bounce = updateAnchorsFromQuotaGroups(
    step2Active.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.99, resetTimeMs: activatedReset } }],
    activateAt + 5 * 3600_000,
  );
  assert.equal(step2Bounce.anchors.gemini.cycleStartMs, activateAt);
  assert.equal(step2Bounce.anchors.gemini.anchorFraction, 1.0);
  assert.equal(step2Bounce.anchors.gemini.reason, 'cycle_activated');

  // 2e. Legacy v1 false partial_topup anchor auto-heals back to natural_window
  const legacyFalseTopUp = {
    gemini: {
      cycleStartMs: activateAt + 4 * 3600_000,
      resetTimeMs: activatedReset,
      anchorFraction: 0.556,
      lastFraction: 0.547,
      lastObservedAtMs: activateAt + 5 * 3600_000,
      idleFull: false,
      reason: 'partial_topup',
    },
  };
  const healed = updateAnchorsFromQuotaGroups(
    legacyFalseTopUp,
    [{ key: 'gemini', weekly: { remainingFraction: 0.545, resetTimeMs: activatedReset } }],
    activateAt + 6 * 3600_000,
  );
  assert.equal(healed.anchors.gemini.reason, 'natural_window');
  assert.equal(healed.anchors.gemini.cycleStartMs, activateAt);
  assert.equal(healed.anchors.gemini.anchorFraction, 1.0);
  assert.equal(healed.anchors.gemini.v, 5);

  // 3. Non-full mid-cycle upward bounce (0.20 -> 0.70 without resetTime shift) never creates partial_topup;
  // official resets only restore to 100%, so active baseline stays at 1.0 / activateAt.
  const now3 = Date.parse('2026-11-25T12:00:00.000Z');
  const step3a = updateAnchorsFromQuotaGroups(
    step2Active.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.2, resetTimeMs: activatedReset } }],
    now3,
  );
  const now4 = Date.parse('2026-11-25T13:00:00.000Z');
  const step3b = updateAnchorsFromQuotaGroups(
    step3a.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.7, resetTimeMs: activatedReset } }],
    now4,
  );
  assert.equal(step3b.anchors.gemini.cycleStartMs, activateAt);
  assert.equal(step3b.anchors.gemini.anchorFraction, 1.0);
  assert.equal(step3b.anchors.gemini.reason, 'cycle_activated');

  // 4. Official early manual reset while offline (user already consumed 2% before we observed)
  const now4b = Date.parse('2026-11-26T10:00:00.000Z'); // still 5 days before activatedReset (12-01)
  const extendedResetFromNow = now4b - 120_000 + SEVEN_DAYS_MS;
  const step3c = updateAnchorsFromQuotaGroups(
    step3b.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.98, resetTimeMs: extendedResetFromNow } }],
    now4b,
  );
  assert.equal(step3c.anchors.gemini.reason, 'manual_reset');
  assert.equal(step3c.anchors.gemini.cycleStartMs, now4b - 120_000);
  assert.equal(step3c.anchors.gemini.anchorFraction, 1.0);

  // 5. Scheduled natural reset while offline, followed by 3 hours idle and then first consumption
  const firstUseAfterNatural = extendedResetFromNow + 3 * 3600_000;
  const reset2 = firstUseAfterNatural + SEVEN_DAYS_MS;
  const now5 = firstUseAfterNatural + 60_000;
  const step4 = updateAnchorsFromQuotaGroups(
    step3c.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.98, resetTimeMs: reset2 } }],
    now5,
  );
  assert.equal(step4.anchors.gemini.cycleStartMs, firstUseAfterNatural);
  assert.equal(step4.anchors.gemini.anchorFraction, 1.0);
  assert.equal(step4.anchors.gemini.reason, 'natural_reset');
});

test('5h and weekly anchors stay strictly isolated so neither reset can affect the other', () => {
  const t0 = Date.parse('2026-11-23T08:00:00.000Z');
  const wkReset0 = t0 + 5 * 24 * 3600_000;
  const fhReset0 = t0 + 2 * 3600_000;

  // 1. Initial observation with both 5h and weekly active
  const s1 = updateAnchorsFromQuotaGroups(
    {},
    [
      {
        key: 'gemini',
        fiveHour: { remainingFraction: 0.70, resetTimeMs: fhReset0 },
        weekly: { remainingFraction: 0.50, resetTimeMs: wkReset0 },
      },
      {
        key: 'argon',
        fiveHour: null,
        weekly: { remainingFraction: 0.90, resetTimeMs: wkReset0 },
      },
    ],
    t0,
  );
  const wkKey = anchorKeyFor('gemini', 'weekly');
  const fhKey = anchorKeyFor('gemini', '5h');
  assert.equal(wkKey, 'gemini');
  assert.equal(fhKey, 'gemini:5h');
  assert.equal(s1.anchors[wkKey].cycleStartMs, wkReset0 - SEVEN_DAYS_MS);
  assert.equal(s1.anchors[fhKey].cycleStartMs, fhReset0 - FIVE_HOURS_MS);
  assert.equal(s1.anchors['argon:5h'], undefined);

  // 2. 5h bucket resets to 100% and re-activates, while weekly has a minor +1.5% bounce
  const t1 = fhReset0 + 5 * 60_000;
  const s2 = updateAnchorsFromQuotaGroups(
    s1.anchors,
    [
      {
        key: 'gemini',
        fiveHour: { remainingFraction: 1.0, resetTimeMs: null },
        weekly: { remainingFraction: 0.515, resetTimeMs: wkReset0 },
      },
    ],
    t1,
  );
  assert.equal(s2.anchors[fhKey].idleFull, true);
  assert.equal(s2.anchors[fhKey].reason, 'natural_reset');
  // Weekly anchor MUST remain completely untouched!
  assert.equal(s2.anchors[wkKey].cycleStartMs, wkReset0 - SEVEN_DAYS_MS);
  assert.equal(s2.anchors[wkKey].anchorFraction, 1.0);
  assert.equal(s2.anchors[wkKey].reason, 'natural_window');

  // 2b. First 5h consumption starts new 5h cycle without touching weekly cycle
  const t2 = t1 + 10 * 60_000;
  const fhReset1 = t2 + FIVE_HOURS_MS;
  const s3 = updateAnchorsFromQuotaGroups(
    s2.anchors,
    [
      {
        key: 'gemini',
        fiveHour: { remainingFraction: 0.95, resetTimeMs: fhReset1 },
        weekly: { remainingFraction: 0.49, resetTimeMs: wkReset0 },
      },
    ],
    t2 + 15_000,
  );
  assert.equal(s3.anchors[fhKey].cycleStartMs, t2);
  assert.equal(s3.anchors[fhKey].reason, 'cycle_activated');
  assert.equal(s3.anchors[wkKey].cycleStartMs, wkReset0 - SEVEN_DAYS_MS);
  assert.equal(s3.anchors[wkKey].anchorFraction, 1.0);

  // 3. Weekly bucket undergoes an official early manual reset (2 samples) -> 5h anchor MUST remain untouched!
  const t3 = t2 + 30 * 60_000;
  const s4Pending = updateAnchorsFromQuotaGroups(
    s3.anchors,
    [
      {
        key: 'gemini',
        fiveHour: { remainingFraction: 0.90, resetTimeMs: fhReset1 },
        weekly: { remainingFraction: 1.0, resetTimeMs: null },
      },
    ],
    t3,
  );
  const s4 = updateAnchorsFromQuotaGroups(
    s4Pending.anchors,
    [
      {
        key: 'gemini',
        fiveHour: { remainingFraction: 0.90, resetTimeMs: fhReset1 },
        weekly: { remainingFraction: 1.0, resetTimeMs: null },
      },
    ],
    t3 + 30_000,
  );
  assert.equal(s4.anchors[wkKey].idleFull, true);
  assert.equal(s4.anchors[wkKey].reason, 'manual_reset');
  assert.equal(s4.anchors[fhKey].cycleStartMs, t2);
  assert.equal(s4.anchors[fhKey].anchorFraction, 1.0);
  assert.equal(s4.anchors[fhKey].lastFraction, 0.9);

  // Verify independent cutoff resolvers
  const wkCutoffs = resolveGroupCutoffs(s3.anchors, [{ key: 'gemini' }], t2 + 60_000);
  const fhCutoffs = resolveFiveHourCutoffs(s3.anchors, [{ key: 'gemini' }], t2 + 60_000);
  assert.equal(wkCutoffs.gemini, wkReset0 - SEVEN_DAYS_MS);
  assert.equal(fhCutoffs.gemini, t2);
});

test('buildWeeklyQuotaEstimates outputs 5 independent rows in order: Gemini(5h,wk), GPT&Claude(5h,wk), Argon(wk)', () => {
  const weeklyUsage = {
    windowDays: 7,
    scannedSessions: 6,
    totalTokens: 25_000_000,
    totalCostUsd: 50,
    totalCacheSavedUsd: 20,
    byGroup: {
      gemini: { tokens: 20_000_000, costUsd: 40, cacheSavedUsd: 15, turns: 100 },
      gpt_claude: { tokens: 4_000_000, costUsd: 8, cacheSavedUsd: 4, turns: 20 },
      argon: { tokens: 1_000_000, costUsd: 2, cacheSavedUsd: 1, turns: 5 },
    },
    byGroupFiveHour: {
      gemini: { tokens: 2_000_000, costUsd: 4, cacheSavedUsd: 2, turns: 12 },
      gpt_claude: { tokens: 200_000, costUsd: 0.5, cacheSavedUsd: 0.1, turns: 2 },
      argon: { tokens: 0, costUsd: 0, cacheSavedUsd: 0, turns: 0 },
    },
  };

  const quotaGroups = [
    {
      key: 'gemini',
      label: 'Gemini',
      fiveHour: { remainingFraction: 0.90 }, // 10% used -> 2M / 0.10 = 20M, $4 / 0.10 = $40
      weekly: { remainingFraction: 0.60 }, // 40% used -> 20M / 0.40 = 50M, $40 / 0.40 = $100
    },
    {
      key: 'gpt_claude',
      label: 'GPT&Claude',
      fiveHour: { remainingFraction: 0.995 }, // 0.5% used (< 1%) -> null estimate, usedPct 0.5
      weekly: { remainingFraction: 0.90 }, // 10% used -> 4M / 0.10 = 40M, $8 / 0.10 = $80
    },
    {
      key: 'argon',
      label: 'Argon',
      fiveHour: null,
      weekly: { remainingFraction: 0.95 }, // 5% used -> 1M / 0.05 = 20M, $2 / 0.05 = $40
    },
  ];

  const est = buildWeeklyQuotaEstimates(weeklyUsage, quotaGroups, {});
  assert.equal(est.groups.length, 3);

  // Gemini: [5h, weekly]
  assert.equal(est.groups[0].rows.length, 2);
  assert.equal(est.groups[0].rows[0].window, '5h');
  assert.equal(est.groups[0].rows[0].actualTokens, 2_000_000);
  assert.equal(est.groups[0].rows[0].estimatedTotalTokens, 20_000_000);
  assert.equal(est.groups[0].rows[0].estimatedTotalCostUsd, 40);
  assert.equal(est.groups[0].rows[1].window, 'weekly');
  assert.equal(est.groups[0].rows[1].actualTokens, 20_000_000);
  assert.equal(est.groups[0].rows[1].estimatedTotalTokens, 50_000_000);
  assert.equal(est.groups[0].rows[1].estimatedTotalCostUsd, 100);

  // GPT&Claude: [5h (<1%), weekly]
  assert.equal(est.groups[1].rows.length, 2);
  assert.equal(est.groups[1].rows[0].window, '5h');
  assert.equal(est.groups[1].rows[0].usedPct, 0.5);
  assert.equal(est.groups[1].rows[0].estimatedTotalTokens, null);
  assert.equal(est.groups[1].rows[1].window, 'weekly');
  assert.equal(est.groups[1].rows[1].estimatedTotalTokens, 40_000_000);
  assert.equal(est.groups[1].rows[1].estimatedTotalCostUsd, 80);

  // Argon: [weekly]
  assert.equal(est.groups[2].rows.length, 1);
  assert.equal(est.groups[2].rows[0].window, 'weekly');
  assert.equal(est.groups[2].rows[0].estimatedTotalTokens, 20_000_000);
  assert.equal(est.groups[2].rows[0].estimatedTotalCostUsd, 40);
});

test('buildWeeklyQuotaEstimates enforces canonical order, keeps Argon weekly-only, and returns null weekly totals when only 5h extrapolates', () => {
  const nowMs = Date.parse('2026-11-23T12:00:00.000Z');
  const fhResetIso = new Date(nowMs + 3 * 3600_000).toISOString();
  const fhCutoffs = resolveFiveHourCutoffs(
    {},
    [{ key: 'gemini', fiveHour: { resetTime: fhResetIso } }],
    nowMs,
  );
  assert.equal(fhCutoffs.gemini, Date.parse(fhResetIso) - FIVE_HOURS_MS);

  const weeklyUsage = {
    windowDays: 7,
    scannedSessions: 2,
    totalTokens: 1_000_000,
    totalCostUsd: 2,
    totalCacheSavedUsd: 0.5,
    byGroup: {
      gemini: { tokens: 1_000_000, costUsd: 2, cacheSavedUsd: 0.5, turns: 4 },
    },
    byGroupFiveHour: {
      gemini: { tokens: 1_000_000, costUsd: 2, cacheSavedUsd: 0.5, turns: 4 },
    },
  };

  // Deliberately unsorted input + Argon mistakenly carrying a fiveHour object;
  // only Gemini 5h >= 1% used while all weekly buckets are < 1% used.
  const est = buildWeeklyQuotaEstimates(
    weeklyUsage,
    [
      {
        key: 'argon',
        label: 'Argon',
        fiveHour: { remainingFraction: 0.8 },
        weekly: { remainingFraction: 0.998 },
      },
      {
        key: 'gpt_claude',
        label: 'GPT&Claude',
        fiveHour: { remainingFraction: 1.0 },
        weekly: { remainingFraction: 1.0 },
      },
      {
        key: 'gemini',
        label: 'Gemini',
        fiveHour: { remainingFraction: 0.90 }, // 10% used -> 5h extrapolates
        weekly: { remainingFraction: 0.995 }, // 0.5% used -> weekly does NOT extrapolate
      },
    ],
    {},
  );

  assert.deepEqual(
    est.groups.map((g) => g.key),
    ['gemini', 'gpt_claude', 'argon'],
  );
  assert.equal(est.groups[2].rows.length, 1);
  assert.equal(est.groups[2].fiveHourEstimate, null);
  assert.equal(est.hasExtrapolation, true);
  assert.equal(est.estimatedCombinedWeeklyTokens, null);
  assert.equal(est.estimatedCombinedWeeklyCostUsd, null);
});

test('idleFull -> active aligns to authoritative resetTime - windowMs even when entered late, and v2 drifted anchors self-heal', () => {
  // Real-world regression: true cycle started at 10:21, transient idleFull occurred at 12:58
  const trueStart = Date.parse('2026-11-24T02:21:03.000Z'); // 10:21:03 +08
  const resetTimeMs = trueStart + SEVEN_DAYS_MS;
  const lateIdleAt = Date.parse('2026-11-24T04:58:56.000Z'); // 12:58:56 +08

  // 1. Transient idle_full observed at 12:58:56
  const sIdle = updateAnchorsFromQuotaGroups(
    {},
    [{ key: 'gemini', weekly: { remainingFraction: 1.0, resetTimeMs: null } }],
    lateIdleAt,
  );
  assert.equal(sIdle.anchors.gemini.idleFull, true);
  assert.equal(sIdle.anchors.gemini.cycleStartMs, lateIdleAt);

  // 2. Next tick receives authoritative resetTimeMs (10:21 + 7d) and 95.4% remaining
  // Must align cycleStartMs to 10:21:03, NOT truncate to 12:58:56!
  const sActive = updateAnchorsFromQuotaGroups(
    sIdle.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.954, resetTimeMs } }],
    lateIdleAt + 30_000,
  );
  assert.equal(sActive.anchors.gemini.idleFull, false);
  assert.equal(sActive.anchors.gemini.cycleStartMs, trueStart);
  assert.equal(sActive.anchors.gemini.anchorFraction, 1.0);

  // 3. Existing persisted v2 anchor with drifted cycleStartMs (12:58:56 vs true 10:21:03) self-heals
  const legacyV2Drifted = {
    gemini: {
      v: 2,
      cycleStartMs: lateIdleAt,
      resetTimeMs,
      anchorFraction: 1,
      lastFraction: 0.92,
      lastObservedAtMs: lateIdleAt + 3600_000,
      idleFull: false,
      reason: 'cycle_activated',
    },
  };
  const healed = updateAnchorsFromQuotaGroups(
    legacyV2Drifted,
    [{ key: 'gemini', weekly: { remainingFraction: 0.918, resetTimeMs } }],
    lateIdleAt + 4000_000,
  );
  assert.equal(healed.anchors.gemini.v, 5);
  assert.equal(healed.anchors.gemini.cycleStartMs, trueStart);
  assert.equal(healed.anchors.gemini.reason, 'natural_window');
  assert.equal(healed.shouldPersist, true);

  // 4. Legacy v2 partial_topup anchor (< 1.0 baseline) self-heals to natural_window (1.0 baseline)
  const legacyPartialTopUp = {
    gemini: {
      v: 2,
      cycleStartMs: lateIdleAt,
      resetTimeMs,
      anchorFraction: 0.7,
      lastFraction: 0.65,
      lastObservedAtMs: lateIdleAt + 3600_000,
      idleFull: false,
      reason: 'partial_topup',
    },
  };
  const healedTopUp = updateAnchorsFromQuotaGroups(
    legacyPartialTopUp,
    [{ key: 'gemini', weekly: { remainingFraction: 0.62, resetTimeMs } }],
    lateIdleAt + 4000_000,
  );
  assert.equal(healedTopUp.anchors.gemini.cycleStartMs, trueStart);
  assert.equal(healedTopUp.anchors.gemini.anchorFraction, 1.0);
  assert.equal(healedTopUp.anchors.gemini.reason, 'natural_window');

  // 5. Drifted manual_reset anchor with unchanged server resetTimeMs aligns back to authoritative window
  const driftedManual = {
    gemini: {
      v: 4,
      cycleStartMs: lateIdleAt,
      resetTimeMs,
      anchorFraction: 1.0,
      lastFraction: 0.365,
      lastObservedAtMs: lateIdleAt + 3 * 3600_000,
      idleFull: false,
      reason: 'manual_reset',
    },
  };
  const healedManual = updateAnchorsFromQuotaGroups(
    driftedManual,
    [{ key: 'gemini', weekly: { remainingFraction: 0.364, resetTimeMs } }],
    lateIdleAt + 3 * 3600_000 + 30_000,
  );
  assert.equal(healedManual.anchors.gemini.cycleStartMs, trueStart);
  assert.equal(healedManual.anchors.gemini.anchorFraction, 1.0);
  assert.equal(healedManual.anchors.gemini.reason, 'natural_window');
  assert.equal(healedManual.anchors.gemini.v, 5);
});

test('authoritative server window survives sustained multi-sample 1.0 glitches and preserves natural resets', () => {
  const trueStart = Date.parse('2026-12-01T06:50:46.000Z');
  const resetTimeMs = trueStart + SEVEN_DAYS_MS;
  const glitchAt = Date.parse('2026-12-03T04:57:40.000Z');

  // 1. Mid-cycle active anchor at 55% remaining
  const active = updateAnchorsFromQuotaGroups(
    {},
    [{ key: 'gemini', weekly: { remainingFraction: 0.55, resetTimeMs } }],
    glitchAt - 60_000,
    { fetchedAtMs: glitchAt - 60_000 },
  );
  assert.equal(active.anchors.gemini.cycleStartMs, trueStart);

  // 2. Sustained multi-sample 1.0 outage (e.g. sleep/wake or reconnect returning 1.0 across multiple RPCs)
  let state = active.anchors;
  for (let i = 0; i < 4; i++) {
    const t = glitchAt + i * 30_000;
    state = updateAnchorsFromQuotaGroups(
      state,
      [{ key: 'gemini', weekly: { remainingFraction: 1.0, resetTimeMs: null } }],
      t,
      { fetchedAtMs: t },
    ).anchors;
  }
  assert.equal(state.gemini.idleFull, true);

  // 3. Real quota resumes with unchanged server resetTimeMs -> immediately aligns back to trueStart!
  const recovered = updateAnchorsFromQuotaGroups(
    state,
    [{ key: 'gemini', weekly: { remainingFraction: 0.3648, resetTimeMs } }],
    glitchAt + 5 * 60_000,
    { fetchedAtMs: glitchAt + 5 * 60_000 },
  );
  assert.equal(recovered.anchors.gemini.idleFull, false);
  assert.equal(recovered.anchors.gemini.cycleStartMs, trueStart);
  assert.equal(recovered.anchors.gemini.anchorFraction, 1.0);

  // 4. Natural reset at 97% -> 100% -> fast spend to 95% aligns to new cycle with 100% baseline (5% used)
  const lowUse = updateAnchorsFromQuotaGroups(
    {},
    [{ key: 'gemini', weekly: { remainingFraction: 0.97, resetTimeMs } }],
    resetTimeMs - 60_000,
  );
  const naturalFull = updateAnchorsFromQuotaGroups(
    lowUse.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 1.0, resetTimeMs: null } }],
    resetTimeMs + 10_000,
  );
  assert.equal(naturalFull.anchors.gemini.idleFull, true);
  assert.equal(naturalFull.anchors.gemini.reason, 'natural_reset');
  const nextCycleStart = resetTimeMs + 30_000;
  const nextReset = nextCycleStart + SEVEN_DAYS_MS;
  const spent5Pct = updateAnchorsFromQuotaGroups(
    naturalFull.anchors,
    [{ key: 'gemini', weekly: { remainingFraction: 0.95, resetTimeMs: nextReset } }],
    nextCycleStart + 60_000,
  );
  assert.equal(spent5Pct.anchors.gemini.anchorFraction, 1.0);
  assert.equal(spent5Pct.anchors.gemini.cycleStartMs, nextCycleStart);
});

test('usage ledger preserves deleted & truncated chats, includes CHECKPOINT tokens, deduplicates mirrored dirs, and prunes expired entries', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-ledger-'));
  const appDataDir1 = path.join(tmpRoot, 'antigravity-1');
  const appDataDir2 = path.join(tmpRoot, 'antigravity-2');
  const dataDir = path.join(tmpRoot, 'plugin_data');
  const nowMs = Date.parse('2026-12-07T08:00:00.000Z');
  const tOldInWeek = new Date(nowMs - 48 * 3600_000).toISOString(); // inside 7d weekly, outside 5h
  const t1 = new Date(nowMs - 40 * 60_000).toISOString();
  const t2 = new Date(nowMs - 30 * 60_000).toISOString();
  const t3 = new Date(nowMs - 20 * 60_000).toISOString();
  const t4 = new Date(nowMs - 10 * 60_000).toISOString();
  const tExpired = new Date(nowMs - 20 * 24 * 3600_000).toISOString();

  const writeChat = (appDir, convId, lines, filename = 'transcript.jsonl', mtimeMs = nowMs - 5 * 60_000) => {
    const logDir = path.join(appDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const fp = path.join(logDir, filename);
    fs.writeFileSync(fp, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
    const sec = mtimeMs / 1000;
    fs.utimesSync(fp, sec, sec);
  };

  let ledger1 = null;
  let ledger2 = null;
  try {
    // 1. CHECKPOINT tracks model even across 0-token PLANNER_RESPONSE switches; invalid created_at is NOT inherited
    const parsed = parseTranscriptStepsText([
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-4-neon-high', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 10_000, created_at: t1 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, model: 'claude-sonnet-4-6-high', input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, created_at: t2 }),
      JSON.stringify({ type: 'CHECKPOINT', step_index: 3, input_tokens: 400_000, cache_read_tokens: 0, output_tokens: 5_000, created_at: t2 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 4, model: 'gemini-4-neon-high', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 5_000, created_at: 'invalid-date' }),
    ].join('\n'));
    assert.equal(parsed.length, 3);
    assert.equal(parsed[1].type, 'CHECKPOINT');
    assert.equal(parsed[1].model, 'claude-sonnet-4-6-high');
    assert.equal(parsed[2].tsMs, 0);

    // 2. Coexisting transcript.jsonl (compact) + transcript_full.jsonl (with older 48h history)
    // in single dir must NOT double-count shared steps AND must capture full-only 48h history.
    writeChat(appDataDir1, 'conv-keep-01', [
      { type: 'PLANNER_RESPONSE', step_index: 10, model: 'gemini-4-neon-high', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 20_000, created_at: t1 },
    ], 'transcript.jsonl');
    writeChat(appDataDir1, 'conv-keep-01', [
      { type: 'PLANNER_RESPONSE', step_index: 10, model: 'gemini-4-neon-high', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 20_000, created_at: t1 },
      { type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-4-neon-high', input_tokens: 80_000, cache_read_tokens: 0, output_tokens: 20_000, created_at: tOldInWeek },
    ], 'transcript_full.jsonl');

    // Mirrored case-different ID in second dir (smaller/older) must deduplicate cleanly
    writeChat(appDataDir2, 'CONV-KEEP-01', [
      { type: 'PLANNER_RESPONSE', step_index: 10, model: 'gemini-4-neon-high', input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 20_000, created_at: t1 },
    ], 'transcript.jsonl', nowMs - 10 * 60_000);

    writeChat(appDataDir1, 'conv-delete-01', [
      { type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-4-neon-high', input_tokens: 200_000, cache_read_tokens: 0, output_tokens: 30_000, created_at: t1 },
      { type: 'CHECKPOINT', step_index: 2, input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 5_000, created_at: t2 },
      { type: 'PLANNER_RESPONSE', step_index: 0, model: 'gemini-4-neon-high', input_tokens: 50_000, cache_read_tokens: 0, output_tokens: 5_000, created_at: tExpired },
    ], 'transcript_full.jsonl');

    ledger1 = createUsageLedgerStore(dataDir, { appDataDirs: [appDataDir1, appDataDir2] });
    ledger1.syncAllConversations(nowMs);

    // Weekly includes 48h-old 100k from transcript_full (755k); 5h excludes it (655k)
    const beforeDelete = scanWeeklyLocalUsage({
      appDataDirs: [appDataDir1, appDataDir2],
      ledgerStore: ledger1,
      quotaGroups: [{ key: 'gemini' }],
      nowMs,
      force: true,
    });
    assert.equal(beforeDelete.byGroup.gemini.tokens, 755_000);
    assert.equal(beforeDelete.byGroupFiveHour.gemini.tokens, 655_000);

    // 3. Log truncation (dropping prior Gemini planner before CHECKPOINT) followed by Claude planner
    // must keep original Gemini attribution on CHECKPOINT and preserve archived earlier steps
    writeChat(appDataDir1, 'conv-delete-01', [
      { type: 'CHECKPOINT', step_index: 2, input_tokens: 300_000, cache_read_tokens: 0, output_tokens: 5_000, created_at: t2 },
      { type: 'PLANNER_RESPONSE', step_index: 3, model: 'claude-sonnet-4-6-high', input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 5_000, created_at: t3 },
      { type: 'PLANNER_RESPONSE', step_index: 4, model: 'gemini-4-neon-high', input_tokens: 15_000, cache_read_tokens: 0, output_tokens: 5_000, created_at: t4 },
    ], 'transcript_full.jsonl', nowMs - 60_000);
    const afterTruncate = scanWeeklyLocalUsage({
      appDataDirs: [appDataDir1, appDataDir2],
      ledgerStore: ledger1,
      quotaGroups: [{ key: 'gemini' }, { key: 'gpt_claude' }],
      nowMs,
      force: true,
    });
    assert.equal(afterTruncate.byGroup.gemini.tokens, 775_000); // 755k + 20k (CHECKPOINT stayed gemini!)
    assert.equal(afterTruncate.byGroupFiveHour.gemini.tokens, 675_000);
    assert.equal(afterTruncate.byGroup.gpt_claude.tokens, 15_000);

    // 4. Delete conv-delete-01 completely from disk; a second independent ledger instance
    // sharing the same SQLite DB immediately sees all archived steps without restart loss
    fs.rmSync(path.join(appDataDir1, 'brain', 'conv-delete-01'), { recursive: true, force: true });
    ledger2 = createUsageLedgerStore(dataDir, { appDataDirs: [appDataDir1, appDataDir2] });
    const afterDelete = scanWeeklyLocalUsage({
      appDataDirs: [appDataDir1, appDataDir2],
      ledgerStore: ledger2,
      quotaGroups: [{ key: 'gemini' }, { key: 'gpt_claude' }],
      nowMs,
      force: true,
    });
    assert.equal(afterDelete.byGroup.gemini.tokens, 775_000);
    assert.equal(afterDelete.byGroupFiveHour.gemini.tokens, 675_000);
    assert.equal(afterDelete.byGroup.gpt_claude.tokens, 15_000);
    assert.equal(ledger2.getStats().totalSteps, 6);
  } finally {
    ledger1?.stop();
    ledger2?.stop();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('locked ledger merges overlapping snapshots by maximum occurrence before and after retry', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-ledger-lock-'));
  const ledger = createUsageLedgerStore(root);
  const peer = createUsageLedgerStore(root);
  let blocker;
  try {
    const nowMs = Date.now();
    const id = 'conv-ledger-lock';
    const prior = {
      type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', tsMs: nowMs - 2000, stepIndex: 1,
      input_tokens: 10, output_tokens: 1,
    };
    const repeated = { ...prior, tsMs: nowMs - 1000, stepIndex: 2 };
    ledger.ingestConversation(id, [prior], 'first', nowMs);
    blocker = new DatabaseSync(ledger.ledgerFile);
    blocker.exec('BEGIN IMMEDIATE');

    const start = performance.now();
    ledger.ingestConversation(id, [prior], 'first', nowMs);
    ledger.ingestConversation(id, [prior, repeated, repeated], 'second', nowMs);
    ledger.ingestConversation(id, [prior, repeated], 'third', nowMs);
    await ledger.flush();
    const deleted = ledger.getDeletedSteps();
    assert.deepEqual(deleted.map((step) => step.stepIndex), [1, 2, 2]);
    assert.ok(performance.now() - start < 1500, 'a contended write should return promptly');
    blocker.exec('ROLLBACK');

    peer.ingestConversation(id, [prior, repeated], 'third', nowMs);
    await ledger.flush();
    assert.equal(ledger.getConversationMeta(id).sig, 'third');
    assert.deepEqual(ledger.getDeletedSteps().map((step) => step.stepIndex), [1, 2, 2]);
    assert.equal(ledger.getStats().totalSteps, 3);
  } finally {
    blocker?.close();
    peer.stop();
    ledger.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ledger flush drains several batches and replays locked shutdown writes after restart', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-ledger-recovery-'));
  const ledger = createUsageLedgerStore(root);
  let restarted;
  const blocker = new DatabaseSync(ledger.ledgerFile);
  t.after(() => {
    blocker.close();
    ledger.stop();
    restarted?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const nowMs = Date.now();
  const step = {
    type: 'PLANNER_RESPONSE', model: 'gemini-4-neon', tsMs: nowMs - 1, stepIndex: 1,
    input_tokens: 10,
  };
  const enqueue = (start, end) => {
    blocker.exec('BEGIN IMMEDIATE');
    for (let index = start; index < end; index += 1) {
      ledger.ingestConversation(`conv-recovery-${index}`, [step], 'snapshot', nowMs);
    }
  };
  const recoveryFiles = () => fs.readdirSync(root).filter((name) => /^usage_ledger_pending.*\.json$/.test(name));

  enqueue(0, 35);
  blocker.exec('ROLLBACK');
  await ledger.flush({ budgetMs: 1000 });
  assert.equal(ledger.getStats().totalSteps, 35);
  assert.deepEqual(recoveryFiles(), []);

  enqueue(35, 54);
  await ledger.flush({ budgetMs: 1000 });
  assert.equal(ledger.getStats().totalSteps, 35);
  assert.equal(recoveryFiles().length, 1);
  ledger.stop();

  restarted = createUsageLedgerStore(root);
  assert.equal(restarted.getDeletedSteps().length, 54);
  assert.equal(recoveryFiles().length, 1);
  blocker.exec('ROLLBACK');
  await restarted.flush({ budgetMs: 1000 });
  assert.equal(restarted.getStats().totalSteps, 54);
  assert.deepEqual(recoveryFiles(), []);

  blocker.exec('BEGIN IMMEDIATE');
  restarted.ingestConversation('conv-recovery-budget', [step], 'snapshot', nowMs);
  blocker.exec('ROLLBACK');
  await restarted.flush({ budgetMs: 0 });
  assert.equal(restarted.getStats().totalSteps, 54);
  assert.equal(recoveryFiles().length, 1);
  restarted.stop();
  restarted = createUsageLedgerStore(root);
  assert.equal(restarted.getStats().totalSteps, 55);
  assert.deepEqual(recoveryFiles(), []);
});

test('a full transcript can correct a checkpoint model using evidence beyond ledger retention', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-ledger-old-model-'));
  const dataDir = path.join(root, 'ledger');
  const appDataDirs = [root];
  let ledger = createUsageLedgerStore(dataDir, { appDataDirs });
  t.after(() => {
    ledger.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const nowMs = Date.now();
  const convId = 'conv-old-model-evidence';
  const logs = path.join(root, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const event = (type, index, ageMs, input_tokens, model) => ({
    type, step_index: index, input_tokens, model, created_at: new Date(nowMs - ageMs).toISOString(),
  });
  const oldPlanner = event('PLANNER_RESPONSE', 1, 15 * 24 * 60 * 60_000, 10, 'claude-sonnet-4-6');
  const checkpoint = event('CHECKPOINT', 2, 3000, 300);
  const explicit = event('CHECKPOINT', 3, 2500, 40, 'gemini-4-neon');
  const laterPlanner = event('PLANNER_RESPONSE', 5, 1000, 100, 'gemini-4-neon');
  const write = (name, rows) => {
    fs.writeFileSync(path.join(logs, name), rows.map((row) => JSON.stringify(row)).join('\n'), 'utf8');
    ledger.syncConversationById(convId, nowMs);
  };
  write('transcript.jsonl', [checkpoint, explicit, laterPlanner]);
  assert.equal(ledger.getConversationSteps(convId)[0].model, 'gemini-4-neon');
  const expectedModels = [
    ['claude-sonnet-4-6', 'inherited'],
    ['gemini-4-neon', 'explicit'],
    ['gemini-4-neon', 'explicit'],
  ];
  const models = () => ledger.getConversationSteps(convId).map(({ model, modelSource }) => [model, modelSource]);
  const blocker = new DatabaseSync(ledger.ledgerFile);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    write('transcript_full.jsonl', [oldPlanner, checkpoint]);
    assert.deepEqual(models(), expectedModels);
  } finally {
    blocker.close();
  }
  ledger.flush();
  assert.deepEqual(models(), expectedModels);
  write('transcript.jsonl', [checkpoint, explicit, event('CHECKPOINT', 4, 2000, 30), laterPlanner]);
  assert.equal(ledger.getConversationSteps(convId).find((step) => step.stepIndex === 4).model, 'claude-sonnet-4-6');
  assert.equal(ledger.getStats().totalSteps, 4);

  const ledgerFile = ledger.ledgerFile;
  ledger.stop();
  const previousLedger = new DatabaseSync(ledgerFile);
  try {
    previousLedger.exec(`
      UPDATE ledger_meta SET value = '3' WHERE key = 'schema_version';
      UPDATE ledger_steps SET model = 'gemini-4-neon' WHERE kind = 1 AND step_index = 2;
    `);
  } finally {
    previousLedger.close();
  }
  ledger = createUsageLedgerStore(dataDir, { appDataDirs });
  ledger.syncConversationById(convId, nowMs);
  assert.equal(ledger.getConversationSteps(convId)[0].model, 'claude-sonnet-4-6');
  assert.equal(ledger.getStats().totalSteps, 4);
});

test('weekly scan combines truncated mirrors and corrects inheritance from late zero-token model evidence', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-ledger-mirrors-'));
  const ledger = createUsageLedgerStore(path.join(root, 'ledger'));
  const appDataDirs = [path.join(root, 'older'), path.join(root, 'newer')];
  const id = 'conv-ledger-mirrors';
  const nowMs = Date.now();
  const entry = (type, index, input, model) => ({
    type, step_index: index, model, input_tokens: input,
    created_at: new Date(nowMs - (10 - index) * 1000).toISOString(),
  });
  const oldPlanner = entry('PLANNER_RESPONSE', 1, 100, 'gemini-4-neon');
  const modelSwitch = entry('PLANNER_RESPONSE', 2, 0, 'claude-sonnet-4-6');
  const checkpoint = entry('CHECKPOINT', 3, 300);
  const explicit = entry('CHECKPOINT', 4, 50, 'gemini-4-neon');
  const write = (dir, filename, steps, ageMs) => {
    const logs = path.join(dir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const log = path.join(logs, filename);
    fs.writeFileSync(log, steps.map((step) => JSON.stringify(step)).join('\n'), 'utf8');
    fs.utimesSync(log, (nowMs - ageMs) / 1000, (nowMs - ageMs) / 1000);
  };
  const scan = (ledgerStore) => scanWeeklyLocalUsage({ appDataDirs, ledgerStore, nowMs, force: true });
  try {
    write(appDataDirs[1], 'transcript.jsonl', [oldPlanner, checkpoint, explicit], 1000);
    assert.equal(scan(ledger).byGroup.gemini.tokens, 450);
    write(appDataDirs[1], 'transcript.jsonl', [checkpoint, explicit], 500);
    write(appDataDirs[0], 'transcript_full.jsonl', [oldPlanner, modelSwitch, checkpoint], 2000);

    for (const result of [scan(null), scan(ledger), scan(ledger)]) {
      assert.equal(result.byGroup.gemini.tokens, 150);
      assert.equal(result.byGroup.gpt_claude.tokens, 300);
      assert.equal(result.totalTurns, 3);
    }
    fs.rmSync(path.join(appDataDirs[0], 'brain', id), { recursive: true, force: true });
    assert.equal(scan(ledger).byGroup.gpt_claude.tokens, 300);
  } finally {
    ledger.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('transcript content survives file deletion after a successful read', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-transcript-read-'));
  const log = path.join(root, 'transcript.jsonl');
  const body = JSON.stringify({ type: 'CHECKPOINT', created_at: new Date().toISOString(), input_tokens: 20 });
  const read = fs.readFileSync;
  try {
    fs.writeFileSync(log, body, 'utf8');
    t.mock.method(fs, 'readFileSync', (file, ...args) => {
      const result = read(file, ...args);
      if (file === log) fs.unlinkSync(log);
      return result;
    });
    const result = readTranscriptStepsWithMeta(log);
    assert.equal(result.ok, true);
    assert.equal(result.stable, false);
    assert.equal(result.sig, '');
    assert.equal(result.steps[0].input_tokens, 20);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
