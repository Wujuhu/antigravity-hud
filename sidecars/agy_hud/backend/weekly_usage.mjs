/**
 * Weekly token & API-equivalent cost estimator + cycle-aligned quota extrapolator.
 *
 * Supports:
 *   - Precise floating-point quota fraction accounting (`remainingFraction`)
 *   - Threshold >= 1% net quota change (`deltaUsed >= 0.01`)
 *   - Per-group cycle anchors that simultaneously handle scheduled natural resets,
 *     ad-hoc official manual resets, and partial quota top-ups.
 *
 * Model rate table adapted from ahmetdotsh/agy-usage (usage_reader.mjs, MIT License)
 * and aishadiaodeqishui/agy-monitor (telemetry.mjs, MIT License).
 */

import fs from 'node:fs';
import path from 'node:path';
import { findAppDataDirs } from './analyzer.mjs';
import {
  FIVE_HOURS_MS,
  SEVEN_DAYS_MS,
  anchorKeyFor,
  toResetTimeMs,
} from './quota_anchors.mjs';

export const MIN_USED_FRACTION_FOR_EXTRAPOLATION = 0.01; // >= 1% net quota change triggers estimation
const MAX_USED_FRACTION_FOR_EXTRAPOLATION = 0.999;

// Canonical display order and supported bucket windows per quota group
const QUOTA_GROUP_META = {
  gemini: { order: 0, supportsFiveHour: true },
  gpt_claude: { order: 1, supportsFiveHour: true },
  argon: { order: 2, supportsFiveHour: false },
};

export function supportsFiveHourQuota(group) {
  return QUOTA_GROUP_META[group?.key]?.supportsFiveHour ?? Boolean(group?.fiveHour);
}

// Built-in fallback API-equivalent rates in USD per 1M tokens
export const RATE_TABLE = {
  'gemini-4-carbon': { inPerM: 4, outPerM: 20, crPerM: 0.2 },
  'gemini-4-argon': { inPerM: 4, outPerM: 20, crPerM: 0.2 },
  'gemini-4-neon': { inPerM: 3, outPerM: 15, crPerM: 0.15 },
  'gemini-4-hydrogen': { inPerM: 1.5, outPerM: 7.5, crPerM: 0.075 },
  'gemini-pro-orchestrator': { inPerM: 4, outPerM: 20, crPerM: 0.2 },
  'gemini-3.8-flash': { inPerM: 1.5, outPerM: 7.5, crPerM: 0.15 },
  'gemini-3.7-flash': { inPerM: 0.75, outPerM: 3.75, crPerM: 0.075 },
  'gemini-3.6-flash': { inPerM: 0.75, outPerM: 3.75, crPerM: 0.075 },
  'gemini-3.5-flash': { inPerM: 1.5, outPerM: 9, crPerM: 0.15 },
  'gemini-3.5-flash-lite': { inPerM: 0.3, outPerM: 2.5, crPerM: 0.03 },
  'gemini-3.1-flash-lite': { inPerM: 0.25, outPerM: 1.5, crPerM: 0.025 },
  'gemini-3.1-pro': { inPerM: 2, outPerM: 12, crPerM: 0.2 },
  'gemini-2.5-pro': { inPerM: 1.25, outPerM: 10, crPerM: 0.125 },
  'gemini-2.5-flash': { inPerM: 0.3, outPerM: 2.5, crPerM: 0.03 },
  'claude-opus-5-5': { inPerM: 4, outPerM: 20, crPerM: 0.2 },
  'claude-opus-5': { inPerM: 5, outPerM: 25, crPerM: 0.5 },
  'claude-opus-4-6': { inPerM: 5, outPerM: 25, crPerM: 0.5 },
  'claude-opus-4-5': { inPerM: 5, outPerM: 25, crPerM: 0.5 },
  'claude-opus-4': { inPerM: 15, outPerM: 75, crPerM: 1.5 },
  'claude-sonnet-5-5': { inPerM: 2, outPerM: 10, crPerM: 0.1 },
  'claude-sonnet-4-6': { inPerM: 3, outPerM: 15, crPerM: 0.3 },
  'claude-sonnet-4-5': { inPerM: 3, outPerM: 15, crPerM: 0.3 },
  'claude-sonnet-4': { inPerM: 3, outPerM: 15, crPerM: 0.3 },
  'claude-haiku-5-5': { inPerM: 0.1, outPerM: 0.5, crPerM: 0.01 },
  'claude-haiku-4-5': { inPerM: 1, outPerM: 5, crPerM: 0.1 },
  'gpt-5.6-sol': { inPerM: 4, outPerM: 20, crPerM: 0.4 },
  'gpt-5.4': { inPerM: 2.5, outPerM: 15, crPerM: 0.25 },
  'gpt-5.2': { inPerM: 1.75, outPerM: 14, crPerM: 0.175 },
  'gpt-5': { inPerM: 1.25, outPerM: 10, crPerM: 0.125 },
  'gpt-5-mini': { inPerM: 0.25, outPerM: 2, crPerM: 0.025 },
  'gpt-5-nano': { inPerM: 0.05, outPerM: 0.4, crPerM: 0.005 },
  'gpt-4o': { inPerM: 2.5, outPerM: 10, crPerM: 1.25 },
  'gpt-oss-120b': { inPerM: 0.15, outPerM: 0.6, crPerM: 0.15 },
};

