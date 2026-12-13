import {
  useEffect,
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { DeconstructChapter } from "../../../shared/deconstruct";
import { CheckIcon, WarningIcon } from "../../components/icons";
import { errorMessage } from "../../lib/api";
import { formatCount } from "../../lib/format";
import {
  getDeconstructChapterText,
  mergeDeconstructChapterNext,
  splitDeconstructChapter,
  updateDeconstructChapter,
} from "./deconstruct-api";

export interface DeconstructBoundaryViewProps {
  workId: string;
  chapters: DeconstructChapter[];
  selectedChapterId?: string | null;
  onSelectChapter?: (chapterId: string) => void;
  onChaptersChanged: (chapters: DeconstructChapter[], activeChapterId?: string) => void;
  disabled?: boolean;
}

function boundarySourceLabel(source: DeconstructChapter["boundarySource"]): string {
  if (source === "epub_spine") return "EPUB 目录";
  if (source === "manual") return "手工校正";
  return "自动识别";
}

export function DeconstructBoundaryView({
  workId,
  chapters,
  selectedChapterId,
  onSelectChapter,
  onChaptersChanged,
  disabled = false,
}: DeconstructBoundaryViewProps): ReactNode {
  const filterInputId = useId();
  const volumeInputId = useId();
  const titleInputId = useId();

  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(
    chapters[0]?.id ?? null,
  );
  const [filterText, setFilterText] = useState("");
  const [visibleChapterCount, setVisibleChapterCount] = useState(80);
  const [paragraphs, setParagraphs] = useState<string[]>([]);
  const [loadingText, setLoadingText] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);

  const [volumeDraft, setVolumeDraft] = useState("");
  const [titleDraft, setTitleDraft] = useState("");
  const [savingMeta, setSavingMeta] = useState(false);

  const [splitIndex, setSplitIndex] = useState<number | null>(null);
  const [splitNewTitle, setSplitNewTitle] = useState("");
  const [splitting, setSplitting] = useState(false);

  const [confirmMerge, setConfirmMerge] = useState(false);
  const [merging, setMerging] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const activeChapterId = useMemo(() => {
    const preferred = selectedChapterId ?? internalSelectedId;
    if (preferred && chapters.some((item) => item.id === preferred)) return preferred;
    return chapters[0]?.id ?? null;
  }, [selectedChapterId, internalSelectedId, chapters]);

  const activeIndex = useMemo(
    () => chapters.findIndex((item) => item.id === activeChapterId),
    [chapters, activeChapterId],
  );
  const activeChapter = activeIndex >= 0 ? chapters[activeIndex] ?? null : null;
  const nextChapter = activeIndex >= 0 ? chapters[activeIndex + 1] ?? null : null;

  const filteredChapters = useMemo(() => {
    const needle = filterText.trim().toLowerCase();
    if (!needle) return chapters;
    return chapters.filter(
      (item) =>
        item.title.toLowerCase().includes(needle) ||
        item.volumeTitle.toLowerCase().includes(needle) ||
        String(item.chapterOrder).includes(needle),
    );
  }, [chapters, filterText]);

  useEffect(() => {
    setVisibleChapterCount(80);
  }, [filterText]);

  useEffect(() => {
    if (!activeChapterId) return;
    const idx = filteredChapters.findIndex((item) => item.id === activeChapterId);
    if (idx >= 0) {
      setVisibleChapterCount((prev) => (idx >= prev ? Math.ceil((idx + 1) / 80) * 80 : prev));
    }
  }, [activeChapterId, filteredChapters]);

  const activeChapterKey = activeChapter?.id ?? null;
  const activeChapterTitle = activeChapter?.title ?? "";
  const activeChapterVolume = activeChapter?.volumeTitle ?? "";

  useEffect(() => {
    if (!activeChapterKey) {
      setVolumeDraft("");
      setTitleDraft("");
      setParagraphs([]);
      setSplitIndex(null);
      setConfirmMerge(false);
      return;
    }
    setVolumeDraft(activeChapterVolume);
    setTitleDraft(activeChapterTitle);
    setSplitIndex(null);
    setSplitNewTitle("");
    setConfirmMerge(false);
    setActionError(null);
  }, [activeChapterKey, activeChapterTitle, activeChapterVolume]);

  useEffect(() => {
    if (!activeChapterId) {
      setParagraphs([]);
      setLoadingText(false);
      return;
    }
    const controller = new AbortController();
    setLoadingText(true);
    setTextError(null);
    void getDeconstructChapterText(workId, activeChapterId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const list =
          res.paragraphs.length > 0
            ? res.paragraphs
            : res.text
                .split(/\n+/)
                .map((item) => item.trim())
                .filter(Boolean);
        setParagraphs(list);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setTextError(errorMessage(caught, "读取本章正文失败，请重试"));
        setParagraphs([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingText(false);
      });
    return () => {
      controller.abort();
    };
  }, [workId, activeChapterId, reloadTick]);

  function handleSelect(chapterId: string): void {
    setInternalSelectedId(chapterId);
    onSelectChapter?.(chapterId);
    setActionNotice(null);
  }

  function isImeComposing(event: KeyboardEvent<HTMLInputElement>): boolean {
    return event.nativeEvent.isComposing || event.keyCode === 229;
  }

  async function handleSaveMeta(): Promise<void> {
    if (!activeChapter || disabled || savingMeta) return;
    const trimmedTitle = titleDraft.trim();
    if (!trimmedTitle) {
      setActionError("章节标题不能为空");
      return;
    }
    setSavingMeta(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const { chapter } = await updateDeconstructChapter(workId, activeChapter.id, {
        title: trimmedTitle,
        volumeTitle: volumeDraft.trim(),
      });
      const updated = chapters.map((item) => (item.id === chapter.id ? chapter : item));
      onChaptersChanged(updated, chapter.id);
      setActionNotice("已保存卷名与章节标题");
    } catch (caught: unknown) {
      setActionError(errorMessage(caught, "保存章节信息失败"));
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleConfirmSplit(): Promise<void> {
    if (!activeChapter || splitIndex === null || disabled || splitting) return;
    setSplitting(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await splitDeconstructChapter(workId, activeChapter.id, {
        afterParagraphIndex: splitIndex,
        newTitle: splitNewTitle.trim() || undefined,
      });
      onChaptersChanged(result.chapters, result.leftChapter.id);
      setSplitIndex(null);
      setSplitNewTitle("");
      setReloadTick((prev) => prev + 1);
      setActionNotice(`已拆分为两章，新章节为《${result.rightChapter.title}》`);
    } catch (caught: unknown) {
      setActionError(errorMessage(caught, "拆分章节失败，请检查所选段落位置"));
    } finally {
      setSplitting(false);
    }
  }

  async function handleMergeNext(): Promise<void> {
    if (!activeChapter || !nextChapter || disabled || merging) return;
    setMerging(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const result = await mergeDeconstructChapterNext(workId, activeChapter.id);
      onChaptersChanged(result.chapters, result.mergedChapter.id);
      setConfirmMerge(false);
      setReloadTick((prev) => prev + 1);
      setActionNotice(`已将下一章并入《${result.mergedChapter.title}》`);
    } catch (caught: unknown) {
      setActionError(errorMessage(caught, "合并下一章失败"));
    } finally {
      setMerging(false);
    }
  }

  if (chapters.length === 0) {
    return (
      <div className="deconstruct-empty">
        <h3 className="deconstruct-empty-title">暂无章节边界</h3>
        <p className="deconstruct-empty-desc">
          当前作品未检测到可展示的章节内容，请尝试重新导入书稿。
        </p>
      </div>
    );
  }

  return (
    <div className="deconstruct-boundary-layout">
      <aside className="deconstruct-chapter-list" aria-label="章节边界目录">
        <div className="deconstruct-field">
          <label className="deconstruct-field-label" htmlFor={filterInputId}>
            共 {formatCount(chapters.length)} 章 · 快速定位
          </label>
          <input
            id={filterInputId}
            className="input"
            type="search"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isImeComposing(e)) e.preventDefault();
            }}
            placeholder="搜索卷名、章名或章号"
          />
        </div>

        {filteredChapters.slice(0, visibleChapterCount).map((chapter) => {
          const isActive = chapter.id === activeChapterId;
          return (
            <button
              key={chapter.id}
              type="button"
              className={`deconstruct-chapter-item${isActive ? " is-active" : ""}`}
              aria-current={isActive ? "true" : undefined}
              onClick={() => handleSelect(chapter.id)}
            >
              <div className="deconstruct-chapter-row-top">
                <span className="deconstruct-chapter-name">
                  第 {chapter.chapterOrder} 章 {chapter.title}
                </span>
                {chapter.cardStatus === "stale" ? (
                  <span className="deconstruct-status is-partial">边界已变</span>
                ) : null}
              </div>
              <div className="deconstruct-chapter-meta">
                {chapter.volumeTitle ? <span>{chapter.volumeTitle}</span> : null}
                <span>{formatCount(chapter.charCount)} 字</span>
                <span>{boundarySourceLabel(chapter.boundarySource)}</span>
                {chapter.sampledForFast ? <span>快速档抽样</span> : null}
              </div>
            </button>
          );
        })}
        {filteredChapters.length > visibleChapterCount ? (
          <button
            type="button"
            className="btn btn-sm btn-outline deconstruct-load-more"
            onClick={() => setVisibleChapterCount((c) => c + 80)}
          >
            加载更多章节（已显示 {visibleChapterCount} / {filteredChapters.length}）
          </button>
        ) : null}

        {filteredChapters.length === 0 ? (
          <p className="deconstruct-import-hint">没有匹配的章节</p>
        ) : null}
      </aside>

      <section className="deconstruct-reader-pane" aria-label="章节边界预览与校正">
        {disabled ? (
          <div className="deconstruct-diagnostics">
            当前正在运行拆书后台任务，暂停或完成后即可调整卷/章边界。
          </div>
        ) : null}

        {activeChapter ? (
          <>
            <div className="deconstruct-reader-toolbar">
              <div className="deconstruct-form-grid">
                <label className="deconstruct-field" htmlFor={volumeInputId}>
                  <span className="deconstruct-field-label">所属卷名（可选）</span>
                  <input
                    id={volumeInputId}
                    className="input"
                    type="text"
                    value={volumeDraft}
                    onChange={(e) => setVolumeDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isImeComposing(e)) {
                        e.preventDefault();
                        void handleSaveMeta();
                      }
                    }}
                    placeholder="例如：第一卷 初出茅庐"
                    disabled={disabled || savingMeta}
                  />
                </label>

                <label className="deconstruct-field" htmlFor={titleInputId}>
                  <span className="deconstruct-field-label">章节标题</span>
                  <input
                    id={titleInputId}
                    className="input"
                    type="text"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isImeComposing(e)) {
                        e.preventDefault();
                        void handleSaveMeta();
                      }
                    }}
                    disabled={disabled || savingMeta}
                  />
                </label>
              </div>

              <div className="deconstruct-header-actions">
                <button
                  type="button"
                  className="btn btn-primary deconstruct-action-btn"
                  onClick={() => void handleSaveMeta()}
                  disabled={disabled || savingMeta}
                >
                  <CheckIcon size="md" />
                  <span>{savingMeta ? "保存中…" : "保存卷章名"}</span>
                </button>

                {nextChapter ? (
                  confirmMerge ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-danger deconstruct-action-btn"
                        onClick={() => void handleMergeNext()}
                        disabled={disabled || merging}
                      >
                        {merging ? "合并中…" : `确认并入第 ${nextChapter.chapterOrder} 章`}
                      </button>
                      <button
                        type="button"
                        className="btn btn-quiet deconstruct-action-btn"
                        onClick={() => setConfirmMerge(false)}
                        disabled={merging}
                      >
                        取消
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-outline deconstruct-action-btn"
                      onClick={() => setConfirmMerge(true)}
                      disabled={disabled || merging}
                    >
                      与下一章合并
                    </button>
                  )
                ) : null}
              </div>
            </div>

            {actionError ? (
              <div className="alert alert-error" role="alert">
                <WarningIcon size="md" className="alert-icon" />
                <span>{actionError}</span>
              </div>
            ) : null}

            {actionNotice ? (
              <div className="alert alert-success" role="status">
                <CheckIcon size="md" className="alert-icon" />
                <span>{actionNotice}</span>
              </div>
            ) : null}

            {loadingText ? (
              <p className="deconstruct-import-hint">正在读取本章原文…</p>
            ) : textError ? (
              <div className="alert alert-error" role="alert">
                <WarningIcon size="md" className="alert-icon" />
                <span>{textError}</span>
              </div>
            ) : (
              <div className="deconstruct-paragraph-list">
                {paragraphs.map((paragraph, index) => {
                  const isTarget = splitIndex === index;
                  const canSplitHere = index < paragraphs.length - 1;
                  return (
                    <div
                      key={`${activeChapter.id}-${index}`}
                      className={`deconstruct-paragraph-row${isTarget ? " is-split-target" : ""}`}
                    >
                      <p className="deconstruct-paragraph-text">{paragraph}</p>

                      {canSplitHere ? (
                        <div className="deconstruct-paragraph-actions">
                          <span className="deconstruct-import-hint">第 {index + 1} 段</span>
                          {!isTarget ? (
                            <button
                              type="button"
                              className="btn btn-quiet deconstruct-action-btn"
                              onClick={() => {
                                setSplitIndex(index);
                                setSplitNewTitle("");
                                setActionError(null);
                              }}
                              disabled={disabled || splitting}
                            >
                              在此段后拆出新章
                            </button>
                          ) : (
                            <div className="deconstruct-header-actions">
                              <input
                                className="input"
                                type="text"
                                aria-label="新拆出章节的标题"
                                value={splitNewTitle}
                                onChange={(e) => setSplitNewTitle(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && !isImeComposing(e)) {
                                    e.preventDefault();
                                    void handleConfirmSplit();
                                  }
                                }}
                                placeholder="新章标题（可留空自动命名）"
                                disabled={splitting}
                              />
                              <button
                                type="button"
                                className="btn btn-primary deconstruct-action-btn"
                                onClick={() => void handleConfirmSplit()}
                                disabled={disabled || splitting}
                              >
                                {splitting ? "拆分中…" : "确认拆分"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-quiet deconstruct-action-btn"
                                onClick={() => setSplitIndex(null)}
                                disabled={splitting}
                              >
                                取消
                              </button>
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : null}
      </section>
    </div>
  );
}
