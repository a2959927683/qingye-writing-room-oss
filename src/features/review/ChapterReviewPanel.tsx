import { useCallback, useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { WriteTask } from "../../../shared/types";
import type { ChapterReview, ReviewAnnotation } from "../../../shared/writing-review";
import { CloseIcon, RefreshIcon, SparkleIcon } from "../../components/icons";
import { actionGuard } from "../../lib/action-guard";
import { api, jsonBody } from "../../lib/api";
import { useBookEvents } from "../../lib/events";
import { useReviewHighlights } from "./review-highlights";
import "./review.css";

const labels: Record<ReviewAnnotation["kind"], string> = {
  missing_event: "章纲事件没写到",
  continuity: "与前文矛盾",
  repetition: "和前文重复",
  ai_tone: "AI 腔",
  similar_opening: "开头雷同",
  similar_ending: "收尾雷同",
  short_paragraphs: "单句短段落过多",
  banned_word: "禁用词",
  deconstruct_overlap: "与拆书原文连续雷同",
};
const noAnnotations: ReviewAnnotation[] = [];
const hoverOpenDelayMs = 110;
const hoverCloseDelayMs = 240;

interface Props {
  bookId: string;
  lineId: string;
  chapterId: string;
  proposalId: string | null;
  canReview?: boolean;
  contentKey?: string | number;
  dockContainer?: HTMLElement | null;
  beforeRevise?: () => Promise<boolean>;
  onChecklist?: (id: string) => void;
  onDraft?: (id: string) => void;
  openSignal?: number;
  target: "body" | "draft";
  active?: boolean;
  children: ReactNode;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function isRunning(task: WriteTask | null): boolean {
  return task?.status === "running" || task?.status === "queued";
}

function ScopedChapterReviewPanel({
  bookId, lineId, chapterId, proposalId, canReview = false, contentKey, dockContainer, openSignal = 0, target, active = true, children,
  beforeRevise, onChecklist, onDraft,
}: Props): ReactNode {
  const [review, setReview] = useState<ChapterReview | null>(null);
  const [task, setTask] = useState<WriteTask | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");
  const [revisionNotice, setRevisionNotice] = useState("");
  const [pinned, setPinned] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const [focusedAnnotationId, setFocusedAnnotationId] = useState<string | null>(null);
  const requests = useRef({ round: 0 });
  const containerRef = useRef<HTMLElement>(null);
  const openTimerRef = useRef<number | undefined>(undefined);
  const closeTimerRef = useRef<number | undefined>(undefined);
  const autoPinnedDraftRef = useRef(false);
  const popoverId = useId();
  const scope = `review:${bookId}:${lineId}:${chapterId}:${proposalId ?? "body"}`;
  const base = `/api/books/${bookId}/chapters/${chapterId}/review`;
  const bookBase = `/api/books/${bookId}`;
  const annotations = review?.annotations ?? noAnnotations;
  const highlights = useReviewHighlights(target, annotations, active, contentKey);

  const clearHoverTimers = useCallback(() => {
    window.clearTimeout(openTimerRef.current);
    window.clearTimeout(closeTimerRef.current);
    openTimerRef.current = undefined;
    closeTimerRef.current = undefined;
  }, []);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);

  const refresh = useCallback(async () => {
    if (!active) return;
    const request = ++requests.current.round;
    try {
      const query = proposalId ? `?proposal=${encodeURIComponent(proposalId)}` : "";
      const { review: next } = await api<{ review: ChapterReview | null }>(base + query);
      if (request !== requests.current.round) return;
      setReview(next);
      setReadError("");
      if (next?.taskId) {
        const result = await api<{ task: WriteTask }>(`${bookBase}/tasks/${next.taskId}`);
        if (request === requests.current.round) setTask(result.task);
      } else {
        setTask(null);
      }
    } catch (caught) {
      if (request === requests.current.round) setReadError(messageOf(caught, "读不了审查结果，请重试"));
    }
  }, [active, base, bookBase, proposalId]);

  useEffect(() => {
    const current = requests.current;
    void refresh();
    return () => {
      current.round++;
      actionGuard.invalidate(scope);
    };
  }, [refresh, scope]);

  useBookEvents({
    bookId, lineId,
    onEvent: (event) => {
      if (!active) return;
      const revisionEvent = event.kind === "task" && event.data.taskKind !== "chat" &&
        (event.data.taskId === task?.id || event.data.chapterId === chapterId);
      if (event.kind === "review" && Array.isArray(event.data.skippedIds) && event.data.skippedIds.length > 0) {
        setRevisionNotice(`有 ${event.data.skippedIds.length} 条批注未能自动匹配，其余已完成局部修改。`);
      }
      if (((["review", "manuscript"].includes(event.kind) || revisionEvent) && event.data.chapterId === chapterId) ||
          (event.kind === "proposal" && (event.data.chapterId === undefined || event.data.chapterId === chapterId))) {
        void refresh();
      }
    },
    onResync: () => { void refresh(); },
  });

  async function act(
    event: MouseEvent<HTMLButtonElement>, id: string, opKey: string, work: () => Promise<void>,
  ): Promise<void> {
    const pointer = opKey.startsWith("toggle:") && event.detail > 0 ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const action = actionGuard.begin({ scope, objectId: id }, pointer);
    if (!action) return;
    setBusyIds((prev) => new Set(prev).add(opKey));
    setError("");
    try {
      await work();
      if (actionGuard.isCurrent(action)) await refresh();
    } catch (caught) {
      if (actionGuard.isCurrent(action)) setError(messageOf(caught, "这一步没有完成，请重试"));
    } finally {
      if (actionGuard.isCurrent(action)) {
        setBusyIds((prev) => {
          if (!prev.has(opKey)) return prev;
          const next = new Set(prev);
          next.delete(opKey);
          return next;
        });
      }
      actionGuard.finish(action);
    }
  }

  function toggleAnnotation(event: MouseEvent<HTMLButtonElement>, annotation: ReviewAnnotation): void {
    if (!review) return;
    setPinned(true);
    void act(event, annotation.id, `toggle:${annotation.id}`, async () => {
      await api(`${base}/${review.id}/annotations/${annotation.id}`, {
        method: "POST", body: jsonBody({ ignored: !annotation.ignored }),
      });
    });
  }

  function retry(event: MouseEvent<HTMLButtonElement>): void {
    if (!review) return;
    setPinned(true);
    void act(event, `retry:${review.id}`, "review:retry", async () => {
      await api(`${base}/${review.id}/retry`, { method: "POST" });
    });
  }

  function revise(event: MouseEvent<HTMLButtonElement>): void {
    if (!review) return;
    setRevisionNotice("");
    setPinned(true);
    void act(event, `revise:${review.id}`, "review:revise", async () => {
      if (beforeRevise && !await beforeRevise()) {
        throw new Error("正文还没存好，请先完成保存，再按批注修改。");
      }
      await api(`${base}/${review.id}/revise`, { method: "POST", body: jsonBody({ proposalId }) });
    });
  }

  function startOrReReview(event: MouseEvent<HTMLButtonElement>): void {
    setRevisionNotice("");
    setPinned(true);
    void act(event, `start:${review?.id ?? "new"}`, "review:start", async () => {
      if (!proposalId && beforeRevise && !await beforeRevise()) {
        throw new Error("正文还没存好，请先完成保存后再请编辑审稿。");
      }
      await api(base, { method: "POST", body: jsonBody({ proposalId }) });
    });
  }

  function stop(event: MouseEvent<HTMLButtonElement>): void {
    if (!task) return;
    void act(event, `stop:${task.id}`, "task:stop", async () => {
      await api(`${bookBase}/tasks/${task.id}/stop`, { method: "POST" });
    });
  }

  function openResult(event: MouseEvent<HTMLButtonElement>): void {
    if (!task?.proposalId) return;
    const id = task.proposalId;
    void act(event, `open:${id}`, "task:open", async () => {
      const { checklist } = await api<{ checklist: { source: string; status: string } }>(`${bookBase}/checklists/${id}`);
      if (checklist.source === "review") {
        setPinned(false);
        setHoverOpen(false);
        onChecklist?.(id);
      } else if (checklist.status === "pending" && proposalId) {
        setPinned(false);
        setHoverOpen(false);
        onDraft?.(id);
      } else {
        throw new Error("这一版草稿已经处理，可在草稿版本中查看。");
      }
    });
  }

  const reviewing = review?.status === "queued" || review?.status === "running";
  const revising = isRunning(task);
  const reviewActionBusy = busyIds.has("review:start") || busyIds.has("review:retry") || busyIds.has("review:revise");
  const activeCount = annotations.filter((item) => !item.ignored).length;
  const actionable = annotations.some(({ ignored, anchorMissing }) => !ignored && !anchorMissing);
  const reviewFailed = review?.status === "failed" || review?.status === "interrupted";
  const taskFailed = task?.status === "failed" || task?.status === "stopped" || task?.status === "interrupted";
  const showTriggerOnly = !review && !readError && canReview;
  const hasPanel = active && (Boolean(review) || Boolean(readError) || canReview);
  const isOpen = !showTriggerOnly && (pinned || hoverOpen);

  useEffect(() => {
    if (!active || !openSignal) return;
    clearHoverTimers();
    setPinned(true);
    const frame = window.requestAnimationFrame(() => {
      const targetEl = containerRef.current?.querySelector<HTMLElement>(
        ".chapter-review-popover button, .chapter-review-pill",
      );
      targetEl?.focus();
      targetEl?.scrollIntoView({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, clearHoverTimers, openSignal]);

  useEffect(() => {
    if (target !== "draft" || autoPinnedDraftRef.current) return;
    if (annotations.length > 0 || reviewFailed || revising) {
      autoPinnedDraftRef.current = true;
      setPinned(true);
    }
  }, [annotations.length, reviewFailed, revising, target]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearHoverTimers();
        setPinned(false);
        setHoverOpen(false);
      }
    };
    const handleOutside = (event: globalThis.MouseEvent) => {
      const targetNode = event.target as Node | null;
      const panel = containerRef.current;
      if (!targetNode || !panel || event.composedPath().includes(panel)) return;
      const targetEl = targetNode instanceof Element ? targetNode : targetNode.parentElement;
      if (targetEl?.closest(".paper-scroll")) return;
      clearHoverTimers();
      setPinned(false);
      setHoverOpen(false);
    };
    document.addEventListener("keydown", handleKey);
    document.addEventListener("click", handleOutside);
    return () => {
      document.removeEventListener("keydown", handleKey);
      document.removeEventListener("click", handleOutside);
    };
  }, [clearHoverTimers, isOpen]);

  function handleMouseEnter(): void {
    if (showTriggerOnly) return;
    window.clearTimeout(closeTimerRef.current);
    closeTimerRef.current = undefined;
    if (hoverOpen || pinned) return;
    openTimerRef.current = window.setTimeout(() => {
      openTimerRef.current = undefined;
      setHoverOpen(true);
    }, hoverOpenDelayMs);
  }

  function handleMouseLeave(): void {
    window.clearTimeout(openTimerRef.current);
    openTimerRef.current = undefined;
    if (!hoverOpen) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = undefined;
      setHoverOpen(false);
    }, hoverCloseDelayMs);
  }

  const pillTone = reviewing || revising
    ? "is-busy"
    : reviewFailed || readError || taskFailed
      ? "is-danger"
      : activeCount > 0
        ? "is-warning"
        : review?.status === "complete"
          ? "is-ok"
          : "is-idle";

  const pillLabel = reviewing
    ? "审稿中…"
    : revising
      ? "按批注修改中…"
      : readError
        ? "审稿读取失败"
        : reviewFailed
          ? "审稿未完成"
          : activeCount > 0
            ? `编辑批注 · ${activeCount}`
            : annotations.length > 0
              ? `批注已忽略 · ${annotations.length}`
              : "检查通过 · 0 条";

  const dockNode = hasPanel ? (
    <section
      ref={containerRef}
      className={`chapter-review${dockContainer ? " chapter-review--docked" : " chapter-review--inline"}`}
      aria-label="编辑批注和程序检查"
      onMouseEnter={dockContainer ? undefined : handleMouseEnter}
      onMouseLeave={dockContainer ? undefined : handleMouseLeave}
    >
      {showTriggerOnly ? (
        <button
          type="button"
          className="btn btn-sm chapter-review-pill is-idle"
          disabled={reviewActionBusy}
          onClick={startOrReReview}
        >
          <SparkleIcon size="sm" />
          <span>请编辑审稿</span>
        </button>
      ) : (
        <>
          <div
            id={popoverId}
            className="chapter-review-popover"
            data-open={isOpen ? "true" : "false"}
            aria-hidden={!isOpen}
          >
            <div className="chapter-review-popover__head">
              <div className="chapter-review-popover__title-group">
                <h2 className="chapter-review__heading">编辑批注和程序检查</h2>
                {annotations.length > 0 ? (
                  <span className="chip">{activeCount > 0 ? `${activeCount} 条待看` : `${annotations.length} 条`}</span>
                ) : null}
              </div>
              <div className="chapter-review__bar">
                {canReview && !reviewing && !revising ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet chapter-review__action"
                    disabled={reviewActionBusy}
                    onClick={startOrReReview}
                  >
                    <RefreshIcon size="sm" />
                    {review ? "重新审稿" : "请编辑审稿"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-icon btn-sm btn-quiet chapter-review__close"
                  aria-label="收起批注浮窗"
                  onClick={() => {
                    clearHoverTimers();
                    setPinned(false);
                    setHoverOpen(false);
                  }}
                >
                  <CloseIcon size="sm" />
                </button>
              </div>
            </div>

            <div className="chapter-review-popover__body">
              {revisionNotice ? <p className="chapter-review__notice" role="status">{revisionNotice}</p> : null}
              {readError ? (
                <div className="chapter-review__status-row" role="alert">
                  <span>{readError}</span>
                  <button type="button" className="btn btn-sm btn-outline chapter-review__action" onClick={() => void refresh()}>重新读取</button>
                </div>
              ) : null}
              {reviewing ? <p className="chapter-review__notice" role="status">编辑正在检查，草稿与正文可照常阅读。</p> : null}
              {reviewFailed ? (
                <div className="chapter-review__status-row" role="alert">
                  <span>{review?.error?.message ?? "审稿中断了，原稿已保留。"}</span>
                  <button type="button" className="btn btn-sm btn-outline chapter-review__action" disabled={reviewActionBusy} onClick={retry}>重试审稿</button>
                </div>
              ) : null}
              {review?.status === "complete" && !annotations.length ? (
                <p className="chapter-review__notice" role="status">检查完成，没有需要修改的地方。</p>
              ) : null}

              {annotations.length ? (
                <ul className="chapter-review__list">
                  {annotations.map((annotation) => (
                    <li
                      className={`chapter-review__item${annotation.ignored ? " is-ignored" : ""}${focusedAnnotationId === annotation.id ? " is-focused" : ""}`}
                      key={annotation.id}
                    >
                      <div className="chapter-review__item-head">
                        <span className={`chip chapter-review__kind${annotation.kind === "deconstruct_overlap" ? " chip-danger" : ""}`}>{labels[annotation.kind]}</span>
                        <span className="hint">{annotation.source === "editor" ? "编辑批注" : "程序检查"}</span>
                        {annotation.ignored ? <span className="chip">已忽略</span> : null}
                        {annotation.anchorMissing ? <span className="chip chip-warning">原文已改动</span> : null}
                      </div>
                      <blockquote className="chapter-review__quote">{annotation.anchor.quote}</blockquote>
                      <p className="chapter-review__msg">{annotation.message}</p>
                      {annotation.suggestion ? <p className="chapter-review__suggestion">{annotation.suggestion}</p> : null}
                      <div className="chapter-review__item-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet chapter-review__action"
                          disabled={annotation.anchorMissing}
                          onClick={() => {
                            if (!highlights.locate(annotation.anchor)) {
                              setError("原文已改动，找不到这条批注的位置。");
                            } else {
                              setError("");
                              setPinned(true);
                              setFocusedAnnotationId(annotation.id);
                            }
                          }}
                        >
                          定位原文
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline chapter-review__action"
                          disabled={busyIds.has(`toggle:${annotation.id}`)}
                          onClick={(event) => toggleAnnotation(event, annotation)}
                        >
                          {annotation.ignored ? "恢复" : "忽略"}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : null}
              {error ? <p className="chapter-review__error" role="alert">{error}</p> : null}
              {taskFailed ? (
                <p className="chapter-review__error" role="alert">
                  {task?.error?.message ?? "已停止按批注修改，原稿已保留，可以重试。"}
                </p>
              ) : null}
            </div>

            {revising || annotations.length > 0 || (task?.status === "complete" && (proposalId ? onDraft : onChecklist)) ? (
              <div className="chapter-review-popover__foot">
                {revising ? (
                  <>
                    <span className="hint" role="status">正在按批注修改，原稿已保留。</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-outline chapter-review__action"
                      disabled={busyIds.has("task:stop")}
                      onClick={stop}
                    >
                      停止修改
                    </button>
                  </>
                ) : (
                  <>
                    {annotations.length ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline chapter-review__action"
                        disabled={reviewActionBusy || reviewing || !actionable}
                        onClick={revise}
                      >
                        {taskFailed ? "重试按批注修改" : "按批注修改"}
                      </button>
                    ) : null}
                    {task?.status === "complete" && (proposalId ? onDraft : onChecklist) ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary chapter-review__action"
                        disabled={busyIds.has("task:open")}
                        onClick={openResult}
                      >
                        {proposalId ? "查看新草稿" : "查看改动清单"}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            ) : null}
          </div>

          {!isOpen || !dockContainer ? (
            <button
              type="button"
              className={`btn btn-sm chapter-review-pill ${pillTone}${isOpen ? " is-open" : ""}`}
              aria-expanded={isOpen}
              aria-controls={popoverId}
              onClick={() => {
                clearHoverTimers();
                if (pinned) {
                  setPinned(false);
                  setHoverOpen(false);
                } else {
                  setPinned(true);
                }
              }}
            >
              {reviewing || revising ? (
                <span className="spinner" />
              ) : (
                <span className={`chapter-review-dot ${pillTone}`} aria-hidden="true" />
              )}
              <span>{pillLabel}</span>
            </button>
          ) : null}
        </>
      )}
    </section>
  ) : null;

  return (
    <>
      <div ref={highlights.ref} className="chapter-review-text">{children}</div>
      {dockNode ? (dockContainer ? createPortal(dockNode, dockContainer) : dockNode) : null}
    </>
  );
}

export function ChapterReviewPanel(props: Props): ReactNode {
  return <ScopedChapterReviewPanel key={JSON.stringify([props.bookId, props.lineId, props.chapterId, props.proposalId])} {...props} />;
}