const DEFAULT_FALLBACK_RATE = { inPerM: 1.5, outPerM: 9.0, crPerM: 0.15 };
const EFFORT_SUFFIX_RE = /-(?:extra-low|low|medium|high|xhigh|max|extra|tiered|thinking|control|agent|customtools)$/i;

let runtimeRateOverrides = {};
let runtimeRateEntriesSorted = [];
const builtinRateEntriesSorted = Object.entries(RATE_TABLE).sort((a, b) => b[0].length - a[0].length);
let rateTableVersion = 0;

export function getRateTableVersion() {
  return rateTableVersion;
}

export function getRuntimeRates() {
  return { ...runtimeRateOverrides };
}

/**
 * Replace active runtime rate overrides (from remote sync) and invalidate
 * cached weekly aggregates so existing & historical conversations immediately
 * recalculate using the latest rates.
 */
export function setRuntimeRates(overrides = {}) {
  const clean = {};
  if (overrides && typeof overrides === 'object') {
    for (const [rawKey, entry] of Object.entries(overrides)) {
      const k = normalizeModelRateKey(rawKey);
      if (!k || !entry || typeof entry !== 'object') continue;
      const inPerM = Number(entry.inPerM);
      const outPerM = Number(entry.outPerM);
      const crPerM = Number(entry.crPerM);
      if (
        !Number.isFinite(inPerM) ||
        !Number.isFinite(outPerM) ||
        !Number.isFinite(crPerM) ||
        inPerM < 0 ||
        outPerM < 0 ||
        crPerM < 0 ||
        (inPerM === 0 && outPerM === 0)
      ) {
        continue;
      }
      clean[k] = { inPerM, outPerM, crPerM };
    }
  }
  runtimeRateOverrides = clean;
  runtimeRateEntriesSorted = Object.entries(clean).sort((a, b) => b[0].length - a[0].length);
  rateTableVersion += 1;
  // Invalidate cached weekly totals so next read recalculates with the new rates
  cachedWeeklySnapshot = null;
  cachedWeeklySig = '';
  cachedWeeklyAtMs = 0;
  return rateTableVersion;
}

export function clearRuntimeRates() {
  return setRuntimeRates({});
}

export function normalizeModelRateKey(rawModel = '') {
  let slug = String(rawModel || '')
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/\s+/g, '-');
  if (slug.startsWith('claude-')) {
    slug = slug.replace(/\./g, '-');
  }
  if (!slug) return '';
  for (let i = 0; i < 3; i++) {
    const next = slug.replace(EFFORT_SUFFIX_RE, '');
    if (next === slug) break;
    slug = next;
  }
  return slug;
}

export function hasExactModelRate(rawModel) {
  const slug = normalizeModelRateKey(rawModel);
  if (!slug) return false;
  if (Object.hasOwn(runtimeRateOverrides, slug) || Object.hasOwn(RATE_TABLE, slug)) return true;
  return (
    runtimeRateEntriesSorted.some(([key]) => matchesRateKeyBoundary(slug, key)) ||
    builtinRateEntriesSorted.some(([key]) => matchesRateKeyBoundary(slug, key))
  );
}

function matchesRateKeyBoundary(slug, key) {
  if (slug === key) return true;
  if (slug.startsWith(`${key}-`) || slug.startsWith(`${key}.`)) return true;
  // Allow substring match only for sufficiently specific keys (>= 5 chars) at token boundaries
  if (key.length >= 5) {
    const idx = slug.indexOf(key);
    if (idx > 0) {
      const before = slug[idx - 1];
      const after = slug[idx + key.length];
      const leftOk = before === '-' || before === '.' || before === '/';
      const rightOk = !after || after === '-' || after === '.';
      if (leftOk && rightOk) return true;
    }
  }
  return false;
}

export function resolveModelRates(rawModel = '') {
  const slug = normalizeModelRateKey(rawModel);
  if (!slug) return DEFAULT_FALLBACK_RATE;
  if (runtimeRateOverrides[slug]) return runtimeRateOverrides[slug];
  if (RATE_TABLE[slug]) return RATE_TABLE[slug];

  for (const [key, rates] of runtimeRateEntriesSorted) {
    if (matchesRateKeyBoundary(slug, key)) {
      return rates;
    }
  }
  for (const [key, rates] of builtinRateEntriesSorted) {
    if (matchesRateKeyBoundary(slug, key)) {
      return rates;
    }
  }

  if (slug.includes('argon') || slug.includes('carbon') || slug.includes('opus')) {
    return { inPerM: 4, outPerM: 20, crPerM: 0.2 };
  }
  if (slug.includes('sonnet')) return { inPerM: 3, outPerM: 15, crPerM: 0.3 };
  if (slug.includes('haiku')) return { inPerM: 1, outPerM: 5, crPerM: 0.1 };
  if (slug.includes('neon')) return { inPerM: 3, outPerM: 15, crPerM: 0.15 };
  if (slug.includes('pro')) return { inPerM: 2, outPerM: 12, crPerM: 0.15 };
  if (slug.includes('flash-lite') || slug.includes('lite')) return { inPerM: 0.3, outPerM: 2.5, crPerM: 0.03 };
  if (slug.includes('flash') || slug.includes('hydrogen')) return { inPerM: 1.5, outPerM: 7.5, crPerM: 0.1 };
  if (slug.includes('gpt')) return { inPerM: 2.5, outPerM: 10, crPerM: 0.25 };
  return DEFAULT_FALLBACK_RATE;
}

