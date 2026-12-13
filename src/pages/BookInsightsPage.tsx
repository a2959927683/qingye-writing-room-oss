import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  BookSummary,
  Framework,
  QualityTrend,
  RelationshipGraph,
  StoryTimeline,
} from "../../shared/types";
import { TopBar } from "../components/TopBar";
import { LoadingBlock, PageError } from "../components/page-data";
import { CharacterGraphSvg } from "../features/graphs/CharacterGraphSvg";
import { StoryTimelineSvg } from "../features/graphs/StoryTimelineSvg";
import { QualityTrendSvg } from "../features/quality-chart/QualityTrendSvg";
import { StyleBlendModal } from "../features/style-compare/StyleBlendModal";
import { StyleComparePanel } from "../features/style-compare/StyleComparePanel";
import {
  getLiteFramework,
  getQualityTrend,
  getRelationshipGraph,
  getStoryTimeline,
} from "../features/insights-api";
import { api } from "../lib/api";
import { getCachedBook } from "../lib/book-cache";
import { useBookEvents } from "../lib/events";
import { navigate, useLocation } from "../lib/router";

export type InsightsTab = "graph" | "timeline" | "quality" | "compare";

export interface BookInsightsPageProps {
  bookId: string;
  initialTab?: InsightsTab;
}

const VALID_TABS: readonly InsightsTab[] = ["graph", "timeline", "quality", "compare"];

const TAB_META: ReadonlyArray<{ id: InsightsTab; label: string; subtitle: string }> = [
  { id: "graph", label: "人物关系图", subtitle: "按章回放角色关系演变与记忆原文引文" },
  { id: "timeline", label: "章节时间线", subtitle: "横向虚拟轨道、伏笔跨度弧线与分叉线标记" },
  { id: "quality", label: "质量趋势图", subtitle: "确定性程序指标为主曲线，可选叠加 AI 试读分" },
  { id: "compare", label: "拆书对比诊断", subtitle: "对照 1–3 本拆书档案的量化差距、节奏与改进建议" },
];

function parseTab(raw: string | null | undefined, fallback: InsightsTab): InsightsTab {
  if (raw && (VALID_TABS as readonly string[]).includes(raw)) {
    return raw as InsightsTab;
  }
  return fallback;
}

