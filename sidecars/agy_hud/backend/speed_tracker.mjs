/**
 * Lightweight generation speed tracker adapted from aishadiaodeqishui/agy-monitor
 * (backend/telemetry.mjs, MIT License).
 *
 * Reads the active conversation's transcript.jsonl and derives per-turn and
 * session-average output generation speeds (tok/s) without scanning the entire disk.
 */

import fs from 'node:fs';
import { orderTranscriptSteps, parseTranscriptSteps, transcriptStepIndex } from './analyzer.mjs';
import { MIN_STREAM_DUR_SEC, summarizeSessionMetrics, summarizeTurnsMetrics } from './sqlite_metrics.mjs';
import { getRateTableVersion } from './weekly_usage.mjs';

const MIN_DURATION_SEC = 0.25;
const MAX_REASONABLE_DURATION_SEC = 600;
const MAX_REASONABLE_TOK_PER_SEC = 1200;

function parseTimestampMs(raw) {
  if (!raw || typeof raw !== 'string') return Number.NaN;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

function positiveNumber(raw) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function resolveDurationSec(step, nextStep) {
  const explicit = positiveNumber(step.duration_sec) || positiveNumber(step.latency_sec);
  if (explicit > 0) return explicit;
  const startMs = parseTimestampMs(step.created_at);
  const completedMs = parseTimestampMs(step.completed_at);
  const completedSec = (completedMs - startMs) / 1000;
  if (completedSec > 0) return completedSec;
  const nextSec = (parseTimestampMs(nextStep?.created_at) - startMs) / 1000;
  return nextSec > 0 && nextSec <= MAX_REASONABLE_DURATION_SEC ? nextSec : 0;
}

/**
 * Compute live current-turn composite speed & cache hit rate and across-turn
 * session averages directly from parsed JSONL transcript steps (aligned with
 * SQLite per-turn semantics when the conversation DB is unavailable).
 */
export function computeSpeedMetricsFromSteps(steps = []) {
  steps = orderTranscriptSteps(Array.isArray(steps) ? steps.filter(Boolean) : []);
  // Keep positions comparable when any step has no trajectory index.
  const recordPositions = steps.some((step) => transcriptStepIndex(step) < 0);
  const items = [];
  const userStepIdxs = [];
  let priorModel = '';
  let sampleCount = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const maxStepIdx = recordPositions ? i : transcriptStepIndex(step);

    if (step.type === 'USER_INPUT') {
      userStepIdxs.push(maxStepIdx);
      continue;
    }

    if (step.type !== 'PLANNER_RESPONSE' && step.type !== 'CHECKPOINT') continue;
    const isCheckpoint = step.type === 'CHECKPOINT';
    const explicitModel = typeof step.model === 'string' ? step.model.trim() : '';
    if (explicitModel) priorModel = explicitModel;

    const inTok = positiveNumber(step.input_tokens);
    const cacheWrite = positiveNumber(step.cache_write_tokens);
    const cacheRead = positiveNumber(step.cache_read_tokens);
    const outTok = positiveNumber(step.output_tokens);
    const ttft = isCheckpoint ? 0 : positiveNumber(step.ttft_sec);
    const streamSec = isCheckpoint ? 0 : positiveNumber(step.stream_sec);
    const totDur = resolveDurationSec(step, steps[i + 1]) || (ttft + streamSec);
    if (!(inTok + cacheWrite + cacheRead + outTok > 0 || (isCheckpoint && totDur > 0))) continue;

    const validE2e = !isCheckpoint && outTok >= 8 && totDur >= MIN_DURATION_SEC &&
      totDur <= MAX_REASONABLE_DURATION_SEC && outTok / totDur <= MAX_REASONABLE_TOK_PER_SEC;
    const validStream = outTok > 0 && streamSec >= MIN_STREAM_DUR_SEC;
    if (validE2e || validStream) sampleCount += 1;
    items.push({
      idx: -1,
      maxStepIdx,
      isCheckpoint,
      modelName: explicitModel || step.inferred_model || priorModel,
      inTok,
      cacheWrite,
      cacheRead,
      outTok,
      thinkTok: 0,
      respTok: outTok,
      ttft,
      stream: validStream ? streamSec : 0,
      totDur,
      speedOutTok: validE2e ? outTok : 0,
      streamOutTok: outTok,
      speedDurationSec: validE2e ? totDur : 0,
    });
  }
  if (!items.length) {
    return { ...summarizeTurnsMetrics(), lastOutputTokens: 0, upstreamModelId: '', sampleCount: 0 };
  }
  // Older transcripts without USER_INPUT boundaries expose each call as a turn.
  const boundaries = userStepIdxs.length ? userStepIdxs : items.map((item) => item.maxStepIdx);
  const summary = summarizeSessionMetrics(items, boundaries);
  if (recordPositions) {
    // HUD lookups use real step indexes. Derive their ranges after positional grouping.
    for (const turn of summary.turns) {
      const lastPosition = turn.endStepIdx < 0 ? steps.length - 1 : turn.endStepIdx;
      let firstIdx = Infinity;
      let lastIdx = -1;
      for (let i = turn.startStepIdx; i <= lastPosition; i++) {
        const idx = transcriptStepIndex(steps[i]);
        if (idx < 0) continue;
        firstIdx = Math.min(firstIdx, idx);
        lastIdx = Math.max(lastIdx, idx);
      }
      turn.startStepIdx = Number.isFinite(firstIdx) ? firstIdx : -1;
      turn.endStepIdx = lastIdx;
    }
  }
  return { ...summary, sampleCount };
}

const fileCache = new Map();

/**
 * Read a transcript.jsonl file with mtime+size caching and compute speed metrics.
 */
export function computeSpeedMetricsFromFile(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') {
    return computeSpeedMetricsFromSteps([]);
  }

  try {
    const stat = fs.statSync(transcriptPath);
    const sig = `${stat.mtimeMs}:${stat.size}|r:${getRateTableVersion()}`;
    const cached = fileCache.get(transcriptPath);
    if (cached && cached.sig === sig) {
      return cached.metrics;
    }

    const raw = fs.readFileSync(transcriptPath, 'utf8');
    const metrics = computeSpeedMetricsFromSteps(parseTranscriptSteps(raw));
    fileCache.set(transcriptPath, { sig, metrics });
    if (fileCache.size > 32) {
      const firstKey = fileCache.keys().next().value;
      fileCache.delete(firstKey);
    }
    return metrics;
  } catch {
    return computeSpeedMetricsFromSteps([]);
  }
}