export function classifyModelQuotaGroup(modelId = '') {
  const low = String(modelId || '').toLowerCase();
  if (low.includes('argon')) return 'argon';
  if (
    low.includes('claude') ||
    low.includes('gpt') ||
    low.includes('sonnet') ||
    low.includes('opus') ||
    low.includes('haiku') ||
    low.includes('o1') ||
    low.includes('o3') ||
    low.includes('o4')
  ) {
    return 'gpt_claude';
  }
  return 'gemini';
}

export function estimateTurnCostUsd(modelId, uncachedInput = 0, cacheRead = 0, output = 0) {
  const rates = resolveModelRates(modelId);
  const inTok = Math.max(0, Number(uncachedInput) || 0);
  const crTok = Math.max(0, Number(cacheRead) || 0);
  const outTok = Math.max(0, Number(output) || 0);

  const actualUsd = (inTok * rates.inPerM + crTok * rates.crPerM + outTok * rates.outPerM) / 1_000_000;
  const noCacheUsd = ((inTok + crTok) * rates.inPerM + outTok * rates.outPerM) / 1_000_000;
  const savedUsd = Math.max(0, noCacheUsd - actualUsd);

  return {
    costUsd: actualUsd,
    cacheSavedUsd: savedUsd,
  };
}

const BILLABLE_STEP_TYPES = new Set(['PLANNER_RESPONSE', 'CHECKPOINT']);
export const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Aggregate transcript steps using either a uniform cutoffMs or per-group cutoff timestamps.
 * `groupCutoffs` maps quota group key -> cycleStartMs (for cycle-aligned delta counting).
 */
export function aggregateWeeklySteps(steps = [], defaultCutoffMs = 0, groupCutoffs = null) {
  const groups = {
    gemini: { tokens: 0, uncachedInput: 0, cacheRead: 0, output: 0, costUsd: 0, cacheSavedUsd: 0, turns: 0 },
    gpt_claude: { tokens: 0, uncachedInput: 0, cacheRead: 0, output: 0, costUsd: 0, cacheSavedUsd: 0, turns: 0 },
    argon: { tokens: 0, uncachedInput: 0, cacheRead: 0, output: 0, costUsd: 0, cacheSavedUsd: 0, turns: 0 },
  };

  let totalTokens = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  let totalTurns = 0;

  for (const step of steps) {
    if (!step || !BILLABLE_STEP_TYPES.has(step.type)) continue;
    const ts =
      Number.isFinite(Number(step.tsMs)) && Number(step.tsMs) > 0
        ? Number(step.tsMs)
        : step.created_at
          ? Date.parse(step.created_at)
          : Number.NaN;

    const inTok = Math.max(0, Number(step.input_tokens || 0));
    const crTok = Math.max(0, Number(step.cache_read_tokens || 0));
    const outTok = Math.max(0, Number(step.output_tokens || 0));
    const turnTok = inTok + crTok + outTok;
    if (turnTok <= 0) continue;

    const modelId = typeof step.model === 'string' ? step.model : '';
    const grpKey = classifyModelQuotaGroup(modelId);
    const effectiveCutoff =
      groupCutoffs && Number.isFinite(Number(groupCutoffs[grpKey]))
        ? Number(groupCutoffs[grpKey])
        : defaultCutoffMs;

    if (effectiveCutoff > 0 && (!Number.isFinite(ts) || ts <= 0 || ts < effectiveCutoff)) continue;

    const { costUsd, cacheSavedUsd } = estimateTurnCostUsd(modelId, inTok, crTok, outTok);

    const g = groups[grpKey];
    g.tokens += turnTok;
    g.uncachedInput += inTok;
    g.cacheRead += crTok;
    g.output += outTok;
    g.costUsd += costUsd;
    g.cacheSavedUsd += cacheSavedUsd;
    g.turns += 1;

    totalTokens += turnTok;
    totalUncachedInput += inTok;
    totalCacheRead += crTok;
    totalOutput += outTok;
    totalCostUsd += costUsd;
    totalCacheSavedUsd += cacheSavedUsd;
    totalTurns += 1;
  }

  for (const g of Object.values(groups)) {
    g.costUsd = Number(g.costUsd.toFixed(4));
    g.cacheSavedUsd = Number(g.cacheSavedUsd.toFixed(4));
  }

  return {
    totalTokens,
    totalUncachedInput,
    totalCacheRead,
    totalOutput,
    totalCostUsd: Number(totalCostUsd.toFixed(2)),
    totalCacheSavedUsd: Number(totalCacheSavedUsd.toFixed(2)),
    totalTurns,
    byGroup: groups,
  };
}

