import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type MouseEvent,
  type ReactNode,
} from "react";
import type { Chapter, Framework, WriteTask } from "../../../shared/types";
import { SCALE_BUDGETS } from "../../../shared/scale";
import { actionGuard, type ActionPointer } from "../../lib/action-guard";
import {
  VirtualList,
  type VirtualListHandle,
  type VirtualScrollAlign,
} from "./VirtualList";
import "./scale.css";

type RailRow =
  | {
      kind: "part";
      key: string;
      partId: string;
      title: string;
      chapterCount: number;
    }
  | {
      kind: "chapter";
      key: string;
      partId: string;
      chapter: Chapter;
      chapterNumber: number;
    };

export interface ChapterRailVirtualListHandle {

  scrollToIndex: (chapterIndex: number, align?: VirtualScrollAlign) => void;

  scrollToChapterId: (chapterId: string, align?: VirtualScrollAlign) => void;
}

export interface ChapterRailVirtualListProps {
  framework: Framework | null;
  activeChapterId: string | null | undefined;
  onSelectChapter: (chapterId: string) => void | Promise<void>;
  switching?: boolean;
  pendingChapterId?: string | null;

  taskStates?: Readonly<Record<string, WriteTask["status"] | undefined>>;

  driftedIds?: ReadonlySet<string> | ReadonlyMap<string, unknown>;

  onOpenDrift?: (chapterId: string) => void;

  prewriteChapterId?: string | null;
  prewriteChapterIds?: ReadonlySet<string>;

  rowHeight?: number;
  overscan?: number;

  guardScope?: string;

  autoScrollActive?: boolean;
  className?: string;
  emptyText?: string;
  ariaLabel?: string;
}

function pointerOf(event: MouseEvent<HTMLButtonElement>): ActionPointer | undefined {
  return event.detail > 0 ? { clientX: event.clientX, clientY: event.clientY } : undefined;
}

function chapterStateLabel(
  chapter: Chapter,
  taskStatus?: WriteTask["status"],
): string {
  if (taskStatus === "running") return "正在写";
  if (taskStatus === "queued") return "排队中";
  return chapter.status === "done" ? "写完" : "未写";
}

export const ChapterRailVirtualList = forwardRef<
  ChapterRailVirtualListHandle,
  ChapterRailVirtualListProps
