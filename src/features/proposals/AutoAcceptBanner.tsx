import { useState, type ReactNode } from "react";
import type { AutoAcceptReceipt } from "../../../shared/types";
import { CheckIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { ApiError, api, errorMessage, jsonBody } from "../../lib/api";
import "../writing/writing-actions.css";

export interface AutoAcceptBannerProps {
  bookId: string;
  lineId?: string;
  receipt: AutoAcceptReceipt | null;
  onRolledBack?: (result: {
    proposalId: string;
    rollbackCommitHash: string;
    restoredPaths: string[];
  }) => void;
  onDismiss?: () => void;
}

export function AutoAcceptBanner({
  bookId,
  lineId,
  receipt,
  onRolledBack,
  onDismiss,
}: AutoAcceptBannerProps): ReactNode {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ message: string; paths: string[] } | null>(null);

  if (!receipt) return null;

  const shortHash = receipt.rollbackCommitHash.slice(0, 7);

  async function executeRollback(confirmOverwrite = false): Promise<void> {
    if (!receipt || busy) return;
    setBusy(true);
    setError(null);
    try {
      const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
      const res = await api<{
        restored: true;
        rollbackCommitHash: string;
        restoredPaths: string[];
      }>(
        `/api/books/${encodeURIComponent(bookId)}/proposals/${encodeURIComponent(receipt.proposalId)}/rollback${qs}`,
        {
          method: "POST",
          body: jsonBody(confirmOverwrite ? { confirmOverwrite: true } : {}),
        },
      );
      setConflict(null);
      onRolledBack?.({
        proposalId: receipt.proposalId,
        rollbackCommitHash: res.rollbackCommitHash,
        restoredPaths: res.restoredPaths,
      });
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "rollback_conflict") {
        const modifiedPaths = Array.isArray(caught.details.modifiedPaths)
          ? caught.details.modifiedPaths.filter((item): item is string => typeof item === "string")
          : [];
        setConflict({ message: caught.message, paths: modifiedPaths });
      } else {
        setError(errorMessage(caught, "回退失败，请稍后重试"));
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="auto-accept-banner" role="status" aria-live="polite" aria-label="自动采纳存档提醒">
      <div className="auto-accept-row">
        <CheckIcon size="md" />
        <span className="auto-accept-text">
          已自动采纳并创建存档（{shortHash}）：{receipt.summary}
        </span>
        <button
          type="button"
          className="btn btn-sm btn-outline"
          disabled={busy}
          onClick={() => void executeRollback(false)}
        >
          <RefreshIcon size="sm" />
          {busy ? "回退中…" : "一键回退到采纳前"}
        </button>
        {onDismiss ? (
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            disabled={busy}
            onClick={onDismiss}
          >
            知道了
          </button>
        ) : null}
      </div>

      {conflict ? (
        <div className="auto-accept-conflict" role="alert">
          <div className="row row-wrap">
            <WarningIcon size="sm" />
            <span>{conflict.message}</span>
          </div>
          {conflict.paths.length > 0 ? (
            <p className="meta-text">受影响文件：{conflict.paths.join("、")}</p>
          ) : null}
          <div className="row row-wrap">
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              disabled={busy}
              onClick={() => setConflict(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={busy}
              onClick={() => void executeRollback(true)}
            >
              {busy ? "覆盖回退中…" : "确认覆盖后续改动并回退"}
            </button>
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
