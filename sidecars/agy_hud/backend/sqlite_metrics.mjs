/**
 * Read-only SQLite conversation telemetry reader (nanosecond stream TPS & per-turn summaries).
 *
 * Protobuf field decoding and stream-TPS logic adapted from:
 *   nkjDSLcvanv/antigravity-codex-theme (core/daemon/protobuf.mjs & sqlite-metrics.mjs, MIT License)
 *
 * Uses Node.js 22+ built-in `node:sqlite` with zero external dependencies.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractEntryModelSlug, isConcreteModelSlug, normalizeModelSlug } from './analyzer.mjs';
import { estimateTurnCostUsd, getRateTableVersion, hasExactModelRate } from './weekly_usage.mjs';

export const MIN_STREAM_DUR_SEC = 0.12;
export const MAX_SANITY_STREAM_TPS = 3000;

function readVarint(buf, cursor, maxBytes) {
  let value = 0;
  const lastByteMax = maxBytes === 5 ? 15 : 1;
  for (let i = 0; i < maxBytes && cursor.offset < buf.length; i++) {
    const byte = buf[cursor.offset++];
    if (i === maxBytes - 1 && byte > lastByteMax) return null;
    value += (byte & 0x7f) * 2 ** (7 * i);
    if (byte < 0x80) return value;
  }
  return null;
}

function decodeProto(buf, expectedWires = null, recoverStepIndex = false) {
  if (!(buf instanceof Uint8Array)) return null;
  const cursor = { offset: 0 };
  const out = new Map();
  while (cursor.offset < buf.length) {
    const tag = readVarint(buf, cursor, 5);
    if (tag === null) return null;
    const fn = tag >>> 3;
    const wt = tag & 7;
    if (fn <= 0) return null;
    const stepIndexField = recoverStepIndex && fn === 2;
    const expected = expectedWires?.get(fn);
    if (expected != null && wt !== expected) return null;
    if (wt === 0) {
      const val = readVarint(buf, cursor, 10);
      if (stepIndexField && val === null) return out.set(fn, null);
      if (val === null || (expected === 0 && !Number.isSafeInteger(val))) return null;
      out.set(fn, val);
      continue;
    }
    const len = wt === 2 ? readVarint(buf, cursor, 5) : wt === 1 ? 8 : wt === 5 ? 4 : null;
    if (stepIndexField && (len === null || len > buf.length - cursor.offset)) return out.set(fn, null);
    if (len === null || len > buf.length - cursor.offset) return null;
    const end = cursor.offset + len;
    out.set(fn, stepIndexField && wt !== 2 ? null : buf.subarray(cursor.offset, end));
    cursor.offset = end;
  }
  return out;
}

export function parseProto(buf) {
  return decodeProto(buf) ?? new Map();
}

export function extractMaxStepIdx(raw) {
  // -1 is a legacy missing index. null means a present index could not be decoded.
  if (raw === undefined) return -1;
  if (Number.isSafeInteger(raw)) return raw >= 0 && raw <= 0xffffffff ? raw : null;
  if (!(raw instanceof Uint8Array)) return null;
  const cursor = { offset: 0 };
  let maxVal = -1;
  while (cursor.offset < raw.length) {
    const val = readVarint(raw, cursor, 5);
    if (val === null) return null;
    if (val > maxVal) maxVal = val;
  }
  return maxVal;
}

const USAGE_WIRES = new Map([1, 2, 3, 4, 5, 9, 10].map((field) => [field, 0]));
const CHECKPOINT_WIRES = new Map([[1, 2], [8, 2], [9, 2], [24, 2]]);
const GEN_METADATA_WIRES = new Map([[1, 2], [3, 2]]);
const CHAT_WIRES = new Map([[4, 2], [9, 2], [11, 2], [12, 2]]);
const TIME_WIRES = new Map([[1, 0], [2, 0]]);

function parseUsage(fields, fieldNum) {
  if (!fields.has(fieldNum)) return new Map();
  return decodeProto(fields.get(fieldNum), USAGE_WIRES);
}

function protoNumber(fields, field) {
  const val = fields.get(field);
  return Number.isSafeInteger(val) ? val : 0;
}

function protoText(fields, field) {
  const val = fields.get(field);
  return val instanceof Uint8Array ? Buffer.from(val).toString('utf8').trim() : '';
}

function protoTime(fields, field) {
  const time = decodeProto(fields.get(field), TIME_WIRES);
  return time ? protoNumber(time, 1) + protoNumber(time, 2) / 1e9 : 0;
}

export function parseGenMetadataRow(row) {
  const top = decodeProto(row.data, GEN_METADATA_WIRES, true) ?? new Map();
  const chat = decodeProto(top.get(1), CHAT_WIRES) ?? new Map();
  const usage = parseUsage(chat, 4) ?? new Map();
  const chatStart = parseProto(chat.get(9));
  const ctxMeta = parseProto(chatStart.get(10));
  const planner = parseProto(top.get(3));

  const inTok = usage.get(2) || 0;
  const outTok = usage.get(3) || 0;
  const cacheWrite = usage.get(4) || 0;
  const cacheRead = usage.get(5) || 0;
  const maxCtx = protoNumber(ctxMeta, 4);
  const maxStepIdx = extractMaxStepIdx(top.get(2));
  const thinkTok = usage.get(9) || 0;
  const respTok = usage.get(10) || 0;
  const ttft = protoTime(chat, 11);
  const stream = protoTime(chat, 12);
  const modelNames = [protoText(chat, 21), protoText(chat, 19), protoText(planner, 28)];
  const modelName = modelNames.map(normalizeModelSlug).find(hasExactModelRate) ||
    extractEntryModelSlug(row.data, false) || modelNames.find(Boolean) || '';

  return {
    idx: row.idx,
    inTok,
    outTok,
    cacheWrite,
    cacheRead,
    ctx: inTok + cacheWrite + cacheRead,
    maxCtx,
    maxStepIdx,
    modelName,
    thinkTok,
    respTok,
    ttft,
    stream,
    totDur: ttft + stream,
  };
}

export function parseCheckpointStepRow(row, modelByEnum = null, fallbackModelName = '') {
  if (!row || !row.metadata) return null;
  const meta = decodeProto(row.metadata, CHECKPOINT_WIRES);
  if (!meta) return null;
  const usage = parseUsage(meta, 9);
  if (!usage) return null;

  const modelEnum = usage.get(1) || 0;
  const inTok = usage.get(2) || 0;
  const outTok = usage.get(3) || 0;
  const cacheWrite = usage.get(4) || 0;
  const cacheRead = usage.get(5) || 0;
  const thinkTok = usage.get(9) || 0;
  const respTok = usage.get(10) || 0;
  const ctx = inTok + cacheWrite + cacheRead;
  const startSec = protoTime(meta, 1);
  const endSec = protoTime(meta, 8);
  const totDur = startSec > 0 && endSec > startSec ? endSec - startSec : 0;
  if (ctx <= 0 && outTok <= 0 && totDur <= 0) return null;

  const explicitModel = extractEntryModelSlug(row.metadata, true) || modelByEnum?.get(modelEnum) || '';

  return {
    idx: -1,
    isCheckpoint: true,
    modelEnum,
    inTok,
    outTok,
    cacheWrite,
    cacheRead,
    ctx,
    maxCtx: 0,
    maxStepIdx: extractMaxStepIdx(row.idx ?? undefined),
    modelName: explicitModel || fallbackModelName,
    explicitModel,
    startSec,
    thinkTok,
    respTok,
    ttft: 0,
    stream: 0,
    totDur,
  };
}

/**
 * Compute primary display TPS matching antigravity-codex-theme's streamTps logic:
 *   streamTps = outTok / stream (when stream >= 0.12s)
 *   if 0 < streamTps <= 3000 -> use streamTps, else fallback to e2eTps = outTok / totDur
 */
