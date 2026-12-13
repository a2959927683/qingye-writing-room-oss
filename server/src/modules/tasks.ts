import { randomBytes } from "node:crypto";
import type { TaskKind, TaskStatus, WriteTask } from "../../../shared/types.js";
import {
  getDb,
  getTaskRow,
  insertTask,
  runningTaskForChapter,
  updateTask,
  type TaskLane,
  type TaskRow,
} from "../db.js";
import {
  isAppError,
  isPermanentAiErrorCode,
  isTransientAiErrorCode,
} from "../errors.js";
import { AiError } from "./ai.js";
import { publish } from "./events.js";
import { assertBookId, assertChapterId, assertLineId, outsideBookLock } from "./storage.js";
import { currentTenantId, runWithTenant, tenantScopeKey } from "../tenant.js";
import { registerShutdownDrainer } from "../shutdown.js";

export type { TaskKind } from "../../../shared/types.js";

export interface WriteJobOutcome {
  text: string;
  firstTokenMs: number;
  status: "complete" | "stopped" | "failed" | "truncated";
  error: { code: string; message: string } | null;
}

export interface WriteJobInput {
  bookId: string;
  lineId: string;
  chapterId: string;
  chapterTitle: string;
  targetWords: number;
  kind?: TaskKind;
  lane?: TaskLane;
  inputDigest?: string | null;
  taskKind?: string;
  initialText?: string;
  onStart?: (taskId: string) => string;
  run: (hooks: {
    onDelta: (delta: string, fullText: string) => void;
    signal: AbortSignal;
  }) => Promise<{ text: string; firstTokenMs: number; stopReason?: string | null }>;

  onFinish: (outcome: WriteJobOutcome, taskId: string, proposalId: string | null) => string | null;
  // Queue owners must settle even if the proposal or context snapshot could not be persisted.
  onSettled?: (taskId: string, status: WriteJobOutcome["status"], proposalId: string | null, error: WriteJobOutcome["error"]) => void;
}

interface LiveJob {
  controller: AbortController;
  stopRequested: boolean;
  settled?: boolean;
  input: WriteJobInput;
  eventTaskKind?: string;
  proposalId: string | null;
  firstTokenMs: number | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  text: string;
  tenantId: string;
  done?: Promise<void>;
}

const live = new Map<string, LiveJob>();
let finalWriteFailed = false;
const STOPPABLE_WRITE_KINDS = new Set<string>(["write", "prewrite", "batch_write"]);

function newTaskId(): string {
  return `task_${randomBytes(8).toString("hex")}`;
}

