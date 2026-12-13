import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { computeSpeedMetricsFromSteps } from '../sidecars/agy_hud/backend/speed_tracker.mjs';
import { readConversationSqliteMetrics } from '../sidecars/agy_hud/backend/sqlite_metrics.mjs';
import { estimateTurnCostUsd } from '../sidecars/agy_hud/backend/weekly_usage.mjs';
import {
  assembleHudSnapshot,
  buildBreakdownCategories,
  collectLiveSnapshot,
  matchModelToQuotaGroupKey,
} from '../sidecars/agy_hud/backend/telemetry_aggregator.mjs';

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function field(number, value) {
  if (typeof value === 'number') return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function checkpoint(usage, modelName = '') {
  return Buffer.concat([
    field(1, field(1, 100)),
    field(8, field(1, 112)),
    field(9, usage),
    ...(modelName ? [field(24, field(12, modelName))] : []),
  ]);
}

function metricsFixtureRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hud-metrics-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function sqliteFixture(t, steps, genRows = null, root = metricsFixtureRoot(t), convId = 'test-conversation') {
  fs.mkdirSync(path.join(root, 'conversations'));
  const db = new DatabaseSync(path.join(root, 'conversations', `${convId}.db`));
  try {
    db.exec('CREATE TABLE steps (idx INTEGER, step_type INTEGER, metadata BLOB)');
    const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?)');
    for (const row of steps) insertStep.run(...row);
    if (genRows) {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
      const insertGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
      for (const row of genRows) insertGen.run(...row);
    }
  } finally {
    db.close();
  }
  return readConversationSqliteMetrics(root, convId);
}

test('SQLite prices CHECKPOINTs in step order and uses the latest compact turn for live metrics', (t) => {
  const neon = 'gemini-4-neon-high';
  const hydrogen = 'gemini-4-hydrogen-medium';
  const sonnet = 'claude-sonnet-4-6';
  const usage = (modelId, input, output = 0) => Buffer.concat([
    field(1, modelId), field(2, input), field(3, output),
  ]);
  const planner = Buffer.concat([
    field(4, usage(999, 20_000, 400)),
    field(11, field(1, 1)),
    field(12, field(1, 2)),
    field(21, neon),
  ]);
  const metrics = sqliteFixture(t, [
    [0, 23, checkpoint(usage(999, 10_000))],
    [2, 14, null],
    [4, 15, field(9, field(1, 999))],
    [5, 14, null],
    [6, 15, field(24, field(1, 1035))],
    [7, 23, checkpoint(usage(999, 10_000))],
    [8, 14, null],
    [9, 23, checkpoint(usage(1035, 10_000), hydrogen)],
  ], [[0, Buffer.concat([field(1, planner), field(2, 4)])]]);

  assert.deepEqual(metrics.turns.map((turn) => [turn.rawModel, turn.totalTokens, turn.totalDurSec]), [
    [neon, 20_400, 3],
    [sonnet, 10_000, 12],
    [hydrogen, 10_000, 12],
  ]);
  assert.equal(metrics.turns[1].totalCostUsd, estimateTurnCostUsd(sonnet, 10_000).costUsd);
  assert.equal(metrics.turns[2].totalCostUsd, estimateTurnCostUsd(hydrogen, 10_000).costUsd);
  assert.equal(metrics.sessionTotalTokens, 50_400);
  const cost = estimateTurnCostUsd('', 10_000).costUsd +
    metrics.turns.reduce((sum, turn) => sum + turn.totalCostUsd, 0);
  assert.equal(metrics.sessionTotalCostUsd, Number(cost.toFixed(4)));
  assert.equal(metrics.upstreamModelId, hydrogen);
  assert.equal(metrics.latestStreamTokPerSec, null);
  assert.equal(metrics.lastStreamSec, null);
  assert.equal(metrics.lastTtftSec, null);
  assert.equal(metrics.avgTokPerSec, 200);
  assert.equal(metrics.avgTtftSec, 1);
});

