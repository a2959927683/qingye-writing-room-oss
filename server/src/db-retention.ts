import { existsSync } from "node:fs";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { listKnownTenantIds, runWithTenant, tenantDbFile } from "./tenant.js";
import type { DatabaseSync } from "node:sqlite";
import { getDb } from "./db.js";

const RECEIPT_TTL_DAYS = 7;
const TASK_TEXT_TTL_DAYS = 30;
const DEFAULT_MAX_SNAPSHOTS_PER_LINE = 50;
const SWEEP_INTERVAL_MS = 30 * 60 * 1000;

export interface RetentionReport {
  deletedReceipts: number;
  clearedTaskTexts: number;
  deletedSnapshots: number;
}

let retentionController: AbortController | null = null;
let retentionTimer: ReturnType<typeof setInterval> | null = null;

export function runRetentionSweep(
  options: { db?: DatabaseSync; now?: Date; maxSnapshotsPerLine?: number } = {},
): RetentionReport {
  const db = options.db ?? getDb();
  const now = options.now ?? new Date();
  const maxSnapshots = options.maxSnapshotsPerLine ?? DEFAULT_MAX_SNAPSHOTS_PER_LINE;
  const receiptCutoff = new Date(now.getTime() - RECEIPT_TTL_DAYS * 86_400_000).toISOString();
  const taskCutoff = new Date(now.getTime() - TASK_TEXT_TTL_DAYS * 86_400_000).toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const r1 = db
      .prepare(
        `DELETE FROM created_records
         WHERE kind IN ('chapter_save', 'chapter_departure', 'chapter_conflict') AND created_at < ?`,
      )
      .run(receiptCutoff);

    const r2 = db
      .prepare(
        `UPDATE tasks SET text = ''
         WHERE status IN ('complete', 'stopped', 'failed', 'truncated', 'interrupted')
           AND text != '' AND COALESCE(finished_at, updated_at, created_at) < ?`,
      )
      .run(taskCutoff);

    const r3 = db
      .prepare(
        `DELETE FROM context_snapshots
         WHERE proposal_id IN (
           SELECT proposal_id FROM (
             SELECT proposal_id,
               ROW_NUMBER() OVER (PARTITION BY book_id, line_id ORDER BY created_at DESC, rowid DESC) AS rn
             FROM context_snapshots
           ) WHERE rn > ?
         )`,
      )
      .run(maxSnapshots);

    db.exec("COMMIT");
    return {
      deletedReceipts: Number(r1.changes ?? 0),
      clearedTaskTexts: Number(r2.changes ?? 0),
      deletedSnapshots: Number(r3.changes ?? 0),
    };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }
}

export function checkpointWal(db: DatabaseSync = getDb()): void {
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } catch {

  }
}

export async function sweepTenantDatabases(signal?: AbortSignal): Promise<void> {
  for (const tenantId of listKnownTenantIds()) {

    await yieldToEventLoop();
    if (signal?.aborted) return;
    if (!existsSync(tenantDbFile(tenantId))) continue;
    try {
      runWithTenant(tenantId, () => {
        const db = getDb();
        runRetentionSweep({ db });

        db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      });
    } catch (error) {
      console.error("[retention] 租户定时清理失败", tenantId, error);
    }
  }
}

export function startRetentionScheduler(intervalMs = SWEEP_INTERVAL_MS): void {
  if (retentionTimer) return;
  const controller = new AbortController();
  retentionController = controller;
  let busy = false;
  retentionTimer = setInterval(async () => {
    if (busy || controller.signal.aborted) return;
    busy = true;
    try {
      await sweepTenantDatabases(controller.signal);
    } catch (error) {
      console.error("[retention] 定时清理失败", error);
    } finally {
      busy = false;
    }
  }, intervalMs);
  retentionTimer.unref();
}

export function stopRetentionScheduler(): void {
  if (!retentionTimer) return;
  clearInterval(retentionTimer);
  retentionTimer = null;
  retentionController?.abort();
  retentionController = null;
}