export function BookInsightsPage({
  bookId,
  initialTab = "graph",
}: BookInsightsPageProps): ReactNode {
  const location = useLocation();
  const queryTab = useMemo(() => {
    const search = location.split("?")[1] ?? "";
    return parseTab(new URLSearchParams(search).get("tab"), initialTab);
  }, [initialTab, location]);

  const [book, setBook] = useState<BookSummary | null>(() => getCachedBook(bookId));
  const [framework, setFramework] = useState<Framework | null>(null);
  const [activeLineId, setActiveLineId] = useState<string | undefined>(book?.activeLineId);
  const [baseLoading, setBaseLoading] = useState(true);
  const [baseError, setBaseError] = useState<string | null>(null);

  const [graph, setGraph] = useState<RelationshipGraph | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [asOfChapterId, setAsOfChapterId] = useState<string | null>(null);
  const [debouncedAsOfChapterId, setDebouncedAsOfChapterId] = useState<string | null>(null);
  const [includeCoAppearance, setIncludeCoAppearance] = useState(true);
  const [maxNodes, setMaxNodes] = useState(50);

  const [timeline, setTimeline] = useState<StoryTimeline | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineError, setTimelineError] = useState<string | null>(null);
  const [timelinePartId, setTimelinePartId] = useState<string | null>(null);

  const [trend, setTrend] = useState<QualityTrend | null>(null);
  const [trendLoading, setTrendLoading] = useState(false);
  const [trendError, setTrendError] = useState<string | null>(null);
  const [qualityPartId, setQualityPartId] = useState<string | null>(null);

  const [blendOpen, setBlendOpen] = useState(false);

  const graphSeqRef = useRef(0);
  const timelineSeqRef = useRef(0);
  const trendSeqRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedAsOfChapterId(asOfChapterId);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [asOfChapterId]);

  const loadBase = useCallback(async (lineOverride?: string) => {
    setBaseLoading(true);
    setBaseError(null);
    try {
      const bookRes = await api<{ book: BookSummary }>(`/api/books/${encodeURIComponent(bookId)}`);
      const targetLine = lineOverride ?? bookRes.book.activeLineId;
      const fwRes = await getLiteFramework(bookId, targetLine);
      setBook(bookRes.book);
      setActiveLineId(targetLine);
      setFramework(fwRes.framework);
    } catch (caught) {
      setBaseError(caught instanceof Error ? caught.message : "书籍洞察信息读取失败，请稍后重试");
    } finally {
      setBaseLoading(false);
    }
  }, [bookId]);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  const loadGraph = useCallback(async () => {
    const seq = ++graphSeqRef.current;
    setGraphLoading(true);
    setGraphError(null);
    try {
      const { graph: next } = await getRelationshipGraph(bookId, {
        asOfChapterId: debouncedAsOfChapterId ?? undefined,
        coAppearance: includeCoAppearance,
        maxNodes,
        lineId: activeLineId,
      });
      if (seq !== graphSeqRef.current) return;
      setGraph(next);
    } catch (caught) {
      if (seq !== graphSeqRef.current) return;
      setGraphError(caught instanceof Error ? caught.message : "人物关系图加载失败");
    } finally {
      if (seq === graphSeqRef.current) {
        setGraphLoading(false);
      }
    }
  }, [activeLineId, bookId, debouncedAsOfChapterId, includeCoAppearance, maxNodes]);

  const loadTimeline = useCallback(async () => {
    const seq = ++timelineSeqRef.current;
    setTimelineLoading(true);
    setTimelineError(null);
    try {
      const { timeline: next } = await getStoryTimeline(bookId, {
        partId: timelinePartId ?? undefined,
        lineId: activeLineId,
      });
      if (seq !== timelineSeqRef.current) return;
      setTimeline(next);
    } catch (caught) {
      if (seq !== timelineSeqRef.current) return;
      setTimelineError(caught instanceof Error ? caught.message : "章节时间线加载失败");
    } finally {
      if (seq === timelineSeqRef.current) {
        setTimelineLoading(false);
      }
    }
  }, [activeLineId, bookId, timelinePartId]);

  const loadTrend = useCallback(async () => {
    const seq = ++trendSeqRef.current;
    setTrendLoading(true);
    setTrendError(null);
    try {
      const { trend: next } = await getQualityTrend(bookId, {
        partId: qualityPartId ?? undefined,
        lineId: activeLineId,
      });
      if (seq !== trendSeqRef.current) return;
      setTrend(next);
    } catch (caught) {
      if (seq !== trendSeqRef.current) return;
      setTrendError(caught instanceof Error ? caught.message : "质量趋势图加载失败");
    } finally {
      if (seq === trendSeqRef.current) {
        setTrendLoading(false);
      }
    }
  }, [activeLineId, bookId, qualityPartId]);

  useEffect(() => {
    if (queryTab === "graph") void loadGraph();
  }, [loadGraph, queryTab]);

  useEffect(() => {
    if (queryTab === "timeline") void loadTimeline();
  }, [loadTimeline, queryTab]);

  useEffect(() => {
    if (queryTab === "quality") void loadTrend();
  }, [loadTrend, queryTab]);

  useBookEvents({
    bookId,
    lineId: activeLineId ?? book?.activeLineId ?? "main",
    onEvent: (event) => {
      if (event.kind === "framework" || event.kind === "line") {
        void loadBase(activeLineId);
      }
      if (queryTab === "graph" && (event.kind === "memory" || event.kind === "lore" || event.kind === "series")) {
        void loadGraph();
      } else if (queryTab === "timeline" && (event.kind === "framework" || event.kind === "memory" || event.kind === "line")) {
        void loadTimeline();
      } else if (queryTab === "quality" && (event.kind === "manuscript" || event.kind === "beta_reader" || event.kind === "diagnostics")) {
        void loadTrend();
      }
    },
    onResync: () => {
      void loadBase(activeLineId);
      if (queryTab === "graph") void loadGraph();
      if (queryTab === "timeline") void loadTimeline();
      if (queryTab === "quality") void loadTrend();
    },
  });

  const parts = useMemo(
    () => (framework?.parts ?? []).map((part) => ({ id: part.id, title: part.title })),
    [framework],
  );

  const chapters = useMemo(() => {
    const list: Array<{ id: string; number: number; title: string; partId: string }> = [];
    let num = 0;
    for (const part of framework?.parts ?? []) {
      for (const ch of part.chapters) {
        num += 1;
        list.push({ id: ch.id, number: num, title: ch.title, partId: part.id });
      }
    }
    return list;
  }, [framework]);

  function handleSelectTab(nextTab: InsightsTab): void {
    navigate(`/books/${encodeURIComponent(bookId)}/insights?tab=${nextTab}`, {
      replace: true,
      scroll: false,
    });
  }

  function handleOpenChapter(chapterId: string): void {
    navigate(`/books/${encodeURIComponent(bookId)}/write?chapter=${encodeURIComponent(chapterId)}`);
  }

  function handleOpenLoreCard(cardId: string, origin: "local" | "series", seriesId?: string | null): void {
    if (origin === "series" && seriesId) {
      navigate(`/series/${encodeURIComponent(seriesId)}`);
      return;
    }
    navigate(`/books/${encodeURIComponent(bookId)}/lore/${encodeURIComponent(cardId)}`);
  }

  function handleCreateLoreCard(name: string): void {
    navigate(`/books/${encodeURIComponent(bookId)}/lore?create=${encodeURIComponent(name)}`);
  }

  function handleLineChanged(nextLineId: string): void {
    setActiveLineId(nextLineId);
    setAsOfChapterId(null);
    setDebouncedAsOfChapterId(null);
    setTimelinePartId(null);
    setQualityPartId(null);
    void loadBase(nextLineId);
  }

  const activeMeta = TAB_META.find((tab) => tab.id === queryTab) ?? TAB_META[0];

  return (
    <div className="page-shell">
      <TopBar book={book} section="insights" onLineChanged={handleLineChanged} />

      <main className="v5-insights-page" aria-label="书籍洞察">
        <section className="v5-insights-stage">
          <header className="v5-insights-header">
            <div className="v5-insights-title-group">
              <span className="eyebrow">书籍洞察</span>
              <h1>{activeMeta.label}</h1>
              <p className="v5-insights-sub">{activeMeta.subtitle}</p>
            </div>

            <button
              type="button"
              className="btn btn-sm btn-outline v5-touch-btn"
              onClick={() => setBlendOpen(true)}
            >
              混合文风实验室
            </button>
          </header>

          <nav className="v5-insights-tabs" role="tablist" aria-label="洞察功能标签页">
          {TAB_META.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={queryTab === tab.id}
              className={`btn v5-touch-btn${queryTab === tab.id ? " btn-primary" : " btn-outline"}`}
              onClick={() => handleSelectTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        {baseLoading && !framework ? (
          <LoadingBlock />
        ) : baseError ? (
          <PageError message={baseError} onRetry={() => void loadBase(activeLineId)} />
        ) : (
          <div role="tabpanel" aria-label={activeMeta.label}>
            {queryTab === "graph" ? (
              graphError ? (
                <PageError message={graphError} onRetry={() => void loadGraph()} />
              ) : (
                <CharacterGraphSvg
                  graph={graph}
                  chapters={chapters}
                  asOfChapterId={asOfChapterId}
                  onChangeAsOf={setAsOfChapterId}
                  includeCoAppearance={includeCoAppearance}
                  onToggleCoAppearance={setIncludeCoAppearance}
                  maxNodes={maxNodes}
                  onChangeMaxNodes={setMaxNodes}
                  loading={graphLoading}
                  onOpenChapter={handleOpenChapter}
                  onOpenLoreCard={handleOpenLoreCard}
                  onCreateLoreCard={handleCreateLoreCard}
                />
              )
            ) : null}

            {queryTab === "timeline" ? (
              timelineError ? (
                <PageError message={timelineError} onRetry={() => void loadTimeline()} />
              ) : (
                <StoryTimelineSvg
                  timeline={timeline}
                  parts={parts}
                  totalChapters={chapters.length}
                  selectedPartId={timelinePartId}
                  onChangePartId={setTimelinePartId}
                  onSelectLine={handleLineChanged}
                  onOpenChapter={handleOpenChapter}
                  loading={timelineLoading}
                />
              )
            ) : null}

            {queryTab === "quality" ? (
              trendError ? (
                <PageError message={trendError} onRetry={() => void loadTrend()} />
              ) : (
                <QualityTrendSvg
                  trend={trend}
                  parts={parts}
                  selectedPartId={qualityPartId}
                  onChangePartId={setQualityPartId}
                  onOpenChapter={handleOpenChapter}
                  loading={trendLoading}
                />
              )
            ) : null}

            {queryTab === "compare" ? (
              <StyleComparePanel
                bookId={bookId}
                lineId={activeLineId}
                parts={parts}
                chapters={chapters}
                onOpenChapter={handleOpenChapter}
              />
            ) : null}
          </div>
        )}
        </section>
      </main>

      <StyleBlendModal
        open={blendOpen}
        bookId={bookId}
        lineId={activeLineId}
        onClose={() => setBlendOpen(false)}
      />
    </div>
  );
}