test('steps-only SQLite retains valid compact usage and skips corrupt protobuf fields', (t) => {
  const validUsage = Buffer.concat([field(1, 1035), field(2, 10_000), field(3, 120)]);
  const fallbackEnumCheckpoint = Buffer.concat([checkpoint(validUsage), field(24, field(1, 999))]);
  const metrics = sqliteFixture(t, [
    [0, 14, null],
    [1, 23, fallbackEnumCheckpoint],
    [2, 23, checkpoint(Buffer.concat([validUsage, Buffer.from([0x18, 0x81])]))],
    [3, 23, checkpoint(Buffer.concat([validUsage, Buffer.from([0x18, ...Array(10).fill(0x80), 0])]))],
    [4, 23, checkpoint(Buffer.concat([validUsage, field(2, Buffer.from([1]))]))],
  ]);

  assert.equal(metrics.sampleCount, 1);
  assert.equal(metrics.upstreamModelId, 'claude-sonnet-4-6');
  assert.equal(metrics.sessionTotalTokens, 10_120);
  assert.equal(metrics.latestTokPerSec, 10);
  assert.equal(metrics.avgTokPerSec, null);
  assert.equal(metrics.avgTtftSec, null);
});

test('SQLite prices missing generation models in step order and keeps invalid indexes out of turns', (t) => {
  const model = 'claude-sonnet-4-6';
  const legacyModel = 'gemini-4-argon';
  const corruptModel = 'gemini-4-hydrogen-medium';
  const planner = (modelName, index) => Buffer.concat([
    field(1, Buffer.concat([
      field(4, field(2, 10_000)),
      ...(modelName ? [field(21, modelName)] : []),
    ])),
    ...(index === undefined ? [] : [field(2, index)]),
  ]);
  const metrics = sqliteFixture(t, [[2, 14, null], [8, 14, null]], [
    [0, planner('', 6)],
    [1, planner('', undefined)],
    [2, planner(legacyModel, undefined)],
    [3, planner(model, 4)],
    [4, planner(model, 4)],
    [5, planner(corruptModel, Buffer.from([0x04, 0x81]))],
    [6, planner('', 10)],
  ]);

  const legacyCost = estimateTurnCostUsd(legacyModel, 10_000).costUsd;
  assert.deepEqual(metrics.turns.map((turn) => [turn.rawModel, turn.totalTokens, turn.totalCostUsd]), [
    [model, 50_000, estimateTurnCostUsd(model, 40_000).costUsd + legacyCost],
    [model, 10_000, estimateTurnCostUsd(model, 10_000).costUsd],
  ]);
  assert.equal(metrics.sessionTotalTokens, 70_000);
  const sessionCost = estimateTurnCostUsd(model, 50_000).costUsd + legacyCost +
    estimateTurnCostUsd(corruptModel, 10_000).costUsd;
  assert.equal(metrics.sessionTotalCostUsd, Number(sessionCost.toFixed(4)));
});

function planner(stepIdx, model = '') {
  return Buffer.concat([
    field(1, Buffer.concat([field(4, field(2, 10_000)), ...(model ? [field(21, model)] : [])])),
    field(2, stepIdx),
  ]);
}

test('SQLite uses a steps metadata model switch for the matching and later generation steps', (t) => {
  const sonnet = 'claude-sonnet-4-6';
  const argon = 'gemini-4-argon';
  const metrics = sqliteFixture(t, [
    [0, 14, null],
    [2, 15, field(24, field(12, argon))],
  ], [[0, planner(1, sonnet)], [1, planner(3)], [2, planner(2)]]);

  const cost = estimateTurnCostUsd(sonnet, 10_000).costUsd + estimateTurnCostUsd(argon, 20_000).costUsd;
  assert.equal(metrics.turns[0].totalCostUsd, cost);
  assert.equal(metrics.sessionTotalCostUsd, cost);
  assert.equal(metrics.upstreamModelId, argon);
});

