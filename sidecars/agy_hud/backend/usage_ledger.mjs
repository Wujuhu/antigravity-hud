/**
 * Persistent rolling usage ledger backed by Node.js built-in SQLite (WAL mode).
 * Retains model and token records for archived chats without storing message content.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { findAppDataDirs } from './analyzer.mjs';
import {
  collectUniqueTranscriptFiles,
  isBillableTranscriptStep,
  mergeTranscriptSteps,
  normalizeConversationId,
  readTranscriptEntry,
  resolveConversationTranscriptFile,
  resolveInheritedTranscriptModels,
  transcriptStepFingerprint,
} from './weekly_usage.mjs';

export const LEDGER_SCHEMA_VERSION = 4;
export const LEDGER_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const RETRY_BATCH_SIZE = 16;
const FLUSH_BUDGET_MS = 1000;
const PENDING_FILE_PREFIX = 'usage_ledger_pending-';
const KIND_PLANNER = 0;
const KIND_CHECKPOINT = 1;

// In schema v2, 0 meant either explicit or already inherited. A subsequent
// snapshot of the same step can recover its provenance without rewriting history.
const MODEL_SOURCE_LEGACY = 0;
const MODEL_SOURCE_INHERITED = 1;
const MODEL_SOURCE_EXPLICIT = 2;

function parseStepTsMs(step) {
  const epoch = Number(step.tsMs);
  if (epoch > 0 && epoch <= 8.64e15) return Math.trunc(epoch);
  return typeof step.created_at === 'string' ? Date.parse(step.created_at) : 0;
}

function tokenCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0;
}

function normalizeStepForLedger(step) {
  if (step?.type !== 'PLANNER_RESPONSE' && step?.type !== 'CHECKPOINT') return null;
  const tsMs = parseStepTsMs(step);
  if (!(tsMs > 0)) return null;
  const stepIndex = Number(step.stepIndex ?? step.step_index ?? -1);
  const model = typeof step.model === 'string' ? step.model.trim() : '';
  const modelSource = step.modelSource === 'inherited' || step.modelInferredFromNext || !model
    ? 'inherited'
    : step.modelSource === 'legacy' ? 'legacy' : 'explicit';
  const result = {
    type: step.type,
    model,
    modelSource,
    input_tokens: tokenCount(step.input_tokens),
    cache_read_tokens: tokenCount(step.cache_read_tokens),
    output_tokens: tokenCount(step.output_tokens),
    created_at: new Date(tsMs).toISOString(),
    tsMs,
    stepIndex: Number.isInteger(stepIndex) && stepIndex >= 0 ? stepIndex : -1,
  };
  return isBillableTranscriptStep(result) || (result.type === 'PLANNER_RESPONSE' && modelSource === 'explicit')
    ? result
    : null;
}

function rowToStep(row) {
  const type = row.kind === KIND_CHECKPOINT ? 'CHECKPOINT' : 'PLANNER_RESPONSE';
  let modelSource = 'legacy';
  if (row.model_inferred === MODEL_SOURCE_INHERITED || !row.model) modelSource = 'inherited';
  if (row.model_inferred === MODEL_SOURCE_EXPLICIT ||
      (row.model && type === 'PLANNER_RESPONSE' && row.model_inferred === MODEL_SOURCE_LEGACY)) {
    modelSource = 'explicit';
  }
  return {
    type,
    model: row.model,
    modelSource,
    input_tokens: row.in_tok,
    cache_read_tokens: row.cr_tok,
    output_tokens: row.out_tok,
    created_at: new Date(row.ts_ms).toISOString(),
    tsMs: row.ts_ms,
    stepIndex: row.step_index,
  };
}

function billableSince(steps, cutoffMs) {
  return steps.filter((step) => step.tsMs >= cutoffMs && isBillableTranscriptStep(step));
}

function stepsForRecovery(steps, cutoffMs) {
  const recent = [];
  let precedingPlanner = null;
  for (const step of steps) {
    if (step.tsMs >= cutoffMs) {
      recent.push(step);
    } else if (step.type === 'PLANNER_RESPONSE' && step.modelSource === 'explicit' &&
        (!precedingPlanner || step.tsMs > precedingPlanner.tsMs ||
          (step.tsMs === precedingPlanner.tsMs && step.stepIndex > precedingPlanner.stepIndex))) {
      precedingPlanner = step;
    }
  }
  if (precedingPlanner) recent.push(precedingPlanner);
  return recent;
}

function mergeBatches(previous, next) {
  if (!previous) return next;
  // Another writer can archive the latest signature while the queue holds older
  // occurrences from the same source. That signature alone cannot cover the union.
  const supersededSnapshot =
    (previous.sig && next.sig && previous.sig !== next.sig) ||
    (previous.companionSig && next.companionSig && previous.companionSig !== next.companionSig) ||
    [...next.sourceSigs].some(([file, sig]) =>
      previous.sourceSigs.has(file) && previous.sourceSigs.get(file) !== sig,
    );
  return {
    steps: mergeTranscriptSteps(previous.steps, next.steps),
    sig: next.sig || previous.sig,
    companionSig: next.companionSig || previous.companionSig,
    sourceSigs: new Map([...previous.sourceSigs, ...next.sourceSigs]),
    unversioned: previous.unversioned || next.unversioned || supersededSnapshot,
    nowMs: next.nowMs,
  };
}

export function createUsageLedgerStore(
  dataDir,
  { appDataDirs = null, retentionMs = LEDGER_RETENTION_MS } = {},
) {
  const ledgerFile = path.join(dataDir, 'usage_ledger.db');
  let db = null;
  let stmts = null;
  let revision = 0;
  let closed = false;
  const pendingWrites = new Map();
  const recoveryFiles = new Set();
  let pendingNeedsRecoveryFile = false;
  let pendingRetryTimer = null;

  function initDb() {
    if (db || closed) return db;
    let conn;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      conn = new DatabaseSync(ledgerFile);
      // DatabaseSync runs on the sidecar thread. Retry contention from a timer.
      conn.exec('PRAGMA busy_timeout = 0');
      conn.exec('PRAGMA journal_mode = WAL');
      conn.exec('PRAGMA synchronous = NORMAL');
      conn.exec('PRAGMA foreign_keys = ON');
      conn.exec(`
        CREATE TABLE IF NOT EXISTS ledger_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ledger_conversations (
          conv_id TEXT PRIMARY KEY,
          sig TEXT NOT NULL DEFAULT '',
          companion_sig TEXT NOT NULL DEFAULT '',
          last_seen_at_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ledger_steps (
          conv_id TEXT NOT NULL,
          fp TEXT NOT NULL,
          occ INTEGER NOT NULL,
          ts_ms INTEGER NOT NULL,
          step_index INTEGER NOT NULL DEFAULT -1,
          model TEXT NOT NULL DEFAULT '',
          model_inferred INTEGER NOT NULL DEFAULT 0,
          in_tok INTEGER NOT NULL,
          cr_tok INTEGER NOT NULL,
          out_tok INTEGER NOT NULL,
          kind INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (conv_id, fp, occ)
        );
        CREATE INDEX IF NOT EXISTS idx_ledger_steps_ts ON ledger_steps(ts_ms);
        CREATE INDEX IF NOT EXISTS idx_ledger_steps_conv_ts ON ledger_steps(conv_id, ts_ms);
        CREATE TABLE IF NOT EXISTS ledger_sources (
          conv_id TEXT NOT NULL REFERENCES ledger_conversations(conv_id) ON DELETE CASCADE,
          file_path TEXT NOT NULL,
          sig TEXT NOT NULL,
          PRIMARY KEY (conv_id, file_path)
        );
      `);
      const getVersion = conn.prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'");
      const schemaVersion = String(LEDGER_SCHEMA_VERSION);
      if (getVersion.get()?.value !== schemaVersion) {
        conn.exec('BEGIN IMMEDIATE');
        const previousVersion = getVersion.get()?.value;
        if (previousVersion && Number(previousVersion) < LEDGER_SCHEMA_VERSION) {
          // Revisit existing logs that were archived before older model evidence was used.
          conn.exec("DELETE FROM ledger_sources; UPDATE ledger_conversations SET sig = '', companion_sig = ''");
        }
        conn.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('schema_version', ?)")
          .run(schemaVersion);
        conn.exec('COMMIT');
      }

      stmts = {
        getConv: conn.prepare(`
          SELECT conv_id, sig, companion_sig, last_seen_at_ms FROM ledger_conversations WHERE conv_id = ?
        `),
        upsertConv: conn.prepare(`
          INSERT INTO ledger_conversations (conv_id, sig, companion_sig, last_seen_at_ms)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(conv_id) DO UPDATE SET
            sig = CASE WHEN excluded.sig != '' THEN excluded.sig ELSE ledger_conversations.sig END,
            companion_sig = CASE WHEN excluded.companion_sig != '' THEN excluded.companion_sig ELSE ledger_conversations.companion_sig END,
            last_seen_at_ms = MAX(ledger_conversations.last_seen_at_ms, excluded.last_seen_at_ms)
        `),
        getSource: conn.prepare('SELECT sig FROM ledger_sources WHERE conv_id = ? AND file_path = ?'),
        upsertSource: conn.prepare(`
          INSERT INTO ledger_sources (conv_id, file_path, sig) VALUES (?, ?, ?)
          ON CONFLICT(conv_id, file_path) DO UPDATE SET sig = excluded.sig
        `),
        upsertStep: conn.prepare(`
          INSERT INTO ledger_steps (
            conv_id, fp, occ, ts_ms, step_index, model, model_inferred, in_tok, cr_tok, out_tok, kind
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(conv_id, fp, occ) DO UPDATE SET
            model = excluded.model, model_inferred = excluded.model_inferred
        `),
        getConvSteps: conn.prepare(`
          SELECT ts_ms, step_index, model, model_inferred, in_tok, cr_tok, out_tok, kind
          FROM ledger_steps WHERE conv_id = ? AND ts_ms >= ?
          ORDER BY ts_ms, step_index, occ
        `),
        getAllStepsSince: conn.prepare(`
          SELECT conv_id, ts_ms, step_index, model, model_inferred, in_tok, cr_tok, out_tok, kind
          FROM ledger_steps WHERE ts_ms >= ? AND (in_tok > 0 OR cr_tok > 0 OR out_tok > 0)
          ORDER BY ts_ms, step_index, occ
        `),
        pruneSteps: conn.prepare('DELETE FROM ledger_steps WHERE ts_ms < ?'),
        pruneConvs: conn.prepare(`
          DELETE FROM ledger_conversations
          WHERE last_seen_at_ms < ?
            AND NOT EXISTS (SELECT 1 FROM ledger_steps s WHERE s.conv_id = ledger_conversations.conv_id)
        `),
        countConvs: conn.prepare('SELECT COUNT(*) AS c FROM ledger_conversations'),
        countSteps: conn.prepare('SELECT COUNT(*) AS c FROM ledger_steps WHERE in_tok > 0 OR cr_tok > 0 OR out_tok > 0'),
        getDataVersion: conn.prepare('PRAGMA data_version'),
      };
      db = conn;
      return db;
    } catch {
      try { conn?.close(); } catch {}
      return null;
    }
  }

  function runInImmediateTx(fn, deadline = Infinity) {
    const conn = initDb();
    if (!conn) return null;
    let begun = false;
    try {
      conn.exec('BEGIN IMMEDIATE');
      begun = true;
      const value = fn();
      if (value === null || (deadline !== Infinity && performance.now() >= deadline)) {
        conn.exec('ROLLBACK');
        return null;
      }
      conn.exec('COMMIT');
      return value;
    } catch {
      if (begun) {
        try { conn.exec('ROLLBACK'); } catch {}
      }
      return null;
    }
  }

  function signaturesMatch(id, batch) {
    if (batch.unversioned) return false;
    if (batch.sig || batch.companionSig) {
      const existing = stmts.getConv.get(id);
      if (!existing || (batch.sig && batch.sig !== existing.sig) ||
          (batch.companionSig && batch.companionSig !== existing.companion_sig)) return false;
    }
    for (const [file, sig] of batch.sourceSigs) {
      if (!sig || stmts.getSource.get(id, file)?.sig !== sig) return false;
    }
    return true;
  }

  function readArchivedSteps(id, cutoffMs) {
    if (!initDb()) return [];
    try {
      return stmts.getConvSteps.all(id, cutoffMs).map(rowToStep);
    } catch {
      return [];
    }
  }

  function readConversation(id, cutoffMs) {
    const pending = pendingWrites.get(id);
    const archived = readArchivedSteps(id, pending ? 0 : cutoffMs);
    if (!pending) return billableSince(archived, cutoffMs);
    const steps = resolveInheritedTranscriptModels(mergeTranscriptSteps(archived, pending.steps));
    return billableSince(steps, Math.max(cutoffMs, pending.nowMs - retentionMs));
  }

  function writeBatch(id, batch, deadline = Infinity) {
    const minKeepMs = Math.max(0, batch.nowMs - retentionMs);
    if (!initDb()) return null;
    try {
      if (signaturesMatch(id, batch)) {
        return { changed: false, steps: billableSince(readArchivedSteps(id, minKeepMs), minKeepMs) };
      }
    } catch {
      return null;
    }
    // A concurrent sidecar may have committed a matching snapshot since the read check.
    return runInImmediateTx(() => {
      if (signaturesMatch(id, batch)) {
        return { changed: false, steps: billableSince(readArchivedSteps(id, minKeepMs), minKeepMs) };
      }
      const archived = stmts.getConvSteps.all(id, 0).map(rowToStep);
      const unchanged = new Set(archived);
      const merged = resolveInheritedTranscriptModels(mergeTranscriptSteps(archived, batch.steps));
      const occurrences = new Map();
      let changed = false;
      for (const step of merged) {
        if (step.tsMs < minKeepMs) continue;
        const fp = transcriptStepFingerprint(step);
        const occ = occurrences.get(fp) ?? 0;
        occurrences.set(fp, occ + 1);
        if (unchanged.has(step)) continue;
        if (deadline !== Infinity && performance.now() >= deadline) return null;
        const kind = step.type === 'CHECKPOINT' ? KIND_CHECKPOINT : KIND_PLANNER;
        const source = step.modelSource === 'explicit' ? MODEL_SOURCE_EXPLICIT
          : step.modelSource === 'legacy' ? MODEL_SOURCE_LEGACY : MODEL_SOURCE_INHERITED;
        stmts.upsertStep.run(
          id, fp, occ, step.tsMs, step.stepIndex, step.model, source,
          step.input_tokens, step.cache_read_tokens, step.output_tokens, kind,
        );
        changed = true;
      }
      stmts.upsertConv.run(id, batch.sig, batch.companionSig, batch.nowMs);
      for (const [file, sig] of batch.sourceSigs) stmts.upsertSource.run(id, file, sig);
      return { changed, steps: billableSince(merged, minKeepMs) };
    }, deadline);
  }

  function schedulePendingDrain() {
    if (closed || pendingWrites.size === 0 || pendingRetryTimer !== null) return;
    pendingRetryTimer = setTimeout(() => {
      pendingRetryTimer = null;
      drainPendingWrites();
      schedulePendingDrain();
    }, 2_000);
    pendingRetryTimer.unref?.();
  }

  function discardCommittedRecoveryFiles() {
    if (pendingWrites.size > 0) return;
    pendingNeedsRecoveryFile = false;
    for (const file of recoveryFiles) {
      try {
        fs.unlinkSync(file);
      } catch (err) {
        if (err.code !== 'ENOENT') continue;
      }
      recoveryFiles.delete(file);
    }
  }

  function drainPendingWrites(deadline = Infinity) {
    if (closed) return false;
    let processed = 0;
    for (const [id, batch] of pendingWrites) {
      if (performance.now() >= deadline) return false;
      if (processed >= RETRY_BATCH_SIZE) return true;
      const result = writeBatch(id, batch, deadline);
      if (!result) return false;
      pendingWrites.delete(id);
      if (result.changed) revision += 1;
      processed += 1;
    }
    discardCommittedRecoveryFiles();
    return false;
  }

  function persistPendingWrites() {
    if (!pendingNeedsRecoveryFile || pendingWrites.size === 0) return;
    const snapshot = [...pendingWrites].map(([id, batch]) => [id, {
      ...batch,
      steps: stepsForRecovery(batch.steps, batch.nowMs - retentionMs),
      sourceSigs: [...batch.sourceSigs],
    }]);
    // Separate immutable files let multiple sidecars save and replay without
    // overwriting a snapshot that another process has already read.
    const file = path.join(dataDir, `${PENDING_FILE_PREFIX}${randomUUID()}.json`);
    const temporary = `${file}.tmp`;
    fs.mkdirSync(dataDir, { recursive: true });
    try {
      fs.writeFileSync(temporary, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(temporary, file);
    } catch (err) {
      try { fs.unlinkSync(temporary); } catch {}
      throw err;
    }
    recoveryFiles.add(file);
    pendingNeedsRecoveryFile = false;
  }

  function loadPendingWrites() {
    let names;
    try { names = fs.readdirSync(dataDir); } catch { return; }
    const nowMs = Date.now();
    for (const name of names) {
      if (!name.startsWith(PENDING_FILE_PREFIX) || !name.endsWith('.json')) continue;
      const file = path.join(dataDir, name);
      try {
        const rows = JSON.parse(fs.readFileSync(file, 'utf8')).map(([id, batch]) => {
          const steps = batch.steps.map(normalizeStepForLedger);
          const sourceSigs = new Map(batch.sourceSigs);
          if (normalizeConversationId(id) !== id || !id || !Number.isFinite(batch.nowMs) ||
              typeof batch.sig !== 'string' || typeof batch.companionSig !== 'string' ||
              steps.some((step) => !step) ||
              [...sourceSigs].some(([source, sig]) => typeof source !== 'string' || typeof sig !== 'string')) {
            throw new Error('Invalid usage ledger recovery record');
          }
          return [id, {
            ...batch,
            steps,
            sourceSigs,
            unversioned: true,
            nowMs: Math.max(nowMs, batch.nowMs),
          }];
        });
        for (const [id, batch] of rows) {
          pendingWrites.set(id, mergeBatches(pendingWrites.get(id), batch));
        }
        recoveryFiles.add(file);
      } catch {
        // Leave unreadable snapshots intact.
      }
    }
  }

  function ingestBatch(id, batch, includeSteps = true) {
    const cutoffMs = Math.max(0, batch.nowMs - retentionMs);
    if (closed) return { changed: false, steps: billableSince(resolveInheritedTranscriptModels(batch.steps), cutoffMs) };
    // While a retry is scheduled, queue new inputs without asking SQLite for another lock.
    const pending = pendingWrites.get(id);
    const combined = mergeBatches(pending, batch);
    if (pendingRetryTimer === null) {
      const result = writeBatch(id, combined);
      if (result) {
        pendingWrites.delete(id);
        discardCommittedRecoveryFiles();
        if (result.changed) revision += 1;
        return result;
      }
    }
    pendingWrites.set(id, combined);
    pendingNeedsRecoveryFile = true;
    revision += 1;
    schedulePendingDrain();
    return { changed: false, steps: includeSteps ? readConversation(id, cutoffMs) : [] };
  }

  function ingestConversation(convId, steps = [], sig = '', nowMs = Date.now(), { companionSig = '' } = {}) {
    const id = normalizeConversationId(convId);
    if (!id) return { changed: false, steps: [] };
    const batch = { sig, companionSig, sourceSigs: new Map(), unversioned: !sig && !companionSig, nowMs };
    if (!batch.unversioned && initDb()) {
      const pending = pendingWrites.get(id);
      const alreadyQueued = pending && (!sig || sig === pending.sig) && (!companionSig || companionSig === pending.companionSig);
      try {
        if (alreadyQueued || signaturesMatch(id, batch)) {
          return { changed: false, steps: readConversation(id, Math.max(0, nowMs - retentionMs)) };
        }
      } catch {}
    }
    batch.steps = Array.from(steps ?? [], normalizeStepForLedger).filter(Boolean);
    if (batch.steps.length === 0 && batch.unversioned && !pendingWrites.has(id)) {
      return { changed: false, steps: readConversation(id, Math.max(0, nowMs - retentionMs)) };
    }
    return ingestBatch(id, batch);
  }

  function syncTranscriptEntry(id, entry, nowMs = Date.now(), includeSteps = true) {
    const conn = initDb();
    const pending = pendingWrites.get(id);
    const hasChangedSource = entry.sources.some(({ filePath, sig }) => {
      if (pending?.sourceSigs.get(filePath) === sig) return false;
      try {
        return !conn || stmts.getSource.get(id, filePath)?.sig !== sig;
      } catch {
        return true;
      }
    });
    // A changed short transcript can introduce a new checkpoint while its
    // unchanged companion still holds the only preceding model evidence.
    const batch = hasChangedSource ? readTranscriptEntry(entry) : null;
    if (!batch?.sourceSigs.size) {
      const steps = includeSteps ? readConversation(id, Math.max(0, nowMs - retentionMs)) : [];
      return { changed: false, steps };
    }
    return ingestBatch(id, {
      steps: batch.steps.map(normalizeStepForLedger).filter(Boolean),
      sourceSigs: batch.sourceSigs,
      sig: batch.sourceSigs.get(entry.filePath) || '',
      companionSig: batch.sourceSigs.get(entry.companionFullPath) || '',
      unversioned: false,
      nowMs,
    }, includeSteps);
  }

  function resolveDirs() {
    return Array.isArray(appDataDirs) ? appDataDirs : findAppDataDirs();
  }

  function syncConversationById(convId, nowMs = Date.now()) {
    const id = normalizeConversationId(convId);
    if (!id) return false;
    const entry = resolveConversationTranscriptFile(resolveDirs(), convId);
    return Boolean(entry && syncTranscriptEntry(id, entry, nowMs, false).changed);
  }

  function syncAllConversations(nowMs = Date.now()) {
    const minKeepMs = nowMs - retentionMs;
    const uniqueFiles = collectUniqueTranscriptFiles(resolveDirs());
    let syncedCount = 0;
    for (const [id, entry] of uniqueFiles) {
      if (entry.effectiveMtimeMs >= minKeepMs && syncTranscriptEntry(id, entry, nowMs, false).changed) syncedCount += 1;
    }
    pruneExpired(nowMs);
    return syncedCount;
  }

  function pruneExpired(nowMs = Date.now()) {
    const minKeepMs = nowMs - retentionMs;
    const changed = runInImmediateTx(() =>
      stmts.pruneSteps.run(minKeepMs).changes + stmts.pruneConvs.run(minKeepMs).changes > 0,
    );
    if (changed) revision += 1;
    return Boolean(changed);
  }

  function getConversationMeta(convId) {
    const id = normalizeConversationId(convId);
    if (!id || !initDb()) return null;
    try {
      return stmts.getConv.get(id) || null;
    } catch {
      return null;
    }
  }

  function hasConversation(convId) {
    return Boolean(getConversationMeta(convId));
  }

  function getConversationSteps(convId, minCutoffMs = 0) {
    const id = normalizeConversationId(convId);
    return id ? readConversation(id, Math.max(0, Math.trunc(minCutoffMs))) : [];
  }

  /** Include queued snapshots as well as persisted records for conversations deleted from disk. */
  function getDeletedSteps(processedConvIds = new Set(), minCutoffMs = 0) {
    const seen = new Set(Array.from(processedConvIds ?? [], normalizeConversationId));
    const cutoffMs = Math.max(0, Math.trunc(minCutoffMs));
    const steps = [];
    if (initDb()) {
      try {
        for (const row of stmts.getAllStepsSince.all(cutoffMs)) {
          if (!seen.has(row.conv_id) && !pendingWrites.has(row.conv_id)) steps.push(rowToStep(row));
        }
      } catch {
        // Pending steps remain available even if the archive cannot currently be read.
      }
    }
    for (const id of pendingWrites.keys()) {
      if (!seen.has(id)) {
        for (const step of readConversation(id, cutoffMs)) steps.push(step);
      }
    }
    return steps;
  }

  function getRevision() {
    if (!initDb()) return revision;
    try {
      return `${revision}:${stmts.getDataVersion.get()?.data_version ?? 0}`;
    } catch {
      return String(revision);
    }
  }

  function getStats() {
    if (initDb()) {
      try {
        return {
          ledgerFile,
          revision,
          conversationCount: Number(stmts.countConvs.get()?.c || 0),
          totalSteps: Number(stmts.countSteps.get()?.c || 0),
        };
      } catch {}
    }
    return { ledgerFile, revision, conversationCount: 0, totalSteps: 0 };
  }

  function flush({ budgetMs = FLUSH_BUDGET_MS } = {}) {
    if (closed) return;
    if (pendingRetryTimer !== null) {
      clearTimeout(pendingRetryTimer);
      pendingRetryTimer = null;
    }
    const deadline = performance.now() + Math.max(0, budgetMs);
    while (drainPendingWrites(deadline)) {}
    schedulePendingDrain();
    persistPendingWrites();
  }

  function stop() {
    persistPendingWrites();
    closed = true;
    if (pendingRetryTimer !== null) {
      clearTimeout(pendingRetryTimer);
      pendingRetryTimer = null;
    }
    if (db) {
      try { db.close(); } catch {}
      db = null;
      stmts = null;
    }
  }

  loadPendingWrites();
  if (recoveryFiles.size > 0) flush();

  return {
    ledgerFile,
    getRevision,
    getStats,
    getConversationMeta,
    hasConversation,
    ingestConversation,
    syncTranscriptEntry,
    syncConversationById,
    syncAllConversations,
    getConversationSteps,
    getDeletedSteps,
    pruneExpired,
    flush,
    stop,
  };
}