>(function ChapterRailVirtualList(
  {
    framework,
    activeChapterId,
    onSelectChapter,
    switching = false,
    pendingChapterId,
    taskStates,
    driftedIds,
    onOpenDrift,
    prewriteChapterId = null,
    prewriteChapterIds,
    rowHeight = 48,
    overscan = SCALE_BUDGETS.virtualListOverscan,
    guardScope = "writing-chapter-rail",
    autoScrollActive = true,
    className,
    emptyText = "还没有章节。框架搭好后会列在这里。",
    ariaLabel = "章节列表",
  },
  ref,
): ReactNode {
  const listRef = useRef<VirtualListHandle | null>(null);

  const { rows, chapterIdToRowIndex, chapterIndexToRowIndex } = useMemo(() => {
    const builtRows: RailRow[] = [];
    const byId = new Map<string, number>();
    const byChapterIndex: number[] = [];
    let chapterNumber = 0;

    const parts = framework?.parts ?? [];
    for (const part of parts) {
      const showPartHeader = parts.length > 1 || part.title.trim().length > 0;
      if (showPartHeader) {
        builtRows.push({
          kind: "part",
          key: `part:${part.id}`,
          partId: part.id,
          title: part.title.trim() || "未命名分部",
          chapterCount: part.chapters.length,
        });
      }
      for (const chapter of part.chapters) {
        chapterNumber += 1;
        const rowIndex = builtRows.length;
        byId.set(chapter.id, rowIndex);
        byChapterIndex.push(rowIndex);
        builtRows.push({
          kind: "chapter",
          key: chapter.id,
          partId: part.id,
          chapter,
          chapterNumber,
        });
      }
    }

    return {
      rows: builtRows,
      chapterIdToRowIndex: byId,
      chapterIndexToRowIndex: byChapterIndex,
    };
  }, [framework]);

  const scrollToIndex = useCallback(
    (chapterIndex: number, align: VirtualScrollAlign = "auto") => {
      if (chapterIndexToRowIndex.length === 0) return;
      const clamped = Math.max(
        0,
        Math.min(chapterIndexToRowIndex.length - 1, Math.floor(chapterIndex)),
      );
      const rowIndex = chapterIndexToRowIndex[clamped];
      if (rowIndex !== undefined) {
        listRef.current?.scrollToIndex(rowIndex, align);
      }
    },
    [chapterIndexToRowIndex],
  );

  const scrollToChapterId = useCallback(
    (chapterId: string, align: VirtualScrollAlign = "auto") => {
      const rowIndex = chapterIdToRowIndex.get(chapterId);
      if (rowIndex !== undefined) {
        listRef.current?.scrollToIndex(rowIndex, align);
      }
    },
    [chapterIdToRowIndex],
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex,
      scrollToChapterId,
    }),
    [scrollToChapterId, scrollToIndex],
  );

  useEffect(() => {
    if (!autoScrollActive || !activeChapterId) return;
    const rowIndex = chapterIdToRowIndex.get(activeChapterId);
    if (rowIndex !== undefined) {
      listRef.current?.scrollToIndex(rowIndex, "auto");
    }
  }, [activeChapterId, autoScrollActive, chapterIdToRowIndex]);

  const handleSelectClick = useCallback(
    (chapterId: string, event: MouseEvent<HTMLButtonElement>) => {
      const round = actionGuard.begin(
        { scope: guardScope, objectId: chapterId },
        pointerOf(event),
      );
      if (!round) return;
      Promise.resolve(onSelectChapter(chapterId))
        .catch(() => undefined)
        .finally(() => {
          actionGuard.finish(round);
        });
    },
    [guardScope, onSelectChapter],
  );

  const handleDriftClick = useCallback(
    (chapterId: string, event: MouseEvent<HTMLButtonElement>) => {
      if (!onOpenDrift) return;
      const round = actionGuard.begin(
        { scope: `${guardScope}:drift`, objectId: chapterId },
        pointerOf(event),
      );
      if (!round) return;
      try {
        onOpenDrift(chapterId);
      } finally {
        actionGuard.finish(round);
      }
    },
    [guardScope, onOpenDrift],
  );

  const getItemKey = useCallback((row: RailRow) => row.key, []);

  const renderRow = useCallback(
    (row: RailRow) => {
      if (row.kind === "part") {
        return (
          <div className="v5-chapter-rail-group" role="presentation">
            <span className="v5-chapter-rail-group-title">{row.title}</span>
            <span className="v5-chapter-rail-group-count">{row.chapterCount} 章</span>
          </div>
        );
      }

      const { chapter, chapterNumber } = row;
      const isActive = chapter.id === activeChapterId;
      const drifted = Boolean(driftedIds?.has(chapter.id));
      const hasPrewrite =
        chapter.id === prewriteChapterId || Boolean(prewriteChapterIds?.has(chapter.id));
      const stateLabel = chapterStateLabel(chapter, taskStates?.[chapter.id]);

      return (
        <div className="chapter-rail-row v5-chapter-rail-row">
          <button
            type="button"
            className={`chapter-item${isActive ? " is-active" : ""}${drifted ? " is-drifted" : ""}`}
            onClick={(event) => handleSelectClick(chapter.id, event)}
            disabled={switching}
            aria-busy={chapter.id === pendingChapterId || undefined}
            aria-current={isActive ? "page" : undefined}
          >
            {drifted ? (
              <span className="chapter-rail-drift-dot" aria-label="需同步确认" />
            ) : null}
            <span className="chapter-num"><span className="sr-only">第 </span>{chapterNumber}<span className="sr-only"> 章</span></span>
            <span className="chapter-name" title={chapter.title}>{chapter.title}</span>
            {hasPrewrite ? (
              <span className="v5-chapter-rail-prewrite" aria-label="已有预写草稿">
                预写
              </span>
            ) : null}
            <span className="chapter-state" data-state={taskStates?.[chapter.id] ?? chapter.status} title={stateLabel === "未写" ? "尚未标为写完" : stateLabel}>{stateLabel}</span>
          </button>
          {drifted && onOpenDrift ? (
            <button
              type="button"
              className="chapter-drift-badge"
              onClick={(event) => handleDriftClick(chapter.id, event)}
              aria-label={`核对第 ${chapterNumber} 章框架与正文差异`}
            >
              核对
            </button>
          ) : null}
        </div>
      );
    },
    [
      activeChapterId,
      driftedIds,
      handleDriftClick,
      handleSelectClick,
      onOpenDrift,
      prewriteChapterId,
      prewriteChapterIds,
      switching,
      pendingChapterId,
      taskStates,
    ],
  );

  const listClassName = className
    ? `chapter-list v5-chapter-rail-list ${className}`
    : "chapter-list v5-chapter-rail-list";

  if (chapterIndexToRowIndex.length === 0) {
    return (
      <div className={listClassName} role="list" aria-label={ariaLabel}>
        <p className="lore-rail-empty">{emptyText}</p>
      </div>
    );
  }

  return (
    <VirtualList
      ref={listRef}
      items={rows}
      itemHeight={Math.max(44, rowHeight)}
      overscan={overscan}
      getItemKey={getItemKey}
      renderItem={renderRow}
      className={listClassName}
      ariaLabel={ariaLabel}
    />
  );
});