export function computePrimaryTps(outTok, streamSec, totDurSec) {
  const out = Number(outTok || 0);
  const stream = Number(streamSec || 0);
  const tot = Number(totDurSec || 0);
  if (!(out > 0)) return { displayTps: null, streamTps: null, e2eTps: null };

  const streamTps = stream >= MIN_STREAM_DUR_SEC ? out / stream : 0;
  const e2eTps = tot > 0 ? out / tot : 0;
  const rawDisplay =
    streamTps > 0 && streamTps <= MAX_SANITY_STREAM_TPS ? streamTps : e2eTps;

  return {
    displayTps: rawDisplay > 0 ? Math.round(rawDisplay * 10) / 10 : null,
    streamTps: streamTps > 0 ? Math.round(streamTps * 10) / 10 : null,
    e2eTps: e2eTps > 0 ? Math.round(e2eTps * 10) / 10 : null,
  };
}

/**
 * Split a raw model name/slug into Title Case base name + normalized effort label.
 * e.g. "Gemini 4 Neon (High)" -> { modelLabel: "Gemini 4 Neon", effort: "High" }
 *      "gemini-4-hydrogen-xhigh" -> { modelLabel: "Gemini 4 Hydrogen", effort: "XHigh" }
 *      "claude-sonnet-4-6-high" -> { modelLabel: "Claude Sonnet 4.6", effort: "High" }
 */