const fileStepsCache = new Map();
let cachedWeeklySnapshot = null;
let cachedWeeklySig = '';
let cachedWeeklyAtMs = 0;

export function normalizeConversationId(convId) {
  const s = typeof convId === 'string' ? convId.trim() : '';
  if (!SAFE_CONV_ID_RE.test(s)) return '';
  return s.toLowerCase();
}

export function isValidConversationId(convId) {
  return normalizeConversationId(convId) !== '';
}

function addTranscriptSources(previous, logDir, convId) {
  const files = [];
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const filePath = path.resolve(logDir, name);
    try {
      const st = fs.statSync(filePath);
      if (st.isFile()) {
        files.push({ filePath, mtimeMs: st.mtimeMs, size: st.size, sig: transcriptSignature(filePath, st) });
      }
    } catch {
      // Missing mirrors may be deleted or rotated between scans.
    }
  }
  if (files.length === 0) return previous;

  const [primary, companion] = files;
  const mtimeMs = Math.max(...files.map((file) => file.mtimeMs));
  const best = !previous ||
    mtimeMs > previous.effectiveMtimeMs ||
    (mtimeMs === previous.effectiveMtimeMs && primary.size > previous.size)
    ? {
        convId,
        ...primary,
        companionFullPath: companion?.filePath ?? '',
        companionFullSig: companion?.sig ?? '',
        companionFullMtimeMs: companion?.mtimeMs ?? 0,
      }
    : previous;
  const sources = new Map((previous?.sources ?? []).map((file) => [file.filePath, file]));
  for (const file of files) sources.set(file.filePath, file);
  return { ...best, effectiveMtimeMs: Math.max(mtimeMs, previous?.effectiveMtimeMs ?? 0), sources: [...sources.values()] };
}

function transcriptSignature(filePath, stat) {
  return `${filePath}|${stat.mtimeMs}:${stat.size}`;
}

export function resolveConversationTranscriptFile(appDataDirs, convId) {
  const normId = normalizeConversationId(convId);
  if (!normId) return null;
  let entry = null;
  const names = new Set([convId.trim(), normId]);
  for (const appData of appDataDirs || []) {
    for (const name of names) {
      const logsDir = path.join(appData, 'brain', name, '.system_generated', 'logs');
      entry = addTranscriptSources(entry, logsDir, normId);
    }
  }
  return entry;
}

