import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ReviewAnnotation } from "../../../shared/writing-review";
import { CheckIcon, CloseIcon, PenIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { ActionGuard } from "../../lib/action-guard";
import { api, errorMessage, jsonBody } from "../../lib/api";
import { Link } from "../../lib/router";
import "./reading-layout.css";

export interface ReadingAnnotateBarProps {
  bookId: string;
  chapterId: string;
  lineId: string;
  readOnly: boolean;
  reviewId: string | null;
  annotations: ReviewAnnotation[];
  selectedQuote: { quote: string; before: string; after: string } | null;
  proposalResetKey?: number;
  onClearSelection: () => void;
  onAnnotated: () => Promise<void> | void;
  onProposalCreated: (proposalId: string) => void;
}

type SelectionPanelTab = "annotate" | "rewrite";

interface ReadingRewriteResponse {
  ok?: boolean;
  proposal?: { id: string };
  checklist?: { id: string };
  replacement?: string;
}

function annotationSourceLabel(ann: ReviewAnnotation): string {
  if (ann.source === "reader") return "阅读批注";
  if (ann.source === "editor") return "审稿批注";
  return "正文检查";
}

export function ReadingAnnotateBar({
  bookId,
  chapterId,
  lineId,
  readOnly,
  reviewId,
  annotations,
  selectedQuote,
  proposalResetKey = 0,
  onClearSelection,
  onAnnotated,
  onProposalCreated,
}: ReadingAnnotateBarProps): ReactNode {
  const { showToast } = useToast();
  const [panelTab, setPanelTab] = useState<SelectionPanelTab | null>(null);
  const [noteMessage, setNoteMessage] = useState("");
  const [rewriteMode, setRewriteMode] = useState<"rewrite" | "expand">("rewrite");
  const [instruction, setInstruction] = useState("");
  const [busy, setBusy] = useState<"annotate" | "rewrite" | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createdProposalId, setCreatedProposalId] = useState<string | null>(null);
  const guard = useMemo(() => new ActionGuard(undefined, 250), []);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      guard.invalidate("reading-annotate");
    };
  }, [guard]);

  useEffect(() => {
    setError(null);
    setConfirmDeleteId(null);
    setCreatedProposalId(null);
  }, [bookId, chapterId, lineId, proposalResetKey]);

  const hasSelection = Boolean(selectedQuote && selectedQuote.quote.trim());

  useEffect(() => {
    if (!hasSelection) { setPanelTab(null); return; }
    const close = (event: PointerEvent) => {
      if (busy || !(event.target instanceof Element)) return;
      if (!event.target.closest(".reading-selection-card, .reading-prose")) onClearSelection();
    };
    const escape = (event: KeyboardEvent) => {
      if (!busy && !event.isComposing && event.key === "Escape") onClearSelection();
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", escape);
    };
  }, [hasSelection, busy, onClearSelection]);

  async function submitAnnotation(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!selectedQuote || !selectedQuote.quote.trim() || readOnly) return;
    const message = noteMessage.trim();
    if (!message) {
      setError("请填写阅读批注内容");
      return;
    }
    const round = guard.begin({ scope: "reading-annotate", objectId: "add-note" });
    if (!round) return;
    setBusy("annotate");
    setError(null);
    try {
      await api(
        `/api/books/${encodeURIComponent(bookId)}/reading/annotations?line=${encodeURIComponent(lineId)}`,
        {
          method: "POST",
          body: jsonBody({
            chapterId,
            quote: selectedQuote.quote,
            before: selectedQuote.before,
            after: selectedQuote.after,
            message,
          }),
        },
      );
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setNoteMessage("");
      onClearSelection();
      showToast("已保存阅读批注", "success");
      await onAnnotated();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "保存阅读批注失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusy(null);
    }
  }

  async function submitRewrite(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!selectedQuote || !selectedQuote.quote.trim() || readOnly) return;
    const round = guard.begin({ scope: "reading-annotate", objectId: "ai-rewrite" });
    if (!round) return;
    setBusy("rewrite");
    setError(null);
    try {
      const res = await api<ReadingRewriteResponse>(
        `/api/books/${encodeURIComponent(bookId)}/reading/rewrite?line=${encodeURIComponent(lineId)}`,
        {
          method: "POST",
          body: jsonBody({
            chapterId,
            mode: rewriteMode,
            quote: selectedQuote.quote,
            before: selectedQuote.before,
            after: selectedQuote.after,
            instruction: instruction.trim(),
          }),
        },
      );
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      const proposalId = res.proposal?.id ?? res.checklist?.id ?? null;
      setInstruction("");
      onClearSelection();
      if (proposalId) {
        setCreatedProposalId(proposalId);
      }
      showToast("已生成待审批改写提案（采纳前不改正式正文）", "success");
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "发起 AI 局部改写失败，原稿未改动"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusy(null);
    }
  }

  async function deleteAnnotation(ann: ReviewAnnotation, event: MouseEvent<HTMLButtonElement>): Promise<void> {
    if (!reviewId || readOnly || ann.source !== "reader") return;
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const round = guard.begin({ scope: "reading-annotate", objectId: `del:${ann.id}` }, pointer);
    if (!round) return;
    setDeletingId(ann.id);
    setError(null);
    try {
      await api(
        `/api/books/${encodeURIComponent(bookId)}/reading/annotations/${encodeURIComponent(reviewId)}/${encodeURIComponent(ann.id)}?chapterId=${encodeURIComponent(chapterId)}&line=${encodeURIComponent(lineId)}`,
        { method: "DELETE" },
      );
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setConfirmDeleteId(null);
      showToast("已删除阅读批注", "info");
      await onAnnotated();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "删除阅读批注失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setDeletingId(null);
    }
  }

  if (!hasSelection && !createdProposalId && annotations.length === 0 && !error) {
    return null;
  }

  return (
    <section className="reading-annotate-wrap" aria-label="阅读批注与局部改写">
      {error && !hasSelection ? (
        <div className="alert alert-error" role="alert">
          <WarningIcon size="md" className="alert-icon" />
          <span>{error}</span>
        </div>
      ) : null}

      {createdProposalId ? createPortal(
        <div className="reading-proposal-notice" role="status">
          <div className="row row-wrap">
            <CheckIcon size="md" />
            <span>已生成待审批改写提案（采纳前不改正式正文）</span>
          </div>
          <div className="reading-proposal-actions">
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => onProposalCreated(createdProposalId)}
            >
              前往采纳 / 立即查看
            </button>
            <Link
              to={`/books/${bookId}/write?chapter=${encodeURIComponent(chapterId)}&line=${encodeURIComponent(lineId)}${createdProposalId ? `&checklist=${encodeURIComponent(createdProposalId)}` : ""}`}
              className="btn btn-sm btn-outline"
            >
              去写作室打开本章
            </Link>
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              onClick={() => setCreatedProposalId(null)}
            >
              知道了
            </button>
          </div>
        </div>, document.body
      ) : null}

      {hasSelection && selectedQuote ? (
        readOnly ? (
          <div className="alert alert-warning" role="status">
            <WarningIcon size="md" className="alert-icon" />
            <span>当前处于只读浏览模式，回到默认版本后可添加阅读批注或发起 AI 局部改写。</span>
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              onClick={onClearSelection}
            >
              取消选区
            </button>
          </div>
        ) : createPortal(
          <div className="reading-selection-card" role="region" aria-label="已选段落操作">
            <div className="reading-selection-head">
              <strong>选中修改</strong>
              <div className="reading-selection-tabs" role="tablist" aria-label="划选操作模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={panelTab === "annotate"}
                  className={`btn btn-sm btn-outline reading-selection-tab${panelTab === "annotate" ? " is-active" : ""}`}
                  onClick={() => setPanelTab("annotate")}
                  disabled={busy !== null}
                >
                  <PenIcon size="sm" />
                  添加阅读批注
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={panelTab === "rewrite"}
                  className={`btn btn-sm btn-outline reading-selection-tab${panelTab === "rewrite" ? " is-active" : ""}`}
                  onClick={() => setPanelTab("rewrite")}
                  disabled={busy !== null}
                >
                  <SparkleIcon size="sm" />
                  AI 局部改写
                </button>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-quiet"
                onClick={() => {
                  setError(null);
                  onClearSelection();
                }}
                disabled={busy !== null}
              >
                <CloseIcon size="sm" />
                取消选区
              </button>
            </div>

            {error && <p className="alert alert-error" role="alert">{error}</p>}
            {panelTab && <blockquote className="reading-selection-quote">“{selectedQuote.quote}”</blockquote>}

            {!panelTab ? null : panelTab === "annotate" ? (
              <form className="stack-sm" onSubmit={(event) => void submitAnnotation(event)}>
                <label className="field">
                  <span className="label">批注内容</span>
                  <textarea
                    className="textarea"
                    value={noteMessage}
                    onChange={(e) => setNoteMessage(e.target.value)}
                    placeholder="写下这段的节奏感受、待补伏笔或修改想法…"
                    disabled={busy !== null}
                    required
                  />
                </label>
                <div className="reading-selection-actions">
                  <button
                    type="submit"
                    className="btn btn-sm btn-primary"
                    disabled={busy !== null}
                  >
                    <CheckIcon size="sm" />
                    {busy === "annotate" ? "正在保存…" : "保存批注"}
                  </button>
                </div>
              </form>
            ) : (
              <form className="stack-sm" onSubmit={(event) => void submitRewrite(event)}>
                <div className="reading-rewrite-modes" role="group" aria-label="局部改写模式">
                  <button
                    type="button"
                    className={`btn btn-sm btn-outline reading-mode-btn${rewriteMode === "rewrite" ? " is-active" : ""}`}
                    onClick={() => setRewriteMode("rewrite")}
                    disabled={busy !== null}
                  >
                    局部改写
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm btn-outline reading-mode-btn${rewriteMode === "expand" ? " is-active" : ""}`}
                    onClick={() => setRewriteMode("expand")}
                    disabled={busy !== null}
                  >
                    局部扩写
                  </button>
                </div>
                <label className="field">
                  <span className="label">改写要求（选填）</span>
                  <input
                    className="input"
                    value={instruction}
                    onChange={(e) => setInstruction(e.target.value)}
                    placeholder="例如：语气更克制一些，补充人物动作细节…"
                    disabled={busy !== null}
                  />
                  <span className="field-hint">AI 会先生成待审批改写提案，你采纳前不会改动正式正文。</span>
                </label>
                <div className="reading-selection-actions">
                  <button
                    type="submit"
                    className="btn btn-sm btn-primary"
                    disabled={busy !== null}
                  >
                    {busy === "rewrite" ? (
                      <span className="spinner" aria-hidden="true" />
                    ) : (
                      <SparkleIcon size="sm" />
                    )}
                    {busy === "rewrite" ? "正在生成提案…" : "生成改写提案"}
                  </button>
                </div>
              </form>
            )}
          </div>, document.body
        )
      ) : null}

      {annotations.length > 0 ? (
        <div className="reading-ann-section">
          <div className="reading-ann-heading">
            <PenIcon size="sm" />
            <span>本章批注（{annotations.length}）</span>
          </div>
          <ul className="reading-ann-list">
            {annotations.map((ann) => {
              const isReader = ann.source === "reader";
              const canDelete = !readOnly && Boolean(reviewId) && isReader;
              const isConfirming = confirmDeleteId === ann.id;
              return (
                <li
                  key={ann.id}
                  className={`reading-ann-item${isReader ? " is-reader" : ""}`}
                >
                  <div className="reading-ann-head">
                    <span className={`chip ${isReader ? "chip-accent" : "chip-muted"}`}>
                      {annotationSourceLabel(ann)}
                    </span>
                    {ann.anchorMissing ? (
                      <span className="chip chip-warning">原文已改动</span>
                    ) : null}
                  </div>
                  {ann.anchor.quote ? (
                    <blockquote className="reading-ann-quote">“{ann.anchor.quote}”</blockquote>
                  ) : null}
                  <p className="reading-ann-message">{ann.message}</p>
                  {ann.suggestion ? (
                    <p className="reading-ann-suggestion">建议：{ann.suggestion}</p>
                  ) : null}
                  {canDelete ? (
                    <div className="reading-ann-actions">
                      {isConfirming ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={(event) => void deleteAnnotation(ann, event)}
                            disabled={deletingId !== null}
                          >
                            {deletingId === ann.id ? "正在删除…" : "确认删除"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={deletingId !== null}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet"
                          onClick={() => setConfirmDeleteId(ann.id)}
                          disabled={deletingId !== null}
                        >
                          <CloseIcon size="sm" />
                          删除批注
                        </button>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
