import { useState, type KeyboardEvent, type ReactNode } from "react";
import type { ChatPendingPlanView } from "../../../shared/types";
import { CheckIcon, CloseIcon, WarningIcon } from "../../components/icons";
import { api, errorMessage, jsonBody } from "../../lib/api";
import "../writing/writing-actions.css";

export interface PlanConfirmCardProps {
  plan: ChatPendingPlanView;
  bookId?: string;
  lineId?: string;
  chapterTitles?: Readonly<Record<string, string>>;
  busy?: boolean;
  onConfirm?: (planId: string) => Promise<void> | void;
  onReject?: (planId: string, reason?: string) => Promise<void> | void;
}

const PLAN_PRESET_REASONS = [
  "不要跨多章大改",
  "只调整当前章节",
  "保持原有剧情走向",
] as const;

export function PlanConfirmCard({
  plan,
  bookId,
  lineId,
  chapterTitles = {},
  busy: externalBusy = false,
  onConfirm,
  onReject,
}: PlanConfirmCardProps): ReactNode {
  const [rejectOpen, setRejectOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [localBusy, setLocalBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localStatus, setLocalStatus] = useState<ChatPendingPlanView["status"] | null>(null);
  const [localReason, setLocalReason] = useState<string | null>(null);

  const busy = externalBusy || localBusy;
  const status = localStatus ?? plan.status;
  const displayedReason = localReason ?? plan.rejectionReason;
  const lineQuery = lineId ? `?line=${encodeURIComponent(lineId)}` : "";

  async function handleConfirm(): Promise<void> {
    if (busy || status !== "pending") return;
    setLocalBusy(true);
    setError(null);
    try {
      if (onConfirm) {
        await onConfirm(plan.id);
      } else if (bookId) {
        await api(`/api/books/${encodeURIComponent(bookId)}/chat/plans/${encodeURIComponent(plan.id)}/confirm${lineQuery}`, {
          method: "POST",
          body: jsonBody({}),
        });
      }
      setLocalStatus("approved");
    } catch (caught) {
      setError(errorMessage(caught, "确认计划失败，请重试"));
    } finally {
      setLocalBusy(false);
    }
  }

  async function handleReject(submittedReason?: string): Promise<void> {
    if (busy || status !== "pending") return;
    const trimmed = submittedReason?.trim() || undefined;
    setLocalBusy(true);
    setError(null);
    try {
      if (onReject) {
        await onReject(plan.id, trimmed);
      } else if (bookId) {
        await api(`/api/books/${encodeURIComponent(bookId)}/chat/plans/${encodeURIComponent(plan.id)}/reject${lineQuery}`, {
          method: "POST",
          body: jsonBody(trimmed ? { reason: trimmed } : {}),
        });
      }
      setLocalStatus("rejected");
      setLocalReason(trimmed ?? null);
      setRejectOpen(false);
    } catch (caught) {
      setError(errorMessage(caught, "拒绝计划失败，请重试"));
    } finally {
      setLocalBusy(false);
    }
  }

  function handleReasonKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      void handleReject(reason);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setRejectOpen(false);
    }
  }

  return (
    <section className="plan-confirm-card" aria-label="执行计划确认">
      <div className="plan-confirm-head">
        <span className="chip chip-accent">执行计划</span>
        {status === "pending" ? (
          <span className="chip chip-warning" role="status" aria-live="polite">
            等待你的确认
          </span>
        ) : status === "approved" ? (
          <span className="chip chip-success" role="status" aria-live="polite">
            已同意并执行
          </span>
        ) : status === "rejected" ? (
          <span className="chip chip-muted" role="status" aria-live="polite">
            已拒绝
          </span>
        ) : (
          <span className="chip chip-muted" role="status" aria-live="polite">
            已由新计划替代
          </span>
        )}
      </div>

      <p className="plan-confirm-summary">{plan.planSummary}</p>
      {plan.scopeSummary ? <p className="plan-confirm-scope">影响范围：{plan.scopeSummary}</p> : null}

      {plan.affectedChapters.length > 0 ? (
        <div className="plan-confirm-chapters" aria-label="涉及章节">
          {plan.affectedChapters.map((chId) => (
            <span key={chId} className="chip">
              {chapterTitles[chId] ?? chId}
            </span>
          ))}
        </div>
      ) : null}

      {status === "rejected" && displayedReason ? (
        <p className="hint" role="status" aria-live="polite">
          已记入本书写作偏好：{displayedReason}
        </p>
      ) : null}

      {error ? (
        <p className="error-text" role="alert">
          <WarningIcon size="sm" />
          <span>{error}</span>
        </p>
      ) : null}

      {status === "pending" ? (
        <>
          <div className="plan-confirm-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={busy}
              onClick={() => void handleConfirm()}
            >
              <CheckIcon size="sm" />
              {busy && !rejectOpen ? "执行中…" : "同意并执行"}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-outline"
              disabled={busy}
              aria-expanded={rejectOpen}
              onClick={() => setRejectOpen((prev) => !prev)}
            >
              <CloseIcon size="sm" />
              拒绝
            </button>
          </div>

          {rejectOpen ? (
            <div className="plan-reject-box">
              <div className="plan-reject-presets">
                {PLAN_PRESET_REASONS.map((preset) => {
                  const selected = reason.trim() === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      className={`reject-chip-btn${selected ? " is-selected" : ""}`}
                      aria-pressed={selected}
                      disabled={busy}
                      onClick={() => setReason(selected ? "" : preset)}
                    >
                      {preset}
                    </button>
                  );
                })}
              </div>
              <input
                className="input"
                value={reason}
                maxLength={240}
                disabled={busy}
                aria-label="拒绝原因（选填）"
                placeholder="可选：写下原因，自动记入本书写作偏好"
                onChange={(event) => setReason(event.target.value)}
                onKeyDown={handleReasonKeyDown}
              />
              <div className="reject-reason-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  disabled={busy}
                  onClick={() => setRejectOpen(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={busy}
                  onClick={() => void handleReject(undefined)}
                >
                  跳过并拒绝
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy || !reason.trim()}
                  onClick={() => void handleReject(reason)}
                >
                  拒绝并记住偏好
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
