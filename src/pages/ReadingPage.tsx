import type { BookSummary, ReadingBackground } from "../../shared/types";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { Modal } from "../components/Modal";
import { TopBar } from "../components/TopBar";
import { LoadingBlock, PageError } from "../components/page-data";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BookOpenIcon,
  CloseIcon,
  MenuIcon,
  SidebarIcon,
} from "../components/icons";
import { useToast } from "../context/Toast";
import { ActionGuard, type ActionRound } from "../lib/action-guard";
import { BookExport } from "../features/export/ExportBookPanel";
import type {
  ChecklistAcceptInput,
  ChecklistAcceptResult,
  ChecklistView,
} from "../features/proposals/ProposalChecklistPanel";

const ProposalChecklistPanel = lazy(async () => ({
  default: (await import("../features/proposals/ProposalChecklistPanel")).ProposalChecklistPanel,
}));
import { ReadingAnnotateBar } from "../features/reading/ReadingAnnotateBar";
import { ReadingVersionBar } from "../features/reading/ReadingVersionBar";
import { SourceAnnotationsBar } from "../features/sources/SourceAnnotationsBar";
import { ReadingToc } from "../features/reading/ReadingToc";
import { touchPrewriteApi } from "../features/writing/usePrewriteAndBatch";
import { ApiError, api, jsonBody } from "../lib/api";
import { getCachedBook } from "../lib/book-cache";
import { isImeComposing } from "../lib/dialog";
import { formatCount, formatDateTime } from "../lib/format";
import { Link, navigate } from "../lib/router";
import { useReadingProgress, useReadingSettings, type ReadingSessionView } from "./reading-session";

const BACKGROUNDS: Record<ReadingBackground, string> = { white: "白色", yellow: "护眼黄", dark: "深色" };
const READER_LIMITS = { fontMin: 14, fontMax: 36, lineMin: 1.2, lineMax: 3 } as const;

