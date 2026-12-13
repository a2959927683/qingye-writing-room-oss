import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type UIEvent,
} from "react";
import type {
  StoryTimeline,
  TimelineChapterNode,
  TimelineForeshadowingArc,
} from "../../../shared/types";
import "./graphs.css";

export interface TimelinePartOption {
  id: string;
  title: string;
}

export interface StoryTimelineSvgProps {
  timeline: StoryTimeline | null;
  parts?: TimelinePartOption[];
  totalChapters?: number;
  selectedPartId?: string | null;
  onChangePartId?: (partId: string | null) => void;
  onSelectLine?: (lineId: string) => void;
  onOpenChapter?: (chapterId: string) => void;
  loading?: boolean;
}

const SLOT_W = 92;
const PAD_X = 36;
const VISIBLE_WINDOW = 30;
const TRACK_Y = 178;
const SVG_H = 264;
const DEFAULT_VIEWPORT_W = 960;

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function foreshadowingStatusLabel(arc: TimelineForeshadowingArc): string {
  if (arc.status === "resolved") return "已回收";
  if (arc.status === "abandoned") return "已放弃";
  return arc.overdue ? "超期未收" : "待回收";
}

export function StoryTimelineSvg({
  timeline,
  parts = [],
  totalChapters,
  selectedPartId = null,
  onChangePartId,
  onSelectLine,
  onOpenChapter,
  loading = false,
}: StoryTimelineSvgProps): ReactNode {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [windowStart, setWindowStart] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportW, setViewportW] = useState(DEFAULT_VIEWPORT_W);
  const [selectedChapterId, setSelectedChapterId] = useState<string | null>(null);
  const [selectedArcId, setSelectedArcId] = useState<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<"track" | "vertical">("track");
  const prevLayoutModeRef = useRef<"track" | "vertical">(layoutMode);

  const partOptions = useMemo<TimelinePartOption[]>(() => {
    if (parts.length > 0) return parts;
    return (timeline?.tracks ?? []).map((track) => ({
      id: track.partId,
      title: track.partTitle,
    }));
  }, [parts, timeline]);

  const flatChapters = useMemo<TimelineChapterNode[]>(() => {
    if (!timeline) return [];
    const list: TimelineChapterNode[] = [];
    for (const track of timeline.tracks) {
      for (const ch of track.chapters) list.push(ch);
    }
    return list;
  }, [timeline]);

  const indexByChapterId = useMemo(() => {
    const map = new Map<string, number>();
    flatChapters.forEach((ch, idx) => map.set(ch.chapterId, idx));
    return map;
  }, [flatChapters]);

  const maxStart = Math.max(0, flatChapters.length - VISIBLE_WINDOW);
  const safeStart = Math.min(windowStart, maxStart);
  const safeEnd = Math.min(flatChapters.length, safeStart + VISIBLE_WINDOW);
  const visibleChapters = useMemo(
    () => flatChapters.slice(safeStart, safeEnd),
    [flatChapters, safeEnd, safeStart],
  );

  const totalWidth = Math.max(640, flatChapters.length * SLOT_W + PAD_X * 2);
  const svgW = Math.max(1, Math.min(totalWidth, Math.max(320, viewportW)));
  const maxScrollLeft = Math.max(0, totalWidth - svgW);
  const clampedScrollLeft = Math.max(0, Math.min(maxScrollLeft, scrollLeft));

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) {
        setViewportW(el.clientWidth);
      }
    };
    measure();
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [flatChapters.length, layoutMode]);

  useEffect(() => {
    const prev = prevLayoutModeRef.current;
    prevLayoutModeRef.current = layoutMode;
    if (layoutMode === "track" && prev !== "track" && scrollRef.current) {
      const el = scrollRef.current;
      const measuredW = el.clientWidth > 0 ? el.clientWidth : viewportW;
      if (el.clientWidth > 0) setViewportW(el.clientWidth);
      const maxLeft = Math.max(0, totalWidth - Math.min(totalWidth, Math.max(320, measuredW)));
      const targetLeft = Math.max(0, Math.min(maxLeft, safeStart * SLOT_W));
      el.scrollLeft = targetLeft;
      setScrollLeft(el.scrollLeft);
    }
  }, [layoutMode, safeStart, totalWidth, viewportW]);

  const foreshadowing = useMemo(() => timeline?.foreshadowing ?? [], [timeline]);
  const branches = useMemo(() => timeline?.branches ?? [], [timeline]);

  const visibleArcs = useMemo(() => {
    const lastIdx = Math.max(0, flatChapters.length - 1);
    return foreshadowing
      .map((arc, laneIdx) => {
        const startIdx = indexByChapterId.get(arc.plantedChapterId);
        if (startIdx === undefined) return null;
        const targetId = arc.resolvedChapterId ?? arc.plannedPayoffChapterId;
        const endIdx = targetId !== null ? (indexByChapterId.get(targetId) ?? lastIdx) : lastIdx;
        const left = Math.min(startIdx, endIdx);
        const right = Math.max(startIdx, endIdx);
        if (right < safeStart || left > safeEnd) return null;
        return { arc, startIdx, endIdx, lane: laneIdx % 4 };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [flatChapters.length, foreshadowing, indexByChapterId, safeEnd, safeStart]);

  const selectedChapter = useMemo(
    () => flatChapters.find((ch) => ch.chapterId === selectedChapterId) ?? null,
    [flatChapters, selectedChapterId],
  );

  const selectedArc = useMemo(
    () => foreshadowing.find((arc) => arc.id === selectedArcId) ?? null,
    [foreshadowing, selectedArcId],
  );

  const chapterForeshadowingMap = useMemo(() => {
    const map = new Map<string, TimelineForeshadowingArc[]>();
    for (const arc of foreshadowing) {
      const ids = new Set<string>([arc.plantedChapterId]);
      if (arc.resolvedChapterId) ids.add(arc.resolvedChapterId);
      if (arc.plannedPayoffChapterId) ids.add(arc.plannedPayoffChapterId);
      for (const id of ids) {
        const list = map.get(id) ?? [];
        list.push(arc);
        map.set(id, list);
      }
    }
    return map;
  }, [foreshadowing]);

  function handleTrackScroll(event: UIEvent<HTMLDivElement>): void {
    const nextScrollLeft = event.currentTarget.scrollLeft;
    setScrollLeft(nextScrollLeft);
    const next = Math.max(0, Math.min(maxStart, Math.floor(Math.max(0, nextScrollLeft - PAD_X) / SLOT_W)));
    if (next !== windowStart) setWindowStart(next);
  }

  function jumpWindow(nextStart: number): void {
    const clamped = Math.max(0, Math.min(maxStart, nextStart));
    const targetLeft = Math.max(0, Math.min(maxScrollLeft, clamped * SLOT_W));
    setWindowStart(clamped);
    setScrollLeft(targetLeft);
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ left: targetLeft, behavior: "auto" });
    }
  }

  const overdueCount = useMemo(
    () => foreshadowing.filter((arc) => arc.overdue).length,
    [foreshadowing],
  );

  const allChaptersLabelCount =
    typeof totalChapters === "number" && Number.isFinite(totalChapters) && totalChapters > 0
      ? totalChapters
      : !selectedPartId
        ? flatChapters.length
        : null;

  const hasData = flatChapters.length > 0;

  return (
    <section className="v5-timeline-panel" aria-label="章节与伏笔时间线">
      <div className="v5-timeline-toolbar">
        <div className="v5-timeline-parts" role="group" aria-label="按卷筛选">
          {onChangePartId ? (
            <label className="v5-select-field">
              <span className="v5-field-label">分卷筛选</span>
              <select
                className="v5-select"
                value={selectedPartId ?? ""}
                onChange={(event) => {
                  setWindowStart(0);
                  setScrollLeft(0);
                  if (scrollRef.current) scrollRef.current.scrollLeft = 0;
                  onChangePartId(event.target.value || null);
                }}
              >
                <option value="">
                  {allChaptersLabelCount !== null ? `全部卷（${allChaptersLabelCount} 章）` : "全部卷"}
                </option>
                {partOptions.map((part) => (
                  <option key={part.id} value={part.id}>
                    {part.title}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>

        <div className="v5-timeline-actions">
          <div className="graph-view-switch" role="tablist" aria-label="时间线布局切换">
            <button
              type="button"
              role="tab"
              aria-selected={layoutMode === "track"}
              className={`btn btn-sm v5-touch-btn${layoutMode === "track" ? " btn-primary" : " btn-outline"}`}
              onClick={() => setLayoutMode("track")}
            >
              横向轨道
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={layoutMode === "vertical"}
              className={`btn btn-sm v5-touch-btn${layoutMode === "vertical" ? " btn-primary" : " btn-outline"}`}
              onClick={() => setLayoutMode("vertical")}
            >
              纵向时间轴
            </button>
          </div>

          {flatChapters.length > VISIBLE_WINDOW ? (
            <div className="v5-window-pager">
              <button
                type="button"
                className="btn btn-sm btn-outline v5-touch-btn"
                disabled={safeStart === 0}
                onClick={() => jumpWindow(safeStart - VISIBLE_WINDOW)}
              >
                前 {VISIBLE_WINDOW} 章
              </button>
              <span className="v5-window-range">
                第 {safeStart + 1}–{safeEnd} / {flatChapters.length} 章
              </span>
              <button
                type="button"
                className="btn btn-sm btn-outline v5-touch-btn"
                disabled={safeEnd >= flatChapters.length}
                onClick={() => jumpWindow(safeStart + VISIBLE_WINDOW)}
              >
                后 {VISIBLE_WINDOW} 章
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {branches.length > 1 ? (
        <div className="v5-branch-bar" aria-label="剧情线分叉">
          <span className="v5-branch-label">剧情线：</span>
          <div className="v5-branch-pills">
            {branches.map((branch) => (
              <button
                key={branch.id}
                type="button"
                className={`btn btn-sm v5-touch-btn${branch.isCurrent ? " btn-primary" : " btn-outline"}`}
                onClick={() => onSelectLine?.(branch.id)}
              >
                {branch.name}
                {branch.forkChapterNumber ? `（第 ${branch.forkChapterNumber} 章分叉）` : ""}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      <div className="graph-legend" aria-label="时间线图例">
        <span className="v5-legend-item">
          <span className="v5-legend-dot is-local" aria-hidden="true" />
          已完成章
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-dot is-memory" aria-hidden="true" />
          草稿章
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-dot is-series" aria-hidden="true" />
          分叉点
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-line is-arc-open" aria-hidden="true" />
          待收伏笔
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-line is-arc-overdue" aria-hidden="true" />
          超期伏笔（{overdueCount}）
        </span>
      </div>

      {loading && !hasData ? (
        <div className="graph-empty" role="status">
          正在载入章节与伏笔时间线…
        </div>
      ) : !hasData ? (
        <div className="graph-empty">当前卷暂无章节。</div>
      ) : (
        <>
          <div
            className={`v5-timeline-track-shell${layoutMode === "vertical" ? " is-hidden-desktop" : ""}`}
          >
            {loading ? (
              <div className="v5-canvas-loading-pill" role="status" aria-live="polite">
                正在更新时间线…
              </div>
            ) : null}
            <div
              className="v5-timeline-scroll"
              ref={scrollRef}
              onScroll={handleTrackScroll}
              aria-label="可横向滚动的虚拟时间线轨道"
            >
              <div className="v5-timeline-spacer" style={{ width: totalWidth, height: SVG_H }}>
                <svg
                  className="v5-timeline-svg"
                  width={svgW}
                  height={SVG_H}
                  viewBox={`${clampedScrollLeft} 0 ${svgW} ${SVG_H}`}
                  style={{ position: "sticky", left: 0 }}
                  role="img"
                  aria-label={`故事时间线，共 ${flatChapters.length} 章，${foreshadowing.length} 条伏笔`}
                >
                  <line
                    x1={PAD_X}
                    y1={TRACK_Y}
                    x2={totalWidth - PAD_X}
                    y2={TRACK_Y}
                    className="v5-timeline-axis"
                  />

                  { }
                  {visibleArcs.map(({ arc, startIdx, endIdx, lane }) => {
                    const x1 = PAD_X + startIdx * SLOT_W + SLOT_W / 2;
                    const x2 = PAD_X + endIdx * SLOT_W + SLOT_W / 2;
                    const midX = (x1 + x2) / 2;
                    const arcHeight = 46 + lane * 26 + Math.min(48, Math.abs(endIdx - startIdx) * 3);
                    const ctrlY = Math.max(18, TRACK_Y - arcHeight);
                    const d =
                      startIdx === endIdx
                        ? `M ${x1 - 14} ${TRACK_Y - 12} Q ${x1} ${TRACK_Y - 58}, ${x1 + 14} ${TRACK_Y - 12}`
                        : `M ${x1} ${TRACK_Y - 12} Q ${midX} ${ctrlY}, ${x2} ${TRACK_Y - 12}`;
                    const arcClass = arc.overdue
                      ? "is-overdue"
                      : arc.status === "resolved"
                        ? "is-resolved"
                        : "is-open";
                    const active = selectedArcId === arc.id;

                    return (
                      <g
                        key={arc.id}
                        className={`v5-timeline-arc-group ${arcClass}${active ? " is-selected" : ""}`}
                        role="button"
                        tabIndex={0}
                        aria-label={`伏笔：${arc.title}（${foreshadowingStatusLabel(arc)}）`}
                        onClick={() => {
                          setSelectedArcId(arc.id);
                          setSelectedChapterId(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            setSelectedArcId(arc.id);
                            setSelectedChapterId(null);
                          }
                        }}
                      >
                        <path d={d} className="v5-timeline-arc-hit" />
                        <path
                          d={d}
                          className="v5-timeline-arc"
                          strokeDasharray={arc.status === "resolved" ? undefined : "6 4"}
                        />
                        <text x={midX} y={Math.max(14, ctrlY + 14)} className="v5-timeline-arc-label" textAnchor="middle">
                          {truncate(arc.title, 10)}
                        </text>
                      </g>
                    );
                  })}

                  { }
                  {visibleChapters.map((ch, offset) => {
                    const globalIdx = safeStart + offset;
                    const cx = PAD_X + globalIdx * SLOT_W + SLOT_W / 2;
                    const active = selectedChapterId === ch.chapterId;

                    return (
                      <g
                        key={ch.chapterId}
                        className={`v5-timeline-ch-group is-${ch.status}${active ? " is-selected" : ""}`}
                        transform={`translate(${cx} ${TRACK_Y})`}
                        role="button"
                        tabIndex={0}
                        aria-label={`第 ${ch.chapterNumber} 章 ${ch.title}，${ch.wordCount} 字`}
                        onClick={() => {
                          setSelectedChapterId(ch.chapterId);
                          setSelectedArcId(null);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            setSelectedChapterId(ch.chapterId);
                            setSelectedArcId(null);
                          }
                        }}
                      >
                        {ch.isForkPoint ? (
                          <polygon points="0,-24 8,-16 0,-8 -8,-16" className="v5-timeline-fork-mark" />
                        ) : null}
                        <circle r={active ? 11 : 9} className="v5-timeline-ch-dot" />
                        <text y={26} className="v5-timeline-ch-num" textAnchor="middle">
                          第{ch.chapterNumber}章
                        </text>
                        <text y={44} className="v5-timeline-ch-title" textAnchor="middle">
                          {truncate(ch.title, 6)}
                        </text>
                        <text y={62} className="v5-timeline-ch-meta" textAnchor="middle">
                          {ch.memoryEventTotal > 0 ? `记 ${ch.memoryEventTotal}` : `${ch.wordCount}字`}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            </div>
          </div>

          { }
          <div
            className={`v5-timeline-vertical-shell${layoutMode === "track" ? " is-mobile-only" : ""}`}
            aria-label="纵向章节时间轴列表"
          >
            {loading ? (
              <div className="v5-canvas-loading-pill" role="status" aria-live="polite">
                正在更新时间线…
              </div>
            ) : null}
            <ol className="v5-timeline-vertical-list">
              {visibleChapters.map((ch) => {
                const relatedArcs = chapterForeshadowingMap.get(ch.chapterId) ?? [];
                const active = selectedChapterId === ch.chapterId;
                return (
                  <li key={ch.chapterId} className="v5-timeline-vertical-item">
                    <button
                      type="button"
                      className={`v5-timeline-vertical-card${active ? " is-selected" : ""}`}
                      onClick={() => {
                        setSelectedChapterId(ch.chapterId);
                        setSelectedArcId(null);
                      }}
                    >
                      <div className="v5-timeline-vertical-head">
                        <strong>
                          第 {ch.chapterNumber} 章 · {ch.title}
                        </strong>
                        <span className={`v5-badge is-${ch.status}`}>
                          {ch.status === "done" ? "已完成" : "草稿"}
                        </span>
                      </div>
                      <div className="v5-timeline-vertical-meta">
                        <span>{ch.partTitle}</span>
                        <span>{ch.wordCount} 字</span>
                        <span>记忆 {ch.memoryEventTotal} 条</span>
                        {ch.isForkPoint ? <span className="v5-badge is-series">分叉点</span> : null}
                      </div>
                      {relatedArcs.length > 0 ? (
                        <div className="v5-timeline-vertical-arcs">
                          {relatedArcs.map((arc) => (
                            <span
                              key={arc.id}
                              className={`v5-badge${arc.overdue ? " is-danger" : ""}`}
                            >
                              伏笔：{arc.title}（{foreshadowingStatusLabel(arc)}）
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        </>
      )}

      {selectedChapter ? (
        <aside className="graph-detail" aria-label="章节时间线详情">
          <div className="graph-detail-head">
            <div className="graph-detail-title">
              <h3>
                第 {selectedChapter.chapterNumber} 章 · {selectedChapter.title}
              </h3>
              <span className="v5-badge">{selectedChapter.partTitle}</span>
              {selectedChapter.isForkPoint ? (
                <span className="v5-badge is-series">剧情线分叉点</span>
              ) : null}
            </div>
            <button
              type="button"
              className="btn btn-sm btn-quiet v5-touch-btn"
              onClick={() => setSelectedChapterId(null)}
            >
              收起
            </button>
          </div>
          <p className="graph-detail-meta">
            状态：{selectedChapter.status === "done" ? "已完成" : "草稿"} · 字数：{selectedChapter.wordCount} · 记忆事件：{selectedChapter.memoryEventTotal} 条
            {selectedChapter.repetitionRatio !== null
              ? ` · 重复率 ${(selectedChapter.repetitionRatio * 100).toFixed(1)}%`
              : ""}
            {selectedChapter.betaAvgScore !== null
              ? ` · 试读均分 ${selectedChapter.betaAvgScore.toFixed(1)}`
              : ""}
            {selectedChapter.aiTraceScore !== null
              ? ` · AI痕迹 ${selectedChapter.aiTraceScore}`
              : ""}
          </p>
          {onOpenChapter ? (
            <div className="graph-detail-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary v5-touch-btn"
                onClick={() => onOpenChapter(selectedChapter.chapterId)}
              >
                在写作室打开本章
              </button>
            </div>
          ) : null}
        </aside>
      ) : null}

      {selectedArc ? (
        <aside className="graph-detail" aria-label="伏笔详情">
          <div className="graph-detail-head">
            <div className="graph-detail-title">
              <h3>伏笔：{selectedArc.title}</h3>
              <span className={`v5-badge${selectedArc.overdue ? " is-danger" : ""}`}>
                {foreshadowingStatusLabel(selectedArc)}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-quiet v5-touch-btn"
              onClick={() => setSelectedArcId(null)}
            >
              收起
            </button>
          </div>
          <p className="graph-detail-meta">
            埋设：第 {selectedArc.plantedChapterNumber ?? "?"} 章
            {selectedArc.plannedPayoffChapterNumber
              ? ` · 计划回收：第 ${selectedArc.plannedPayoffChapterNumber} 章`
              : ""}
            {selectedArc.resolvedChapterNumber
              ? ` · 实际回收：第 ${selectedArc.resolvedChapterNumber} 章`
              : ""}
          </p>
          {onOpenChapter ? (
            <div className="graph-detail-actions">
              <button
                type="button"
                className="btn btn-sm btn-outline v5-touch-btn"
                onClick={() => onOpenChapter(selectedArc.plantedChapterId)}
              >
                打开埋设章
              </button>
              {selectedArc.resolvedChapterId ? (
                <button
                  type="button"
                  className="btn btn-sm btn-primary v5-touch-btn"
                  onClick={() => onOpenChapter(selectedArc.resolvedChapterId!)}
                >
                  打开回收章
                </button>
              ) : null}
            </div>
          ) : null}
        </aside>
      ) : null}
    </section>
  );
}
