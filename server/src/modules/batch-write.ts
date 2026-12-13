import { randomBytes } from "node:crypto";
import fs from "node:fs";
import type { BatchWriteItemStatus, BatchWriteItemView, BatchWriteJobStatus, BatchWriteJobView, Chapter, Framework } from "../../../shared/types.js";
import { deleteBatchWritesForScope, getActiveBatchWriteJob as getActiveBatchWriteJobRow, getBatchWriteJob, getDb, getProposalRow, insertBatchWriteItems, insertBatchWriteJob, listBatchWriteItems, listBatchWriteJobs, updateBatchWriteItem, updateBatchWriteJob, type BatchWriteItemRow, type BatchWriteJobRow } from "../db.js";
import { registerShutdownDrainer } from "../shutdown.js";
import { AppError } from "../errors.js";
import { getBookSettings } from "./books.js";
import { publish } from "./events.js";
import { allChapters, readFramework } from "./framework.js";
import { readChapterBody } from "./manuscript.js";
import { autoAcceptProposal } from "./proposals.js";
import {
  MAIN_LINE,
  assertBookId,
  assertChapterId,
  assertLineId,
  assertLineWritable,
  frameworkFile,
  registerBookPurgeListener,
} from "./storage.js";
import { abortWriteTaskForShutdown, activeWriteTask, preemptBackgroundWrites, stopWriteTask } from "./tasks.js";
import { runQueuedChapterWrite } from "./writing.js";

interface LiveBatchRunner {
  jobId: string;
  bookId: string;
  lineId: string;
  paused: boolean;
  canceled: boolean;
  currentTaskId: string | null;
  done?: Promise<void>;
}

const activeRunners = new Map<string, LiveBatchRunner>();
let initialized = false;

const GLOBAL_PAUSE_ERROR_CODES = new Set<string>([
  "not_configured",
  "invalid_key",
  "rate_limited",
  "rate_limit",
  "insufficient_quota",
]);

function newJobId(): string {
  return `batch_${randomBytes(8).toString("hex")}`;
}

function newItemId(): string {
  return `bitem_${randomBytes(8).toString("hex")}`;
}

function readFrameworkSync(bookId: string, lineId: string): Framework {
  try {
    const raw = fs.readFileSync(frameworkFile(bookId, lineId), "utf8");
    const parsed = JSON.parse(raw) as Framework;
    if (parsed && Array.isArray(parsed.parts)) return parsed;
  } catch {

  }
  return { parts: [] };
}

function chapterIndexMap(framework: Framework): Map<string, { number: number; title: string; chapter: Chapter }> {
  const map = new Map<string, { number: number; title: string; chapter: Chapter }>();
  allChapters(framework).forEach((chapter, idx) => {
    map.set(chapter.id, { number: idx + 1, title: chapter.title, chapter });
  });
  return map;
}

function normalizeJobStatus(raw: string): BatchWriteJobStatus {
  switch (raw) {
    case "queued":
    case "running":
    case "paused":
    case "completed":
    case "canceled":
    case "failed":
      return raw;
    default:
      return "failed";
  }
}

function normalizeItemStatus(raw: string): BatchWriteItemStatus {
  switch (raw) {
    case "pending":
    case "writing":
    case "draft_ready":
    case "auto_adopted":
    case "skipped":
    case "interrupted":
    case "failed":
    case "canceled":
      return raw;
    default:
      return "failed";
  }
}

function buildJobView(job: BatchWriteJobRow, framework: Framework): BatchWriteJobView {
  const map = chapterIndexMap(framework);
  const itemRows = listBatchWriteItems(job.id);
  const items: BatchWriteItemView[] = itemRows.map((item) => {
    const meta = map.get(item.chapter_id);
    return {
      id: item.id,
      jobId: item.job_id,
      chapterId: item.chapter_id,
      chapterNumber: meta?.number ?? item.order_index + 1,
      chapterTitle: meta?.title ?? "未命名章节",
      orderIndex: item.order_index,
      status: normalizeItemStatus(item.status),
      proposalId: item.proposal_id,
      draftId: item.draft_id,
      taskId: item.task_id,
      rollbackCommitHash: item.rollback_commit_hash,
      errorMessage: item.error_message,
      updatedAt: item.updated_at,
    };
  });
  const currentMeta = job.current_chapter_id ? map.get(job.current_chapter_id) : undefined;
  return {
    id: job.id,
    bookId: job.book_id,
    lineId: job.line_id,
    startChapterId: job.start_chapter_id,
    endChapterId: job.end_chapter_id,
    status: normalizeJobStatus(job.status),
    totalCount: job.total_count,
    completedCount: job.completed_count,
    failedCount: job.failed_count,
    currentChapterId: job.current_chapter_id,
    currentChapterNumber: currentMeta?.number ?? null,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    items,
  };
}

