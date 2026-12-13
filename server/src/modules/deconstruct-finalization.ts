import type { DeconstructJob, DeconstructJobPhase, DeconstructWorkDetail, DeconstructWorkStatus } from "../../../shared/deconstruct.js";
import { getDb } from "../db.js";
import { AppError } from "../errors.js";
import { DECONSTRUCT_FINAL_PHASES, getPendingDeconstructFinalPhases, type DeconstructFinalPhase } from "./deconstruct-job-state.js";
import { rebuildDeconstructBookMap } from "./deconstruct-ai.js";
import {
  getDeconstructStyleProfile, getDeconstructWorkDetail, hasActiveDeconstructJob,
  updateDeconstructJob, updateDeconstructWorkStatus, type UpdateDeconstructJobPatch,
} from "./deconstruct.js";
import { DECONSTRUCT_CHANNEL, publish } from "./events.js";

const STYLE_ISSUE = "文风档案未完成";
const MAP_ISSUE = "全书图谱未完成";
const TECHNIQUE_ISSUE = "未提取到可用技法";

export function legacyMissingFinalPhases(detail: DeconstructWorkDetail): DeconstructFinalPhase[] {
  const pending: DeconstructFinalPhase[] = [];
  const knownIssues: string[] = [];
  if (getDeconstructStyleProfile(detail.work.id)?.status !== "ready") {
    pending.push("style");
    knownIssues.push(STYLE_ISSUE);
  }
  if (!detail.hasMap) {
    pending.push("map");
    knownIssues.push(MAP_ISSUE);
  }
  if (!detail.techniqueCount || !pending.length
    || (detail.work.errorMessage && detail.work.errorMessage !== knownIssues.join("；"))) pending.push("techniques");
  return pending;
}

export function broadcastDeconstructCompletion(job: DeconstructJob, workStatus: DeconstructWorkStatus, analyzedChapters: number): void {
  publish(DECONSTRUCT_CHANNEL, "deconstruct", {
    action: "job_complete", workId: job.workId, jobId: job.id, status: job.status, workStatus,
    completedSteps: job.completedSteps, totalSteps: job.totalSteps, failedChapterIds: job.failedChapterIds,
    analyzedChapters, elapsedMs: job.elapsedMs,
  }, { type: "global" });
}

function repairableJob(detail: DeconstructWorkDetail): DeconstructJob | null {
  const job = detail.latestJob;
  if (!job || detail.work.status !== "partial" || job.status !== "complete" || job.failedChapterIds.length) return null;
  const readyIds = new Set(detail.chapters.filter((ch) => ch.cardStatus === "ready").map((ch) => ch.id));
  if (!job.targetChapterIds?.length || !job.targetChapterIds.every((id) => readyIds.has(id))) return null;
  return job;
}

export async function rebuildAndReconcileDeconstructMap(workId: string) {
  const before = getDeconstructWorkDetail(workId);
  const initial = repairableJob(before);
  const pending = initial && (getPendingDeconstructFinalPhases(initial.id) ?? legacyMissingFinalPhases(before));
  const result = await rebuildDeconstructBookMap(workId);
  if (!initial || !pending?.includes("map") || result.map.status !== "ready") return result;

  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  let notification: { job: DeconstructJob; workStatus: DeconstructWorkStatus; analyzed: number } | null = null;
  try {
    const current = getDeconstructWorkDetail(workId);
    const job = repairableJob(current);
    if (job?.id === initial.id && job.updatedAt === initial.updatedAt
      && current.work.updatedAt === before.work.updatedAt && current.hasMap) {
      const remaining = new Set<DeconstructFinalPhase>(pending.filter((stage) => stage !== "map"));
      if (getDeconstructStyleProfile(workId)?.status !== "ready") remaining.add("style");
      if (!current.techniqueCount) remaining.add("techniques");
      const messages = (current.work.errorMessage ?? "").split("；").filter((issue) => issue && issue !== MAP_ISSUE);
      const workStatus = remaining.size ? "partial" : "complete";
      const fallback = [...remaining].map((p) => p === "style" ? STYLE_ISSUE : TECHNIQUE_ISSUE);
      const saved = updateDeconstructJob(job.id, { pendingFinalPhases: [...remaining] });
      updateDeconstructWorkStatus(workId, {
        status: workStatus,
        errorMessage: remaining.size ? (messages.length ? messages : fallback).join("；") : null,
      });
      notification = { job: saved, workStatus, analyzed: current.work.analyzedChapters };
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (notification) broadcastDeconstructCompletion(notification.job, notification.workStatus, notification.analyzed);
  return result;
}

export function prepareDeconstructRetry(id: string, job: DeconstructJob, resumable: boolean): UpdateDeconstructJobPatch {
  const completedCount = job.completedChapterIds?.length ?? 0;
  const needsChapters = job.failedChapterIds.length > 0 || completedCount < (job.targetChapterIds?.length ?? 0);
  let pending = getPendingDeconstructFinalPhases(job.id);
  if (job.status === "complete" && !needsChapters) {
    const detail = getDeconstructWorkDetail(id);

    if (detail.latestJob?.id !== job.id || detail.work.status !== "partial") {
      throw new AppError("job_not_retryable", "当前任务状态无需重试", 409);
    }
    pending ??= legacyMissingFinalPhases(detail);
    if (!pending.length) throw new AppError("job_not_retryable", "当前任务状态无需重试", 409);
  } else if (!resumable && job.status !== "complete") {
    throw new AppError("job_not_retryable", "当前任务状态无需重试", 409);
  }
  if (hasActiveDeconstructJob(id)) {
    throw new AppError("deconstruct_busy", "这本书已有进行中的拆书任务", 409);
  }

  if (needsChapters) pending = [...DECONSTRUCT_FINAL_PHASES];
  const nextPhase: DeconstructJobPhase = needsChapters ? "chapters" : pending?.[0] ?? job.currentPhase;
  return {
    status: "paused",
    currentPhase: nextPhase,
    completedSteps: needsChapters ? completedCount : pending ? job.totalSteps - pending.length : job.completedSteps,
    ...(pending ? { pendingFinalPhases: pending } : {}),
    failedChapterIds: [],
    errorCode: null,
    errorMessage: null,
  };
}
