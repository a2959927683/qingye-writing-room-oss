import { useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DeconstructBookMap } from "../../../shared/types";
import { ArrowRightIcon } from "../../components/icons";

export type EmotionCurvePoint = DeconstructBookMap["emotionCurve"][number];
export type BookMapTwist = DeconstructBookMap["twists"][number];

export interface EmotionCurveChartProps {
  points: EmotionCurvePoint[];
  twists?: BookMapTwist[];
  title?: string;
  moodLabel?: string;
  selectedChapterId?: string | null;
  onSelectChapter?: (chapterId: string) => void;
}

const VIEW_W = 640;
const VIEW_H = 220;
const PAD_LEFT = 42;
const PAD_RIGHT = 24;
const PAD_TOP = 20;
const PAD_BOTTOM = 34;
const MAX_POINTS = 120;

function clamp(value: number, min: number, max: number): number {
  const safe = Number.isFinite(value) ? value : min;
  return Math.max(min, Math.min(max, safe));
}

function safeFinite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function buildSmoothPath(coords: Array<{ x: number; y: number }>): string {
  if (coords.length === 0) return "";
  const minY = PAD_TOP;
  const maxY = VIEW_H - PAD_BOTTOM;
  const firstX = safeFinite(coords[0].x, PAD_LEFT);
  const firstY = clamp(coords[0].y, minY, maxY);
  if (coords.length === 1) return `M ${firstX.toFixed(1)} ${firstY.toFixed(1)}`;
  const parts: string[] = [`M ${firstX.toFixed(1)} ${firstY.toFixed(1)}`];
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[Math.max(0, i - 1)];
    const p1 = coords[i];
    const p2 = coords[i + 1];
    const p3 = coords[Math.min(coords.length - 1, i + 2)];
    const cp1x = safeFinite(p1.x + (p2.x - p0.x) / 6, p1.x);
    const cp1y = clamp(p1.y + (p2.y - p0.y) / 6, minY, maxY);
    const cp2x = safeFinite(p2.x - (p3.x - p1.x) / 6, p2.x);
    const cp2y = clamp(p2.y - (p3.y - p1.y) / 6, minY, maxY);
    const endX = safeFinite(p2.x, PAD_LEFT);
    const endY = clamp(p2.y, minY, maxY);
    parts.push(
      `C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`,
    );
  }
  return parts.join(" ");
}

function formatValence(valence: number): string {
  const safe = safeFinite(valence, 0);
  if (safe > 0) return `正向 +${safe}`;
  if (safe < 0) return `低谷 ${safe}`;
  return "平缓 0";
}

function downsamplePoints(
  points: EmotionCurvePoint[],
  twistChapterIds: Set<string>,
  maxPoints: number,
): EmotionCurvePoint[] {
  const n = points.length;
  if (n <= maxPoints) return points;

  const kept = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (twistChapterIds.has(points[i].chapterId)) {
      kept.add(i);
    }
  }
  if (kept.size < maxPoints) kept.add(0);
  if (kept.size < maxPoints) kept.add(n - 1);

  const remaining = Math.max(0, maxPoints - kept.size);
  if (remaining > 0) {
    const candidates: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!kept.has(i)) candidates.push(i);
    }
    if (candidates.length <= remaining) {
      for (const idx of candidates) kept.add(idx);
    } else if (remaining === 1) {
      kept.add(candidates[Math.floor(candidates.length / 2)]);
    } else {
      for (let k = 0; k < remaining; k++) {
        const pos = Math.round((k * (candidates.length - 1)) / (remaining - 1));
        kept.add(candidates[pos]);
      }
    }
  }

  return Array.from(kept)
    .sort((a, b) => a - b)
    .map((idx) => points[idx]);
}