function rowToTask(row: TaskRow): WriteTask {
  return {
    id: row.id,
    bookId: row.book_id,
    chapterId: row.chapter_id ?? "",
    proposalId: row.proposal_id ?? "",
    status: row.status,
    text: row.text,
    error:
      row.error_code && row.error_message
        ? { code: row.error_code, message: row.error_message }
        : null,
    firstTokenMs: row.first_token_ms,
    stopReason: row.stop_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getTask(id: string): WriteTask | null {
  const row = getTaskRow(id);
  return row ? rowToTask(row) : null;
}

export function activeTaskForChapter(
  bookId: string,
  lineId: string,
  chapterId: string,
  kind: TaskKind = "write",
): WriteTask | null {
  const row = runningTaskForChapter(bookId, lineId, chapterId, kind);
  return row ? rowToTask(row) : null;
}

export function activeWriteTask(
  bookId: string,
  lineId: string,
  chapterId: string,
): WriteTask | null {
  return activeTaskForChapter(bookId, lineId, chapterId, "write");
}

export function writeTaskConflict(
  bookId: string,
  lineId: string,
  chapterId: string,
): WriteTask | null {
  return activeWriteTask(bookId, lineId, chapterId);
}

function finishTask(
  taskId: string,
  status: TaskStatus,
  patch: Partial<TaskRow> = {},
): TaskRow | null {
  const liveJob = live.get(taskId);
  const rowBefore = getTaskRow(taskId);
  const eventTaskKind =
    liveJob?.eventTaskKind ??
    (rowBefore && rowBefore.kind !== "write" ? rowBefore.kind : undefined);
  updateTask(taskId, {
    status,
    updated_at: new Date().toISOString(),
    finished_at: new Date().toISOString(),
    ...patch,
  });
  const row = getTaskRow(taskId);
  if (row) {
    publish(row.book_id, "task", {
      taskId,
      chapterId: row.chapter_id,
      lineId: row.line_id,
      status: row.status,
      error: row.error_code,
      ...(eventTaskKind ? { taskKind: eventTaskKind } : {}),
    });
  }
  return row;
}

export function startWriteTask(input: WriteJobInput): WriteTask {
  const now = new Date().toISOString();
  const taskId = newTaskId();
  const resolvedKind: TaskKind =
    input.kind ??
    (input.taskKind === "prewrite" || input.taskKind === "batch_write"
      ? input.taskKind
      : "write");
  const resolvedLane: TaskLane =
    input.lane ??
    (resolvedKind === "prewrite" || resolvedKind === "batch_write"
      ? "background"
      : "foreground");
  const eventTaskKind =
    input.taskKind ?? (resolvedKind !== "write" ? resolvedKind : undefined);
  const row: TaskRow = {
    id: taskId,
    book_id: input.bookId,
    line_id: input.lineId,
    kind: resolvedKind,
    chapter_id: input.chapterId,
    proposal_id: null,
    status: "running",
    lane: resolvedLane,
    retry_count: 0,
    stop_reason: null,
    input_digest: input.inputDigest ?? null,
    error_code: null,
    error_message: null,
    first_token_ms: null,
    text: input.initialText ?? "",
    created_at: now,
    started_at: now,
    updated_at: now,
    finished_at: null,
  };
  insertTask(row);
  let proposalId: string | null = null;
  try {
    proposalId = input.onStart?.(taskId) ?? null;
    if (proposalId) updateTask(taskId, { proposal_id: proposalId });
  } catch {
    const failed = finishTask(taskId, "failed", {
      error_code: "draft_save_failed",
      error_message: "未能建立这份草稿，写章还未开始，请重试",
    });
    return rowToTask(failed ?? row);
  }
  const job: LiveJob = {
    controller: new AbortController(),
    stopRequested: false,
    input,
    eventTaskKind,
    proposalId,
    firstTokenMs: null,
    text: row.text,
    flushTimer: null,
    tenantId: currentTenantId(),
  };
  live.set(taskId, job);
  publish(input.bookId, "task", {
    taskId,
    chapterId: input.chapterId,
    lineId: input.lineId,
    status: "running",
    ...(eventTaskKind ? { taskKind: eventTaskKind } : {}),
  });

  job.done = outsideBookLock(() => runJob(taskId, job));
  void job.done;
  return rowToTask({ ...row, proposal_id: proposalId });
}

function flushTask(taskId: string, job: LiveJob): void {
  if (job.flushTimer) clearTimeout(job.flushTimer);
  job.flushTimer = null;
  updateTask(taskId, {
    text: job.text,
    first_token_ms: job.firstTokenMs,
    updated_at: new Date().toISOString(),
  });
}

function settleWriteTask(
  taskId: string,
  job: LiveJob,
  status: WriteJobOutcome["status"],
  stopReason: string | null,
  error: WriteJobOutcome["error"],
): TaskRow | null {
  if (job.settled) return getTaskRow(taskId);
  job.settled = true;
  let proposalId = job.proposalId;
  try {
    flushTask(taskId, job);
    try {
      proposalId = job.input.onFinish({
        text: job.text, firstTokenMs: job.firstTokenMs ?? 0, status, error,
      }, taskId, job.proposalId);
    } catch (caught) {
      status = "failed";
      error = isAppError(caught) && caught.code === "context_snapshot_failed"
        ? { code: caught.code, message: caught.message }
        : { code: "draft_save_failed", message: "草稿暂时存不上，已写文字仍在这次任务中，请先恢复草稿" };
    }
    return finishTask(taskId, status, {
      text: job.text, first_token_ms: job.firstTokenMs, proposal_id: proposalId, stop_reason: stopReason,
      error_code: error?.code ?? null, error_message: error?.message ?? null,
    });
  } catch {
    status = "failed";
    error = { code: "task_save_failed", message: "任务状态保存失败，请检查磁盘空间并重新打开写作室" };
    try {
      return finishTask(taskId, status, {
        text: job.text, proposal_id: proposalId, error_code: error.code, error_message: error.message,
      });
    } catch {
      finalWriteFailed = true;
      console.error("[tasks] 无法写入最终任务状态", taskId);
      return null;
    }
  } finally {
    job.input.onSettled?.(taskId, status, proposalId, error);
  }
}

const OUTPUT_LIMIT_ERROR = {
  code: "write_truncated",
  message: "模型达到单次输出上限而截断，内容可能未写完，可点“接着写”继续",
};

async function runJob(taskId: string, job: LiveJob): Promise<void> {
  const startedAt = Date.now();
  try {
    const result = await job.input.run({
      signal: job.controller.signal,
      onDelta: (delta, fullText) => {
        if (job.stopRequested) return;
        job.text = fullText;
        if (job.firstTokenMs === null) {
          job.firstTokenMs = Date.now() - startedAt;
          flushTask(taskId, job);
        } else if (!job.flushTimer) {
          job.flushTimer = setTimeout(() => {
            try { flushTask(taskId, job); }
            catch { console.error("[tasks] 暂存失败，将在任务结束时重试", taskId); }
          }, 900);
        }
        publish(job.input.bookId, "task", {
          taskId,
          chapterId: job.input.chapterId,
          lineId: job.input.lineId,
          status: "running",
          delta,
          length: fullText.length,
          ...(job.input.taskKind ? { taskKind: job.input.taskKind } : {}),
        });
      },
    });
    if (job.stopRequested) return;
    job.text = result.text || job.text;
    job.firstTokenMs ??= result.firstTokenMs;
    const reason = result.stopReason ?? null;
    const truncated = reason === "length" || reason === "max_tokens";
    settleWriteTask(taskId, job, truncated ? "truncated" : "complete", reason, truncated ? OUTPUT_LIMIT_ERROR : null);
  } catch (error) {
    if (job.stopRequested) return;
    const aiError = error instanceof AiError ? error : null;
    settleWriteTask(taskId, job, "failed", "error", {
      code: aiError?.code ?? "write_failed",
      message: aiError?.message ?? "写这一章的时候出错了，请稍后重试",
    });
  } finally {
    live.delete(taskId);
  }
}

export function stopWriteTask(taskId: string): WriteTask | null {
  const row = getTaskRow(taskId);
  if (!row || !STOPPABLE_WRITE_KINDS.has(row.kind)) return null;
  if (row.status !== "running" && row.status !== "queued") return rowToTask(row);
  const job = live.get(taskId);
  let finished: TaskRow | null;
  if (job) {
    job.stopRequested = true;
    job.controller.abort();
    finished = settleWriteTask(taskId, job, "stopped", "aborted", null);
  } else {
    finished = finishTask(taskId, "stopped", { stop_reason: "aborted" });
  }
  return finished ? rowToTask(finished) : null;
}

export function preemptBackgroundWrites(
  bookId: string,
  lineId: string,
  chapterId?: string,
): number {
  assertBookId(bookId);
  assertLineId(lineId);
  if (chapterId !== undefined) assertChapterId(chapterId);

  const rows = (chapterId !== undefined
    ? getDb()
        .prepare(
          "SELECT * FROM tasks WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND kind = 'prewrite' AND status IN ('queued', 'running')",
        )
        .all(bookId, lineId, chapterId)
    : getDb()
        .prepare(
          "SELECT * FROM tasks WHERE book_id = ? AND line_id = ? AND kind = 'prewrite' AND status IN ('queued', 'running')",
        )
        .all(bookId, lineId)) as unknown as TaskRow[];

  let aborted = 0;
  for (const row of rows) {
    const stopped = stopWriteTask(row.id);
    if (stopped && stopped.status !== "running" && stopped.status !== "queued") {
      aborted += 1;
    }
  }

  const queuePrefix = tenantScopeKey(
    chapterId !== undefined
      ? `prewrite::${bookId}::${lineId}::${chapterId}`
      : `prewrite::${bookId}::${lineId}::`,
  );
  for (let i = backgroundQueue.length - 1; i >= 0; i -= 1) {
    const item = backgroundQueue[i]!;
    const matches = chapterId !== undefined
      ? item.scopedKey === queuePrefix || item.scopedKey.startsWith(`${queuePrefix}::`)
      : item.scopedKey.startsWith(queuePrefix);
    if (matches) {
      backgroundQueue.splice(i, 1);
      backgroundPending.delete(item.scopedKey);
      aborted += 1;
    }
  }

  return aborted;
}

export const BACKGROUND_CONCURRENCY = 2;

export const BACKGROUND_RETRY_DELAYS = [30_000, 120_000] as const;

const NON_RETRYABLE_RELAY_STATUS = /(?:HTTP\s*|（|\()4(?!29)\d\d(?:）|\)|\b)/i;

export function isTransientBackgroundError(error: unknown): boolean {
  if (!isAppError(error)) return false;
  if (isPermanentAiErrorCode(error.code)) return false;
  if (!isTransientAiErrorCode(error.code)) return false;
  if (error.code === "relay_error") {
    if (error.status >= 400 && error.status < 500 && error.status !== 429) return false;
    const detailStatus = error.details?.httpStatus;
    if (
      typeof detailStatus === "number" &&
      detailStatus >= 400 &&
      detailStatus < 500 &&
      detailStatus !== 429
    ) {
      return false;
    }
    if (NON_RETRYABLE_RELAY_STATUS.test(error.message)) return false;
  }
  return true;
}

let backgroundDraining = false;
const pendingRetryCancels = new Set<() => void>();

function defaultSleep(ms: number): Promise<void> {
  if (backgroundDraining) return Promise.resolve();
  return new Promise((resolve) => {
    const cancel = () => {
      clearTimeout(timer);
      pendingRetryCancels.delete(cancel);
      resolve();
    };
    const timer = setTimeout(() => {
      pendingRetryCancels.delete(cancel);
      resolve();
    }, ms);
    timer.unref?.();
    pendingRetryCancels.add(cancel);
  });
}

export async function retryBackgroundTransient<T>(
  run: () => Promise<T>,
  options: {
    delays?: readonly number[];
    onWait?: (ms: number, error: unknown, attempt: number) => void;
    sleepFn?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const delays = options.delays ?? BACKGROUND_RETRY_DELAYS;
  const waitFn = options.sleepFn ?? defaultSleep;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (backgroundDraining || !isTransientBackgroundError(error) || attempt === delays.length) throw error;
      const waitMs = delays[attempt] ?? 0;
      if (waitMs > 0) {
        options.onWait?.(waitMs, error, attempt + 1);
        await waitFn(waitMs);
        if (backgroundDraining) throw error;
      }
    }
  }
  throw lastError;
}

interface BackgroundItem {
  scopedKey: string;
  tenantId: string;
  run: () => Promise<void>;
}

const backgroundQueue: BackgroundItem[] = [];
const backgroundActive = new Set<string>();
const backgroundPending = new Set<string>();
const backgroundPromises = new Set<Promise<void>>();

function drainBackground(): void {
  while (backgroundActive.size < BACKGROUND_CONCURRENCY && backgroundQueue.length > 0) {
    const item = backgroundQueue.shift()!;
    backgroundPending.delete(item.scopedKey);
    backgroundActive.add(item.scopedKey);
    const runPromise = Promise.resolve()
      .then(() => runWithTenant(item.tenantId, item.run))
      .catch((error: unknown) => {

        console.error(`[tasks] 后台任务 ${item.scopedKey} 没有正常收尾`, error);
      })
      .finally(() => {
        backgroundPromises.delete(runPromise);
        backgroundActive.delete(item.scopedKey);
        drainBackground();
      });
    backgroundPromises.add(runPromise);
  }
}

export function scheduleBackground(key: string, run: () => Promise<void>): boolean {
  const tenantId = currentTenantId();
  const scopedKey = tenantScopeKey(key, tenantId);
  if (backgroundActive.has(scopedKey)) return false;
  const queued = backgroundQueue.find((item) => item.scopedKey === scopedKey);
  if (queued) {
    queued.run = run;
    return false;
  }
  backgroundPending.add(scopedKey);
  backgroundQueue.push({ scopedKey, tenantId, run });
  drainBackground();
  return true;
}

export function abortWriteTaskForShutdown(taskId: string): void {
  const job = live.get(taskId);
  if (!job) return;
  try {
    runWithTenant(job.tenantId, () => stopWriteTask(taskId));
  } catch {

  }
  if (!job.controller.signal.aborted) job.controller.abort();
}

export async function drainWriteTasks(): Promise<void> {
  backgroundDraining = true;
  backgroundQueue.length = 0;
  backgroundPending.clear();
  for (const cancel of [...pendingRetryCancels]) cancel();
  const activeWrites = [...live.entries()].map(([id, job]) => {
    abortWriteTaskForShutdown(id);
    return job.done;
  });
  try {
    await Promise.allSettled(activeWrites);

    while (backgroundPromises.size > 0) await Promise.allSettled([...backgroundPromises]);
    if (finalWriteFailed) throw new Error("写作任务未能写入最终状态");
  } finally {
    backgroundDraining = false;
  }
}
registerShutdownDrainer("tasks", drainWriteTasks);