export function splitModelAndEffort(rawModel = '') {
  const raw = String(rawModel || '').trim();
  if (!raw) return { modelLabel: '', effort: '' };

  let effort = '';
  let base = raw;

  const parenMatch = base.match(/\s*\((extra[- ]?low|low|medium|high|xhigh|tiered)\)\s*$/i);
  if (parenMatch) {
    effort = parenMatch[1];
    base = base.slice(0, parenMatch.index).trim();
  } else {
    const slugEffortMatch = base.match(/-(?:tiered-)?(extra-low|low|medium|high|xhigh|tiered)$/i);
    if (slugEffortMatch) {
      effort = slugEffortMatch[1];
      base = base.slice(0, slugEffortMatch.index).trim();
    }
  }

  let effortLabel = '';
  if (effort) {
    const lowEff = effort.toLowerCase().replace(/\s+/g, '-');
    if (lowEff === 'xhigh') effortLabel = 'XHigh';
    else if (lowEff === 'extra-low') effortLabel = 'Extra Low';
    else if (lowEff === 'high') effortLabel = 'High';
    else if (lowEff === 'medium') effortLabel = 'Medium';
    else if (lowEff === 'low') effortLabel = 'Low';
    else if (lowEff === 'tiered') effortLabel = 'Tiered';
    else effortLabel = effort.charAt(0).toUpperCase() + effort.slice(1);
  }

  // Format clean Title Case modelLabel
  let modelLabel = base;
  if (!base.includes(' ') || /^[a-z0-9]+-[a-z0-9-]+$/i.test(base)) {
    const slug = base.toLowerCase().replace(/-tiered$/i, '');
    if (slug === 'gemini-pro-orchestrator') modelLabel = 'Orchestrator Carbon';
    else if (slug === 'gemini-pro-orchestrator-argon') modelLabel = 'Orchestrator Argon';
    else if (slug === 'gemini-flash-worker-agy') modelLabel = 'Gemini Flash Worker';
    else {
      const claudeMatch = slug.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?/);
      if (claudeMatch) {
        const tier = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1);
        const ver = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
        modelLabel = `Claude ${tier} ${ver}`;
      } else if (slug.startsWith('gpt-oss-')) {
        modelLabel = slug.replace(/^gpt-oss-/, 'GPT-OSS ').toUpperCase();
      } else if (slug.startsWith('gpt-')) {
        modelLabel =
          'GPT-' +
          slug
            .slice(4)
            .split('-')
            .map((p) => (/^\d/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)))
            .join(' ');
      } else {
        modelLabel = slug
          .split('-')
          .filter(Boolean)
          .map((part) => (/^\d/.test(part) ? part : part.charAt(0).toUpperCase() + part.slice(1)))
          .join(' ');
      }
    }
  } else {
    // Already spaced text like "Gemini 4 Neon" — ensure Title Case on lowercase words
    modelLabel = base
      .split(/\s+/)
      .filter(Boolean)
      .map((word) => (/^[a-z]/.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word))
      .join(' ');
  }

  return { modelLabel, effort: effortLabel };
}