function publishBatchEvent(
  view: BatchWriteJobView,
  extra: Record<string, unknown> = {},
): void {
  publish(
    view.bookId,
    "batch_write",
    {
      lineId: view.lineId,
      jobId: view.id,
      status: view.status,
      totalCount: view.totalCount,
      completedCount: view.completedCount,
      failedCount: view.failedCount,
      currentChapterId: view.currentChapterId,
      currentChapterNumber: view.currentChapterNumber,
      ...extra,
    },
    { type: "line", lineId: view.lineId },
  );
}

function recountJob(jobId: string): { completedCount: number; failedCount: number } {
  const items = listBatchWriteItems(jobId);
  let completedCount = 0;
  let failedCount = 0;
  for (const item of items) {
    if (item.status === "draft_ready" || item.status === "auto_adopted") {
      completedCount += 1;
    } else if (item.status === "failed") {
      failedCount += 1;
    }
  }
  return { completedCount, failedCount };
}

function isGlobalPauseError(errorCode?: string, errorMessage?: string): boolean {
  if (errorCode && GLOBAL_PAUSE_ERROR_CODES.has(errorCode)) return true;
  const combined = `${errorCode ?? ""} ${errorMessage ?? ""}`.toLowerCase();
  if (/\b(401|402)\b/.test(combined)) return true;
  if (combined.includes("rate_limit") || combined.includes("rate limited") || combined.includes("限流")) {
    return true;
  }
  return false;
}

function readDraftTextFromProposal(proposalId: string | null): string | null {
  if (!proposalId) return null;
  const row = getProposalRow(proposalId);
  if (!row || row.kind !== "chapter_draft") return null;
  try {
    const parsed = JSON.parse(row.payload_json) as { draft?: { text?: unknown } };
    if (typeof parsed?.draft?.text === "string" && parsed.draft.text.trim()) {
      return parsed.draft.text;
    }
  } catch {

  }
  return null;
}

function purgeBookBatchWrites(bookId: string, lineId?: string): void {
  for (const runner of activeRunners.values()) {
    if (runner.bookId !== bookId) continue;
    if (lineId && runner.lineId !== lineId) continue;
    runner.canceled = true;
    if (runner.currentTaskId) {
      stopWriteTask(runner.currentTaskId);
    }
  }
  deleteBatchWritesForScope(bookId, lineId);
}

export async function drainBatchWrites(): Promise<void> {
  const runners = [...activeRunners.values()];
  for (const runner of runners) {
    runner.paused = true;
    if (runner.currentTaskId) abortWriteTaskForShutdown(runner.currentTaskId);
  }
  await Promise.allSettled(runners.map((runner) => runner.done).filter(Boolean));
}

export function init(): void {
  if (initialized) return;
  initialized = true;
  registerShutdownDrainer("batch-write", drainBatchWrites);
  registerBookPurgeListener((bookId, lineId) => {
    purgeBookBatchWrites(bookId, lineId);
  });
}

init();

export function recoverInterruptedBatchWrites(onlyJob?: string): number {
  const db = getDb();
  const now = new Date().toISOString();
  const runningJobs = db
    .prepare("SELECT id FROM batch_write_jobs WHERE status IN ('running', 'queued')")
    .all() as Array<{ id: string }>;

  if (runningJobs.length === 0) return 0;

  for (const job of runningJobs) {
    if (onlyJob && job.id !== onlyJob) continue;
    for (const item of listBatchWriteItems(job.id)) {
      if (item.status !== "writing") continue;
      const saved = item.task_id ? db.prepare(`
        SELECT p.id,p.status FROM tasks t JOIN proposals p ON p.id=t.proposal_id
        WHERE t.id=? AND t.kind='batch_write' AND p.status IN ('pending','approved')
          AND CASE WHEN json_valid(p.payload_json) THEN json_extract(p.payload_json,'$.draft.status') END = 'complete'
      `).get(item.task_id) : undefined;
      const id = typeof saved?.id === "string" ? saved.id : null;
      updateBatchWriteItem(item.id, {
        status: id ? (saved?.status === "approved" ? "auto_adopted" : "draft_ready") : "interrupted",
        proposal_id: id, draft_id: id, error_message: id ? null : "服务重启，本章生成中断，已写部分可在草稿中查看",
        updated_at: now,
      });
    }
    const counts = recountJob(job.id);
    const remaining = listBatchWriteItems(job.id).some(item => ["pending", "interrupted"].includes(item.status));
    updateBatchWriteJob(job.id, {
      status: remaining ? "paused" : counts.completedCount === 0 && counts.failedCount > 0 ? "failed" : "completed",
      current_chapter_id: null, updated_at: now,
      completed_count: counts.completedCount, failed_count: counts.failedCount,
    });
  }
  return onlyJob ? Number(runningJobs.some(job => job.id === onlyJob)) : runningJobs.length;
}