export function EmotionCurveChart({
  points,
  twists = [],
  title = "情绪起伏曲线",
  moodLabel = "主导情绪",
  selectedChapterId = null,
  onSelectChapter,
}: EmotionCurveChartProps): ReactNode {
  const gradientId = useId().replace(/:/g, "");
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [pinnedIndex, setPinnedIndex] = useState<number | null>(null);

  const safePoints = useMemo(() => (Array.isArray(points) ? points : []), [points]);
  const safeTwists = useMemo(() => (Array.isArray(twists) ? twists : []), [twists]);

  const twistByChapterId = useMemo(() => {
    const map = new Map<string, BookMapTwist[]>();
    for (const twist of safeTwists) {
      if (!twist || typeof twist.chapterId !== "string") continue;
      const list = map.get(twist.chapterId) ?? [];
      list.push(twist);
      map.set(twist.chapterId, list);
    }
    return map;
  }, [safeTwists]);

  const sampledPoints = useMemo(() => {
    const twistChapterIds = new Set(twistByChapterId.keys());
    return downsamplePoints(safePoints, twistChapterIds, MAX_POINTS);
  }, [safePoints, twistByChapterId]);

  const plotted = useMemo(() => {
    const innerW = VIEW_W - PAD_LEFT - PAD_RIGHT;
    const innerH = VIEW_H - PAD_TOP - PAD_BOTTOM;
    const count = sampledPoints.length;
    return sampledPoints.map((point, index) => {
      const x = count <= 1 ? PAD_LEFT + innerW / 2 : PAD_LEFT + (index / (count - 1)) * innerW;
      const intensity = clamp(safeFinite(point.intensity, 5), 1, 10);
      const y = clamp(PAD_TOP + ((10 - intensity) / 9) * innerH, PAD_TOP, VIEW_H - PAD_BOTTOM);
      const chapterNumber = safeFinite(point.chapterNumber, index + 1);
      const valence = safeFinite(point.valence, 0);
      const matchedTwists = twistByChapterId.get(point.chapterId) ?? [];
      return { point, chapterNumber, valence, index, x, y, intensity, matchedTwists };
    });
  }, [sampledPoints, twistByChapterId]);

  const activeIndex = useMemo(() => {
    if (hoveredIndex !== null && hoveredIndex < plotted.length) return hoveredIndex;
    if (pinnedIndex !== null && pinnedIndex < plotted.length) return pinnedIndex;
    if (selectedChapterId) {
      const found = plotted.findIndex((item) => item.point.chapterId === selectedChapterId);
      if (found >= 0) return found;
    }
    return plotted.length > 0 ? 0 : null;
  }, [hoveredIndex, pinnedIndex, plotted, selectedChapterId]);

  const activeItem = activeIndex !== null ? plotted[activeIndex] ?? null : null;

  const linePath = useMemo(() => buildSmoothPath(plotted), [plotted]);
  const areaPath = useMemo(() => {
    if (plotted.length === 0) return "";
    const baselineY = VIEW_H - PAD_BOTTOM;
    const first = plotted[0];
    const last = plotted[plotted.length - 1];
    return `${linePath} L ${last.x.toFixed(1)} ${baselineY} L ${first.x.toFixed(1)} ${baselineY} Z`;
  }, [linePath, plotted]);

  const xTickIndices = useMemo(() => {
    const n = plotted.length;
    if (n <= 6) return plotted.map((_, idx) => idx);
    const step = Math.ceil((n - 1) / 5);
    const indices: number[] = [];
    for (let i = 0; i < n; i += step) indices.push(i);
    if (indices[indices.length - 1] !== n - 1) indices.push(n - 1);
    return indices;
  }, [plotted]);

  const handlePointKeyDown = (event: KeyboardEvent<SVGGElement>, index: number, chapterId: string) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setPinnedIndex(index);
      onSelectChapter?.(chapterId);
    }
  };

  if (safePoints.length === 0) {
    return (
      <section className="deconstruct-chart-card" aria-label={title}>
        <div className="deconstruct-chart-head">
          <h3 className="deconstruct-chart-title">{title}</h3>
        </div>
        <p className="deconstruct-empty-desc">暂无情绪曲线数据，完成拆书分析后将自动绘制。</p>
      </section>
    );
  }

  const yTicks = [10, 7, 4, 1];
  const innerH = VIEW_H - PAD_TOP - PAD_BOTTOM;

  return (
    <section className="deconstruct-chart-card" aria-label={title}>
      <div className="deconstruct-chart-head">
        <h3 className="deconstruct-chart-title">{title}</h3>
        <div className="deconstruct-chart-legend">
          <span>
            <span className="deconstruct-legend-dot is-curve" />
            情绪强度（1–10）
          </span>
          {safeTwists.length > 0 && (
            <span>
              <span className="deconstruct-legend-dot is-twist" />
              转折节点
            </span>
          )}
          {safePoints.length > sampledPoints.length && (
            <span>
              抽样 {sampledPoints.length}/{safePoints.length} 章
            </span>
          )}
        </div>
      </div>

      <div className="deconstruct-chart-wrap">
        <svg
          className="deconstruct-chart-svg"
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          role="img"
          aria-label={`${title}，共 ${safePoints.length} 个章节节点`}
          onMouseLeave={() => setHoveredIndex(null)}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--chart-curve)" stopOpacity={0.28} />
              <stop offset="100%" stopColor="var(--chart-curve)" stopOpacity={0.02} />
            </linearGradient>
          </defs>

          {yTicks.map((tick) => {
            const y = PAD_TOP + ((10 - tick) / 9) * innerH;
            return (
              <g key={tick}>
                <line
                  className="deconstruct-chart-grid-line"
                  x1={PAD_LEFT}
                  y1={y}
                  x2={VIEW_W - PAD_RIGHT}
                  y2={y}
                />
                <text
                  className="deconstruct-chart-axis-label"
                  x={PAD_LEFT - 8}
                  y={y + 4}
                  textAnchor="end"
                >
                  {tick}
                </text>
              </g>
            );
          })}

          {areaPath && <path d={areaPath} fill={`url(#${gradientId})`} />}
          {linePath && <path className="deconstruct-chart-curve" d={linePath} />}

          {xTickIndices.map((idx) => {
            const item = plotted[idx];
            if (!item) return null;
            return (
              <text
                key={`${item.point.chapterId}-${idx}`}
                className="deconstruct-chart-axis-label"
                x={item.x}
                y={VIEW_H - 10}
                textAnchor="middle"
              >
                第{item.chapterNumber}章
              </text>
            );
          })}

          {plotted.map((item) => {
            const isActive = activeIndex === item.index;
            const hasTwist = item.matchedTwists.length > 0;
            return (
              <g
                key={`${item.point.chapterId}-${item.index}`}
                role="button"
                tabIndex={0}
                aria-label={`第${item.chapterNumber}章 ${item.point.title || ""}，${moodLabel}：${item.point.mood || "未标注"}，强度 ${item.intensity}`}
                onMouseEnter={() => setHoveredIndex(item.index)}
                onFocus={() => setHoveredIndex(item.index)}
                onClick={() => {
                  setPinnedIndex(item.index);
                  onSelectChapter?.(item.point.chapterId);
                }}
                onKeyDown={(event) => handlePointKeyDown(event, item.index, item.point.chapterId)}
              >
                {hasTwist && (
                  <line
                    className="deconstruct-chart-bar-twist"
                    x1={item.x}
                    y1={PAD_TOP}
                    x2={item.x}
                    y2={VIEW_H - PAD_BOTTOM}
                  />
                )}
                <circle
                  className={`deconstruct-chart-point${isActive ? " is-active" : ""}${hasTwist ? " is-twist" : ""}`}
                  cx={item.x}
                  cy={item.y}
                  r={isActive ? 6 : hasTwist ? 5 : 4}
                />
                <circle
                  className="deconstruct-chart-hit-target"
                  cx={item.x}
                  cy={item.y}
                  r={22}
                />
              </g>
            );
          })}
        </svg>
      </div>

      {activeItem && (
        <div className="deconstruct-chart-tooltip" role="status" aria-live="polite">
          <div className="deconstruct-chart-head">
            <strong>
              第 {activeItem.chapterNumber} 章 · {activeItem.point.title || "未命名章节"}
            </strong>
            <div className="deconstruct-card-tags">
              <span className="deconstruct-badge">
                {moodLabel}：{activeItem.point.mood || "未标注"}
              </span>
              <span className="deconstruct-badge is-neutral">
                强度 {activeItem.intensity}/10 · {formatValence(activeItem.valence)}
              </span>
            </div>
          </div>
          {activeItem.matchedTwists.length > 0 && (
            <div className="deconstruct-twists-list">
              {activeItem.matchedTwists.map((twist, idx) => (
                <div key={`${twist.chapterId}-${idx}`}>
                  <span className="deconstruct-badge is-annot">转折：{twist.kind}</span>{" "}
                  <span>{twist.description}</span>
                </div>
              ))}
            </div>
          )}
          {onSelectChapter && (
            <div>
              <button
                type="button"
                className="btn btn-quiet btn-sm deconstruct-action-btn"
                onClick={() => onSelectChapter(activeItem.point.chapterId)}
              >
                查看本章章节卡
                <ArrowRightIcon size="sm" />
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