test('SQLite applies a new model only from its own step onward', (t) => {
  const argon = 'gemini-4-argon';
  const metrics = sqliteFixture(t, [[0, 14, null]], [
    [0, planner(1)], [1, planner(3, argon)], [2, planner(4)],
  ]);

  const cost = estimateTurnCostUsd('', 10_000).costUsd + estimateTurnCostUsd(argon, 20_000).costUsd;
  assert.equal(metrics.turns[0].totalCostUsd, cost);
  assert.equal(metrics.sessionTotalCostUsd, cost);
});

test('SQLite prices generation aliases and resolves placeholders with the matching step model', (t) => {
  const metrics = sqliteFixture(t, [
    [0, 14, null],
    [2, 14, null],
    [3, 15, field(24, field(1, 1035))],
  ], [[0, planner(1, 'Claude 4.6 Opus')], [1, planner(3, 'MODEL_PLACEHOLDER_M35')], [2, planner(4)]]);

  assert.deepEqual(metrics.turns.map((turn) => [turn.rawModel, turn.totalCostUsd]), [
    ['claude-opus-4-6', 0.05], ['claude-sonnet-4-6', 0.06],
  ]);
  assert.equal(metrics.sessionTotalCostUsd, 0.11);
});

test('SQLite keeps known model evidence when later rows at the same step are placeholders', (t) => {
  const opus = 'claude-opus-4-6';
  const sonnet = 'claude-sonnet-4-6';
  const metrics = sqliteFixture(t, [
    [0, 14, null], [3, 14, null], [4, 15, field(24, field(12, 'Unclassified model'))],
  ], [
    [0, planner(1, opus)], [1, planner(1, 'MODEL_PLACEHOLDER_M26')], [2, planner(2)],
    [3, planner(4, sonnet)], [4, planner(5)],
  ]);

  assert.deepEqual(metrics.turns.map((turn) => [turn.rawModel, turn.totalCostUsd]), [
    [opus, 0.15], [sonnet, 0.06],
  ]);
});

test('JSONL includes zero-output compaction time, per-model costs and consistent session totals', () => {
  const neon = 'gemini-4-neon-high';
  const sonnet = 'claude-sonnet-4-6';
  const compact = {
    type: 'CHECKPOINT', model: sonnet, input_tokens: 10_000, cache_read_tokens: 90_000, duration_sec: 12,
  };
  const user = { type: 'USER_INPUT' };
  const reply = {
    type: 'PLANNER_RESPONSE', model: neon, input_tokens: 1_000, cache_read_tokens: 9_000,
    output_tokens: 400, duration_sec: 4, stream_sec: 2, ttft_sec: 2,
  };
  const metrics = computeSpeedMetricsFromSteps([user, compact, reply, user, { ...compact, output_tokens: 120 }]);
  const combined = metrics.turns[0];
  assert.equal(combined.totalDurSec, 16);
  assert.equal(combined.totalTokens, 110_400);
  assert.equal(combined.cacheHitPct, 90);
  assert.equal(combined.tps, 200);
  const cost = estimateTurnCostUsd(sonnet, 10_000, 90_000).costUsd +
    estimateTurnCostUsd(neon, 1_000, 9_000, 400).costUsd;
  assert.equal(combined.totalCostUsd, Number(cost.toFixed(4)));
  assert.equal(metrics.upstreamModelId, sonnet);
  assert.equal(metrics.lastOutputTokens, 120);
  assert.equal(metrics.lastTurnTokens, 100_120);
  assert.equal(metrics.latestStreamTokPerSec, null);
  assert.equal(metrics.lastTtftSec, null);
  assert.equal(metrics.avgTokPerSec, 200);
  const snapshot = assembleHudSnapshot({ speedMetrics: metrics });
  assert.equal(snapshot.spend.sessionTotalTokens, 210_520);
  assert.equal(snapshot.cache.cumulativeTotalTokens, snapshot.spend.sessionTotalTokens);

  const pure = computeSpeedMetricsFromSteps([user, { ...compact, output_tokens: 120 }]);
  assert.equal(pure.latestTokPerSec, 10);
  assert.equal(pure.avgTokPerSec, null);
  assert.equal(pure.avgTtftSec, null);
});