export interface StartBatchWriteInput {
  startChapterId: string;
  endChapterId: string;
  skipDone?: boolean;
  skipWithBody?: boolean;
}

export async function startBatchWriteJob(
  bookId: string,
  lineId: string = MAIN_LINE,
  input: StartBatchWriteInput,
): Promise<BatchWriteJobView> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(input.startChapterId);
  assertChapterId(input.endChapterId);
  assertLineWritable(bookId, lineId);

  const framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework);
  const startIndex = chapters.findIndex((item) => item.id === input.startChapterId);
  const endIndex = chapters.findIndex((item) => item.id === input.endChapterId);

  if (startIndex < 0 || endIndex < 0) {
    throw new AppError("chapter_not_found", "所选起止章节不在当前框架里", 404);
  }
  if (startIndex > endIndex) {
    throw new AppError("invalid_batch_range", "起始章节不能晚于结束章节，请重新选择范围", 400);
  }

  const skipDone = input.skipDone !== false;
  const skipWithBody = input.skipWithBody !== false;

  const sliced: Array<{ chapter: Chapter; number: number; skipped: boolean }> = [];
  for (let idx = startIndex; idx <= endIndex; idx += 1) {
    const chapter = chapters[idx]!;
    const number = idx + 1;
    let skipped = false;
    if (skipDone && chapter.status === "done") {
      skipped = true;
    } else if (skipWithBody) {
      const body = await readChapterBody(bookId, chapter.id, lineId);
      if (body.text.trim().length > 0) skipped = true;
    }
    sliced.push({ chapter, number, skipped });
  }

  const targets = sliced.filter((entry) => !entry.skipped);
  if (targets.length === 0) {
    throw new AppError("batch_range_empty", "所选范围内没有需要生成的章节", 400);
  }

  const missingOutlines = targets.filter((entry) => !entry.chapter.outline.trim());
  if (missingOutlines.length > 0) {
    const missingNumbers = missingOutlines.map((entry) => entry.number).join("、");
    throw new AppError(
      "batch_outline_missing",
      `第 ${missingNumbers} 章缺少章纲，请先补齐后再连续生成`,
      400,
    );
  }

  const existingActive = getActiveBatchWriteJobRow(bookId, lineId);
  if (existingActive) {
    throw new AppError(
      "batch_write_busy",
      "当前已有未结束的连续生成任务，请先继续完成或取消后再新建",
      409,
    );
  }

  for (const target of targets) {
    if (activeWriteTask(bookId, lineId, target.chapter.id)) {
      throw new AppError(
        "write_busy",
        `第 ${target.number} 章正在写作中，请等待完成或停止后再启动连续生成`,
        409,
      );
    }
  }

  for (const target of targets) {
    preemptBackgroundWrites(bookId, lineId, target.chapter.id);
  }

  const now = new Date().toISOString();
  const jobId = newJobId();
  const jobRow: BatchWriteJobRow = {
    id: jobId,
    book_id: bookId,
    line_id: lineId,
    start_chapter_id: input.startChapterId,
    end_chapter_id: input.endChapterId,
    options_json: JSON.stringify({ skipDone, skipWithBody }),
    status: "running",
    total_count: targets.length,
    completed_count: 0,
    failed_count: 0,
    current_chapter_id: targets[0]!.chapter.id,
    created_at: now,
    updated_at: now,
  };

  const itemRows: BatchWriteItemRow[] = sliced.map((entry, idx) => ({
    id: newItemId(),
    job_id: jobId,
    book_id: bookId,
    line_id: lineId,
    chapter_id: entry.chapter.id,
    order_index: idx,
    status: entry.skipped ? "skipped" : "pending",
    task_id: null,
    proposal_id: null,
    draft_id: null,
    rollback_commit_hash: null,
    error_message: null,
    updated_at: now,
  }));

  insertBatchWriteJob(jobRow);
  insertBatchWriteItems(itemRows);

  const view = buildJobView(jobRow, framework);
  publishBatchEvent(view, { event: "job_started" });

  const done = runBatchJob(jobId);
  const active = activeRunners.get(jobId);
  if (active) active.done = done;
  void done;
  return view;
}