function findOwnerTurnIndex(userStepIdxs, stepIdx) {
  if (stepIdx === null) return -1;
  if (!userStepIdxs.length || stepIdx < 0) return 0;
  let lo = 0;
  let hi = userStepIdxs.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (userStepIdxs[mid] <= stepIdx) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

function resolveSqliteItems(plannerItems, stepRows) {
  const indexed = plannerItems.filter((item) => item.maxStepIdx != null && item.maxStepIdx >= 0)
    .sort((a, b) => a.maxStepIdx - b.maxStepIdx);
  let next = 0;
  const ordered = plannerItems.map((item) =>
    item.maxStepIdx == null || item.maxStepIdx < 0 ? item : indexed[next++],
  );
  const modelsByStep = new Map();
  function rememberStepModel(stepIdx, modelName) {
    if (hasExactModelRate(modelName) ||
      (isConcreteModelSlug(modelName) && !hasExactModelRate(modelsByStep.get(stepIdx)))) {
      modelsByStep.set(stepIdx, modelName);
    }
  }
  for (const item of indexed) rememberStepModel(item.maxStepIdx, item.modelName);
  const checkpoints = [];
  for (const row of stepRows) {
    const checkpoint = row.step_type === 23 ? parseCheckpointStepRow(row) : null;
    if (checkpoint) checkpoints.push(checkpoint);
    const modelName = checkpoint?.explicitModel ?? extractEntryModelSlug(row.metadata, true);
    // Prefer steps metadata at the same index when the model evidence is equally strong.
    if (Number.isSafeInteger(row.idx) && row.idx >= 0) rememberStepModel(row.idx, modelName);
  }
  const modelEvidence = [...modelsByStep].sort(([a], [b]) => a - b);

  function inheritModels(items) {
    let evidenceIdx = 0;
    let previousModel = '';
    return items.map((item) => {
      let modelName = item.modelName;
      if (item.maxStepIdx != null && item.maxStepIdx >= 0) {
        while (modelEvidence[evidenceIdx]?.[0] <= item.maxStepIdx) {
          previousModel = modelEvidence[evidenceIdx++][1];
        }
        // Reapply this step's evidence when an unindexed row appeared between its entries.
        const stepModel = modelsByStep.get(item.maxStepIdx);
        if (stepModel) {
          previousModel = stepModel;
          if (!item.isCheckpoint && !hasExactModelRate(modelName)) modelName = stepModel;
        }
      } else if (item.maxStepIdx === -1 && (hasExactModelRate(modelName) || isConcreteModelSlug(modelName))) {
        previousModel = modelName;
      }
      modelName ||= previousModel;
      return modelName === item.modelName ? item : { ...item, modelName };
    });
  }

  return {
    billablePlanners: inheritModels(ordered).filter((item) => item.ctx > 0 || item.outTok > 0),
    checkpointItems: inheritModels(checkpoints),
  };
}

/**
 * Group parsed gen_metadata & CHECKPOINT rows into per-user-turn total summaries.
 *
 * Strategy B for compaction (`CHECKPOINT`):
 *   - Compact-only turn (`/compact` without follow-up message): shows the compaction's
 *     own model, cache hit %, total duration, end-to-end speed, tokens, and cost.
 *   - Combined turn (`/compact <prompt>` or mid-turn auto-compaction): combines total
 *     duration, tokens, cost, and cache hit % across compaction + reply, while keeping
 *     the reply's pure stream speed so 400k-context compaction TTFT doesn't skew tok/s.
 */
export function buildPerTurnSummaries(validItems = [], userStepIdxs = []) {
  if (!Array.isArray(validItems) || validItems.length === 0) return [];

  const buckets = new Map();

  for (const item of validItems) {
    const turnIdx = findOwnerTurnIndex(userStepIdxs, item.maxStepIdx);
    if (turnIdx < 0) continue;

    let acc = buckets.get(turnIdx);
    if (!acc) {
      const startStepIdx = userStepIdxs[turnIdx] ?? 0;
      const nextUserStepIdx =
        turnIdx + 1 < userStepIdxs.length ? userStepIdxs[turnIdx + 1] - 1 : -1;
      acc = {
        turnIndex: turnIdx,
        startStepIdx,
        endStepIdx: nextUserStepIdx,
        minGenIdx: item.isCheckpoint ? Number.POSITIVE_INFINITY : item.idx,
        maxGenIdx: item.isCheckpoint ? -1 : item.idx,
        maxSeenStepIdx: item.maxStepIdx,
        stepCount: 0,
        hasPlanner: false,
        hasCheckpoint: false,
        rawModel: '',
        inTok: 0,
        cacheWrite: 0,
        cacheRead: 0,
        outTok: 0,
        thinkTok: 0,
        respTok: 0,
        plannerOutTok: 0,
        plannerStreamOutTok: 0,
        plannerStreamSec: 0,
        plannerTotDurSec: 0,
        ttftSec: 0,
        ttftCount: 0,
        streamSec: 0,
        totalDurSec: 0,
        totalCostUsd: 0,
        cacheSavedUsd: 0,
      };
      buckets.set(turnIdx, acc);
    }

    acc.stepCount += 1;
    if (item.isCheckpoint) {
      acc.hasCheckpoint = true;
    } else {
      acc.hasPlanner = true;
      if (item.idx < acc.minGenIdx) acc.minGenIdx = item.idx;
      if (item.idx > acc.maxGenIdx) acc.maxGenIdx = item.idx;
      const speedOutTok = item.speedOutTok ?? item.outTok;
      acc.plannerOutTok += speedOutTok;
      if (item.stream > 0) {
        acc.plannerStreamOutTok += item.streamOutTok ?? speedOutTok;
        acc.plannerStreamSec += item.stream;
      }
      acc.plannerTotDurSec += item.speedDurationSec ?? item.totDur;
    }
    if (item.maxStepIdx > acc.maxSeenStepIdx) acc.maxSeenStepIdx = item.maxStepIdx;
    if (item.modelName && (!item.isCheckpoint || !acc.hasPlanner || !acc.rawModel)) {
      acc.rawModel = item.modelName;
    }

    acc.inTok += item.inTok;
    acc.cacheWrite += item.cacheWrite;
    acc.cacheRead += item.cacheRead;
    acc.outTok += item.outTok;
    acc.thinkTok += item.thinkTok;
    acc.respTok += item.respTok;
    if (item.ttft > 0) {
      acc.ttftSec += item.ttft;
      acc.ttftCount += 1;
    }
    acc.streamSec += item.stream;
    acc.totalDurSec += item.totDur;

    const cost = estimateItemCost(item);
    acc.totalCostUsd += cost.costUsd;
    acc.cacheSavedUsd += cost.cacheSavedUsd;
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.turnIndex - b.turnIndex)
    .map((acc) => {
      const isCompactOnly = acc.hasCheckpoint && !acc.hasPlanner;
      const promptTokens = acc.inTok + acc.cacheWrite + acc.cacheRead;
      const totalTokens = promptTokens + acc.outTok;
      const cacheHitPct =
        promptTokens > 0 ? Math.round((acc.cacheRead / promptTokens) * 1000) / 10 : null;
      const { e2eTps } = isCompactOnly
        ? computePrimaryTps(acc.outTok, 0, acc.totalDurSec)
        : computePrimaryTps(acc.plannerOutTok, 0, acc.plannerTotDurSec);
      const streamRate = acc.plannerStreamSec >= MIN_STREAM_DUR_SEC
        ? acc.plannerStreamOutTok / acc.plannerStreamSec
        : 0;
      const streamTps = streamRate > 0 ? Math.round(streamRate * 10) / 10 : null;
      const displayTps = streamRate > 0 && streamRate <= MAX_SANITY_STREAM_TPS ? streamTps : e2eTps;
      const { modelLabel, effort } = splitModelAndEffort(acc.rawModel);
      const avgTtftSec =
        acc.ttftCount > 0 ? Math.round((acc.ttftSec / acc.ttftCount) * 100) / 100 : null;
      return {
        turnIndex: acc.turnIndex,
        startStepIdx: acc.startStepIdx,
        endStepIdx: acc.endStepIdx,
        minGenIdx: Number.isFinite(acc.minGenIdx) ? acc.minGenIdx : -1,
        maxGenIdx: acc.maxGenIdx,
        stepCount: acc.stepCount,
        hasCheckpoint: acc.hasCheckpoint,
        isCompactOnly,
        rawModel: acc.rawModel,
        modelLabel,
        effort,
        promptTokens,
        cacheReadTokens: acc.cacheRead,
        outputTokens: acc.outTok,
        totalTokens,
        cacheHitPct,
        totalDurSec: Math.round(acc.totalDurSec * 10) / 10,
        streamDurSec: Math.round(acc.streamSec * 10) / 10,
        ttftSec: Math.round(acc.ttftSec * 10) / 10,
        avgTtftSec,
        tps: displayTps != null ? Math.round(displayTps) : null,
        tpsExact: displayTps,
        streamTps,
        e2eTps,
        totalCostUsd: Math.round(acc.totalCostUsd * 10000) / 10000,
      };
    });
}

function estimateItemCost(item) {
  return estimateTurnCostUsd(item.modelName, item.inTok + item.cacheWrite, item.cacheRead, item.outTok);
}

function averageRounded(items, selector, decimals = 1, requirePositive = false) {
  let sum = 0;
  let count = 0;
  for (const item of items) {
    const raw = selector(item);
    if (raw == null) continue;
    const val = Number(raw);
    if (!Number.isFinite(val)) continue;
    if (requirePositive && !(val > 0)) continue;
    sum += val;
    count += 1;
  }
  if (count === 0) return null;
  const factor = 10 ** decimals;
  return Math.round((sum / count) * factor) / factor;
}

/**
 * Derive live current-turn composite speed & cache hit rate (updated as each LLM
 * call in the turn finishes) and across-turn session arithmetic means over all turns.
 */
export function summarizeTurnsMetrics(turns = []) {
  if (!Array.isArray(turns) || turns.length === 0) {
    return {
      latestTokPerSec: null,
      latestStreamTokPerSec: null,
      latestE2eTokPerSec: null,
      avgTokPerSec: null,
      lastDurationSec: null,
      lastStreamSec: null,
      lastTtftSec: null,
      avgTtftSec: null,
      lastTurnCacheHitPct: null,
      avgCacheHitPct: null,
    };
  }

  const lastTurn = turns[turns.length - 1];
  // Exclude compact-only turns from session average speed & TTFT so end-to-end compaction
  // latency does not pull down the conversation's average generation tok/s.
  const speedTurns = turns.filter((t) => !t?.isCompactOnly);
  const avgTokPerSec = averageRounded(speedTurns, (t) => t?.tpsExact, 1, true);
  const avgTtftSec = averageRounded(speedTurns, (t) => t?.avgTtftSec, 2, true);
  const avgCacheHitPct = averageRounded(turns, (t) => t?.cacheHitPct, 1, false);

  return {
    latestTokPerSec: lastTurn?.tpsExact ?? null,
    latestStreamTokPerSec: lastTurn?.isCompactOnly ? null : lastTurn?.streamTps ?? null,
    latestE2eTokPerSec: lastTurn?.e2eTps ?? null,
    avgTokPerSec,
    lastDurationSec: lastTurn?.totalDurSec > 0 ? lastTurn.totalDurSec : null,
    lastStreamSec: !lastTurn?.isCompactOnly && lastTurn?.streamDurSec > 0 ? lastTurn.streamDurSec : null,
    lastTtftSec: lastTurn?.isCompactOnly ? null : lastTurn?.avgTtftSec ?? null,
    avgTtftSec,
    lastTurnCacheHitPct:
      lastTurn?.cacheHitPct != null && Number.isFinite(Number(lastTurn.cacheHitPct))
        ? Number(lastTurn.cacheHitPct)
        : null,
    avgCacheHitPct,
  };
}

// Backward-compatible alias
export const summarizeTurnsSpeed = summarizeTurnsMetrics;

export function summarizeSessionMetrics(items, userStepIdxs) {
  const turns = buildPerTurnSummaries(items, userStepIdxs);
  const lastTurn = turns.at(-1);
  let sessionTotalTokens = 0;
  let sessionTotalCostUsd = 0;
  // Unassigned usage (for example a CHECKPOINT before the first USER_INPUT)
  // still contributes to the session and uses its own model attribution.
  for (const item of items) {
    sessionTotalTokens += item.inTok + item.cacheWrite + item.cacheRead + item.outTok;
    sessionTotalCostUsd += estimateItemCost(item).costUsd;
  }
  return {
    ...summarizeTurnsMetrics(turns),
    turns,
    lastOutputTokens: lastTurn?.outputTokens ?? 0,
    lastTurnTokens: lastTurn?.totalTokens ?? 0,
    lastTurnCostUsd: lastTurn?.totalCostUsd ?? 0,
    sessionTotalTokens,
    sessionTotalCostUsd: Math.round(sessionTotalCostUsd * 10000) / 10000,
    upstreamModelId: lastTurn?.rawModel ?? '',
  };
}

const dbMetricsCache = new Map();
const MAX_CACHE_ENTRIES = 24;

function getDbFileSignature(dbPath) {
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return null;
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    const walSig = wst ? `${wst.mtimeMs}:${wst.size}` : '0:0';
    return `${st.mtimeMs}:${st.size}|${walSig}|r:${getRateTableVersion()}`;
  } catch {
    return null;
  }
}

