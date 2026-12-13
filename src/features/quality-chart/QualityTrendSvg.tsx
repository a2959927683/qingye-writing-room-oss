import { useMemo, useState, type ReactNode } from "react";
import type { QualityPoint, QualityTrend } from "../../../shared/types";
import "./quality-chart.css";

export interface QualityPartOption {
  id: string;
  title: string;
}

export interface QualityTrendSvgProps {
  trend: QualityTrend | null;
  parts?: QualityPartOption[];
  selectedPartId?: string | null;
  onChangePartId?: (partId: string | null) => void;
  onOpenChapter?: (chapterId: string) => void;
  loading?: boolean;
}

type SeriesKey = "repetitionRatio" | "shortParaRatio" | "dialogueRatio" | "aiTraceScore" | "betaAvgScore";

interface SeriesConfig {
  key: SeriesKey;
  label: string;
  sourceLabel: string;
  cssClass: string;
  dashArray?: string;
  getNormalized: (point: QualityPoint) => number | null;
  formatValue: (point: QualityPoint) => string;
  isStale?: (point: QualityPoint) => boolean;
}

function safeNormalized(value: number | null | undefined, scale = 1): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value * scale));
}

function safeFmt(value: number | null | undefined, digits: number, fallback = "0"): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return value.toFixed(digits);
}

const SERIES_CONFIGS: readonly SeriesConfig[] = [
  {
    key: "repetitionRatio",
    label: "重复率",
    sourceLabel: "程序确定性统计",
    cssClass: "is-series-2",
    getNormalized: (p) => safeNormalized(p.repetitionRatio, 100),
    formatValue: (p) => `${safeFmt(p.repetitionRatio * 100, 1)}%`,
  },
  {
    key: "shortParaRatio",
    label: "短段占比",
    sourceLabel: "程序确定性统计",
    cssClass: "is-series-1",
    dashArray: "8 4",
    getNormalized: (p) => safeNormalized(p.shortParaRatio, 100),
    formatValue: (p) => `${safeFmt(p.shortParaRatio * 100, 1)}%`,
  },
  {
    key: "dialogueRatio",
    label: "对话占比",
    sourceLabel: "程序确定性统计",
    cssClass: "is-series-3",
    dashArray: "2 4",
    getNormalized: (p) => safeNormalized(p.dialogueRatio, 100),
    formatValue: (p) => `${safeFmt(p.dialogueRatio * 100, 1)}%`,
  },
  {
    key: "aiTraceScore",
    label: "AI 痕迹分",
    sourceLabel: "本地规则统计（0–100）",
    cssClass: "is-series-4",
    dashArray: "6 3 2 3",
    getNormalized: (p) => safeNormalized(p.aiTraceScore, 1),
    formatValue: (p) => (p.aiTraceScore === null || !Number.isFinite(p.aiTraceScore) ? "未扫描" : `${p.aiTraceScore.toFixed(0)} 分`),
    isStale: (p) => Boolean(p.aiTraceStale),
  },
  {
    key: "betaAvgScore",
    label: "AI 试读均分",
    sourceLabel: "AI 试读者（0–10 映射 0–100）",
    cssClass: "is-series-5",
    dashArray: "10 3",
    getNormalized: (p) => safeNormalized(p.betaAvgScore, 10),
    formatValue: (p) => (p.betaAvgScore === null || !Number.isFinite(p.betaAvgScore) ? "未试读" : `${p.betaAvgScore.toFixed(1)} / 10`),
    isStale: (p) => p.betaStale,
  },
];

const VIEW_W = 820;
const VIEW_H = 240;
const PAD_L = 44;
const PAD_R = 24;
const PAD_T = 18;
const PAD_B = 34;

