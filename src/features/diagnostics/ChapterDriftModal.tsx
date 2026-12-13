import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { errorMessage } from "../../lib/api";
import { Link } from "../../lib/router";
import {
  ProposalChecklistPanel,
  type ChecklistView,
} from "../proposals/ProposalChecklistPanel";
import {
  acceptChecklistApi,
  dismissChapterDriftApi,
  fetchChapterDrift,
  rejectChecklistApi,
  syncOutlineFromBodyApi,
  type ChapterDriftDetail,
} from "./diagnostics-api";
import "./diagnostics.css";

interface ChapterDriftModalProps {
  open: boolean;
  bookId: string;
  lineId?: string;
  chapterId: string | null;
  onClose: () => void;
  onResolved: () => void;
  onRewriteFromOutline: (chapterId: string) => void;
  onOpenConsistencyCheck: () => void;
}

export function ChapterDriftModal({
  open,
  bookId,
  lineId,
  chapterId,
  onClose,
  onResolved,
  onRewriteFromOutline,
  onOpenConsistencyCheck,
}: ChapterDriftModalProps): ReactNode {
  const [detail, setDetail] = useState<ChapterDriftDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checklist, setChecklist] = useState<ChecklistView | null>(null);

  const load = useCallback(async () => {
    if (!chapterId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchChapterDrift(bookId, chapterId, lineId);
      setDetail(res);
    } catch (err) {
      setError(errorMessage(err, "读取章节同步状态失败"));
    } finally {
      setLoading(false);
    }
  }, [bookId, chapterId, lineId]);

  useEffect(() => {
    if (open && chapterId) {
      setChecklist(null);
      void load();
    }
  }, [open, chapterId, load]);

  async function handleDismiss() {
    if (!chapterId) return;
    setBusy(true);
    setError(null);
    try {
      await dismissChapterDriftApi(bookId, chapterId, lineId);
      onResolved();
      onClose();
    } catch (err) {
      setError(errorMessage(err, "暂不处理操作失败"));
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncOutline() {
    if (!chapterId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await syncOutlineFromBodyApi(bookId, chapterId, lineId);
      setChecklist(res.proposal);
    } catch (err) {
      setError(errorMessage(err, "从正文反推同步章纲失败"));
    } finally {
      setBusy(false);
    }
  }

  const driftLabel =
    detail?.state.driftKind === "both"
      ? "章纲与正文都发生过较大调整，当前可能不一致"
      : detail?.state.driftKind === "body_changed"
        ? "已写完正文发生了较大改动，可能已偏离原章纲"
        : detail?.state.driftKind === "outline_changed"
          ? "章纲已被修改，而正文尚未随之重写"
          : "当前章纲与正文基本同步";

  return (
    <Modal
      open={open && Boolean(chapterId)}
      title={detail ? `第 ${detail.state.chapterNumber} 章 · 框架与正文同步确认` : "框架与正文对比"}
      onClose={onClose}
    >
      <div className="diag-panel">
        {error ? <p className="error-text" role="alert">{error}</p> : null}
        {loading && !detail ? <p className="meta-text">正在比对当前章纲与正文…</p> : null}

        {detail ? (
          <>
            <div className="diag-summary">
              <strong>当前状态：</strong>{driftLabel}
            </div>

            <div className="diag-compare-grid">
              <div className="diag-box">
                <div className="diag-box-title">当前章纲</div>
                <div className="diag-box-body">
                  {[
                    `标题：${detail.chapter.title}`,
                    `必须发生的事：${detail.chapter.outline || "（空）"}`,
                    `情绪走向：${detail.chapter.emotion || "（空）"}`,
                    `出场人物：${detail.chapter.characters.join("、") || "（空）"}`,
                    `章末钩子：${(detail.chapter as { hook?: string }).hook || "（空）"}`,
                  ].join("\n")}
                </div>
              </div>
              <div className="diag-box">
                <div className="diag-box-title">当前正文（约 {detail.bodyWordCount} 字）</div>
                <div className="diag-box-body">
                  {detail.bodyPreview || "（尚未写入正文）"}
                </div>
              </div>
            </div>

            {checklist ? (
              <div className="diag-box">
                <div className="diag-box-title">
                  已生成章纲同步提案（可先对比再采纳，也可前往审批页查看）
                </div>
                <ProposalChecklistPanel
                  checklist={checklist}
                  onAccept={(input) => acceptChecklistApi(bookId, checklist.id, input)}
                  onReject={(ids) => rejectChecklistApi(bookId, checklist.id, ids)}
                  onChange={(updated) => {
                    setChecklist(updated);
                    if (updated.items.every((item) => item.status !== "pending")) {
                      onResolved();
                      void load();
                    }
                  }}
                />
                <div className="diag-choice-row">
                  <Link to={`/books/${bookId}/approval`} className="btn btn-sm btn-quiet">
                    前往审批中心
                  </Link>
                </div>
              </div>
            ) : (
              <div className="diag-choice-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => {
                    if (!chapterId) return;
                    onRewriteFromOutline(chapterId);
                    onClose();
                  }}
                >
                  按新章纲重写
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={busy || detail.bodyWordCount === 0}
                  onClick={() => void handleSyncOutline()}
                >
                  {busy ? "正在归纳章纲…" : "把章纲改成与正文一致"}
                </button>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={busy}
                  onClick={() => void handleDismiss()}
                >
                  暂不处理
                </button>
                <button
                  type="button"
                  className="btn btn-quiet"
                  disabled={busy}
                  onClick={() => {
                    onClose();
                    onOpenConsistencyCheck();
                  }}
                >
                  运行全书一致性检查
                </button>
              </div>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