function checkpointToTranscriptStep(item) {
  const createdAt = new Date(item.startSec * 1000);
  return {
    type: 'CHECKPOINT',
    step_index: item.maxStepIdx,
    ...(item.startSec > 0 && Number.isFinite(createdAt.getTime()) && { created_at: createdAt.toISOString() }),
    ...(item.explicitModel ? { model: item.explicitModel } : { inferred_model: item.modelName }),
    ...(item.inTok > 0 && { input_tokens: item.inTok }),
    ...(item.cacheWrite > 0 && { cache_write_tokens: item.cacheWrite }),
    ...(item.cacheRead > 0 && { cache_read_tokens: item.cacheRead }),
    ...(item.outTok > 0 && { output_tokens: item.outTok }),
    ...(item.totDur > 0 && { duration_sec: item.totDur }),
  };
}

/**
 * Read nanosecond-accurate generation speed & per-turn totals from Antigravity's
 * conversation SQLite database (`<appData>/conversations/<convId>.db`).
 */
export function readConversationSqliteMetrics(appData, convId) {
  if (!appData || !convId) return null;
  const dbPath = path.join(appData, 'conversations', `${convId}.db`);
  const sig = getDbFileSignature(dbPath);
  if (!sig) return null;

  const hit = dbMetricsCache.get(dbPath);
  if (hit && hit.sig === sig) {
    return hit.result;
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    );
    const rows = tables.has('gen_metadata')
      ? db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all()
      : [];
    const hasStepsTable = tables.has('steps');
    const userStepIdxs = hasStepsTable
      ? db
          .prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx ASC')
          .all()
          .map((r) => r.idx)
          .filter((idx) => Number.isSafeInteger(idx) && idx >= 0)
      : [];

    const stepRows = hasStepsTable
      ? db.prepare('SELECT idx, step_type, metadata FROM steps WHERE idx IS NOT NULL AND metadata IS NOT NULL ORDER BY idx ASC').all()
      : [];
    const { billablePlanners, checkpointItems } = resolveSqliteItems(
      rows.map(parseGenMetadataRow), stepRows,
    );
    const allTurnItems = [...billablePlanners, ...checkpointItems];
    if (allTurnItems.length === 0) return null;
    const result = {
      source: 'sqlite',
      ...summarizeSessionMetrics(allTurnItems, userStepIdxs),
      sampleCount: allTurnItems.length,
      ...(billablePlanners.length === 0 && {
        transcriptSupplement: [
          ...userStepIdxs.map((step_index) => ({ type: 'USER_INPUT', step_index })),
          ...checkpointItems.map(checkpointToTranscriptStep),
        ].sort((a, b) => a.step_index - b.step_index),
      }),
    };

    dbMetricsCache.set(dbPath, { sig, result });
    if (dbMetricsCache.size > MAX_CACHE_ENTRIES) {
      const oldest = dbMetricsCache.keys().next().value;
      if (oldest) dbMetricsCache.delete(oldest);
    }
    return result;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
