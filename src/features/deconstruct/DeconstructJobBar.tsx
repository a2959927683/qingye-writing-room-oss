import { useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  DeconstructCostEstimate,
  DeconstructJob,
  DeconstructJobPhase,
  DeconstructJobStatus,
  DeconstructWorkSummary,
} from "../../../shared/deconstruct";
import { Modal } from "../../components/Modal";
import {
  ClockIcon,
  RefreshIcon,
  SparkleIcon,
  StopIcon,
  WarningIcon,
} from "../../components/icons";
import { errorMessage } from "../../lib/api";
import { formatCount } from "../../lib/format";
import {
  estimateDeconstructCost,
  pauseDeconstructJob,
  resumeDeconstructJob,
  retryDeconstructJob,
  startDeconstructJob,
  stopDeconstructJob,
} from "./deconstruct-api";

export interface DeconstructJobBarProps {
  work: DeconstructWorkSummary;
  latestJob: DeconstructJob | null;
  onJobUpdated: (job: DeconstructJob) => void;
  onWorkRefresh?: () => void;
}

function statusLabel(
  workStatus: DeconstructWorkSummary["status"],
  jobStatus?: DeconstructJobStatus,
): string {
  if (jobStatus === "queued") return "排队中";
  if (jobStatus === "running") return "拆解中";
  if (jobStatus === "paused") return "已暂停（保留断点）";
  if (jobStatus === "interrupted") return "服务重启 · 已停在断点";
  if (jobStatus === "stopped") return "已停止（保留已完成卡）";
  if (jobStatus === "failed") return "任务失败";
  if (jobStatus === "complete") return workStatus === "partial" ? "部分完成" : "拆解完成";
  if (workStatus === "analyzing") return "拆解中";
  if (workStatus === "paused") return "已暂停";
  if (workStatus === "partial") return "部分完成";
  if (workStatus === "complete") return "拆解完成";
  if (workStatus === "failed") return "拆解失败";
  if (workStatus === "corrupt") return "文件异常";
  return "待拆解";
}

function statusClassName(
  workStatus: DeconstructWorkSummary["status"],
  jobStatus?: DeconstructJobStatus,
): string {
  if (jobStatus === "running" || jobStatus === "queued") return "is-analyzing";
  if (jobStatus === "paused" || jobStatus === "interrupted" || jobStatus === "stopped") {
    return "is-paused";
  }
  if (jobStatus === "failed") return "is-failed";
  if (jobStatus === "complete") return workStatus === "partial" ? "is-partial" : "is-complete";
  return `is-${workStatus}`;
}

function phaseLabel(phase: DeconstructJobPhase): string {
  if (phase === "chapters") return "阶段 1/4：逐章抽取章节卡";
  if (phase === "style") return "阶段 2/4：提炼文风档案与脱敏样例";
  if (phase === "map") return "阶段 3/4：聚合全书图谱";
  if (phase === "techniques") return "阶段 4/4：提炼抽象技法清单";
  return "全部阶段已完成";
}

function formatDurationSeconds(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "计算中…";
  if (seconds < 60) return `约 ${Math.max(1, Math.round(seconds))} 秒`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `约 ${mins} 分 ${secs} 秒` : `约 ${mins} 分钟`;
}

function formatEstimateRange(minSec: number, maxSec: number): string {
  const fmt = (sec: number) =>
    sec < 60 ? `${Math.max(1, Math.round(sec))} 秒` : `${Math.max(1, Math.round(sec / 60))} 分钟`;
  if (minSec === maxSec) return `约 ${fmt(minSec)}`;
  return `约 ${fmt(minSec)} – ${fmt(maxSec)}`;
}