async function runBatchJob(jobId: string): Promise<void> {
  if (activeRunners.has(jobId)) return;
  const initialJob = getBatchWriteJob(jobId);
  if (!initialJob || initialJob.status !== "running") return;

  const runner: LiveBatchRunner = {
    jobId,
    bookId: initialJob.book_id,
    lineId: initialJob.line_id,
    paused: false,
    canceled: false,
    currentTaskId: null,
  };
  activeRunners.set(jobId, runner);

  try {
    const { bookId, lineId } = runner;

    while (true) {
      if (runner.paused || runner.canceled) break;
      const job = getBatchWriteJob(jobId);
      if (!job || job.status !== "running") break;

      const items = listBatchWriteItems(jobId);
      const nextItem = items.find((item) => item.status === "pending" || item.status === "interrupted");
      if (!nextItem) break;

      const framework = await readFramework(bookId, lineId);
      if (runner.paused || runner.canceled) break;
      const chapters = allChapters(framework);
      const chapterIndex = chapters.findIndex((ch) => ch.id === nextItem.chapter_id);
      if (chapterIndex < 0) {
        updateBatchWriteItem(nextItem.id, {
          status: "failed",
          error_message: "这一章已从框架中移除",
          updated_at: new Date().toISOString(),
        });
        const counts = recountJob(jobId);
        updateBatchWriteJob(jobId, {
          completed_count: counts.completedCount,
          failed_count: counts.failedCount,
          updated_at: new Date().toISOString(),
        });
        continue;
      }

      const targetChapter = chapters[chapterIndex]!;
      const targetNumber = chapterIndex + 1;

      const startNow = new Date().toISOString();
      updateBatchWriteItem(nextItem.id, {
        status: "writing",
        error_message: null,
        updated_at: startNow,
      });
      updateBatchWriteJob(jobId, {
        current_chapter_id: nextItem.chapter_id,
        updated_at: startNow,
      });
      publishBatchEvent(buildJobView(getBatchWriteJob(jobId)!, framework), {
        event: "chapter_started",
        chapterId: nextItem.chapter_id,
        chapterNumber: targetNumber,
      });

      let pendingPreviousChapterDraft:
        | { chapterId: string; chapterNumber: number; text: string }
        | undefined;
      if (chapterIndex > 0) {
        const prevChapter = chapters[chapterIndex - 1]!;
        const prevBody = await readChapterBody(bookId, prevChapter.id, lineId);
        if (!prevBody.text.trim()) {
          const prevItem = items.find(
            (item) => item.chapter_id === prevChapter.id && item.status === "draft_ready" && item.proposal_id,
          );
          const draftText = prevItem ? readDraftTextFromProposal(prevItem.proposal_id) : null;
          if (draftText) {
            pendingPreviousChapterDraft = {
              chapterId: prevChapter.id,
              chapterNumber: chapterIndex,
              text: draftText,
            };
          }
        }
      }

      if (runner.paused || runner.canceled) break;
      preemptBackgroundWrites(bookId, lineId, nextItem.chapter_id);

      let result: Awaited<ReturnType<typeof runQueuedChapterWrite>>;
      try {
        result = await runQueuedChapterWrite({
          bookId,
          lineId,
          chapterId: nextItem.chapter_id,
          mode: "batch_write",
          canStart: () => !runner.paused && !runner.canceled && getBatchWriteJob(jobId)?.status === "running",
          batchJobId: jobId,
          ...(pendingPreviousChapterDraft ? { pendingPreviousChapterDraft } : {}),
          onTaskCreated: (taskId) => {
            runner.currentTaskId = taskId;
            updateBatchWriteItem(nextItem.id, {
              task_id: taskId,
              updated_at: new Date().toISOString(),
            });
          },
        });
      } catch (error) {
        runner.currentTaskId = null;
        if (runner.paused || runner.canceled) break;
        const message = error instanceof Error ? error.message : "写这一章时发生错误";
        const code = error instanceof AppError ? error.code : undefined;
        const now = new Date().toISOString();
        if (isGlobalPauseError(code, message)) {
          updateBatchWriteItem(nextItem.id, {
            status: "interrupted",
            error_message: message,
            updated_at: now,
          });
          updateBatchWriteJob(jobId, {
            status: "paused",
            updated_at: now,
          });
          const latestJob = getBatchWriteJob(jobId);
          if (latestJob) {
            publishBatchEvent(buildJobView(latestJob, framework), {
              event: "job_paused",
              reason: message,
            });
          }
          break;
        }
        updateBatchWriteItem(nextItem.id, {
          status: "failed",
          error_message: message,
          updated_at: now,
        });
        const counts = recountJob(jobId);
        updateBatchWriteJob(jobId, {
          completed_count: counts.completedCount,
          failed_count: counts.failedCount,
          updated_at: now,
        });
        const latestJob = getBatchWriteJob(jobId);
        if (latestJob) {
          publishBatchEvent(buildJobView(latestJob, framework), {
            event: "chapter_failed",
            chapterId: nextItem.chapter_id,
            chapterNumber: targetNumber,
            errorMessage: message,
          });
        }
        continue;
      }

      runner.currentTaskId = null;
      const doneNow = new Date().toISOString();

      if (runner.canceled) {
        updateBatchWriteItem(nextItem.id, {
          status: "canceled", task_id: result.taskId, proposal_id: result.proposalId,
          draft_id: result.draftId, updated_at: doneNow,
        });
        break;
      }

      if (runner.paused) {
        if (result.status === "complete" && result.proposalId) {
          updateBatchWriteItem(nextItem.id, {
            status: "draft_ready",
            task_id: result.taskId,
            proposal_id: result.proposalId,
            draft_id: result.draftId,
            error_message: null,
            updated_at: doneNow,
          });
          const counts = recountJob(jobId);
          updateBatchWriteJob(jobId, {
            completed_count: counts.completedCount,
            failed_count: counts.failedCount,
            updated_at: doneNow,
          });
        } else {
          updateBatchWriteItem(nextItem.id, {
            status: "interrupted",
            task_id: result.taskId,
            error_message: "已暂停，点击继续可重新生成本章",
            updated_at: doneNow,
          });
        }
        break;
      }

      if (result.status === "complete" && result.proposalId) {
        let finalItemStatus: BatchWriteItemStatus = "draft_ready";
        let rollbackCommitHash: string | null = null;
        try {
          const settings = await getBookSettings(bookId, lineId);
          if (settings.confirmMode === "auto_with_checkpoint") {
            const receipt = await autoAcceptProposal(
              bookId,
              lineId,
              result.proposalId,
              `连续写多章：第 ${targetNumber} 章 ${targetChapter.title}`,
            );
            if (receipt) {
              finalItemStatus = "auto_adopted";
              rollbackCommitHash = receipt.rollbackCommitHash;
            }
          }
        } catch {

          finalItemStatus = "draft_ready";
        }

        updateBatchWriteItem(nextItem.id, {
          status: finalItemStatus,
          task_id: result.taskId,
          proposal_id: result.proposalId,
          draft_id: result.draftId,
          rollback_commit_hash: rollbackCommitHash,
          error_message: null,
          updated_at: doneNow,
        });
        const counts = recountJob(jobId);
        updateBatchWriteJob(jobId, {
          completed_count: counts.completedCount,
          failed_count: counts.failedCount,
          updated_at: doneNow,
        });
        const latestJob = getBatchWriteJob(jobId);
        if (latestJob) {
          publishBatchEvent(buildJobView(latestJob, framework), {
            event: "chapter_completed",
            chapterId: nextItem.chapter_id,
            chapterNumber: targetNumber,
            itemStatus: finalItemStatus,
            proposalId: result.proposalId,
            rollbackCommitHash,
          });
        }
        continue;
      }

      if (isGlobalPauseError(result.errorCode, result.errorMessage)) {
        const pauseMessage = result.errorMessage ?? "AI 服务异常，连续生成已暂停";
        updateBatchWriteItem(nextItem.id, {
          status: "interrupted",
          task_id: result.taskId,
          proposal_id: result.proposalId,
          draft_id: result.draftId,
          error_message: pauseMessage,
          updated_at: doneNow,
        });
        updateBatchWriteJob(jobId, {
          status: "paused",
          updated_at: doneNow,
        });
        const latestJob = getBatchWriteJob(jobId);
        if (latestJob) {
          publishBatchEvent(buildJobView(latestJob, framework), {
            event: "job_paused",
            chapterId: nextItem.chapter_id,
            chapterNumber: targetNumber,
            reason: pauseMessage,
          });
        }
        break;
      }

      const failMessage = result.errorMessage ?? "这一章生成失败";
      updateBatchWriteItem(nextItem.id, {
        status: "failed",
        task_id: result.taskId,
        proposal_id: result.proposalId,
        draft_id: result.draftId,
        error_message: failMessage,
        updated_at: doneNow,
      });
      const counts = recountJob(jobId);
      updateBatchWriteJob(jobId, {
        completed_count: counts.completedCount,
        failed_count: counts.failedCount,
        updated_at: doneNow,
      });
      const latestJob = getBatchWriteJob(jobId);
      if (latestJob) {
        publishBatchEvent(buildJobView(latestJob, framework), {
          event: "chapter_failed",
          chapterId: nextItem.chapter_id,
          chapterNumber: targetNumber,
          errorMessage: failMessage,
        });
      }
    }

    const finalJob = getBatchWriteJob(jobId);
    if (finalJob && finalJob.status === "running" && !runner.paused && !runner.canceled) {
      const counts = recountJob(jobId);
      const remaining = listBatchWriteItems(jobId).some(
        (item) => item.status === "pending" || item.status === "writing" || item.status === "interrupted",
      );
      if (!remaining) {
        const finalStatus: BatchWriteJobStatus =
          counts.completedCount === 0 && counts.failedCount > 0 ? "failed" : "completed";
        const finishedAt = new Date().toISOString();
        updateBatchWriteJob(jobId, {
          status: finalStatus,
          current_chapter_id: null,
          completed_count: counts.completedCount,
          failed_count: counts.failedCount,
          updated_at: finishedAt,
        });
        const updated = getBatchWriteJob(jobId);
        if (updated) {
          const framework = readFrameworkSync(bookId, lineId);
          publishBatchEvent(buildJobView(updated, framework), {
            event: "job_completed",
          });
        }
      }
    }
  } catch (error) {
    // A failed outer bookkeeping operation must not leak the runner or turn
    // into an unhandled rejection. Saved proposals remain available for recovery.
    console.error("[batch] 任务收尾未完成", jobId, error instanceof AppError ? error.code : "batch_state_failed");
    try {
      const job = getBatchWriteJob(jobId);
      if (job?.status === "running") recoverInterruptedBatchWrites(jobId);
    } catch {
      console.error("[batch] 状态写入失败，重启后将重试", jobId);
    }
  } finally {
    activeRunners.delete(jobId);
  }
}