test('computeSpeedMetricsFromSteps computes per-turn and average tok/s accurately', () => {
  const steps = [
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      output_tokens: 400,
      created_at: '2026-11-22T10:00:00.000Z',
    },
    {
      type: 'GENERIC',
      created_at: '2026-11-22T10:00:02.000Z', // 2s -> 200 tok/s
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      output_tokens: 600,
      created_at: '2026-11-22T10:00:10.000Z',
      completed_at: '2026-11-22T10:00:12.000Z', // 2s -> 300 tok/s
    },
  ];

  const metrics = computeSpeedMetricsFromSteps(steps);
  assert.equal(metrics.latestTokPerSec, 300);
  assert.equal(metrics.avgTokPerSec, 250);
  assert.equal(metrics.lastOutputTokens, 600);
  assert.equal(metrics.upstreamModelId, 'gemini-4-neon-high');
  assert.equal(metrics.sampleCount, 2);
});

test('computeSpeedMetricsFromSteps groups multi-call USER_INPUT turns for composite TPS and cache means', () => {
  const steps = [
    { type: 'USER_INPUT', created_at: '2026-11-23T10:00:00.000Z' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 9000, // 90%
      output_tokens: 400,
      duration_sec: 2.0,
    },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 500,
      cache_read_tokens: 9500, // turn1 prompt=20000, cacheRead=18500 -> 92.5%; out=1200/6s -> 200 tok/s
      output_tokens: 800,
      duration_sec: 4.0,
    },
    { type: 'USER_INPUT', created_at: '2026-11-23T10:05:00.000Z' },
    {
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 2000,
      cache_read_tokens: 8000, // turn2 cache=80.0%, out=500/5s -> 100 tok/s
      output_tokens: 500,
      duration_sec: 5.0,
    },
  ];

  const metrics = computeSpeedMetricsFromSteps(steps);
  assert.equal(metrics.latestTokPerSec, 100);
  assert.equal(metrics.avgTokPerSec, 150); // (200 + 100) / 2
  assert.equal(metrics.lastTurnCacheHitPct, 80);
  assert.equal(metrics.avgCacheHitPct, 86.3); // (92.5 + 80.0) / 2 = 86.25 -> 86.3
});

test('JSONL uses one sequence for model inheritance, user boundaries, and duration fallback', () => {
  const model = 'claude-sonnet-4-6';
  const reply = {
    type: 'PLANNER_RESPONSE', step_index: 11, model, input_tokens: 3000, output_tokens: 400,
    created_at: '2026-11-22T10:00:00.000Z',
  };
  const next = { type: 'GENERIC', step_index: 12, created_at: '2026-11-22T10:00:02.000Z' };
  const compact = { type: 'CHECKPOINT', step_index: 21, input_tokens: 10_000, duration_sec: 5 };
  const indexed = computeSpeedMetricsFromSteps([
    compact, { type: 'USER_INPUT', step_index: 20 }, next, reply, { type: 'USER_INPUT', step_index: 10 },
  ]);
  const mixed = computeSpeedMetricsFromSteps([
    { type: 'USER_INPUT', step_index: 10 }, reply, next, { type: 'USER_INPUT' }, compact,
  ]);

  for (const metrics of [indexed, mixed]) {
    assert.deepEqual(metrics.turns.map((turn) => [turn.rawModel, turn.totalTokens, turn.isCompactOnly]), [
      [model, 3_400, false], [model, 10_000, true],
    ]);
    assert.equal(metrics.avgTokPerSec, 200);
    assert.equal(metrics.turns[1].totalCostUsd, estimateTurnCostUsd(model, 10_000).costUsd);
  }
});