export function DeconstructJobBar({
  work,
  latestJob,
  onJobUpdated,
}: DeconstructJobBarProps): ReactNode {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [estimateOpen, setEstimateOpen] = useState(false);
  const [selectedMode, setSelectedMode] = useState<"fast" | "full">("fast");
  const [overwriteUserEdited, setOverwriteUserEdited] = useState(false);
  const [estimates, setEstimates] = useState<{
    fast: DeconstructCostEstimate | null;
    full: DeconstructCostEstimate | null;
  }>({ fast: null, full: null });
  const [loadingEstimate, setLoadingEstimate] = useState(false);
  const [estimateError, setEstimateError] = useState<string | null>(null);

  useEffect(() => {
    if (!estimateOpen) return;
    const controller = new AbortController();
    setLoadingEstimate(true);
    setEstimateError(null);
    void Promise.all([
      estimateDeconstructCost(work.id, "fast", controller.signal),
      estimateDeconstructCost(work.id, "full", controller.signal),
    ])
      .then(([fastRes, fullRes]) => {
        if (controller.signal.aborted) return;
        setEstimates({ fast: fastRes.estimate, full: fullRes.estimate });
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setEstimateError(errorMessage(caught, "获取拆书估算失败，请稍后重试"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingEstimate(false);
      });
    return () => {
      controller.abort();
    };
  }, [estimateOpen, work.id]);

  const isRunning = latestJob?.status === "running" || latestJob?.status === "queued";
  const canResume =
    latestJob !== null &&
    (latestJob.status === "paused" ||
      latestJob.status === "interrupted" ||
      latestJob.status === "failed" ||
      latestJob.status === "stopped");
  const hasFailedChapters = (latestJob?.failedChapterIds.length ?? 0) > 0;
  const partialFinished = latestJob?.status === "complete" && work.status === "partial";
  const canUpgradeFull = !isRunning && work.analysisMode === "fast";

  const progressPercent = useMemo(() => {
    if (!latestJob || latestJob.totalSteps <= 0) {
      if (work.chapterCount > 0 && work.analyzedChapters > 0) {
        return Math.min(100, Math.round((work.analyzedChapters / work.chapterCount) * 100));
      }
      return 0;
    }
    return Math.max(
      0,
      Math.min(100, Math.round((latestJob.completedSteps / latestJob.totalSteps) * 100)),
    );
  }, [latestJob, work.analyzedChapters, work.chapterCount]);

  function openEstimateModal(mode: "fast" | "full"): void {
    setSelectedMode(mode);
    setOverwriteUserEdited(false);
    setEstimateOpen(true);
  }

  async function handleStartSelected(): Promise<void> {
    if (busyAction) return;
    setBusyAction("start");
    setError(null);
    try {
      const { job } = await startDeconstructJob(work.id, {
        mode: selectedMode,
        overwriteUserEdited,
      });
      onJobUpdated(job);
      setEstimateOpen(false);
    } catch (caught: unknown) {
      setEstimateError(errorMessage(caught, "启动拆书任务失败"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRetryFailed(): Promise<void> {
    if (!latestJob || busyAction) return;
    setBusyAction("retry");
    setError(null);
    try {
      const { job } = latestJob.status === "complete"
        ? await retryDeconstructJob(work.id, latestJob.id)
        : await startDeconstructJob(work.id, { mode: latestJob.mode, retryFailedOnly: true });
      onJobUpdated(job);
    } catch (caught: unknown) {
      setError(errorMessage(caught, "重试拆书任务失败"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePause(): Promise<void> {
    if (!latestJob || busyAction) return;
    setBusyAction("pause");
    setError(null);
    try {
      const { job } = await pauseDeconstructJob(work.id, latestJob.id);
      onJobUpdated(job);
    } catch (caught: unknown) {
      setError(errorMessage(caught, "暂停任务失败"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResume(): Promise<void> {
    if (!latestJob || busyAction) return;
    setBusyAction("resume");
    setError(null);
    try {
      const { job } = await resumeDeconstructJob(work.id, latestJob.id);
      onJobUpdated(job);
    } catch (caught: unknown) {
      setError(errorMessage(caught, "续跑拆书任务失败"));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleStop(): Promise<void> {
    if (!latestJob || busyAction) return;
    setBusyAction("stop");
    setError(null);
    try {
      const { job } = await stopDeconstructJob(work.id, latestJob.id);
      onJobUpdated(job);
    } catch (caught: unknown) {
      setError(errorMessage(caught, "停止任务失败"));
    } finally {
      setBusyAction(null);
    }
  }

  const activeEstimate = selectedMode === "fast" ? estimates.fast : estimates.full;

  return (
    <section className="deconstruct-job-bar" aria-label="拆书后台任务进度">
      <div className="deconstruct-job-head">
        <div className="deconstruct-job-info">
          <div className="deconstruct-job-title">
            <span className={`deconstruct-status ${statusClassName(work.status, latestJob?.status)}`}>
              {statusLabel(work.status, latestJob?.status)}
            </span>
            {latestJob ? (
              <span className="deconstruct-badge is-neutral">
                {latestJob.mode === "fast" ? "快速档" : "完整档"}
              </span>
            ) : null}
            <span>{partialFinished ? "部分分析尚未完成" : latestJob ? phaseLabel(latestJob.currentPhase) : "尚未启动 AI 拆书"}</span>
          </div>

          <div className="deconstruct-job-meta">
            <span>
              已分析：{formatCount(work.analyzedChapters)} / {formatCount(work.chapterCount)} 章
            </span>
            {latestJob ? (
              <>
                <span>
                  步骤：{latestJob.completedSteps} / {latestJob.totalSteps}（{progressPercent}%）
                </span>
                {isRunning ? (
                  <span>
                    <ClockIcon size="xs" /> 预计剩余：{formatDurationSeconds(latestJob.etaSeconds)}
                  </span>
                ) : null}
                {latestJob.actualInputTokens + latestJob.actualOutputTokens > 0 ? (
                  <span>
                    已消耗约{" "}
                    {formatCount(latestJob.actualInputTokens + latestJob.actualOutputTokens)}{" "}
                    tokens
                  </span>
                ) : null}
                {hasFailedChapters ? (
                  <span>失败跳过：{latestJob.failedChapterIds.length} 章</span>
                ) : null}
              </>
            ) : (
              <span>可先用快速档（约 4 万字抽样）几分钟预览全貌，再决定是否跑完整档</span>
            )}
          </div>
        </div>

        <div className="deconstruct-job-actions">
          {isRunning ? (
            <>
              <button
                type="button"
                className="btn btn-outline deconstruct-action-btn"
                onClick={() => void handlePause()}
                disabled={busyAction !== null}
              >
                {busyAction === "pause" ? "暂停中…" : "暂停拆书"}
              </button>
              <button
                type="button"
                className="btn btn-danger deconstruct-action-btn"
                onClick={() => void handleStop()}
                disabled={busyAction !== null}
              >
                <StopIcon size="md" />
                <span>{busyAction === "stop" ? "停止中…" : "停止任务"}</span>
              </button>
            </>
          ) : (
            <>
              {canResume ? (
                <button
                  type="button"
                  className="btn btn-primary deconstruct-action-btn"
                  onClick={() => void handleResume()}
                  disabled={busyAction !== null}
                >
                  <SparkleIcon size="md" />
                  <span>{busyAction === "resume" ? "续跑中…" : "继续拆书"}</span>
                </button>
              ) : null}

              {canUpgradeFull ? (
                <button
                  type="button"
                  className="btn btn-primary deconstruct-action-btn"
                  onClick={() => openEstimateModal("full")}
                  disabled={busyAction !== null}
                >
                  <SparkleIcon size="md" />
                  <span>切换完整档拆整本</span>
                </button>
              ) : (
                <button
                  type="button"
                  className={`btn ${canResume ? "btn-outline" : "btn-primary"} deconstruct-action-btn`}
                  onClick={() => openEstimateModal("fast")}
                  disabled={busyAction !== null || work.status === "corrupt"}
                >
                  <SparkleIcon size="md" />
                  <span>{latestJob ? "重新估算拆书" : "开始拆书"}</span>
                </button>
              )}

              {hasFailedChapters || partialFinished ? (
                <button
                  type="button"
                  className="btn btn-outline deconstruct-action-btn"
                  onClick={() => void handleRetryFailed()}
                  disabled={busyAction !== null}
                >
                  <RefreshIcon size="md" />
                  <span>{busyAction === "retry" ? "重试中…" : hasFailedChapters ? "仅重拆失败章" : "补齐未完成阶段"}</span>
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div
        className="deconstruct-progress-track"
        role="progressbar"
        aria-label="拆书进度"
        aria-valuenow={progressPercent}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="deconstruct-progress-fill" style={{ transform: `scaleX(${progressPercent / 100})` }} />
      </div>

      {latestJob?.errorMessage ? (
        <p className="deconstruct-work-error">{latestJob.errorMessage}</p>
      ) : null}

      {error ? (
        <div className="alert alert-error" role="alert">
          <WarningIcon size="md" className="alert-icon" />
          <span>{error}</span>
        </div>
      ) : null}

      <Modal
        open={estimateOpen}
        title="选择拆书档位与耗时估算"
        onClose={() => !busyAction && setEstimateOpen(false)}
      >
        <div className="deconstruct-import-form">
          {loadingEstimate ? (
            <p className="deconstruct-import-hint">正在计算快速档与完整档的预计耗时与用量…</p>
          ) : (
            <div className="deconstruct-estimate-grid" role="radiogroup" aria-label="拆书档位">
              {(["fast", "full"] as const).map((mode) => {
                const item = mode === "fast" ? estimates.fast : estimates.full;
                const isSelected = selectedMode === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`deconstruct-estimate-card${isSelected ? " is-selected" : ""}`}
                    onClick={() => setSelectedMode(mode)}
                  >
                    <div className="deconstruct-card-head">
                      <strong>{mode === "fast" ? "快速档（抽样预览）" : "完整档（整本精拆）"}</strong>
                      <span className="deconstruct-badge">
                        {mode === "fast" ? "推荐先试" : "全本后台跑"}
                      </span>
                    </div>
                    {item ? (
                      <>
                        <span className="deconstruct-import-hint">
                          范围：{formatCount(item.selectedChapters)} /{" "}
                          {formatCount(item.totalChapters)} 章（{formatCount(item.selectedChars)}{" "}
                          字）
                        </span>
                        <span className="deconstruct-import-hint">
                          预计耗时：
                          {formatEstimateRange(item.estimatedSecondsMin, item.estimatedSecondsMax)}
                        </span>
                        <span className="deconstruct-import-hint">
                          预计调用：{formatCount(item.estimatedCalls)} 次 · 约{" "}
                          {formatCount(item.estimatedInputTokens + item.estimatedOutputTokens)}{" "}
                          tokens
                        </span>
                      </>
                    ) : (
                      <span className="deconstruct-import-hint">
                        {mode === "fast"
                          ? "抽取开篇、中段与尾章约 4 万字快速生成图谱、文风与技法"
                          : "后台逐章拆解整本书，支持随时暂停与断点续跑"}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {activeEstimate?.costNote ? (
            <p className="deconstruct-estimate-note">{activeEstimate.costNote}</p>
          ) : null}

          <label className="deconstruct-technique-option">
            <input
              type="checkbox"
              checked={overwriteUserEdited}
              onChange={(e) => setOverwriteUserEdited(e.target.checked)}
              disabled={busyAction !== null}
            />
            <span>覆盖我已手工编辑过的章节卡（默认保留手工修改）</span>
          </label>

          {estimateError ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="md" className="alert-icon" />
              <span>{estimateError}</span>
            </div>
          ) : null}

          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-quiet deconstruct-action-btn"
              onClick={() => setEstimateOpen(false)}
              disabled={busyAction !== null}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary deconstruct-action-btn"
              onClick={() => void handleStartSelected()}
              disabled={busyAction !== null || loadingEstimate}
            >
              <SparkleIcon size="md" />
              <span>
                {busyAction === "start"
                  ? "正在启动…"
                  : selectedMode === "fast"
                    ? "确认启动快速档"
                    : "确认启动完整档"}
              </span>
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