/** Group every transcript source for the same conversation, including across mirrors. */
export function collectUniqueTranscriptFiles(appDataDirs) {
  const byConvId = new Map();
  for (const appData of appDataDirs || []) {
    const brainDir = path.join(appData, 'brain');
    let entries = [];
    try {
      entries = fs.readdirSync(brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const normId = normalizeConversationId(entry.name);
      if (!normId) continue;
      const logsDir = path.join(brainDir, entry.name, '.system_generated', 'logs');
      const group = addTranscriptSources(byConvId.get(normId) ?? null, logsDir, normId);
      if (group) byConvId.set(normId, group);
    }
  }
  return byConvId;
}

export function transcriptStepFingerprint(step) {
  const kind = step.type === 'CHECKPOINT' ? 1 : 0;
  return `${step.tsMs}|${step.stepIndex}|${step.input_tokens}|${step.cache_read_tokens}|${step.output_tokens}|${kind}`;
}

/** Match the nth occurrence to the nth occurrence across snapshots of one conversation. */
export function mergeTranscriptSteps(existing, incoming) {
  const merged = [...existing];
  const positions = new Map();
  for (const [index, step] of existing.entries()) {
    const fp = transcriptStepFingerprint(step);
    if (!positions.has(fp)) positions.set(fp, []);
    positions.get(fp).push(index);
  }
  const counts = new Map();
  for (const step of incoming) {
    const fp = transcriptStepFingerprint(step);
    const occ = counts.get(fp) ?? 0;
    counts.set(fp, occ + 1);
    const index = positions.get(fp)?.[occ];
    if (index === undefined) {
      merged.push(step);
      continue;
    }

    const prior = merged[index];
    if (
      (step.modelSource === 'explicit' && prior.modelSource !== 'explicit') ||
      (prior.modelSource === 'legacy' && step.modelSource === 'inherited') ||
      (!prior.model && step.model)
    ) {
      merged[index] = { ...step, model: step.model || prior.model };
    }
  }
  return merged;
}

/** A checkpoint's inherited model can change as more of the conversation becomes available. */
export function resolveInheritedTranscriptModels(steps) {
  let tsMs = -1;
  let previousModel = '';
  let lastPlannerModel = '';
  let sameTimestampPlanner = null;
  const ordered = [...steps].sort((a, b) =>
    a.tsMs - b.tsMs ||
    a.stepIndex - b.stepIndex ||
    Number(a.type === 'PLANNER_RESPONSE') - Number(b.type === 'PLANNER_RESPONSE'),
  );
  return ordered.map((step) => {
    if (step.tsMs !== tsMs) {
      tsMs = step.tsMs;
      previousModel = lastPlannerModel;
      sameTimestampPlanner = null;
    }
    if (step.type === 'PLANNER_RESPONSE' && step.modelSource === 'explicit' && step.tsMs > 0) {
      lastPlannerModel = step.model;
      if (step.stepIndex >= 0) sameTimestampPlanner = step;
      return step;
    }
    if (step.type !== 'CHECKPOINT' || step.modelSource !== 'inherited') return step;
    const model = sameTimestampPlanner && sameTimestampPlanner.stepIndex < step.stepIndex
      ? sameTimestampPlanner.model
      : previousModel;
    return model && model !== step.model ? { ...step, model } : step;
  });
}

export function isBillableTranscriptStep(step) {
  return step.input_tokens + step.cache_read_tokens + step.output_tokens > 0;
}

function parseTranscriptEventsText(raw) {
  const steps = [];
  let lastKnownModel = '';
  let lastKnownPlannerTsMs = 0;
  let lastKnownPlannerStepIdx = -1;
  let firstKnownModel = '';
  const pendingModelBackfill = [];

  for (const line of String(raw || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || (!trimmed.includes('PLANNER_RESPONSE') && !trimmed.includes('CHECKPOINT'))) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || !BILLABLE_STEP_TYPES.has(parsed.type)) continue;

      const rawModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
      // Never inherit previous timestamps onto invalid/missing created_at records
      const parsedTs =
        typeof parsed.created_at === 'string' && parsed.created_at
          ? Date.parse(parsed.created_at)
          : Number.NaN;
      const tsMs = Number.isFinite(parsedTs) && parsedTs > 0 ? Math.trunc(parsedTs) : 0;
      const stepIndex =
        Number.isInteger(Number(parsed.step_index)) && Number(parsed.step_index) >= 0
          ? Number(parsed.step_index)
          : -1;

      // Always track active model from PLANNER_RESPONSE (even if 0 tokens), and never let
      // a CHECKPOINT entry overwrite the conversation's active planner model state.
      if (parsed.type === 'PLANNER_RESPONSE' && rawModel) {
        lastKnownModel = rawModel;
        lastKnownPlannerTsMs = tsMs;
        lastKnownPlannerStepIdx = stepIndex;
        if (!firstKnownModel) firstKnownModel = rawModel;
      }

      const inTok = Math.max(0, Number(parsed.input_tokens || 0));
      const crTok = Math.max(0, Number(parsed.cache_read_tokens || 0));
      const outTok = Math.max(0, Number(parsed.output_tokens || 0));
      const hasUsage = inTok + crTok + outTok > 0;
      if (!hasUsage && (parsed.type !== 'PLANNER_RESPONSE' || !rawModel)) continue;

      // Guard against same-millisecond out-of-order lines where an earlier line had a
      // larger step_index than this CHECKPOINT: treat that attribution as tentative.
      const outOfOrderSameMs =
        parsed.type === 'CHECKPOINT' &&
        !rawModel &&
        Boolean(lastKnownModel) &&
        tsMs > 0 &&
        lastKnownPlannerTsMs === tsMs &&
        stepIndex >= 0 &&
        lastKnownPlannerStepIdx > stepIndex;

      const step = {
        type: parsed.type,
        model: rawModel || lastKnownModel || '',
        modelSource: rawModel ? 'explicit' : 'inherited',
        modelInferredFromNext: outOfOrderSameMs,
        input_tokens: inTok,
        cache_read_tokens: crTok,
        output_tokens: outTok,
        created_at: tsMs > 0 ? new Date(tsMs).toISOString() : '',
        tsMs,
        stepIndex,
      };
      if (!step.model) {
        pendingModelBackfill.push(step);
      }
      steps.push(step);
    } catch {
      // Ignore partial line while file is being appended
    }
  }

  if (firstKnownModel && pendingModelBackfill.length > 0) {
    for (const s of pendingModelBackfill) {
      if (!s.model) {
        s.model = firstKnownModel;
        s.modelInferredFromNext = true;
      }
    }
  }

  return steps;
}

export function parseTranscriptStepsText(raw = '') {
  return parseTranscriptEventsText(raw).filter(isBillableTranscriptStep);
}

/**
 * Read transcript steps with explicit success/failure status and path-qualified file signature.
 * Distinguishes read failure (`ok: false`) from a legitimately empty file (`ok: true, steps: []`)
 * so transient I/O errors never poison cached signatures.
 */