test('live telemetry merges transcript mirrors and supplements steps-only SQLite without duplicate usage', async (t) => {
  const root = metricsFixtureRoot(t);
  const convId = 'abcdef12';
  const logs = path.join(root, 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  const envKey = 'ANTIGRAVITY_EXECUTABLE_DATA_DIR';
  const previous = process.env[envKey];
  process.env[envKey] = path.join(root, 'sidecar_data', 'agy_hud');
  t.after(() => {
    if (previous === undefined) delete process.env[envKey];
    else process.env[envKey] = previous;
  });
  const user = (step_index) => ({ type: 'USER_INPUT', step_index });
  const reply = {
    type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-4-neon-high', input_tokens: 1000,
    output_tokens: 400, duration_sec: 2,
  };
  const compact = {
    type: 'CHECKPOINT', created_at: '1970-01-01T00:01:40.000Z', model: 'claude-sonnet-4-6', input_tokens: 10_000,
    output_tokens: 120, duration_sec: 12,
  };
  const write = (name, steps) => fs.writeFileSync(path.join(logs, name), steps.map((step) => JSON.stringify(step)).join('\n'), 'utf8');
  const full = [user(0), reply, user(2), { type: 'GENERIC', step_index: 4 }];
  write('transcript_full.jsonl', full);
  write('transcript.jsonl', [user(2), compact]);

  const collect = () => collectLiveSnapshot({ conversationId: convId, allowFallbackRecent: false });
  const fallback = await collect();
  assert.equal(fallback.context.compactionCount, 1);
  assert.equal(fallback.spend.sessionTotalTokens, 11_520);
  assert.equal(fallback.speed.avgTokPerSec, 200);

  write('transcript_full.jsonl', [...full, { ...compact, step_index: 3 }]);
  const mirrored = await collect();
  assert.equal(mirrored.context.compactionCount, 1);
  assert.equal(mirrored.spend.sessionTotalTokens, 11_520);
  write('transcript_full.jsonl', full);

  const compactUsage = Buffer.concat([field(1, 1035), field(2, 10_000), field(3, 120)]);
  const sqliteOnlyUsage = Buffer.concat([field(1, 1035), field(2, 1000), field(3, 60)]);
  const sqliteOnlyCheckpoint = Buffer.concat([
    field(1, field(1, 200)), field(8, field(1, 212)), field(9, sqliteOnlyUsage),
  ]);
  sqliteFixture(t, [
    [0, 14, null], [2, 14, null], [3, 23, checkpoint(compactUsage)],
    [4, 14, null], [5, 23, sqliteOnlyCheckpoint],
  ], null, root, convId);
  const hybrid = await collect();
  assert.deepEqual(hybrid.turns.map((turn) => [turn.totalTokens, turn.isCompactOnly]), [
    [1400, false], [10_120, true], [1060, true],
  ]);
  assert.equal(hybrid.spend.sessionTotalTokens, 12_580);
  assert.equal(hybrid.speed.avgTokPerSec, 200);
  assert.equal(hybrid.speed.latestTokPerSec, 5);
  assert.equal(hybrid.spend.sessionTotalCostUsd, Number((
    estimateTurnCostUsd(reply.model, 1000, 0, 400).costUsd +
    estimateTurnCostUsd(compact.model, 11_000, 0, 180).costUsd
  ).toFixed(4)));
});

test('matchModelToQuotaGroupKey maps Gemini, Claude/GPT, and Argon correctly', () => {
  assert.equal(matchModelToQuotaGroupKey('gemini-4-argon-high'), 'argon');
  assert.equal(matchModelToQuotaGroupKey('claude-sonnet-4-5'), 'gpt_claude');
  assert.equal(matchModelToQuotaGroupKey('gpt-5.2'), 'gpt_claude');
  assert.equal(matchModelToQuotaGroupKey('gemini-4-neon-high'), 'gemini');
});

test('weekly exhaustion supplies only a 5h display value, never a reset time or estimated bucket', () => {
  const quotaFor = (remainingFraction) => assembleHudSnapshot({
    quotaSummary: {
      available: true,
      groups: [{
        key: 'gemini',
        buckets: [
          { window: '5h', disabled: true, remainingPct: 37 },
          { window: 'weekly', remainingPct: 0, remainingFraction, remainingMs: 72_000_000 },
        ],
      }],
    },
  }).quota;

  const depleted = quotaFor(0);
  assert.equal(depleted.primaryBucketLabel, '5h');
  assert.equal(depleted.activeFiveHourPct, 0);
  assert.equal(depleted.activeFiveHourRemainingMs, null);
  assert.equal(depleted.activeWeeklyRemainingMs, 72_000_000);
  assert.equal(depleted.groups[0].fiveHour, null);
  assert.equal(depleted.groups[0].buckets.length, 1);
  assert.equal(quotaFor(0.001).activeFiveHourPct, null);
});

test('assembleHudSnapshot merges breakdown, cache ratios, manual cap override, and active quota group', () => {
  const breakdown = buildBreakdownCategories(
    {
      systemPrompt: 8000,
      systemTools: 2000,
      rulesFiles: 3000,
      skills: 2000,
      messages: 15000,
      agentReplies: 20000,
      toolCallOutputs: 40000,
      agentThinking: 10000,
    },
    100000,
  );
  assert.equal(breakdown.length, 5);
  assert.equal(breakdown.find((c) => c.key === 'tools').pct, 40);

  const snap = assembleHudSnapshot({
    contextSnap: {
      found: true,
      conversationId: 'conv-123',
      model: { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon' },
      contextLimit: 512000,
      usedTokens: 128000,
      cache: {
        cacheHitRatio: 88.5,
        sessionCacheHitRatio: 79.2,
        cachedTokens: 100000,
        lastPromptTokens: 113000,
        cumulativeInputTokens: 300000,
        cumulativeOutputTokens: 20000,
      },
      categories: { systemPrompt: 12800, messages: 50000, toolCallOutputs: 65200 },
    },
    speedMetrics: {
      latestTokPerSec: 180.5,
      avgTokPerSec: 150.2,
      lastOutputTokens: 900,
      upstreamModelId: 'gemini-4-argon-high',
    },
    quotaSummary: {
      ok: true,
      available: true,
      groups: [
        { key: 'gemini', label: 'Gemini', fiveHour: { remainingPct: 90, remainingMs: 3600000 } },
        { key: 'argon', label: 'Argon', fiveHour: { remainingPct: 64, remainingMs: 1800000 } },
      ],
    },
    config: { windowCapMode: 256000 },
  });

  assert.equal(snap.context.contextLimit, 256000);
  assert.equal(snap.context.limitSource, 'manual');
  assert.equal(snap.context.usedPercent, 50);
  assert.equal(snap.cache.lastHitPct, 88.5);
  assert.equal(snap.cache.sessionHitPct, 79.2);
  assert.equal(snap.cache.cumulativeTotalTokens, 320000);
  assert.equal(snap.quota.activeGroupKey, 'argon');
  assert.equal(snap.quota.activeFiveHourPct, 64);
  assert.equal(snap.quota.groups[1].buckets.length, 1);
  assert.equal(snap.quota.groups[1].buckets[0].label, '5h');
  // Single combined context bar exposes window-relative width percentage
  assert.equal(snap.context.breakdown.find((c) => c.key === 'system').windowPct, 5);
  // Weekly estimate must remain null unless explicitly supplied (on-demand sidecar calculation)
  assert.equal(snap.weeklyEstimate, null);
});