export function getActiveBatchWriteJob(
  bookId: string,
  lineId: string = MAIN_LINE,
): { job: BatchWriteJobView | null; recentJobs: BatchWriteJobView[] } {
  assertBookId(bookId);
  assertLineId(lineId);
  const framework = readFrameworkSync(bookId, lineId);
  const active = getActiveBatchWriteJobRow(bookId, lineId);
  const recent = listBatchWriteJobs(bookId, lineId, 10);
  return {
    job: active ? buildJobView(active, framework) : null,
    recentJobs: recent.map((row) => buildJobView(row, framework)),
  };
}

function requireJobForScope(bookId: string, lineId: string, jobId: string): BatchWriteJobRow {
  assertBookId(bookId);
  assertLineId(lineId);
  const job = getBatchWriteJob(jobId);
  if (!job || job.book_id !== bookId || job.line_id !== lineId) {
    throw new AppError("batch_job_not_found", "找不到这个连续生成任务", 404);
  }
  return job;
}

export function pauseBatchWriteJob(
  bookId: string,
  lineId: string = MAIN_LINE,
  jobId: string,
): BatchWriteJobView {
  const job = requireJobForScope(bookId, lineId, jobId);
  const framework = readFrameworkSync(bookId, lineId);
  if (job.status === "paused") {
    return buildJobView(job, framework);
  }
  if (job.status !== "running" && job.status !== "queued") {
    throw new AppError("batch_not_running", "当前连续生成任务不在运行中，无法暂停", 409);
  }

  const runner = activeRunners.get(jobId);
  if (runner) {
    runner.paused = true;
    if (runner.currentTaskId) {
      stopWriteTask(runner.currentTaskId);
    }
  }

  const now = new Date().toISOString();
  updateBatchWriteJob(jobId, { status: "paused", updated_at: now });
  getDb()
    .prepare(
      "UPDATE batch_write_items SET status = 'interrupted', error_message = '已暂停，点击继续可恢复生成', updated_at = ? WHERE job_id = ? AND status = 'writing'",
    )
    .run(now, jobId);

  const updated = getBatchWriteJob(jobId)!;
  const view = buildJobView(updated, framework);
  publishBatchEvent(view, { event: "job_paused" });
  return view;
}