function buildSegmentedPaths(coords: Array<{ x: number; y: number } | null>): string[] {
  const paths: string[] = [];
  let current: Array<{ x: number; y: number }> = [];
  for (const pt of coords) {
    if (pt === null || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      if (current.length > 0) {
        paths.push(current.map((c, idx) => `${idx === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(" "));
        current = [];
      }
    } else {
      current.push(pt);
    }
  }
  if (current.length > 0) {
    paths.push(current.map((c, idx) => `${idx === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(" "));
  }
  return paths;
}

export function QualityTrendSvg({
  trend,
  parts = [],
  selectedPartId = null,
  onChangePartId,
  onOpenChapter,
  loading = false,
}: QualityTrendSvgProps): ReactNode {
  const [enabled, setEnabled] = useState<Record<SeriesKey, boolean>>({
    repetitionRatio: true,
    shortParaRatio: true,
    dialogueRatio: false,
    aiTraceScore: true,
    betaAvgScore: false,
  });
  const [windowSize, setWindowSize] = useState<number>(40);
  const [windowStart, setWindowStart] = useState<number>(0);
  const [selectedChapterId, setSelectedChapterId] = useState<string | null>(null);

  const allPoints = useMemo(() => trend?.points ?? [], [trend]);

  const effectiveSize = windowSize <= 0 ? allPoints.length || 1 : Math.min(windowSize, Math.max(1, allPoints.length));
  const maxStart = Math.max(0, allPoints.length - effectiveSize);
  const safeStart = Math.min(windowStart, maxStart);
  const safeEnd = Math.min(allPoints.length, safeStart + effectiveSize);

  const visiblePoints = useMemo(
    () => allPoints.slice(safeStart, safeEnd),
    [allPoints, safeEnd, safeStart],
  );

  const activeSeries = useMemo(
    () => SERIES_CONFIGS.filter((cfg) => enabled[cfg.key]),
    [enabled],
  );

  const innerW = VIEW_W - PAD_L - PAD_R;
  const innerH = VIEW_H - PAD_T - PAD_B;

  const xCoords = useMemo(() => {
    const n = visiblePoints.length;
    return visiblePoints.map((_, idx) => {
      const raw = n <= 1 ? PAD_L + innerW / 2 : PAD_L + (idx / (n - 1)) * innerW;
      return Number.isFinite(raw) ? raw : PAD_L;
    });
  }, [innerW, visiblePoints]);

  const selectedPoint = useMemo(() => {
    if (selectedChapterId) {
      const found = allPoints.find((p) => p.chapterId === selectedChapterId);
      if (found) return found;
    }
    return visiblePoints[visiblePoints.length - 1] ?? null;
  }, [allPoints, selectedChapterId, visiblePoints]);

  const xTicks = useMemo(() => {
    const n = visiblePoints.length;
    if (n === 0) return [];
    if (n <= 6) return visiblePoints.map((_, idx) => idx);
    const step = Math.ceil((n - 1) / 5);
    const list: number[] = [];
    for (let i = 0; i < n; i += step) list.push(i);
    if (list[list.length - 1] !== n - 1) list.push(n - 1);
    return list;
  }, [visiblePoints]);

  function toggleSeries(key: SeriesKey): void {
    setEnabled((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function focusChapter(chapterId: string): void {
    setSelectedChapterId(chapterId);
    const idx = allPoints.findIndex((p) => p.chapterId === chapterId);
    if (idx >= 0 && windowSize > 0 && (idx < safeStart || idx >= safeEnd)) {
      setWindowStart(Math.max(0, Math.min(maxStart, idx - Math.floor(effectiveSize / 2))));
    }
  }

  const summary = trend?.summary ?? null;
  const hasData = allPoints.length > 0;
  const hideRegularDots = visiblePoints.length > 80;
  const colStep = visiblePoints.length > 1 ? innerW / (visiblePoints.length - 1) : innerW;

  return (
    <section className="quality-panel" aria-label="章节质量趋势图">
      {summary ? (
        <div className="quality-kpis" aria-label="质量均值摘要">
          <div className="v5-kpi-card">
            <span className="v5-kpi-label">统计章数</span>
            <strong className="v5-kpi-val">{summary.totalChapters} 章</strong>
          </div>
          <div className="v5-kpi-card">
            <span className="v5-kpi-label">章均字数</span>
            <strong className="v5-kpi-val">
              {Number.isFinite(summary.avgWordCount) ? Math.round(summary.avgWordCount).toLocaleString() : "0"}
            </strong>
          </div>
          <div className="v5-kpi-card">
            <span className="v5-kpi-label">平均重复率</span>
            <strong className="v5-kpi-val">{safeFmt(summary.avgRepetitionRatio * 100, 1)}%</strong>
          </div>
          <div className="v5-kpi-card">
            <span className="v5-kpi-label">平均 AI 痕迹</span>
            <strong className="v5-kpi-val">
              {summary.avgAiTraceScore === null || !Number.isFinite(summary.avgAiTraceScore)
                ? "未扫描"
                : `${summary.avgAiTraceScore.toFixed(0)} 分`}
            </strong>
          </div>
          <div className="v5-kpi-card">
            <span className="v5-kpi-label">AI 试读均分</span>
            <strong className="v5-kpi-val">
              {summary.avgBetaScore === null || !Number.isFinite(summary.avgBetaScore)
                ? "未试读"
                : `${summary.avgBetaScore.toFixed(1)} / 10`}
            </strong>
          </div>
        </div>
      ) : null}

      <div className="quality-toolbar">
        <div className="quality-controls">
          {onChangePartId ? (
            <label className="v5-select-field">
              <span className="v5-field-label">按卷筛选</span>
              <select
                className="v5-select"
                value={selectedPartId ?? ""}
                onChange={(event) => {
                  setWindowStart(0);
                  onChangePartId(event.target.value || null);
                }}
              >
                <option value="">全书</option>
                {parts.map((part) => (
                  <option key={part.id} value={part.id}>
                    {part.title}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {allPoints.length > 40 ? (
            <label className="v5-select-field">
              <span className="v5-field-label">窗口跨度</span>
              <select
                className="v5-select"
                value={String(windowSize)}
                onChange={(event) => {
                  setWindowSize(Number(event.target.value));
                  setWindowStart(0);
                }}
              >
                <option value="40">每屏 40 章</option>
                <option value="80">每屏 80 章</option>
                <option value="0">全部 {allPoints.length} 章</option>
              </select>
            </label>
          ) : null}
        </div>

        <div className="series-toggles" role="group" aria-label="指标曲线开关">
          {SERIES_CONFIGS.map((cfg) => {
            const on = enabled[cfg.key];
            return (
              <button
                key={cfg.key}
                type="button"
                aria-pressed={on}
                className={`series-pill ${cfg.cssClass}${on ? " is-active" : ""}`}
                onClick={() => toggleSeries(cfg.key)}
              >
                <svg width="22" height="10" viewBox="0 0 22 10" aria-hidden="true">
                  <line
                    x1="1"
                    y1="5"
                    x2="21"
                    y2="5"
                    className={`series-swatch ${cfg.cssClass}`}
                    strokeDasharray={cfg.dashArray}
                  />
                </svg>
                <span>{cfg.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {loading && !hasData ? (
        <div className="quality-empty" role="status">
          正在计算章节确定性质量指标…
        </div>
      ) : !hasData ? (
        <div className="quality-empty">暂无章节质量数据，写完章节后这里会自动绘制趋势曲线。</div>
      ) : (
        <>
          <div className="quality-chart-wrap">
            {loading ? (
              <div className="quality-loading-pill" role="status" aria-live="polite">
                正在更新趋势图…
              </div>
            ) : null}
            <svg
              className="quality-svg"
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              role="img"
              aria-label={`质量趋势折线图，当前展示第 ${visiblePoints[0]?.chapterNumber ?? 1} 至 ${visiblePoints[visiblePoints.length - 1]?.chapterNumber ?? 1} 章`}
            >
              { }
              {[0, 25, 50, 75, 100].map((val) => {
                const y = PAD_T + ((100 - val) / 100) * innerH;
                return (
                  <g key={val}>
                    <line x1={PAD_L} y1={y} x2={VIEW_W - PAD_R} y2={y} className="v5-chart-grid" />
                    <text x={PAD_L - 8} y={y + 4} className="v5-chart-axis-text" textAnchor="end">
                      {val}
                    </text>
                  </g>
                );
              })}

              { }
              {xTicks.map((idx) => {
                const pt = visiblePoints[idx];
                const x = xCoords[idx];
                if (!pt || !Number.isFinite(x)) return null;
                const isFirst = idx === 0 && visiblePoints.length > 1;
                const isLast = idx === visiblePoints.length - 1 && visiblePoints.length > 1;
                const textAnchor = isLast ? "end" : isFirst ? "start" : "middle";
                return (
                  <text
                    key={pt.chapterId}
                    x={x}
                    y={VIEW_H - 10}
                    className="v5-chart-axis-text"
                    textAnchor={textAnchor}
                  >
                    第{pt.chapterNumber}章
                  </text>
                );
              })}

              { }
              {selectedPoint ? (() => {
                const selIdx = visiblePoints.findIndex((p) => p.chapterId === selectedPoint.chapterId);
                if (selIdx < 0) return null;
                const selX = xCoords[selIdx];
                if (!Number.isFinite(selX)) return null;
                return (
                  <line
                    x1={selX}
                    y1={PAD_T}
                    x2={selX}
                    y2={VIEW_H - PAD_B}
                    className="v5-chart-cursor"
                  />
                );
              })() : null}

              { }
              {visiblePoints.map((pt, idx) => {
                const cx = xCoords[idx];
                if (!Number.isFinite(cx)) return null;
                const halfW = Math.max(2, colStep / 2);
                const x = Math.max(PAD_L, cx - halfW);
                const right = Math.min(VIEW_W - PAD_R, cx + halfW);
                const w = Math.max(2, right - x);
                return (
                  <rect
                    key={`hit-${pt.chapterId}`}
                    x={x}
                    y={PAD_T}
                    width={w}
                    height={innerH}
                    className="v5-chart-col-hit"
                    role="button"
                    tabIndex={hideRegularDots ? 0 : -1}
                    aria-label={`选择第 ${pt.chapterNumber} 章 ${pt.chapterTitle}`}
                    onClick={() => setSelectedChapterId(pt.chapterId)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setSelectedChapterId(pt.chapterId);
                      }
                    }}
                  />
                );
              })}

              { }
              {activeSeries.map((cfg) => {
                const coords = visiblePoints.map((pt, idx) => {
                  const val = cfg.getNormalized(pt);
                  const x = xCoords[idx];
                  if (val === null || !Number.isFinite(val) || !Number.isFinite(x)) return null;
                  const y = PAD_T + ((100 - val) / 100) * innerH;
                  if (!Number.isFinite(y)) return null;
                  return { x, y };
                });
                const segments = buildSegmentedPaths(coords);
                return (
                  <g key={cfg.key} className={`v5-chart-series ${cfg.cssClass}`}>
                    {segments.map((d, segIdx) => (
                      <path
                        key={segIdx}
                        d={d}
                        className="v5-chart-line"
                        strokeDasharray={cfg.dashArray}
                      />
                    ))}
                    {visiblePoints.map((pt, idx) => {
                      const coord = coords[idx];
                      if (!coord) return null;
                      const isSel = selectedPoint?.chapterId === pt.chapterId;
                      if (hideRegularDots && !isSel) return null;
                      const stale = cfg.isStale?.(pt) ?? false;
                      return (
                        <circle
                          key={pt.chapterId}
                          cx={coord.x}
                          cy={coord.y}
                          r={isSel ? 5.5 : 3.5}
                          className={`v5-chart-dot${stale ? " is-stale" : ""}${isSel ? " is-selected" : ""}`}
                          role="button"
                          tabIndex={0}
                          aria-label={`第 ${pt.chapterNumber} 章 ${cfg.label}：${cfg.formatValue(pt)}${stale ? "（正文已改，已过期）" : ""}`}
                          onClick={() => setSelectedChapterId(pt.chapterId)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              setSelectedChapterId(pt.chapterId);
                            }
                          }}
                        />
                      );
                    })}
                  </g>
                );
              })}
            </svg>
          </div>

          {allPoints.length > effectiveSize ? (
            <div className="v5-window-slider-bar" aria-label="章节滑动窗口">
              <button
                type="button"
                className="btn btn-sm btn-outline v5-touch-btn"
                disabled={safeStart === 0}
                onClick={() => setWindowStart(Math.max(0, safeStart - effectiveSize))}
              >
                上一窗口
              </button>
              <input
                type="range"
                className="v5-window-slider"
                min={0}
                max={maxStart}
                value={safeStart}
                onChange={(event) => setWindowStart(Number(event.target.value))}
                aria-label="拖动查看不同章节区间的质量趋势"
              />
              <button
                type="button"
                className="btn btn-sm btn-outline v5-touch-btn"
                disabled={safeStart >= maxStart}
                onClick={() => setWindowStart(Math.min(maxStart, safeStart + effectiveSize))}
              >
                下一窗口
              </button>
              <span className="v5-window-range">
                第 {visiblePoints[0]?.chapterNumber ?? 1}–{visiblePoints[visiblePoints.length - 1]?.chapterNumber ?? 1} 章
              </span>
            </div>
          ) : null}

          <p className="quality-footnote">
            说明：主曲线均为 100% 确定性程序指标（重复率、短段占比、对话占比、本地 AI 痕迹分）；AI 试读分为可选叠加层，未试读章保留断线不补 0 分，空心点表示正文修改后已过期。
          </p>

          {selectedPoint ? (
            <aside className="quality-point-card" aria-label="选中章节质量详情">
              <div className="quality-point-head">
                <div>
                  <h3>
                    第 {selectedPoint.chapterNumber} 章 · {selectedPoint.chapterTitle}
                  </h3>
                  <p className="quality-point-sub">
                    {selectedPoint.partTitle} · {selectedPoint.wordCount.toLocaleString()} 字 ·{" "}
                    {selectedPoint.status === "done" ? "已完成" : "草稿"} · 批注 {selectedPoint.reviewAnnotationCount} 条
                  </p>
                </div>
                {onOpenChapter ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary v5-touch-btn"
                    onClick={() => onOpenChapter(selectedPoint.chapterId)}
                  >
                    打开第 {selectedPoint.chapterNumber} 章
                  </button>
                ) : null}
              </div>

              <div className="quality-metrics-grid">
                <div className="v5-metric-cell">
                  <span>重复率</span>
                  <strong>{safeFmt(selectedPoint.repetitionRatio * 100, 1)}%</strong>
                  <small>命中 {selectedPoint.repeatHits} 处</small>
                </div>
                <div className="v5-metric-cell">
                  <span>短段 / 对话占比</span>
                  <strong>
                    {safeFmt(selectedPoint.shortParaRatio * 100, 0)}% / {safeFmt(selectedPoint.dialogueRatio * 100, 0)}%
                  </strong>
                  <small>均句长 {safeFmt(selectedPoint.avgSentenceLen, 1)} 字</small>
                </div>
                <div className="v5-metric-cell">
                  <span>AI 痕迹分</span>
                  <strong>
                    {selectedPoint.aiTraceScore === null || !Number.isFinite(selectedPoint.aiTraceScore)
                      ? "未扫描"
                      : `${selectedPoint.aiTraceScore} 分`}
                  </strong>
                  <small>{selectedPoint.aiTraceStale ? "正文已改（过期）" : "本地规则统计"}</small>
                </div>
                <div className="v5-metric-cell">
                  <span>AI 试读均分</span>
                  <strong>
                    {selectedPoint.betaAvgScore === null || !Number.isFinite(selectedPoint.betaAvgScore)
                      ? "未试读"
                      : `${selectedPoint.betaAvgScore.toFixed(1)} / 10`}
                  </strong>
                  <small>
                    {selectedPoint.betaAvgScore === null
                      ? "未评分（断线）"
                      : selectedPoint.betaStale
                        ? "正文已改（过期）"
                        : "最新试读"}
                  </small>
                </div>
              </div>
            </aside>
          ) : null}

          {summary &&
          (summary.highestRepetition.length > 0 ||
            summary.highestAiTrace.length > 0 ||
            summary.lowestBetaScore.length > 0) ? (
            <div className="quality-rankings" aria-label="薄弱章快捷定位">
              {summary.highestRepetition.length > 0 ? (
                <div className="v5-ranking-group">
                  <h4>重复率偏高</h4>
                  <div className="v5-ranking-chips">
                    {summary.highestRepetition.map((item) => (
                      <button
                        key={item.chapterId}
                        type="button"
                        className="btn btn-sm btn-outline v5-touch-btn"
                        onClick={() => focusChapter(item.chapterId)}
                      >
                        第{item.chapterNumber}章（{safeFmt(item.value * 100, 1)}%）
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {summary.highestAiTrace.length > 0 ? (
                <div className="v5-ranking-group">
                  <h4>AI 痕迹偏高</h4>
                  <div className="v5-ranking-chips">
                    {summary.highestAiTrace.map((item) => (
                      <button
                        key={item.chapterId}
                        type="button"
                        className="btn btn-sm btn-outline v5-touch-btn"
                        onClick={() => focusChapter(item.chapterId)}
                      >
                        第{item.chapterNumber}章（{item.value}分）
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {summary.lowestBetaScore.length > 0 ? (
                <div className="v5-ranking-group">
                  <h4>试读分偏低</h4>
                  <div className="v5-ranking-chips">
                    {summary.lowestBetaScore.map((item) => (
                      <button
                        key={item.chapterId}
                        type="button"
                        className="btn btn-sm btn-outline v5-touch-btn"
                        onClick={() => focusChapter(item.chapterId)}
                      >
                        第{item.chapterNumber}章（{safeFmt(item.value, 1)}分）
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
