import type { ReactNode } from "react";
import type { PrewriteStatusView } from "../../../shared/types";
import { ArrowRightIcon, CheckIcon, SparkleIcon, StopIcon, WarningIcon } from "../../components/icons";
import "./writing-actions.css";

export interface PrewriteBannerProps {
  prewrite: PrewriteStatusView | null;
  currentChapterId?: string | null;
  busy?: boolean;
  onOpenCompare?: (prewrite: PrewriteStatusView) => void;
  onQuickAdopt?: (prewrite: PrewriteStatusView) => Promise<void> | void;
  onJumpToTarget?: (targetChapterId: string) => void;
  onCancelPrewrite?: (targetChapterId: string) => Promise<void> | void;
}

const VISIBLE_STATES = new Set<PrewriteStatusView["state"]>([
  "queued",
  "writing",
  "ready",
  "stale",
  "failed",
]);

export function PrewriteBanner({
  prewrite,
  currentChapterId = null,
  busy = false,
  onOpenCompare,
  onQuickAdopt,
  onJumpToTarget,
  onCancelPrewrite,
}: PrewriteBannerProps): ReactNode {
  if (!prewrite || !VISIBLE_STATES.has(prewrite.state)) return null;
  if (
    currentChapterId &&
    prewrite.anchorChapterId !== currentChapterId &&
    prewrite.targetChapterId !== currentChapterId
  ) {
    return null;
  }

  const targetLabel = prewrite.targetChapterNumber
    ? `第 ${prewrite.targetChapterNumber} 章${prewrite.targetChapterTitle ? `「${prewrite.targetChapterTitle}」` : ""}`
    : "下一章";
  const isOnTarget = Boolean(currentChapterId && prewrite.targetChapterId === currentChapterId);

  return (
    <div
      className={`prewrite-banner is-${prewrite.state}`}
      role="status"
      aria-live="polite"
    >
      <span className="prewrite-tag">
        {prewrite.state === "queued" || prewrite.state === "writing" ? (
          <span className="spinner" aria-hidden="true" />
        ) : prewrite.state === "failed" ? (
          <WarningIcon size="xs" />
        ) : (
          <SparkleIcon size="xs" />
        )}
        后台预写
      </span>

      <span className="prewrite-message">
        {prewrite.state === "queued" || prewrite.state === "writing"
          ? `正在后台预写${targetLabel}…`
          : prewrite.state === "ready"
            ? `已提前写好${targetLabel}待确认（不会自动覆盖正文）`
            : prewrite.state === "stale"
              ? prewrite.message || "前文或章纲已更新，原预写稿已作废，正在重排预写…"
              : prewrite.message || "后台预写未能完成"}
      </span>

      <div className="prewrite-actions">
        {(prewrite.state === "queued" || prewrite.state === "writing") &&
        prewrite.targetChapterId &&
        onCancelPrewrite ? (
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            disabled={busy}
            onClick={() => void onCancelPrewrite(prewrite.targetChapterId!)}
          >
            <StopIcon size="sm" />
            取消预写
          </button>
        ) : null}

        {prewrite.state === "ready" ? (
          <>
            {onOpenCompare ? (
              <button
                type="button"
                className="btn btn-sm btn-outline"
                disabled={busy}
                onClick={() => onOpenCompare(prewrite)}
              >
                打开对比
              </button>
            ) : null}
            {isOnTarget && onQuickAdopt ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={busy}
                onClick={() => void onQuickAdopt(prewrite)}
              >
                <CheckIcon size="sm" />
                {busy ? "采纳中…" : "直接采纳此版"}
              </button>
            ) : null}
            {!isOnTarget && prewrite.targetChapterId && onJumpToTarget ? (
              <button
                type="button"
                className="btn btn-sm btn-quiet"
                disabled={busy}
                onClick={() => onJumpToTarget(prewrite.targetChapterId!)}
              >
                前往该章
                <ArrowRightIcon size="sm" />
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