export async function resumeBatchWriteJob(
  bookId: string,
  lineId: string = MAIN_LINE,
  jobId: string,
): Promise<BatchWriteJobView> {
  requireJobForScope(bookId, lineId, jobId);
  assertLineWritable(bookId, lineId);
  const old = activeRunners.get(jobId);
  if (old?.paused) await old.done;
  const framework = await readFramework(bookId, lineId);
  const job = requireJobForScope(bookId, lineId, jobId);

  if (job.status === "running") {
    return buildJobView(job, framework);
  }
  if (job.status !== "paused") {
    throw new AppError("batch_not_paused", "只有暂停中的连续生成任务才能继续", 409);
  }

  const items = listBatchWriteItems(jobId);
  const remaining = items.filter((item) => item.status === "pending" || item.status === "interrupted");
  if (remaining.length === 0) {
    const counts = recountJob(jobId);
    const now = new Date().toISOString();
    updateBatchWriteJob(jobId, {
      status: "completed",
      current_chapter_id: null,
      completed_count: counts.completedCount,
      failed_count: counts.failedCount,
      updated_at: now,
    });
    const completed = buildJobView(getBatchWriteJob(jobId)!, framework);
    publishBatchEvent(completed, { event: "job_completed" });
    return completed;
  }

  for (const item of remaining) {
    if (activeWriteTask(bookId, lineId, item.chapter_id)) {
      throw new AppError("write_busy", "目标章节正在写作中，请等待完成后再继续", 409);
    }
  }
  for (const item of remaining) {
    preemptBackgroundWrites(bookId, lineId, item.chapter_id);
  }

  const now = new Date().toISOString();
  getDb()
    .prepare(
      "UPDATE batch_write_items SET status = 'pending', error_message = NULL, updated_at = ? WHERE job_id = ? AND status = 'interrupted'",
    )
    .run(now, jobId);
  updateBatchWriteJob(jobId, {
    status: "running",
    current_chapter_id: remaining[0]!.chapter_id,
    updated_at: now,
  });

  const updated = getBatchWriteJob(jobId)!;
  const view = buildJobView(updated, framework);
  publishBatchEvent(view, { event: "job_resumed" });

  const done = runBatchJob(jobId);
  const active = activeRunners.get(jobId);
  if (active) active.done = done;
  void done;
  return view;
}

export function cancelBatchWriteJob(
  bookId: string,
  lineId: string = MAIN_LINE,
  jobId: string,
): BatchWriteJobView {
  const job = requireJobForScope(bookId, lineId, jobId);
  const framework = readFrameworkSync(bookId, lineId);
  if (job.status === "canceled") {
    return buildJobView(job, framework);
  }

  const runner = activeRunners.get(jobId);
  if (runner) {
    runner.canceled = true;
    if (runner.currentTaskId) {
      stopWriteTask(runner.currentTaskId);
    }
  }

  const now = new Date().toISOString();
  getDb()
    .prepare(
      `UPDATE batch_write_items
       SET status = 'canceled', updated_at = ?
       WHERE job_id = ? AND status IN ('pending', 'writing', 'interrupted')`,
    )
    .run(now, jobId);

  const counts = recountJob(jobId);
  updateBatchWriteJob(jobId, {
    status: "canceled",
    current_chapter_id: null,
    completed_count: counts.completedCount,
    failed_count: counts.failedCount,
    updated_at: now,
  });

  const updated = getBatchWriteJob(jobId)!;
  const view = buildJobView(updated, framework);
  publishBatchEvent(view, { event: "job_canceled" });
  return view;
}
