import type {
  DeconstructJob,
  DeconstructJobPhase,
  DeconstructJobStatus,
  DeconstructWorkStatus,
} from "../../../shared/deconstruct.js";
import {
  AppError,
  describeUnknownError,
  isAppError,
} from "../errors.js";
import {
  assertDeconstructJobId,
  assertDeconstructWorkId,
  createDeconstructJob,
  estimateDeconstructCost,
  getDeconstructStyleProfile,
  getDeconstructWorkDetail,
  getLatestDeconstructJob,
  hasActiveDeconstructJob,
  interruptDeconstructJobs as markPersistedJobsInterrupted,
  saveDeconstructChapterCard,
  setChapterSampledFlags,
  updateDeconstructJob,
  updateDeconstructWorkStatus,
} from "./deconstruct.js";
import {
  analyzeDeconstructChapter,
  extractDeconstructTechniques,
  generateDeconstructStyleProfile,
  rebuildDeconstructBookMap,
  type DeconstructTokenUsage,
} from "./deconstruct-ai.js";
import { DECONSTRUCT_FINAL_PHASES, getPendingDeconstructFinalPhases } from "./deconstruct-job-state.js";
import { broadcastDeconstructCompletion, prepareDeconstructRetry } from "./deconstruct-finalization.js";
import { computeEtaSeconds, selectFastSampleChapterIds } from "./deconstruct-stats.js";
import { DECONSTRUCT_CHANNEL, publish } from "./events.js";
import { BACKGROUND_RETRY_DELAYS, retryBackgroundTransient } from "./tasks.js";
import { currentTenantId, runWithTenant } from "../tenant.js";

export const DECONSTRUCT_CONCURRENCY = 1;

const GLOBAL_PERMANENT_ERROR_CODES = new Set<string>([
  "not_configured",
  "invalid_key",
  "model_not_found",
  "settings_corrupt",
]);

const PHASE_ORDER: Record<DeconstructJobPhase, number> = {
  chapters: 0,
  style: 1,
  map: 2,
  techniques: 3,
  done: 4,
};

export interface StartDeconstructJobOptions {
  retryFailedOnly?: boolean;
  overwriteUserEdited?: boolean;
}

interface QueuedEntry {
  jobId: string;
  workId: string;
  tenantId: string;
  overwriteUserEdited: boolean;
}

interface LiveExecution {
  jobId: string;
  workId: string;
  controller: AbortController;
  pauseRequested: boolean;
  stopRequested: boolean;
  interruptRequested: boolean;
  promise: Promise<void>;
}

const pendingQueue: QueuedEntry[] = [];
const liveExecutions = new Map<string, LiveExecution>();
let draining = false;

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function publishDeconstructEvent(action: string, payload: Record<string, unknown>): void {
  publish(DECONSTRUCT_CHANNEL, "deconstruct", { action, ...payload }, { type: "global" });
}

function isGlobalPermanentError(error: unknown): boolean {
  return isAppError(error) && GLOBAL_PERMANENT_ERROR_CODES.has(error.code);
}

function isContentBlockedError(error: unknown): boolean {
  return isAppError(error) && error.code === "content_blocked";
}

function isJobCancelled(exec: LiveExecution): boolean {
  return exec.pauseRequested || exec.stopRequested || exec.interruptRequested || draining;
}

function readJobForWorkOrThrow(workId: string, jobId: string): DeconstructJob {
  const id = assertDeconstructWorkId(workId);
  const jId = assertDeconstructJobId(jobId);
  const latest = getLatestDeconstructJob(id);
  if (latest && latest.id === jId) {
    return latest;
  }

  const job = updateDeconstructJob(jId, {});
  if (job.workId !== id) {
    throw new AppError("deconstruct_job_not_found", "找不到对应的拆书任务", 404);
  }
  return job;
}

