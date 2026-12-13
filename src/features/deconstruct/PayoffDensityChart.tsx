import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DeconstructBookMap } from "../../../shared/types";
import { ArrowRightIcon } from "../../components/icons";

export type PayoffDensityBucket = DeconstructBookMap["payoffDensity"][number];
export type PayoffTwistItem = DeconstructBookMap["twists"][number];
export type PayoffVolumeItem = DeconstructBookMap["volumes"][number];

export interface PayoffDensityChartProps {
  buckets: PayoffDensityBucket[];
  twists?: PayoffTwistItem[];
  volumes?: PayoffVolumeItem[];
  genreId?: string;
  payoffLabel?: string;
  title?: string;
  onSelectBucket?: (bucket: PayoffDensityBucket) => void;
  onSelectChapter?: (chapterId: string) => void;
}

const VIEW_W = 640;
const VIEW_H = 220;
const PAD_LEFT = 42;
const PAD_RIGHT = 20;
const PAD_TOP = 24;
const PAD_BOTTOM = 38;
const MAX_BUCKETS = 24;
const MAX_X_LABELS = 8;

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeBucket(bucket: PayoffDensityBucket, index: number): PayoffDensityBucket {
  const start = finiteOrZero(bucket?.startChapterNumber) || index + 1;
  const end = finiteOrZero(bucket?.endChapterNumber) || start;
  const count = Math.max(0, finiteOrZero(bucket?.count));
  const avgScore = Math.max(0, finiteOrZero(bucket?.avgScore));
  const bucketLabel =
    typeof bucket?.bucketLabel === "string" && bucket.bucketLabel.trim()
      ? bucket.bucketLabel
      : `${start}-${end}章`;
  return {
    bucketLabel,
    startChapterNumber: start,
    endChapterNumber: end,
    count,
    avgScore,
  };
}

function mergeBuckets(buckets: PayoffDensityBucket[], maxBuckets: number): PayoffDensityBucket[] {
  if (buckets.length <= maxBuckets) return buckets;
  const groupSize = Math.ceil(buckets.length / maxBuckets);
  const merged: PayoffDensityBucket[] = [];
  for (let i = 0; i < buckets.length; i += groupSize) {
    const slice = buckets.slice(i, i + groupSize);
    const first = slice[0];
    const last = slice[slice.length - 1];
    const totalCount = slice.reduce((sum, item) => sum + finiteOrZero(item.count), 0);
    const weightedSum = slice.reduce(
      (sum, item) => sum + finiteOrZero(item.avgScore) * finiteOrZero(item.count),
      0,
    );
    const rawAvg =
      totalCount > 0
        ? weightedSum / totalCount
        : slice.reduce((sum, item) => sum + finiteOrZero(item.avgScore), 0) / Math.max(1, slice.length);
    const avgScore = finiteOrZero(rawAvg);
    const startChapterNumber = first.startChapterNumber;
    const endChapterNumber = last.endChapterNumber;
    merged.push({
      bucketLabel: slice.length === 1 ? first.bucketLabel : `${startChapterNumber}-${endChapterNumber}章`,
      startChapterNumber,
      endChapterNumber,
      count: totalCount,
      avgScore,
    });
  }
  return merged;
}

export function resolvePayoffLabel(genreId?: string, explicitLabel?: string): string {
  if (explicitLabel?.trim()) return explicitLabel.trim();
  if (genreId === "essay") return "意象密度";
  if (genreId === "nonfiction") return "信源密度";
  return "爽点密度";
}

