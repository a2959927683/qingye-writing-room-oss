import { useState, type ReactNode } from "react";
import type { BatchWriteItemStatus, BatchWriteJobView } from "../../../shared/types";
import { CheckIcon, ChevronDownIcon, StopIcon, WarningIcon } from "../../components/icons";
import "./writing-actions.css";

export interface BatchProgressPillProps {
  job: BatchWriteJobView | null;
  busy?: boolean;
  onPause?: (jobId: string) => Promise<void> | void;
  onResume?: (jobId: string) => Promise<void> | void;
  onCancel?: (jobId: string) => Promise<void> | void;
  onOpenReviewList?: (job: BatchWriteJobView) => void;
  onOpenChapter?: (chapterId: string) => void;
}

const ITEM_STATUS_LABELS: Record<BatchWriteItemStatus, string> = {
  pending: "排队中",
  writing: "写作中",
  draft_ready: "待采纳",
  auto_adopted: "已自动采纳",
  skipped: "已跳过",
  interrupted: "中断待续",
  failed: "失败",
  canceled: "已取消",
};

export function BatchProgressPill({
  job,
  busy = false,
  onPause,
  onResume,
  onCancel,
  onOpenReviewList,
  onOpenChapter,
}: BatchProgressPillProps): ReactNode {
  const [expanded, setExpanded] = useState(false);
  if (!job) return null;

  const isRunning = job.status === "queued" || job.status === "running";
  const isPaused = job.status === "paused";
  const readyCount = job.items.filter(
    (item) => item.status === "draft_ready" || item.status === "auto_adopted",
  ).length;
  const percent =
    job.totalCount > 0 ? Math.min(100, Math.round((job.completedCount / job.totalCount) * 100)) : 0;

  const summaryText = isRunning
    ? `连写中 · ${job.currentChapterNumber ? `第 ${job.currentChapterNumber} 章` : "准备中"}（${job.completedCount}/${job.totalCount}）`
    : isPaused
      ? `连写已暂停（${job.completedCount}/${job.totalCount}）`
      : job.status === "completed"
        ? `连写完成 · ${readyCount} 章已生成${job.failedCount > 0 ? `，${job.failedCount} 章出错` : ""}`
        : job.status === "canceled"
          ? `连写已取消（已保留 ${readyCount} 份草稿）`
          : `连写出错（已完成 ${job.completedCount}/${job.totalCount}）`;

  return (
    <section className={`batch-progress-pill is-${job.status}`} aria-label="连续写章进度">
      <div className="batch-progress-head">
        <div className="batch-progress-status" role="status" aria-live="polite">
          {isRunning ? (
            <span className="spinner" aria-hidden="true" />
          ) : job.status === "completed" ? (
            <CheckIcon size="sm" />
          ) : job.status === "failed" || job.failedCount > 0 ? (
            <WarningIcon size="sm" />
          ) : null}
          <span className="batch-progress-text">{summaryText}</span>
        </div>

        <div className="batch-progress-actions">
          {isRunning && onPause ? (
            <button
              type="button"
              className="btn btn-sm btn-outline"
              disabled={busy}
              onClick={() => void onPause(job.id)}
            >
              暂停
            </button>
          ) : null}
          {isPaused && onResume ? (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busy}
              onClick={() => void onResume(job.id)}
            >
              继续
            </button>
          ) : null}
          {(isRunning || isPaused) && onCancel ? (
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              disabled={busy}
              onClick={() => void onCancel(job.id)}
            >
              <StopIcon size="sm" />
              取消
            </button>
          ) : null}
          {readyCount > 0 && onOpenReviewList ? (
            <button
              type="button"
              className="btn btn-sm btn-accent-soft"
              onClick={() => onOpenReviewList(job)}
            >
              逐章检视 ({readyCount})
            </button>
          ) : null}
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            <ChevronDownIcon size="sm" />
            <span>{expanded ? "收起" : "详情"}</span>
          </button>
        </div>
      </div>

      <div className="progress-track" aria-hidden="true">
        <div className="progress-fill" style={{ transform: `scaleX(${percent / 100})` }} />
      </div>

      {expanded ? (
        <ul className="batch-items-list">
          {job.items.map((item) => (
            <li key={item.id} className={`batch-item-row is-${item.status}`}>
              <span className="batch-item-title">
                第 {item.chapterNumber} 章 · {item.chapterTitle}
              </span>
              <span className="chip">{ITEM_STATUS_LABELS[item.status]}</span>
              {item.errorMessage ? (
                <span className="error-text">{item.errorMessage}</span>
              ) : null}
              {onOpenChapter ? (
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  onClick={() => onOpenChapter(item.chapterId)}
                >
                  打开
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