async function runWithRetry<T>(
  exec: LiveExecution,
  fn: () => Promise<T>,
): Promise<T> {
  return retryBackgroundTransient(
    async () => {
      if (isJobCancelled(exec) || exec.controller.signal.aborted) {
        throw new AppError("aborted", "拆书任务已暂停或停止", 499);
      }
      return fn();
    },
    {
      delays: BACKGROUND_RETRY_DELAYS,
      sleepFn: (ms) =>
        new Promise<void>((resolve, reject) => {
          if (isJobCancelled(exec) || exec.controller.signal.aborted) {
            reject(new AppError("aborted", "拆书任务已暂停或停止", 499));
            return;
          }
          const timer = setTimeout(() => {
            exec.controller.signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          const onAbort = () => {
            clearTimeout(timer);
            reject(new AppError("aborted", "拆书任务已暂停或停止", 499));
          };
          exec.controller.signal.addEventListener("abort", onAbort, { once: true });
        }),
    },
  );
}

function scheduleDrain(): void {
  if (draining) return;
  while (liveExecutions.size < DECONSTRUCT_CONCURRENCY && pendingQueue.length > 0) {
    const entry = pendingQueue.shift()!;
    if (liveExecutions.has(entry.jobId)) continue;

    const controller = new AbortController();
    const exec: LiveExecution = {
      jobId: entry.jobId,
      workId: entry.workId,
      controller,
      pauseRequested: false,
      stopRequested: false,
      interruptRequested: false,
      promise: Promise.resolve(),
    };
    liveExecutions.set(entry.jobId, exec);
    exec.promise = runWithTenant(entry.tenantId, () => executeDeconstructJob(exec, entry.overwriteUserEdited))
      .catch((error: unknown) => {
        console.error(`[deconstruct-jobs] 拆书任务 ${entry.jobId} 异常退出`, error);
      })
      .finally(() => {
        liveExecutions.delete(entry.jobId);
        scheduleDrain();
      });
  }
}

async function executeDeconstructJob(
  exec: LiveExecution,
  overwriteUserEdited: boolean,
): Promise<void> {
  const { jobId, workId } = exec;
  let job: DeconstructJob;
  try {
    job = readJobForWorkOrThrow(workId, jobId);
  } catch {
    return;
  }
  if (job.status !== "queued" && job.status !== "running") {
    return;
  }

  const runStartedAt = Date.now();
  const baseElapsedMs = job.elapsedMs ?? 0;
  let actualInputTokens = job.actualInputTokens ?? 0;
  let actualOutputTokens = job.actualOutputTokens ?? 0;
  const targetChapterIds = [...(job.targetChapterIds ?? [])];
  const completedChapterIds = [...(job.completedChapterIds ?? [])];
  const completedSet = new Set(completedChapterIds);
  const failedChapterIds = [...(job.failedChapterIds ?? [])];
  const failedSet = new Set(failedChapterIds);
  let completedSteps = job.completedSteps ?? completedChapterIds.length;
  const totalSteps = Math.max(job.totalSteps || 0, targetChapterIds.length + 3);
  let currentPhase: DeconstructJobPhase = job.currentPhase ?? "chapters";
  const pendingFinal = new Set(getPendingDeconstructFinalPhases(jobId)
    ?? DECONSTRUCT_FINAL_PHASES.filter((phase) => PHASE_ORDER[phase] >= PHASE_ORDER[currentPhase]));
  const nextFinal = (after: DeconstructJobPhase): DeconstructJobPhase =>
    DECONSTRUCT_FINAL_PHASES.find((phase) => PHASE_ORDER[phase] > PHASE_ORDER[after] && pendingFinal.has(phase)) ?? "done";

  const addUsage = (usage: DeconstructTokenUsage): void => {
    actualInputTokens += usage.inputTokens;
    actualOutputTokens += usage.outputTokens;
  };

  const currentElapsedMs = (): number => baseElapsedMs + Math.max(0, Date.now() - runStartedAt);

  const failJobPermanently = (error: unknown): void => {
    if (isJobCancelled(exec)) return;
    const code = isAppError(error) ? error.code : "deconstruct_failed";
    const message = describeUnknownError(error);
    const now = new Date().toISOString();
    const updated = updateDeconstructJob(jobId, {
      status: "failed",
      elapsedMs: currentElapsedMs(),
      etaSeconds: null,
      actualInputTokens,
      actualOutputTokens,
      errorCode: code,
      errorMessage: message,
      finishedAt: now,
    });
    updateDeconstructWorkStatus(workId, {
      status: "failed",
      analyzedChapters: completedSet.size,
      errorMessage: message,
    });
    publishDeconstructEvent("job_failed", {
      workId,
      jobId,
      status: updated.status,
      errorCode: code,
      errorMessage: message,
      completedSteps: updated.completedSteps,
      totalSteps: updated.totalSteps,
    });
  };

  job = updateDeconstructJob(jobId, {
    status: "running",
    startedAt: job.startedAt ?? new Date().toISOString(),
    pausedAt: null,
    errorCode: null,
    errorMessage: null,
    totalSteps,
  });
  updateDeconstructWorkStatus(workId, {
    status: "analyzing",
    analysisMode: job.mode,
    analyzedChapters: completedSet.size,
    errorMessage: null,
  });
  publishDeconstructEvent("progress", {
    workId,
    jobId,
    status: "running",
    phase: currentPhase,
    completedSteps,
    totalSteps,
    etaSeconds: job.etaSeconds,
    analyzedChapters: completedSet.size,
  });

  if (PHASE_ORDER[currentPhase] <= PHASE_ORDER.chapters) {
    currentPhase = "chapters";
    const detail = getDeconstructWorkDetail(workId);
    const chapterMap = new Map(detail.chapters.map((ch) => [ch.id, ch]));

    for (const dchId of targetChapterIds) {
      if (isJobCancelled(exec)) return;
      if (completedSet.has(dchId)) {
        continue;
      }
      await yieldEventLoop();
      if (isJobCancelled(exec)) return;

      try {
        const { card, usage } = await runWithRetry(exec, () =>
          analyzeDeconstructChapter(workId, dchId, {
            signal: exec.controller.signal,
            overwriteUserEdited,
          }),
        );
        if (isJobCancelled(exec)) return;

        addUsage(usage);
        if (card.status === "ready") {
          completedSet.add(dchId);
          completedChapterIds.push(dchId);
          if (failedSet.has(dchId)) {
            failedSet.delete(dchId);
            const idx = failedChapterIds.indexOf(dchId);
            if (idx >= 0) failedChapterIds.splice(idx, 1);
          }
        } else if (!failedSet.has(dchId)) {
          failedSet.add(dchId);
          failedChapterIds.push(dchId);
        }
        completedSteps += 1;
        const elapsedMs = currentElapsedMs();
        const etaSeconds = computeEtaSeconds(elapsedMs, completedSteps, totalSteps);
        updateDeconstructJob(jobId, {
          currentPhase: "chapters",
          completedSteps,
          completedChapterIds,
          failedChapterIds,
          actualInputTokens,
          actualOutputTokens,
          elapsedMs,
          etaSeconds,
        });
        updateDeconstructWorkStatus(workId, {
          analyzedChapters: completedSet.size,
        });
        publishDeconstructEvent("progress", {
          workId,
          jobId,
          status: "running",
          phase: "chapters",
          chapterId: dchId,
          cardStatus: card.status,
          completedSteps,
          totalSteps,
          etaSeconds,
          analyzedChapters: completedSet.size,
        });
      } catch (error) {
        if (isJobCancelled(exec)) return;
        if (isGlobalPermanentError(error)) {
          failJobPermanently(error);
          return;
        }

        const ch = chapterMap.get(dchId);
        const chapterReason = isContentBlockedError(error)
          ? "本章包含中转站关键词拦截内容，已跳过"
          : describeUnknownError(error);
        if (ch) {
          saveDeconstructChapterCard(
            workId,
            dchId,
            {
              genreId: detail.work.genreId,
              sourceContentHash: ch.contentHash,
              summary: "",
              narrativeFunction: "",
              dominantMood: "",
              moodIntensity: 5,
              payoffType: "",
              payoffScore: 0,
              cliffhangerHook: "",
              foreshadowing: { planted: [], paidOff: [] },
              cast: [],
              genreFields: {},
              quotes: [],
              userEdited: false,
              status: "failed",
              rawOutputPreview: null,
              errorMessage: chapterReason,
            },
            { overwriteUserEdited },
          );
        }
        if (!failedSet.has(dchId)) {
          failedSet.add(dchId);
          failedChapterIds.push(dchId);
        }
        completedSteps += 1;
        const elapsedMs = currentElapsedMs();
        const etaSeconds = computeEtaSeconds(elapsedMs, completedSteps, totalSteps);
        updateDeconstructJob(jobId, {
          currentPhase: "chapters",
          completedSteps,
          failedChapterIds,
          actualInputTokens,
          actualOutputTokens,
          elapsedMs,
          etaSeconds,
        });
        publishDeconstructEvent("progress", {
          workId,
          jobId,
          status: "running",
          phase: "chapters",
          chapterId: dchId,
          cardStatus: "failed",
          chapterError: chapterReason,
          completedSteps,
          totalSteps,
          etaSeconds,
          analyzedChapters: completedSet.size,
        });
      }
    }

    currentPhase = nextFinal("chapters");
    updateDeconstructJob(jobId, { currentPhase, pendingFinalPhases: [...pendingFinal] });
  }

  if (currentPhase === "style") {
    if (isJobCancelled(exec)) return;
    await yieldEventLoop();
    if (isJobCancelled(exec)) return;

    try {
      const { profile, usage } = await runWithRetry(exec, () =>
        generateDeconstructStyleProfile(workId, {
          signal: exec.controller.signal,
          sampleChapterIds: targetChapterIds,
        }),
      );
      if (isJobCancelled(exec)) return;
      if (profile.status === "ready") pendingFinal.delete("style");
      addUsage(usage);
    } catch (error) {
      if (isJobCancelled(exec)) return;
      if (isGlobalPermanentError(error)) {
        failJobPermanently(error);
        return;
      }

    }

    completedSteps += 1;
    currentPhase = nextFinal("style");
    const elapsedMs = currentElapsedMs();
    const etaSeconds = computeEtaSeconds(elapsedMs, completedSteps, totalSteps);
    updateDeconstructJob(jobId, {
      currentPhase,
      pendingFinalPhases: [...pendingFinal],
      completedSteps,
      actualInputTokens,
      actualOutputTokens,
      elapsedMs,
      etaSeconds,
    });
    publishDeconstructEvent("progress", {
      workId,
      jobId,
      status: "running",
      phase: "style",
      completedSteps,
      totalSteps,
      etaSeconds,
      analyzedChapters: completedSet.size,
    });
  }

  if (currentPhase === "map") {
    if (isJobCancelled(exec)) return;
    await yieldEventLoop();
    if (isJobCancelled(exec)) return;

    try {
      const { map, usage } = await runWithRetry(exec, () =>
        rebuildDeconstructBookMap(workId, {
          mode: job.mode,
          signal: exec.controller.signal,
        }),
      );
      if (isJobCancelled(exec)) return;
      if (map.status === "ready") pendingFinal.delete("map");
      addUsage(usage);
    } catch (error) {
      if (isJobCancelled(exec)) return;
      if (isGlobalPermanentError(error)) {
        failJobPermanently(error);
        return;
      }
    }

    completedSteps += 1;
    currentPhase = nextFinal("map");
    const elapsedMs = currentElapsedMs();
    const etaSeconds = computeEtaSeconds(elapsedMs, completedSteps, totalSteps);
    updateDeconstructJob(jobId, {
      currentPhase,
      pendingFinalPhases: [...pendingFinal],
      completedSteps,
      actualInputTokens,
      actualOutputTokens,
      elapsedMs,
      etaSeconds,
    });
    publishDeconstructEvent("progress", {
      workId,
      jobId,
      status: "running",
      phase: "map",
      completedSteps,
      totalSteps,
      etaSeconds,
      analyzedChapters: completedSet.size,
    });
  }

  let techniqueError = "";
  if (currentPhase === "techniques") {
    if (isJobCancelled(exec)) return;
    await yieldEventLoop();
    if (isJobCancelled(exec)) return;

    try {
      const { techniques, usage } = await runWithRetry(exec, () =>
        extractDeconstructTechniques(workId, {
          signal: exec.controller.signal,
        }),
      );
      if (isJobCancelled(exec)) return;
      if (techniques.length) pendingFinal.delete("techniques");
      addUsage(usage);
    } catch (error) {
      if (isJobCancelled(exec)) return;
      if (isGlobalPermanentError(error)) {
        failJobPermanently(error);
        return;
      }
      techniqueError = describeUnknownError(error);
    }

    completedSteps = Math.max(completedSteps + 1, totalSteps);
    currentPhase = "done";
  }

  if (isJobCancelled(exec)) return;

  const now = new Date().toISOString();
  const elapsedMs = currentElapsedMs();
  const detail = getDeconstructWorkDetail(workId);
  const issues: string[] = [];
  if (failedChapterIds.length) issues.push(`共有 ${failedChapterIds.length} 章未能完成拆解，可在章节卡中单章重拆`);
  if (getDeconstructStyleProfile(workId)?.status !== "ready") pendingFinal.add("style");
  if (!detail.hasMap) pendingFinal.add("map");
  if (!detail.techniqueCount) pendingFinal.add("techniques");
  if (pendingFinal.has("style")) issues.push("文风档案未完成");
  if (pendingFinal.has("map")) issues.push("全书图谱未完成");
  if (pendingFinal.has("techniques")) issues.push(techniqueError || "未提取到可用技法");
  const finalWorkStatus: DeconstructWorkStatus = issues.length ? "partial" : "complete";

  const finishedJob = updateDeconstructJob(jobId, {
    status: "complete",
    currentPhase: "done",
    pendingFinalPhases: [...pendingFinal],
    completedSteps: totalSteps,
    completedChapterIds,
    failedChapterIds,
    actualInputTokens,
    actualOutputTokens,
    elapsedMs,
    etaSeconds: 0,
    finishedAt: now,
    errorCode: null,
    errorMessage: null,
  });

  updateDeconstructWorkStatus(workId, {
    status: finalWorkStatus,
    analysisMode: job.mode,
    analyzedChapters: completedSet.size,
    errorMessage: issues.join("；") || null,
  });

  broadcastDeconstructCompletion(finishedJob, finalWorkStatus, completedSet.size);
}

export function startDeconstructJob(
  workId: string,
  mode: "fast" | "full",
  options: StartDeconstructJobOptions = {},
): DeconstructJob {
  const id = assertDeconstructWorkId(workId);
  if (hasActiveDeconstructJob(id)) {
    throw new AppError("deconstruct_busy", "这本书正在拆解中，可先暂停", 409);
  }

  const detail = getDeconstructWorkDetail(id);
  if (detail.chapters.length === 0) {
    throw new AppError("no_chapters", "这本书还没有可拆解的章节", 400);
  }

  const estimate = estimateDeconstructCost(id, mode);
  let targetChapterIds: string[];
  let retainedChapterIds: string[] = [];

  if (options.retryFailedOnly) {
    const failedChapters = detail.chapters
      .filter((ch) => ch.cardStatus === "failed" || ch.cardStatus === "corrupt")
      .map((ch) => ch.id);
    if (failedChapters.length > 0) {

      retainedChapterIds = detail.chapters.filter((ch) => ch.cardStatus === "ready").map((ch) => ch.id);
      const included = new Set([...failedChapters, ...retainedChapterIds]);
      targetChapterIds = detail.chapters.filter((ch) => included.has(ch.id)).map((ch) => ch.id);
    } else {
      targetChapterIds = mode === "fast"
        ? selectFastSampleChapterIds(detail.chapters.map((ch) => ({ id: ch.id, charCount: ch.charCount })))
        : detail.chapters.map((ch) => ch.id);
    }
  } else if (mode === "fast") {
    targetChapterIds = selectFastSampleChapterIds(
      detail.chapters.map((ch) => ({ id: ch.id, charCount: ch.charCount })),
    );
    setChapterSampledFlags(id, targetChapterIds);
  } else {
    targetChapterIds = detail.chapters.map((ch) => ch.id);
  }

  let job = createDeconstructJob({
    workId: id,
    mode,
    targetChapterIds,
    estimateJson: JSON.stringify(estimate),
    totalSteps: targetChapterIds.length + 3,
    estimatedTotalTokens: estimate.estimatedInputTokens + estimate.estimatedOutputTokens,
    estimatedCostLabel: estimate.costNote,
  });
  if (retainedChapterIds.length) {
    job = updateDeconstructJob(job.id, { completedChapterIds: retainedChapterIds, completedSteps: retainedChapterIds.length });
  }

  updateDeconstructWorkStatus(id, {
    status: "analyzing",
    analysisMode: mode,
    errorMessage: null,
  });

  publishDeconstructEvent("job_started", {
    workId: id,
    jobId: job.id,
    mode,
    status: job.status,
    totalSteps: job.totalSteps,
  });

  pendingQueue.push({
    jobId: job.id,
    workId: id,
    tenantId: currentTenantId(),
    overwriteUserEdited: Boolean(options.overwriteUserEdited),
  });
  scheduleDrain();
  return job;
}

function removePendingEntry(jobId: string): void {
  for (let i = pendingQueue.length - 1; i >= 0; i -= 1) {
    if (pendingQueue[i]!.jobId === jobId) {
      pendingQueue.splice(i, 1);
    }
  }
}

export function pauseDeconstructJob(workId: string, jobId: string): DeconstructJob {
  const id = assertDeconstructWorkId(workId);
  const job = readJobForWorkOrThrow(id, jobId);
  if (job.status !== "queued" && job.status !== "running") {
    return job;
  }

  removePendingEntry(job.id);
  const live = liveExecutions.get(job.id);
  if (live) {
    live.pauseRequested = true;
    live.controller.abort();
  }

  const now = new Date().toISOString();
  const updated = updateDeconstructJob(job.id, {
    status: "paused",
    pausedAt: now,
    etaSeconds: null,
  });
  updateDeconstructWorkStatus(id, {
    status: "paused",
  });
  publishDeconstructEvent("job_paused", {
    workId: id,
    jobId: job.id,
    status: updated.status,
    completedSteps: updated.completedSteps,
    totalSteps: updated.totalSteps,
  });
  return updated;
}

const RESUMABLE_STATUSES = new Set<DeconstructJobStatus>([
  "paused",
  "interrupted",
  "failed",
  "stopped",
]);

export function resumeDeconstructJob(workId: string, jobId: string): DeconstructJob {
  const id = assertDeconstructWorkId(workId);
  const job = readJobForWorkOrThrow(id, jobId);
  if (!RESUMABLE_STATUSES.has(job.status)) {
    throw new AppError(
      "job_not_resumable",
      `当前任务状态为「${job.status}」，无法继续拆书`,
      409,
    );
  }
  if (hasActiveDeconstructJob(id)) {
    throw new AppError("deconstruct_busy", "这本书已有进行中的拆书任务", 409);
  }

  const updated = updateDeconstructJob(job.id, {
    status: "queued",
    pausedAt: null,
    finishedAt: null,
    errorCode: null,
    errorMessage: null,
  });
  updateDeconstructWorkStatus(id, {
    status: "analyzing",
    analysisMode: job.mode,
    errorMessage: null,
  });
  publishDeconstructEvent("job_resumed", {
    workId: id,
    jobId: job.id,
    status: updated.status,
    completedSteps: updated.completedSteps,
    totalSteps: updated.totalSteps,
  });

  pendingQueue.push({
    jobId: job.id,
    workId: id,
    tenantId: currentTenantId(),
    overwriteUserEdited: false,
  });
  scheduleDrain();
  return updated;
}

export function stopDeconstructJob(workId: string, jobId: string): DeconstructJob {
  const id = assertDeconstructWorkId(workId);
  const job = readJobForWorkOrThrow(id, jobId);
  if (job.status === "complete" || job.status === "stopped") {
    return job;
  }

  removePendingEntry(job.id);
  const live = liveExecutions.get(job.id);
  if (live) {
    live.stopRequested = true;
    live.controller.abort();
  }

  const now = new Date().toISOString();
  const completedCount = job.completedChapterIds?.length ?? 0;
  const updated = updateDeconstructJob(job.id, {
    status: "stopped",
    finishedAt: now,
    etaSeconds: null,
  });
  updateDeconstructWorkStatus(id, {
    status: completedCount > 0 ? "partial" : "imported",
    analyzedChapters: completedCount,
  });
  publishDeconstructEvent("job_stopped", {
    workId: id,
    jobId: job.id,
    status: updated.status,
    completedSteps: updated.completedSteps,
    totalSteps: updated.totalSteps,
  });
  return updated;
}

export function cancelDeconstructJob(workId: string, jobId: string): DeconstructJob {
  return stopDeconstructJob(workId, jobId);
}

export function retryDeconstructJob(workId: string, jobId: string): DeconstructJob {
  const id = assertDeconstructWorkId(workId);
  const job = readJobForWorkOrThrow(id, jobId);
  updateDeconstructJob(job.id, prepareDeconstructRetry(id, job, RESUMABLE_STATUSES.has(job.status)));
  return resumeDeconstructJob(id, job.id);
}

export function interruptDeconstructJobs(
  reason = "服务器重启，拆书任务已暂停在断点，点击“继续拆书”即可接着跑",
): number {
  pendingQueue.length = 0;
  for (const live of liveExecutions.values()) {
    live.interruptRequested = true;
    live.controller.abort();
  }
  const count = markPersistedJobsInterrupted(reason);
  if (count > 0) {
    publishDeconstructEvent("jobs_interrupted", { count, reason });
  }
  return count;
}

export async function drainDeconstructJobs(timeoutMs = 5000): Promise<void> {
  draining = true;
  pendingQueue.length = 0;
  const activePromises: Promise<void>[] = [];
  for (const live of liveExecutions.values()) {
    live.interruptRequested = true;
    live.controller.abort();
    activePromises.push(live.promise);
  }
  if (activePromises.length > 0) {
    await Promise.race([
      Promise.allSettled(activePromises),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }
  markPersistedJobsInterrupted("服务关闭，拆书任务已保存断点，重启后可点击“继续拆书”");
  draining = false;
}