export function PayoffDensityChart({
  buckets,
  twists = [],
  volumes = [],
  genreId,
  payoffLabel,
  title,
  onSelectBucket,
  onSelectChapter,
}: PayoffDensityChartProps): ReactNode {
  const metricLabel = resolvePayoffLabel(genreId, payoffLabel);
  const heading = title?.trim() || `${metricLabel}与反转分布`;
  const [activeIndex, setActiveIndex] = useState<number>(0);

  const safeTwists = useMemo(() => (Array.isArray(twists) ? twists : []), [twists]);
  const safeVolumes = useMemo(() => (Array.isArray(volumes) ? volumes : []), [volumes]);

  const normalizedBuckets = useMemo(
    () => (Array.isArray(buckets) ? buckets.map((item, idx) => normalizeBucket(item, idx)) : []),
    [buckets],
  );

  const displayBuckets = useMemo(
    () => mergeBuckets(normalizedBuckets, MAX_BUCKETS),
    [normalizedBuckets],
  );

  const maxScore = useMemo(() => {
    const peak = displayBuckets.reduce(
      (max, item) => Math.max(max, finiteOrZero(item.avgScore), finiteOrZero(item.count)),
      1,
    );
    return Math.max(10, Math.ceil(Number.isFinite(peak) ? peak : 10));
  }, [displayBuckets]);

  const bars = useMemo(() => {
    const innerW = VIEW_W - PAD_LEFT - PAD_RIGHT;
    const innerH = VIEW_H - PAD_TOP - PAD_BOTTOM;
    const count = Math.max(1, displayBuckets.length);
    const slotW = innerW / count;
    const barW = Math.max(2, Math.min(48, slotW * 0.58));

    return displayBuckets.map((bucket, index) => {
      const safeAvg = finiteOrZero(bucket.avgScore);
      const safeCount = finiteOrZero(bucket.count);
      const value = safeAvg > 0 ? safeAvg : safeCount;
      const ratio = Math.max(0, Math.min(1, value / maxScore));
      const barH = Math.max(4, ratio * innerH);
      const cx = PAD_LEFT + slotW * index + slotW / 2;
      const x = cx - barW / 2;
      const y = PAD_TOP + innerH - barH;
      const bucketTwists = safeTwists.filter((t) => {
        const chNum = finiteOrZero(t?.chapterNumber);
        return chNum >= bucket.startChapterNumber && chNum <= bucket.endChapterNumber;
      });
      return { bucket, index, x, y, barW, barH, cx, slotW, bucketTwists, value, safeAvg, safeCount };
    });
  }, [displayBuckets, maxScore, safeTwists]);

  const visibleLabelIndices = useMemo(() => {
    const n = bars.length;
    const indices = new Set<number>();
    if (n <= MAX_X_LABELS) {
      for (let i = 0; i < n; i++) indices.add(i);
      return indices;
    }
    const step = Math.ceil((n - 1) / (MAX_X_LABELS - 1));
    for (let i = 0; i < n; i += step) indices.add(i);
    indices.add(n - 1);
    return indices;
  }, [bars.length]);

  const safeActiveIndex = activeIndex < bars.length ? activeIndex : 0;
  const activeBar = bars[safeActiveIndex] ?? null;

  const handleBarKeyDown = (event: KeyboardEvent<SVGGElement>, index: number, bucket: PayoffDensityBucket) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setActiveIndex(index);
      onSelectBucket?.(bucket);
    }
  };

  if (normalizedBuckets.length === 0) {
    return (
      <section className="deconstruct-chart-card" aria-label={heading}>
        <div className="deconstruct-chart-head">
          <h3 className="deconstruct-chart-title">{heading}</h3>
        </div>
        <p className="deconstruct-empty-desc">暂无{metricLabel}统计数据，完成拆书分析后将自动生成。</p>
      </section>
    );
  }

  const innerH = VIEW_H - PAD_TOP - PAD_BOTTOM;
  const yTicks = [maxScore, Math.round(maxScore / 2), 0];

  return (
    <section className="deconstruct-chart-card" aria-label={heading}>
      <div className="deconstruct-chart-head">
        <h3 className="deconstruct-chart-title">{heading}</h3>
        <div className="deconstruct-chart-legend">
          <span>
            <span className="deconstruct-legend-dot is-peak" />
            {metricLabel}（均分）
          </span>
          {safeTwists.length > 0 && (
            <span>
              <span className="deconstruct-legend-dot is-twist" />
              反转脉冲
            </span>
          )}
          {normalizedBuckets.length > displayBuckets.length && (
            <span>
              已合并为 {displayBuckets.length} 个区间
            </span>
          )}
        </div>
      </div>

      <div className="deconstruct-chart-wrap">
        <svg
          className="deconstruct-chart-svg"
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          role="img"
          aria-label={`${heading}，共 ${displayBuckets.length} 个区间`}
        >
          {yTicks.map((tick) => {
            const y = PAD_TOP + innerH - (tick / maxScore) * innerH;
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

          {bars.map((bar) => {
            const isActive = bar.index === safeActiveIndex;
            const hitW = Math.max(bar.slotW, 12);
            const hitX = bar.cx - hitW / 2;
            const showLabel = visibleLabelIndices.has(bar.index);
            return (
              <g
                key={`${bar.bucket.bucketLabel}-${bar.index}`}
                role="button"
                tabIndex={0}
                aria-label={`${bar.bucket.bucketLabel}，命中 ${bar.safeCount} 处，均分 ${bar.safeAvg.toFixed(1)}`}
                onMouseEnter={() => setActiveIndex(bar.index)}
                onFocus={() => setActiveIndex(bar.index)}
                onClick={() => {
                  setActiveIndex(bar.index);
                  onSelectBucket?.(bar.bucket);
                }}
                onKeyDown={(event) => handleBarKeyDown(event, bar.index, bar.bucket)}
              >
                <rect
                  className={`deconstruct-chart-bar${isActive ? " is-active" : ""}`}
                  x={bar.x}
                  y={bar.y}
                  width={bar.barW}
                  height={bar.barH}
                  rx={4}
                />
                {bar.bucketTwists.length > 0 && (
                  <>
                    <line
                      className="deconstruct-chart-bar-twist"
                      x1={bar.cx}
                      y1={PAD_TOP}
                      x2={bar.cx}
                      y2={bar.y}
                    />
                    <circle
                      className="deconstruct-chart-point is-twist"
                      cx={bar.cx}
                      cy={PAD_TOP + 4}
                      r={4.5}
                    />
                  </>
                )}
                {showLabel && (
                  <text
                    className="deconstruct-chart-axis-label"
                    x={bar.cx}
                    y={VIEW_H - 12}
                    textAnchor="middle"
                  >
                    {bar.bucket.bucketLabel}
                  </text>
                )}
                <rect
                  className="deconstruct-chart-hit-target"
                  x={hitX}
                  y={PAD_TOP}
                  width={hitW}
                  height={innerH + PAD_BOTTOM}
                />
              </g>
            );
          })}
        </svg>
      </div>

      {activeBar && (
        <div className="deconstruct-chart-tooltip" role="status" aria-live="polite">
          <div className="deconstruct-chart-head">
            <strong>
              {activeBar.bucket.bucketLabel}（第 {activeBar.bucket.startChapterNumber}–
              {activeBar.bucket.endChapterNumber} 章）
            </strong>
            <div className="deconstruct-card-tags">
              <span className="deconstruct-badge">命中 {activeBar.safeCount} 处</span>
              <span className="deconstruct-badge is-neutral">
                平均强度 {activeBar.safeAvg.toFixed(1)}
              </span>
            </div>
          </div>

          {activeBar.bucketTwists.length > 0 && (
            <div className="deconstruct-twists-list">
              {activeBar.bucketTwists.map((twist, idx) => (
                <div key={`${twist.chapterId}-${idx}`} className="deconstruct-chart-head">
                  <span>
                    <span className="deconstruct-badge is-annot">第{twist.chapterNumber}章 · {twist.kind}</span>{" "}
                    {twist.description}
                  </span>
                  {onSelectChapter && (
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm deconstruct-action-btn"
                      onClick={() => onSelectChapter(twist.chapterId)}
                    >
                      定位章节卡
                      <ArrowRightIcon size="sm" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {safeVolumes.length > 0 && (
        <div className="deconstruct-volumes-list" aria-label="卷阶段分布">
          {safeVolumes.map((volume, idx) => (
            <div key={`${volume.title}-${idx}`} className="deconstruct-volume-card">
              <div className="deconstruct-chart-head">
                <strong>{volume.title}</strong>
                <span className="deconstruct-badge is-neutral">
                  第 {volume.startChapterNumber}–{volume.endChapterNumber} 章
                </span>
              </div>
              {volume.summary && <p className="deconstruct-card-summary">{volume.summary}</p>}
              {volume.climax && (
                <span className="deconstruct-subtitle">高潮节点：{volume.climax}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