export function readTranscriptStepsWithMeta(filePath) {
  try {
    const statBefore = fs.statSync(filePath);
    const sigBefore = transcriptSignature(filePath, statBefore);
    const hit = fileStepsCache.get(filePath);
    if (hit && hit.sig === sigBefore) {
      return hit;
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    let statAfter;
    try {
      statAfter = fs.statSync(filePath);
    } catch {
      // The bytes are still usable if the path was replaced or deleted during the read.
    }
    const stable = Boolean(statAfter && sigBefore === transcriptSignature(filePath, statAfter));
    const events = parseTranscriptEventsText(raw);
    const result = {
      ok: true,
      stable,
      sig: stable ? sigBefore : '',
      mtimeMs: statAfter?.mtimeMs ?? statBefore.mtimeMs,
      steps: events.filter(isBillableTranscriptStep),
      events,
    };
    if (stable) {
      fileStepsCache.set(filePath, result);
      if (fileStepsCache.size > 400) {
        const oldestKey = fileStepsCache.keys().next().value;
        fileStepsCache.delete(oldestKey);
      }
    } else {
      fileStepsCache.delete(filePath);
    }
    return result;
  } catch {
    return { ok: false, stable: false, sig: '', mtimeMs: 0, steps: [], events: [] };
  }
}

export function readTranscriptEntry(entry, shouldRead = () => true) {
  let steps = [];
  const sourceSigs = new Map();
  for (const source of entry.sources) {
    if (!shouldRead(source)) continue;
    const result = readTranscriptStepsWithMeta(source.filePath);
    if (!result.ok) continue;
    steps = mergeTranscriptSteps(steps, result.events);
    sourceSigs.set(source.filePath, result.sig);
  }
  return { steps, sourceSigs };
}

export function readTranscriptStepsCached(filePath) {
  return readTranscriptStepsWithMeta(filePath).steps;
}

function resolveWindowCutoffs(anchors = {}, quotaGroups = [], windowKind = 'weekly', nowMs = Date.now()) {
  const windowMs = windowKind === '5h' ? FIVE_HOURS_MS : SEVEN_DAYS_MS;
  const defaultCutoff = nowMs - windowMs;
  const cutoffs = {
    gemini: defaultCutoff,
    gpt_claude: defaultCutoff,
    argon: defaultCutoff,
  };

  for (const grp of quotaGroups || []) {
    const key = grp?.key;
    if (!key) continue;
    const ancKey = anchorKeyFor(key, windowKind);
    const anc = anchors?.[ancKey];
    if (anc && Number.isFinite(Number(anc.cycleStartMs)) && Number(anc.cycleStartMs) > 0) {
      cutoffs[key] = Number(anc.cycleStartMs);
      continue;
    }
    const bucket = windowKind === '5h' ? grp?.fiveHour : grp?.weekly;
    const resetMs = toResetTimeMs(bucket, nowMs);
    if (resetMs !== null && resetMs - windowMs <= nowMs) {
      cutoffs[key] = resetMs - windowMs;
    }
  }

  return cutoffs;
}

export function resolveGroupCutoffs(anchors = {}, quotaGroups = [], nowMs = Date.now()) {
  return resolveWindowCutoffs(anchors, quotaGroups, 'weekly', nowMs);
}

export function resolveFiveHourCutoffs(anchors = {}, quotaGroups = [], nowMs = Date.now()) {
  return resolveWindowCutoffs(anchors, quotaGroups, '5h', nowMs);
}

/**
 * Scan local Antigravity brain directories once and independently aggregate
 * 5-hour and weekly consumption aligned to each bucket's own cycle anchor.
 */
export function scanWeeklyLocalUsage({
  appDataDirs = null,
  anchors = {},
  quotaGroups = [],
  ledgerStore = null,
  nowMs = Date.now(),
  ttlMs = 60_000,
  force = false,
} = {}) {
  const groupCutoffs = resolveGroupCutoffs(anchors, quotaGroups, nowMs);
  const fiveHourCutoffs = resolveFiveHourCutoffs(anchors, quotaGroups, nowMs);
  const ledgerRevBefore =
    ledgerStore && typeof ledgerStore.getRevision === 'function' ? ledgerStore.getRevision() : 0;
  const cutoffSig = JSON.stringify({ w: groupCutoffs, f: fiveHourCutoffs, l: ledgerRevBefore });
  if (
    !force &&
    !appDataDirs &&
    cachedWeeklySnapshot &&
    cachedWeeklySig === cutoffSig &&
    nowMs - cachedWeeklyAtMs < ttlMs
  ) {
    return cachedWeeklySnapshot;
  }

  const dirs = Array.isArray(appDataDirs) ? appDataDirs : findAppDataDirs();
  const minCutoffMs = Math.min(
    nowMs - SEVEN_DAYS_MS,
    ...Object.values(groupCutoffs),
    ...Object.values(fiveHourCutoffs),
  );
  const collectedSteps = [];
  const uniqueFiles = collectUniqueTranscriptFiles(dirs);
  const processedConvIds = new Set();
  let scannedSessions = 0;

  for (const [convId, entry] of uniqueFiles.entries()) {
    if (entry.effectiveMtimeMs < minCutoffMs) continue;
    processedConvIds.add(convId);
    scannedSessions += 1;
    let steps;
    if (typeof ledgerStore?.syncTranscriptEntry === 'function') {
      steps = ledgerStore.syncTranscriptEntry(convId, entry, nowMs).steps;
    } else {
      const batch = readTranscriptEntry(entry);
      steps = resolveInheritedTranscriptModels(batch.steps).filter(isBillableTranscriptStep);
      if (batch.sourceSigs.size > 0 && typeof ledgerStore?.ingestConversation === 'function') {
        const signatures = [...batch.sourceSigs.values()];
        const sig = signatures.length === entry.sources.length && signatures.every(Boolean)
          ? JSON.stringify(signatures)
          : '';
        steps = ledgerStore.ingestConversation(convId, batch.steps, sig, nowMs)?.steps ?? steps;
      } else if (typeof ledgerStore?.getConversationSteps === 'function') {
        steps = ledgerStore.getConversationSteps(convId, minCutoffMs);
      }
    }
    for (const step of steps) collectedSteps.push(step);
  }

  if (ledgerStore && typeof ledgerStore.getDeletedSteps === 'function') {
    const deletedSteps = ledgerStore.getDeletedSteps(processedConvIds, minCutoffMs);
    for (const s of deletedSteps) collectedSteps.push(s);
  }

  const agg = aggregateWeeklySteps(collectedSteps, nowMs - SEVEN_DAYS_MS, groupCutoffs);
  const agg5h = aggregateWeeklySteps(collectedSteps, nowMs - FIVE_HOURS_MS, fiveHourCutoffs);
  const result = {
    windowDays: 7,
    scannedSessions,
    scannedAtMs: nowMs,
    groupCutoffs,
    fiveHourCutoffs,
    byGroupFiveHour: agg5h.byGroup,
    ...agg,
  };

  if (!appDataDirs) {
    // Only tag the cached snapshot with the revision captured BEFORE querying deleted steps
    // (or updated only by our own local ingests) so a concurrent cross-process commit landing
    // mid-scan cannot stamp a stale snapshot with the newer external data_version.
    const postLedgerRev =
      ledgerStore && typeof ledgerStore.getRevision === 'function' ? ledgerStore.getRevision() : 0;
    const beforeDataVer = String(ledgerRevBefore).split(':')[1] ?? '';
    const afterDataVer = String(postLedgerRev).split(':')[1] ?? '';
    const externalCommitMidScan = beforeDataVer !== afterDataVer;
    if (!externalCommitMidScan) {
      cachedWeeklySnapshot = result;
      cachedWeeklySig = JSON.stringify({ w: groupCutoffs, f: fiveHourCutoffs, l: postLedgerRev });
      cachedWeeklyAtMs = nowMs;
    }
  }
  return result;
}

function resolvePreciseFraction(wk) {
  if (!wk || typeof wk !== 'object') return null;
  if (wk.remainingFraction != null && Number.isFinite(Number(wk.remainingFraction))) {
    return Math.max(0, Math.min(1, Number(wk.remainingFraction)));
  }
  if (wk.remainingPctExact != null && Number.isFinite(Number(wk.remainingPctExact))) {
    return Math.max(0, Math.min(1, Number(wk.remainingPctExact) / 100));
  }
  if (wk.remainingPct != null && Number.isFinite(Number(wk.remainingPct))) {
    return Math.max(0, Math.min(1, Number(wk.remainingPct) / 100));
  }
  return null;
}

function computeBucketQuotaEstimate({ actual, bucket, anchor, windowKind }) {
  const currentFrac = resolvePreciseFraction(bucket);
  const anchorFrac =
    anchor && Number.isFinite(Number(anchor.anchorFraction))
      ? Math.max(0, Math.min(1, Number(anchor.anchorFraction)))
      : 1.0;

  const deltaUsedFrac =
    currentFrac !== null
      ? Math.max(0, Math.min(1, anchorFrac - currentFrac))
      : null;

  const actualTokens = actual.tokens || 0;
  const actualCostUsd = Number(Number(actual.costUsd || 0).toFixed(2));
  let estimatedTotalTokens = null;
  let estimatedTotalCostUsd = null;
  let confidence = 'insufficient';

  // At exact weekly exhaustion the local cycle total is already known, even for a partial anchor.
  const isActualTotal = windowKind === 'weekly' && currentFrac === 0;
  if (isActualTotal) {
    estimatedTotalTokens = actualTokens;
    estimatedTotalCostUsd = actualCostUsd;
    confidence = actualTokens > 0 ? 'high' : 'insufficient';
  } else if (
    deltaUsedFrac !== null &&
    deltaUsedFrac >= MIN_USED_FRACTION_FOR_EXTRAPOLATION &&
    deltaUsedFrac <= MAX_USED_FRACTION_FOR_EXTRAPOLATION &&
    actual.tokens > 0
  ) {
    estimatedTotalTokens = Math.round(actual.tokens / deltaUsedFrac);
    estimatedTotalCostUsd = Number((actual.costUsd / deltaUsedFrac).toFixed(2));
    confidence = deltaUsedFrac >= 0.1 ? 'high' : deltaUsedFrac >= 0.03 ? 'medium' : 'low';
  }

  const deltaUsedPctExact =
    deltaUsedFrac !== null ? Number((deltaUsedFrac * 100).toFixed(1)) : null;

  return {
    window: windowKind,
    actualTokens,
    actualCostUsd,
    remainingPct: currentFrac !== null ? Number((currentFrac * 100).toFixed(1)) : null,
    usedPct: deltaUsedPctExact,
    deltaUsedFraction: deltaUsedFrac !== null ? Number(deltaUsedFrac.toFixed(6)) : null,
    anchorFraction: anchorFrac,
    anchorReason: anchor?.reason || 'natural_window',
    isActualTotal,
    estimatedTotalTokens,
    estimatedTotalCostUsd,
    confidence,
  };
}

/**
 * Combine cycle-aligned local consumption with high-precision floating-point
 * quota deltas (`deltaUsed = anchorFraction - currentFraction`) to extrapolate
 * estimated 5h and weekly token & USD capacity independently per group.
 *
 * Triggers whenever net quota change >= 1% (`deltaUsed >= 0.01`).
 */
export function buildWeeklyQuotaEstimates(weeklyUsage, quotaGroups = [], anchors = {}) {
  const byGroupWeekly = weeklyUsage?.byGroup || {};
  const byGroupFiveHour = weeklyUsage?.byGroupFiveHour || {};
  const groupEstimates = [];

  // Enforce canonical group display order: Gemini -> GPT&Claude -> Argon -> any additional groups
  const orderedGroups = (quotaGroups || [])
    .map((grp, idx) => ({
      grp,
      idx,
      order: QUOTA_GROUP_META[grp?.key]?.order ?? 100 + idx,
    }))
    .sort((a, b) => a.order - b.order || a.idx - b.idx)
    .map((entry) => entry.grp);

  for (const grp of orderedGroups) {
    const emptyActual = { tokens: 0, costUsd: 0, cacheSavedUsd: 0, turns: 0 };
    const actualWeekly = byGroupWeekly[grp.key] || emptyActual;
    const actualFiveHour = byGroupFiveHour[grp.key] || emptyActual;

    const wkEst = computeBucketQuotaEstimate({
      actual: actualWeekly,
      bucket: grp.weekly,
      anchor: anchors?.[anchorKeyFor(grp.key, 'weekly')] || null,
      windowKind: 'weekly',
    });

    const fhEst = supportsFiveHourQuota(grp)
      ? computeBucketQuotaEstimate({
          actual: actualFiveHour,
          bucket: grp.fiveHour || null,
          anchor: anchors?.[anchorKeyFor(grp.key, '5h')] || null,
          windowKind: '5h',
        })
      : null;

    // Row order: Gemini -> [5h, weekly]; GPT&Claude -> [5h, weekly]; Argon -> [weekly]
    const rows = fhEst ? [fhEst, wkEst] : [wkEst];

    groupEstimates.push({
      key: grp.key,
      label: grp.label,
      actualTokens7d: wkEst.actualTokens,
      actualCostUsd7d: wkEst.actualCostUsd,
      weeklyRemainingPct: wkEst.remainingPct,
      weeklyUsedPct: wkEst.usedPct,
      deltaUsedFraction: wkEst.deltaUsedFraction,
      anchorFraction: wkEst.anchorFraction,
      anchorReason: wkEst.anchorReason,
      estimatedTotalTokens: wkEst.estimatedTotalTokens,
      estimatedTotalCostUsd: wkEst.estimatedTotalCostUsd,
      confidence: wkEst.confidence,
      fiveHourEstimate: fhEst,
      weeklyEstimate: wkEst,
      rows,
    });
  }

  const sumEstimatedTokens = groupEstimates.reduce(
    (sum, item) => sum + (item.estimatedTotalTokens || 0),
    0,
  );
  const sumEstimatedCostUsd = Number(
    groupEstimates
      .reduce((sum, item) => sum + (item.estimatedTotalCostUsd || 0), 0)
      .toFixed(2),
  );
  const hasWeeklyExtrapolation = groupEstimates.some(
    (item) => item.estimatedTotalTokens !== null,
  );
  const hasExtrapolation =
    hasWeeklyExtrapolation ||
    groupEstimates.some(
      (item) => item.fiveHourEstimate && item.fiveHourEstimate.estimatedTotalTokens !== null,
    );

  return {
    windowDays: weeklyUsage?.windowDays || 7,
    scannedSessions: weeklyUsage?.scannedSessions || 0,
    actualTotalTokens7d: weeklyUsage?.totalTokens || 0,
    actualTotalCostUsd7d: weeklyUsage?.totalCostUsd || 0,
    actualCacheSavedUsd7d: weeklyUsage?.totalCacheSavedUsd || 0,
    hasExtrapolation,
    estimatedCombinedWeeklyTokens: hasWeeklyExtrapolation ? sumEstimatedTokens : null,
    estimatedCombinedWeeklyCostUsd: hasWeeklyExtrapolation ? sumEstimatedCostUsd : null,
    groups: groupEstimates,
  };
}