export function ReadingPage({
  bookId,
  chapterId,
}: {
  bookId: string;
  chapterId: string | null;
}): ReactNode {
  const [view, setView] = useState<ReadingSessionView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [chapterError, setChapterError] = useState<string | null>(null);
  const [dismissedNotice, setDismissedNotice] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [tocCollapsed, setTocCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem("qingye.reading.tocCollapsed") === "1";
    } catch {
      return false;
    }
  });
  const [fontSizeInput, setFontSizeInput] = useState<string | null>(null);
  const [lineHeightInput, setLineHeightInput] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDetailsElement>(null);
  const readingGuard = useMemo(() => new ActionGuard(undefined, 250), []);
  const activeNavRoundRef = useRef<ActionRound | null>(null);
  const fontDebounceRef = useRef<number | undefined>(undefined);
  const lineDebounceRef = useRef<number | undefined>(undefined);
  const [retry, setRetry] = useState(0);
  const [resolvedDirect, setResolvedDirect] = useState(false);
  const [previewLineId, setPreviewLineId] = useState<string | null>(null);
  const [previewCommitHash, setPreviewCommitHash] = useState<string | null>(null);
  const [selectedQuote, setSelectedQuote] = useState<{ quote: string; before: string; after: string } | null>(null);
  const [activeProposalId, setActiveProposalId] = useState<string | null>(null);
  const [activeChecklist, setActiveChecklist] = useState<ChecklistView | null>(null);
  const [proposalLoadError, setProposalLoadError] = useState<string | null>(null);
  const [proposalResetKey, setProposalResetKey] = useState(0);
  const proseRef = useRef<HTMLDivElement>(null);
  const touchSelTimerRef = useRef<number | undefined>(undefined);
  const selChangeTimerRef = useRef<number | undefined>(undefined);
  const lineSwitchReloadRef = useRef(false);
  const loadedVersionScope = useRef<string | null>(null);
  const { showToast } = useToast();
  const restoreOffset = resolvedDirect ? null : view?.progressOffset ?? null;
  const { settings, update, error: settingsError } = useReadingSettings(view?.settings);
  const { paragraphs, error: progressError } = useReadingProgress(bookId, view, scrollRef, restoreOffset);
  const style = settings ? {
    "--reader-font-size": `${settings.fontSize}px`,
    "--reader-line-height": settings.lineHeight,
  } as CSSProperties : undefined;

  useEffect(() => {
    return () => {
      window.clearTimeout(fontDebounceRef.current);
      window.clearTimeout(lineDebounceRef.current);
      readingGuard.invalidate("reading-nav");
      activeNavRoundRef.current = null;
    };
  }, [bookId, readingGuard]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setChapterError(null);
    setDismissedNotice(false);
    const params = new URLSearchParams();
    if (chapterId) params.set("chapter", chapterId);
    if (previewLineId) params.set("line", previewLineId);
    if (previewCommitHash) params.set("commit", previewCommitHash);

    const versionScope = JSON.stringify([bookId, previewLineId, retry]);
    if (chapterId && !previewCommitHash && loadedVersionScope.current === versionScope) params.set("meta", "0");
    const query = params.toString() ? `?${params.toString()}` : "";
    api<ReadingSessionView>(`/api/books/${bookId}/reading${query}`, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return;
        lineSwitchReloadRef.current = false;
        if (data.lines) loadedVersionScope.current = versionScope;
        setResolvedDirect(chapterId !== null);
        setView((prev) => ({
          ...data,
          lines: data.lines ?? prev?.lines,
          commits: data.commits ?? prev?.commits,
        }));
        setError(null);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted || (caught instanceof DOMException && caught.name === "AbortError")) return;
        const switchedLine = lineSwitchReloadRef.current;
        lineSwitchReloadRef.current = false;
        if (switchedLine && chapterId && caught instanceof ApiError && caught.status === 404) {
          navigate(`/books/${bookId}/read`, { replace: true, scroll: false });
          return;
        }
        const message = caught instanceof Error ? caught.message : "阅读模式打不开，请稍后再试";

        setView((previous) => {
          if (previous) {
            setChapterError(message);
            return previous;
          }
          setError(message);
          return previous;
        });
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        if (activeNavRoundRef.current) {
          readingGuard.finish(activeNavRoundRef.current);
          activeNavRoundRef.current = null;
        }
        setLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [bookId, chapterId, previewLineId, previewCommitHash, retry, readingGuard]);

  useEffect(() => {
    if (!view?.chapter) return;
    document.title = `${view.chapter.title} · ${view.book.title}`;
    return () => {
      document.title = "青野 · 长文写作室";
    };
  }, [view]);

  useEffect(() => {
    if (!tocOpen) return;
    const handle = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeComposing(event)) setTocOpen(false);
    };
    document.addEventListener("keydown", handle);
    return () => document.removeEventListener("keydown", handle);
  }, [tocOpen]);

  useEffect(() => {
    const handlePointerDown = (event: globalThis.MouseEvent) => {
      const el = controlsRef.current;
      if (!el?.open) return;
      const target = event.target as Node | null;
      if (target && el.contains(target)) return;
      el.open = false;
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      const el = controlsRef.current;
      if (!el?.open) return;
      if (event.key === "Escape" && !isImeComposing(event)) {
        el.open = false;
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  function navigateChapter(id: string): void {
    setTocOpen(false);
    navigate(`/books/${bookId}/read?chapter=${id}`, { scroll: false });
  }

  function goTo(id: string | null): void {
    if (!id) return;
    readingGuard.invalidate("reading-nav");
    activeNavRoundRef.current = null;
    navigateChapter(id);
  }

  function turnPage(direction: "previous" | "next", event: MouseEvent<HTMLButtonElement>): void {
    const targetId = direction === "next" ? (view?.nextId ?? null) : (view?.previousId ?? null);
    if (!targetId) return;
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const round = readingGuard.begin({ scope: "reading-nav", objectId: targetId }, pointer);
    if (!round) return;
    if (activeNavRoundRef.current) {
      readingGuard.finish(activeNavRoundRef.current);
    }
    activeNavRoundRef.current = round;
    navigateChapter(targetId);
  }

  const book: BookSummary | null = view?.book ?? null;
  const headerBook = book ?? getCachedBook(bookId);
  const chapter = view?.chapter ?? null;
  const activeReadingLineId = view?.lineId ?? view?.book.activeLineId ?? "main";
  const isReadOnlySnapshotOrInactiveLine =
    Boolean(view?.readOnly) ||
    Boolean(previewCommitHash) ||
    (view?.viewSource ?? "active") !== "active" ||
    activeReadingLineId !== (view?.book.activeLineId ?? "main");

  useEffect(() => {
    if (!view || !chapter || isReadOnlySnapshotOrInactiveLine) return;
    const timer = window.setTimeout(() => {
      void touchPrewriteApi(bookId, chapter.id, activeReadingLineId).catch(() => undefined);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [activeReadingLineId, bookId, chapter, isReadOnlySnapshotOrInactiveLine, view]);

  const toc = view?.toc ?? [];
  const currentIndex = chapter ? toc.findIndex((entry) => entry.id === chapter.id) : -1;
  const progressRatio = toc.length > 0 && currentIndex >= 0 ? (currentIndex + 1) / toc.length : 0;

  const captureProseSelection = useCallback(() => {
    if (view?.readOnly || !chapter) return;
    const proseEl = proseRef.current;
    const sel = window.getSelection();
    if (!proseEl || !sel || sel.rangeCount === 0) return;
    if (sel.isCollapsed) {
      if (proseEl.contains(sel.anchorNode)) setSelectedQuote(null);
      return;
    }
    if (!proseEl.contains(sel.anchorNode) || !proseEl.contains(sel.focusNode)) return;
    const range = sel.getRangeAt(0);
    const offset = (node: Node, local: number) => {
      const el = node instanceof Element ? node : node.parentElement;
      const paragraph = el?.closest<HTMLElement>("[data-reading-offset]");
      if (!paragraph) return null;
      const prefix = document.createRange();
      prefix.selectNodeContents(paragraph);
      prefix.setEnd(node, local);
      return Number(paragraph.dataset.readingOffset) + prefix.toString().length;
    };
    const idx = offset(range.startContainer, range.startOffset);
    const end = offset(range.endContainer, range.endOffset);
    if (idx === null || end === null) return;
    const text = chapter.text.slice(idx, end);
    if (!text.trim()) return;
    setSelectedQuote({
      quote: text,
      before: chapter.text.slice(Math.max(0, idx - 32), idx),
      after: chapter.text.slice(idx + text.length, idx + text.length + 32),
    });
  }, [chapter, view?.readOnly]);

  const clearProseSelection = useCallback(() => {
    setSelectedQuote(null);
    const proseEl = proseRef.current;
    const sel = window.getSelection();
    if (proseEl && sel && sel.rangeCount > 0 && proseEl.contains(sel.anchorNode)) {
      sel.removeAllRanges();
    }
  }, []);

  useEffect(() => {
    if (view?.readOnly || !chapter) return;
    const handleSelectionChange = () => {
      window.clearTimeout(selChangeTimerRef.current);
      selChangeTimerRef.current = window.setTimeout(() => {
        captureProseSelection();
      }, 90);
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
      window.clearTimeout(selChangeTimerRef.current);
      window.clearTimeout(touchSelTimerRef.current);
    };
  }, [captureProseSelection, chapter, view?.readOnly]);

  useEffect(() => {
    if (!activeProposalId) {
      setActiveChecklist(null);
      setProposalLoadError(null);
      return;
    }
    let cancelled = false;
    setActiveChecklist(null);
    setProposalLoadError(null);
    api<{ checklist: ChecklistView }>(
      `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(activeProposalId)}?line=${encodeURIComponent(activeReadingLineId)}`,
    )
      .then((res) => {
        if (!cancelled) setActiveChecklist(res.checklist);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setProposalLoadError(caught instanceof Error ? caught.message : "这张改写清单读不了");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeProposalId, activeReadingLineId, bookId]);

  async function acceptReadingProposal(input: ChecklistAcceptInput): Promise<ChecklistAcceptResult> {
    if (!activeProposalId) throw new Error("请先选择一张改写清单");
    const lineQuery = `?line=${encodeURIComponent(activeReadingLineId)}`;
    try {
      const data = await api<{ checklist: ChecklistView; targetLineId?: string }>(
        `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(activeProposalId)}/accept${lineQuery}`,
        { method: "POST", body: jsonBody(input) },
      );
      setActiveProposalId(null);
      setActiveChecklist(null);
      setProposalResetKey((k) => k + 1);
      if (data.targetLineId && data.targetLineId !== activeReadingLineId) {
        setPreviewLineId(data.targetLineId);
      } else {
        setRetry((value) => value + 1);
      }
      showToast("已采纳改写提案，阅读正文已更新", "success");
      return data;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "proposal_conflict" && Array.isArray(caught.details.items)) {
        return { conflicts: caught.details.items as Array<{ id: string; current: unknown }> };
      }
      throw caught;
    }
  }

  async function rejectReadingProposal(ids: string[], reason?: string): Promise<ChecklistView> {
    if (!activeProposalId) throw new Error("请先选择一张改写清单");
    const { checklist } = await api<{ checklist: ChecklistView }>(
      `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(activeProposalId)}/reject?line=${encodeURIComponent(activeReadingLineId)}`,
      { method: "POST", body: jsonBody(reason ? { itemIds: ids, reason } : { itemIds: ids }) },
    );
    return checklist;
  }

  function toggleTocCollapsed(): void {
    setTocCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem("qingye.reading.tocCollapsed", next ? "1" : "0");
      } catch {

      }
      return next;
    });
  }

  return (
    <div className="app-frame is-fill reading-frame">
      <TopBar
        book={headerBook}
        section="read"
        onLineChanged={() => {
          lineSwitchReloadRef.current = true;
          setError(null);
          setChapterError(null);
          setRetry((value) => value + 1);
        }}
      />
      <main className="app-main reading-main">
        <div className={`reading-shell glass${tocCollapsed ? " is-toc-collapsed" : ""}`}>
          <aside className={`reading-toc${tocOpen ? " is-open" : ""}`} aria-label="目录">
            <div className="reading-toc-head">
              <span className="rail-title">目录</span>
              <span className="rail-count">{toc.length} 章</span>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-icon btn-sm btn-quiet reading-toc-collapse"
                onClick={toggleTocCollapsed}
                aria-label="收起目录"
                title="收起目录"
              >
                <SidebarIcon size="md" />
              </button>
              <button
                type="button"
                className="btn btn-icon btn-sm btn-quiet reading-toc-close"
                onClick={() => setTocOpen(false)}
                aria-label="收起目录"
              >
                <CloseIcon size="lg" />
              </button>
            </div>
            <ReadingToc toc={toc} activeId={chapter?.id} activeIndex={currentIndex} open={tocOpen} onSelect={goTo} />
            <div className="reading-toc-foot">
              <Link to={`/books/${bookId}/write`} className="rail-link">
                <BookOpenIcon size="md" />
                回到写作室
              </Link>
            </div>
          </aside>

          <section className="reading-paper" aria-label="正文" data-background={settings?.background} style={style}>
            {progressRatio > 0 ? (
              <div className="reading-progress-track" aria-hidden="true">
                <div className="reading-progress-fill" style={{ transform: `scaleX(${progressRatio})` }} />
              </div>
            ) : null}
            <div className="reading-topbar">
              {tocCollapsed ? (
                <button
                  type="button"
                  className="btn btn-sm btn-quiet reading-toc-expand"
                  onClick={toggleTocCollapsed}
                  aria-label="展开目录"
                  title="展开目录"
                >
                  <SidebarIcon size="md" />
                  <span>目录</span>
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-sm btn-quiet reading-toc-toggle"
                onClick={() => setTocOpen(true)}
                aria-label="打开目录"
              >
                <MenuIcon size="md" />
                目录
              </button>
              <span className="reading-kicker">
                {chapter ? `${chapter.partTitle || "全书"} · 第 ${chapter.number} 章` : "阅读"}
              </span>
              <span className="spacer" />
              <span className="reading-progress">
                {toc.length > 0 && currentIndex >= 0
                  ? `${formatCount(currentIndex + 1)} / ${formatCount(toc.length)}`
                  : "还没有章"}
              </span>
              <span className="reading-topbar-sep" aria-hidden="true" />
              {view?.deviceLineId && (
                <BookExport
                  key={bookId}
                  variant="compact"
                  bookId={bookId}
                  bookTitle={view.book.title}
                  deviceLineId={view.deviceLineId}
                />
              )}
              <span className="reading-topbar-sep" aria-hidden="true" />
              {settings ? (
                <details ref={controlsRef} className="reading-controls">
                  <summary className="btn btn-sm toolbar-tool reading-action-btn">阅读设置</summary>
                  <div className="reading-controls-body stack-sm">
                    <div className="reading-controls-pair">
                      <label className="field">
                        <span className="label">字号</span>
                        <input
                          className="input"
                          type="number"
                          min={READER_LIMITS.fontMin}
                          max={READER_LIMITS.fontMax}
                          value={fontSizeInput ?? String(settings.fontSize)}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setFontSizeInput(raw);
                            window.clearTimeout(fontDebounceRef.current);
                            const value = Number(raw);
                            if (raw.trim() !== "" && Number.isFinite(value) && value >= READER_LIMITS.fontMin && value <= READER_LIMITS.fontMax) {
                              fontDebounceRef.current = window.setTimeout(() => update({ fontSize: Math.round(value) }), 180);
                            }
                          }}
                          onBlur={() => {
                            window.clearTimeout(fontDebounceRef.current);
                            if (fontSizeInput !== null) {
                              const value = Number(fontSizeInput);
                              if (fontSizeInput.trim() !== "" && Number.isFinite(value) && value >= READER_LIMITS.fontMin && value <= READER_LIMITS.fontMax) {
                                update({ fontSize: Math.round(value) });
                              }
                              setFontSizeInput(null);
                            }
                          }}
                        />
                      </label>
                      <label className="field">
                        <span className="label">行距</span>
                        <input
                          className="input"
                          type="number"
                          min={READER_LIMITS.lineMin}
                          max={READER_LIMITS.lineMax}
                          step={0.05}
                          value={lineHeightInput ?? String(settings.lineHeight)}
                          onChange={(event) => {
                            const raw = event.target.value;
                            setLineHeightInput(raw);
                            window.clearTimeout(lineDebounceRef.current);
                            const value = Number(raw);
                            if (raw.trim() !== "" && Number.isFinite(value) && value >= READER_LIMITS.lineMin && value <= READER_LIMITS.lineMax) {
                              lineDebounceRef.current = window.setTimeout(() => update({ lineHeight: value }), 180);
                            }
                          }}
                          onBlur={() => {
                            window.clearTimeout(lineDebounceRef.current);
                            if (lineHeightInput !== null) {
                              const value = Number(lineHeightInput);
                              if (lineHeightInput.trim() !== "" && Number.isFinite(value) && value >= READER_LIMITS.lineMin && value <= READER_LIMITS.lineMax) {
                                update({ lineHeight: value });
                              }
                              setLineHeightInput(null);
                            }
                          }}
                        />
                      </label>
                    </div>
                    <label className="field">
                      <span className="label">背景</span>
                      <select className="select" value={settings.background}
                        onChange={(event) => update({ background: event.target.value as ReadingBackground })}>
                        {Object.entries(BACKGROUNDS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                      </select>
                    </label>
                    {view && ((view.lines?.length ?? 0) > 0 || (view.commits?.length ?? 0) > 0) ? (
                      <>
                        <div className="divider" />
                        {(view.lines?.length ?? 0) > 0 ? (
                          <label className="field">
                            <span className="label">剧情线</span>
                            <select
                              className="select"
                              aria-label="选择阅读剧情线"
                              value={activeReadingLineId}
                              onChange={(event) => {
                                const next = event.target.value;
                                setSelectedQuote(null);
                                setPreviewCommitHash(null);
                                setPreviewLineId(view.officialLineId && next === view.officialLineId ? null : next || null);
                              }}
                            >
                              {(view.lines ?? []).map((line) => {
                                const isOfficial = line.isOfficial || line.id === view.officialLineId;
                                return (
                                  <option key={line.id} value={line.id}>
                                    {isOfficial ? `★ 正式版 · ${line.name}` : line.name}（{line.doneChapterCount} 章）
                                  </option>
                                );
                              })}
                            </select>
                          </label>
                        ) : null}
                        <label className="field">
                          <span className="label">历史存档</span>
                          <select
                            className="select"
                            aria-label="选择历史存档版本"
                            value={view.commitHash ?? ""}
                            onChange={(event) => {
                              setSelectedQuote(null);
                              setPreviewCommitHash(event.target.value || null);
                            }}
                          >
                            <option value="">当前最新</option>
                            {(view.commits ?? []).map((commit) => (
                              <option key={commit.hash} value={commit.hash}>
                                {commit.shortHash} · {commit.message}（{formatDateTime(commit.at)}）
                              </option>
                            ))}
                          </select>
                        </label>
                      </>
                    ) : null}
                  </div>
                </details>
              ) : (
                <button type="button" className="btn btn-sm toolbar-tool reading-action-btn" disabled>
                  阅读设置
                </button>
              )}
              <Link to={`/books/${bookId}/write`} className="btn btn-sm toolbar-tool reading-action-btn reading-write-link">
                去写
              </Link>
            </div>

            {view && ((view.lines?.length ?? 0) > 0 || (view.commits?.length ?? 0) > 0) ? (
              <ReadingVersionBar
                lines={view.lines ?? []}
                commits={view.commits ?? []}
                currentLineId={view.lineId ?? view.book.activeLineId ?? "main"}
                officialLineId={view.officialLineId ?? null}
                commitHash={view.commitHash ?? null}
                viewSource={view.viewSource ?? "active"}
                readOnly={Boolean(view.readOnly)}
                onSelectLine={(nextLineId) => {
                  setSelectedQuote(null);
                  setPreviewCommitHash(null);
                  setPreviewLineId(nextLineId);
                }}
                onSelectCommit={(nextHash) => {
                  setSelectedQuote(null);
                  setPreviewCommitHash(nextHash);
                }}
              />
            ) : null}

            {(settingsError || progressError || (view?.progressMissing && !dismissedNotice)) ? (
              <div className="conflict-banner" role="status">
                <span>{settingsError || progressError || "原文已改动，找不到上次读到的段落。"}</span>
                <span className="spacer" />
                {view?.progressMissing && !settingsError && !progressError ? (
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setDismissedNotice(true)}>
                    知道了
                  </button>
                ) : null}
              </div>
            ) : null}
            {error ? (
              <div className="reading-scroll" ref={scrollRef}>
                <div className="reading-page">
                  <PageError message={error} onRetry={() => chapterId ? navigate(`/books/${bookId}/read`, { replace: true }) : setRetry((value) => value + 1)} />
                </div>
              </div>
            ) : loading && !view ? (
              <div className="reading-scroll">
                <div className="reading-page">
                  <LoadingBlock />
                </div>
              </div>
            ) : !chapter ? (
              <div className="reading-scroll">
                <div className="reading-page">
                  <div className="reading-empty">
                    <span className="deco deco-new-book" aria-hidden="true" />
                    <h1 className="empty-title">还没有可以读的章</h1>
                    <p className="empty-text">
                      采纳 AI 的草稿，或者手写一章点“本章写完”，这一章就会汇编进阅读模式。
                      未采纳的草稿不会出现在这里。
                    </p>
                    <Link to={`/books/${bookId}/write`} className="btn btn-primary">
                      去写作室
                    </Link>
                  </div>
                </div>
              </div>
            ) : (
              <>
                {chapterError ? (
                  <div className="conflict-banner" role="alert">
                    <span>{chapterError}</span>
                    <span className="spacer" />
                    <button type="button" className="btn btn-sm btn-quiet" onClick={() => setChapterError(null)}>
                      关闭
                    </button>
                  </div>
                ) : null}
                <div className="reading-scroll" ref={scrollRef}>
                  <article key={chapter.id} className="reading-page" aria-label={`第 ${chapter.number} 章 ${chapter.title}`}>
                    <span className="reading-meta">
                      {chapter.partTitle ? `${chapter.partTitle} · ` : ""}第 {chapter.number} 章
                    </span>
                    <h1 className="reading-title">{chapter.title}</h1>
                    <div
                      ref={proseRef}
                      className="reading-prose"
                      onMouseUp={captureProseSelection}
                      onTouchEnd={() => {
                        window.clearTimeout(touchSelTimerRef.current);
                        touchSelTimerRef.current = window.setTimeout(captureProseSelection, 50);
                      }}
                    >
                      {paragraphs.map(({ offset, text }) => <p key={offset} data-reading-offset={offset}>{text}</p>)}
                    </div>
                    {view?.sourceTrackingEnabled && (view.sourceAnnotations?.length ?? 0) > 0 ? (
                      <SourceAnnotationsBar annotations={view.sourceAnnotations ?? []} readOnly />
                    ) : null}
                    {view ? (
                      <ReadingAnnotateBar
                        bookId={bookId}
                        chapterId={chapter.id}
                        lineId={activeReadingLineId}
                        readOnly={Boolean(view.readOnly)}
                        reviewId={view.reviewId ?? null}
                        annotations={view.annotations ?? []}
                        selectedQuote={selectedQuote}
                        proposalResetKey={proposalResetKey}
                        onClearSelection={clearProseSelection}
                        onAnnotated={() => {
                          setRetry((value) => value + 1);
                        }}
                        onProposalCreated={(proposalId) => {
                          clearProseSelection();
                          setActiveProposalId(proposalId);
                        }}
                      />
                    ) : null}
                    <span className="reading-foot">
                      这一章 {formatCount(chapter.wordCount)} 字
                    </span>
                  </article>
                </div>
                <div className="reading-nav">
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={(event) => turnPage("previous", event)}
                    disabled={!view?.previousId}
                  >
                    <ArrowLeftIcon size="md" />
                    上一章
                  </button>
                  <span className="reading-nav-label">
                    {toc[currentIndex + 1] ? `下一章 · ${toc[currentIndex + 1]!.title}` : "读到这里了"}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={(event) => turnPage("next", event)}
                    disabled={!view?.nextId}
                  >
                    下一章
                    <ArrowRightIcon size="md" />
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </main>
      {activeProposalId ? (
        <Modal open title="采纳局部改写" onClose={() => setActiveProposalId(null)}>
          <div className="stack" data-shortcut-scope="proposals">
            {proposalLoadError ? <p role="alert" className="alert alert-error">{proposalLoadError}</p> : null}
            {activeChecklist?.id === activeProposalId ? (
              <Suspense fallback={<p role="status">正在读取改写提案…</p>}>
                <ProposalChecklistPanel
                  key={activeProposalId}
                  checklist={activeChecklist}
                  onAccept={acceptReadingProposal}
                  onReject={rejectReadingProposal}
                  onChange={setActiveChecklist}
                />
              </Suspense>
            ) : !proposalLoadError ? (
              <p role="status">正在读取改写提案…</p>
            ) : null}
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
