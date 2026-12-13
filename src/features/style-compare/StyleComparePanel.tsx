import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  DeconstructWorkSummary,
  RhythmSeries,
  StyleCompareScope,
  StyleComparisonReport,
} from "../../../shared/types";
import { useToast } from "../../context/Toast";
import { listDeconstructWorks } from "../deconstruct/deconstruct-api";
import { listStyleComparisons, runStyleCompare } from "../insights-api";
import "./style-lab.css";

export interface StyleComparePartOption {
  id: string;
  title: string;
}

export interface StyleCompareChapterOption {
  id: string;
  number: number;
  title: string;
  partId: string;
}

export interface StyleComparePanelProps {
  bookId: string;
  lineId?: string;
  parts?: StyleComparePartOption[];
  chapters?: StyleCompareChapterOption[];
  onOpenChapter?: (chapterId: string) => void;
}

const RHYTHM_W = 760;
const RHYTHM_H = 220;
const PAD_L = 42;
const PAD_R = 20;
const PAD_T = 18;
const PAD_B = 32;

const SERIES_CLASSES = ["is-series-1", "is-series-2", "is-series-3", "is-series-4"];
const SERIES_DASHES = [undefined, "8 4", "3 4", "6 3 2 3"];

function directionText(dir: "higher" | "lower" | "aligned"): string {
  if (dir === "higher") return "偏高";
  if (dir === "lower") return "偏低";
  return "接近";
}

function formatNum(value: number, unit?: string): string {
  if (!Number.isFinite(value)) return unit ? `0${unit}` : "0";
  const rounded = Number.isInteger(value) ? String(value) : value.toFixed(1);
  return unit ? `${rounded}${unit}` : rounded;
}

function workAnalysisBadge(work: DeconstructWorkSummary): string {
  if (work.analysisMode === "none") return "仅统计";
  if (work.status === "complete") return work.analysisMode === "full" ? "完整拆解" : "快速拆解";
  return `已拆 ${work.analyzedChapters}/${work.chapterCount}`;
}

function RhythmCompareSvg({
  seriesList,
  onOpenChapter,
}: {
  seriesList: RhythmSeries[];
  onOpenChapter?: (chapterId: string) => void;
}): ReactNode {
  const [activePoint, setActivePoint] = useState<{
    seriesLabel: string;
    label: string;
    progressPct: number;
    value: number;
    chapterId?: string;
  } | null>(null);

  const { minVal, maxVal } = useMemo(() => {
    let min = Infinity;
    let max = -Infinity;
    for (const series of seriesList) {
      for (const pt of series.points) {
        if (!Number.isFinite(pt.value)) continue;
        if (pt.value < min) min = pt.value;
        if (pt.value > max) max = pt.value;
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) return { minVal: 0, maxVal: 10 };
    if (min === max) return { minVal: Math.max(0, min - 1), maxVal: max + 1 };
    return { minVal: Math.floor(min), maxVal: Math.ceil(max) };
  }, [seriesList]);

  if (seriesList.length === 0) {
    return (
      <div className="style-empty">
        暂无节奏曲线数据（参考书完成图谱拆解或本书具备试读/段落节奏后将自动绘制）。
      </div>
    );
  }

  const innerW = RHYTHM_W - PAD_L - PAD_R;
  const innerH = RHYTHM_H - PAD_T - PAD_B;
  const span = Math.max(0.001, maxVal - minVal);

  return (
    <div className="v5-rhythm-block">
      <div className="v5-rhythm-legend">
        {seriesList.map((series, idx) => {
          const cls = SERIES_CLASSES[idx % SERIES_CLASSES.length];
          const dash = SERIES_DASHES[idx % SERIES_DASHES.length];
          return (
            <span key={series.id} className="v5-legend-item">
              <svg width="24" height="10" viewBox="0 0 24 10" aria-hidden="true">
                <line x1="1" y1="5" x2="23" y2="5" className={`v5-rhythm-swatch ${cls}`} strokeDasharray={dash} />
              </svg>
              <span>
                {series.label}（{series.source === "user" ? "本书" : "参考拆书"}）
              </span>
            </span>
          );
        })}
      </div>

      <div className="v5-rhythm-svg-wrap">
        <svg
          className="v5-rhythm-svg"
          viewBox={`0 0 ${RHYTHM_W} ${RHYTHM_H}`}
          role="img"
          aria-label="双曲线节奏对照图"
        >
          {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
            const y = PAD_T + (1 - ratio) * innerH;
            const val = minVal + ratio * span;
            return (
              <g key={ratio}>
                <line x1={PAD_L} y1={y} x2={RHYTHM_W - PAD_R} y2={y} className="style-grid" />
                <text x={PAD_L - 8} y={y + 4} className="style-axis-text" textAnchor="end">
                  {Number.isFinite(val) ? val.toFixed(0) : "0"}
                </text>
              </g>
            );
          })}

          {[0, 25, 50, 75, 100].map((pct) => {
            const x = PAD_L + (pct / 100) * innerW;
            return (
              <text
                key={pct}
                x={x}
                y={RHYTHM_H - 10}
                className="style-axis-text"
                textAnchor={pct === 100 ? "end" : pct === 0 ? "start" : "middle"}
              >
                {pct}%
              </text>
            );
          })}

          {seriesList.map((series, idx) => {
            const cls = SERIES_CLASSES[idx % SERIES_CLASSES.length];
            const dash = SERIES_DASHES[idx % SERIES_DASHES.length];
            const coords = series.points
              .map((pt) => {
                if (!Number.isFinite(pt.progressPct) || !Number.isFinite(pt.value)) return null;
                const x = PAD_L + (Math.max(0, Math.min(100, pt.progressPct)) / 100) * innerW;
                const y = PAD_T + ((maxVal - pt.value) / span) * innerH;
                if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
                return { pt, x, y };
              })
              .filter((item): item is NonNullable<typeof item> => item !== null);
            const d = coords
              .map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
              .join(" ");

            return (
              <g key={series.id} className={`v5-rhythm-series ${cls}`}>
                {d ? <path d={d} className="v5-rhythm-line" strokeDasharray={dash} /> : null}
                {coords.map((c, ptIdx) => (
                  <circle
                    key={`${series.id}-${ptIdx}`}
                    cx={c.x}
                    cy={c.y}
                    r={4}
                    className="v5-rhythm-dot"
                    role="button"
                    tabIndex={0}
                    aria-label={`${series.label} ${c.pt.label}：${c.pt.value.toFixed(1)}`}
                    onClick={() =>
                      setActivePoint({
                        seriesLabel: series.label,
                        label: c.pt.label,
                        progressPct: c.pt.progressPct,
                        value: c.pt.value,
                        chapterId: c.pt.chapterId,
                      })
                    }
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setActivePoint({
                          seriesLabel: series.label,
                          label: c.pt.label,
                          progressPct: c.pt.progressPct,
                          value: c.pt.value,
                          chapterId: c.pt.chapterId,
                        });
                      }
                    }}
                  />
                ))}
              </g>
            );
          })}
        </svg>
      </div>

      {activePoint ? (
        <div className="v5-rhythm-active-bar">
          <span>
            <strong>{activePoint.seriesLabel}</strong> · {activePoint.label}（进度{" "}
            {Math.round(activePoint.progressPct)}%，数值 {activePoint.value.toFixed(1)}）
          </span>
          {activePoint.chapterId && onOpenChapter ? (
            <button
              type="button"
              className="btn btn-sm btn-outline v5-touch-btn"
              onClick={() => onOpenChapter(activePoint.chapterId!)}
            >
              打开该章
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function StyleComparePanel({
  bookId,
  lineId,
  parts = [],
  chapters = [],
  onOpenChapter,
}: StyleComparePanelProps): ReactNode {
  const { showToast } = useToast();
  const [works, setWorks] = useState<DeconstructWorkSummary[]>([]);
  const [history, setHistory] = useState<StyleComparisonReport[]>([]);
  const [loadingInit, setLoadingInit] = useState(true);
  const [initError, setInitError] = useState<string | null>(null);

  const [selectedWorkIds, setSelectedWorkIds] = useState<string[]>([]);
  const [scopeKind, setScopeKind] = useState<StyleCompareScope["kind"]>("recent");
  const [recentCount, setRecentCount] = useState<number>(5);
  const [selectedPartId, setSelectedPartId] = useState<string>("");
  const [selectedChapterIds, setSelectedChapterIds] = useState<string[]>([]);
  const [chapterPartFilter, setChapterPartFilter] = useState<string>("");
  const [chapterSearch, setChapterSearch] = useState<string>("");
  const [skipAi, setSkipAi] = useState<boolean>(false);

  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [activeReportId, setActiveReportId] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoadingInit(true);
    setInitError(null);
    try {
      const [worksRes, historyRes] = await Promise.all([
        listDeconstructWorks(),
        listStyleComparisons(bookId, lineId),
      ]);
      setWorks(worksRes.works);
      setHistory(historyRes.comparisons);
      if (historyRes.comparisons.length > 0) {
        setActiveReportId((prev) => prev ?? historyRes.comparisons[0].id);
      }
    } catch (caught) {
      setInitError(caught instanceof Error ? caught.message : "无法读取拆书列表或历史对比记录");
    } finally {
      setLoadingInit(false);
    }
  }, [bookId, lineId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (parts.length === 0) return;
    setSelectedPartId((prev) => (prev && parts.some((part) => part.id === prev) ? prev : parts[0].id));
  }, [parts]);

  const filteredChapters = useMemo(() => {
    const q = chapterSearch.trim().toLocaleLowerCase("zh-CN");
    return chapters.filter((ch) => {
      if (chapterPartFilter && ch.partId !== chapterPartFilter) return false;
      if (!q) return true;
      return `第${ch.number}章 ${ch.title}`.toLocaleLowerCase("zh-CN").includes(q);
    });
  }, [chapterPartFilter, chapterSearch, chapters]);

  const activeReport = useMemo(
    () => history.find((item) => item.id === activeReportId) ?? history[0] ?? null,
    [activeReportId, history],
  );

  function toggleWork(workId: string): void {
    setSelectedWorkIds((prev) => {
      if (prev.includes(workId)) return prev.filter((id) => id !== workId);
      if (prev.length >= 3) {
        showToast("单次最多选择 3 本拆书作为参考", "error");
        return prev;
      }
      return [...prev, workId];
    });
  }

  function toggleChapter(chapterId: string): void {
    setSelectedChapterIds((prev) => {
      if (prev.includes(chapterId)) return prev.filter((id) => id !== chapterId);
      if (prev.length >= 20) {
        showToast("单次手动对比最多勾选 20 章", "error");
        return prev;
      }
      return [...prev, chapterId];
    });
  }

  function buildScope(): StyleCompareScope | null {
    if (scopeKind === "recent") return { kind: "recent", count: recentCount };
    if (scopeKind === "part") {
      if (!selectedPartId) return null;
      return { kind: "part", partId: selectedPartId };
    }
    if (selectedChapterIds.length === 0) return null;
    return { kind: "chapters", chapterIds: selectedChapterIds };
  }

  async function handleRunCompare(): Promise<void> {
    if (running) return;
    if (selectedWorkIds.length === 0) {
      setRunError("请先勾选 1–3 本已拆解作品作为对照参考。");
      return;
    }
    const scope = buildScope();
    if (!scope) {
      setRunError(scopeKind === "part" ? "请选择一个分卷。" : "请至少勾选 1 章进行对比。");
      return;
    }

    setRunning(true);
    setRunError(null);
    try {
      const { comparison } = await runStyleCompare(bookId, {
        workIds: selectedWorkIds,
        scope,
        skipAi,
        lineId,
      });
      setHistory((prev) => [comparison, ...prev.filter((item) => item.id !== comparison.id)]);
      setActiveReportId(comparison.id);
      showToast("拆书对比诊断完成", "success");
    } catch (caught) {
      setRunError(caught instanceof Error ? caught.message : "对比诊断执行失败，请稍后再试");
    } finally {
      setRunning(false);
    }
  }

  return (
    <section className="style-panel" aria-label="拆书对比诊断">
      {loadingInit ? (
        <div className="style-empty" role="status">
          正在载入拆书库与历史诊断记录…
        </div>
      ) : initError ? (
        <div className="style-alert is-danger" role="alert">
          <span>{initError}</span>
          <button type="button" className="btn btn-sm btn-outline v5-touch-btn" onClick={() => void loadData()}>
            重试
          </button>
        </div>
      ) : (
        <>
          <div className="style-setup-card">
            <div className="style-section-head">
              <h3>1. 选择参考拆书（1–3 本）</h3>
              <span className="style-hint">仅对比程序统计指标与抽象节奏曲线，绝不向 AI 传入参考书原文</span>
            </div>

            {works.length === 0 ? (
              <div className="style-empty">
                拆书库暂无已导入作品。请先前往「拆书库」导入并拆解参考作品。
              </div>
            ) : (
              <div className="v5-work-picker-grid" role="group" aria-label="选择 1 到 3 本拆书">
                {works.map((work) => {
                  const checked = selectedWorkIds.includes(work.id);
                  return (
                    <button
                      key={work.id}
                      type="button"
                      aria-pressed={checked}
                      className={`v5-work-pick-card${checked ? " is-selected" : ""}`}
                      onClick={() => toggleWork(work.id)}
                    >
                      <div className="v5-work-pick-title">{work.title}</div>
                      <div className="v5-work-pick-meta">
                        <span>{work.chapterCount} 章</span>
                        <span>{workAnalysisBadge(work)}</span>
                        {work.genreName ? <span>{work.genreName}</span> : null}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="style-section-head">
              <h3>2. 选择本书对比范围</h3>
            </div>

            <div className="v5-scope-row">
              <div className="v5-scope-tabs" role="tablist" aria-label="对比范围类型">
                <button
                  type="button"
                  role="tab"
                  aria-selected={scopeKind === "recent"}
                  className={`btn btn-sm v5-touch-btn${scopeKind === "recent" ? " btn-primary" : " btn-outline"}`}
                  onClick={() => setScopeKind("recent")}
                >
                  最近章节
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scopeKind === "part"}
                  className={`btn btn-sm v5-touch-btn${scopeKind === "part" ? " btn-primary" : " btn-outline"}`}
                  onClick={() => setScopeKind("part")}
                  disabled={parts.length === 0}
                >
                  指定分卷
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={scopeKind === "chapters"}
                  className={`btn btn-sm v5-touch-btn${scopeKind === "chapters" ? " btn-primary" : " btn-outline"}`}
                  onClick={() => setScopeKind("chapters")}
                  disabled={chapters.length === 0}
                >
                  手选章节（≤20）
                </button>
              </div>

              {scopeKind === "recent" ? (
                <label className="v5-select-field">
                  <span className="v5-field-label">最近章数</span>
                  <select
                    className="v5-select"
                    value={String(recentCount)}
                    onChange={(event) => setRecentCount(Number(event.target.value))}
                  >
                    <option value="3">最近 3 章</option>
                    <option value="5">最近 5 章</option>
                    <option value="10">最近 10 章</option>
                    <option value="20">最近 20 章</option>
                  </select>
                </label>
              ) : scopeKind === "part" ? (
                <label className="v5-select-field">
                  <span className="v5-field-label">选择分卷</span>
                  <select
                    className="v5-select"
                    value={selectedPartId}
                    onChange={(event) => setSelectedPartId(event.target.value)}
                  >
                    {parts.map((part) => (
                      <option key={part.id} value={part.id}>
                        {part.title}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
            </div>

            {scopeKind === "chapters" ? (
              <div className="v5-chapter-picker-wrap">
                <div className="v5-chapter-filter-bar">
                  {parts.length > 0 ? (
                    <label className="v5-select-field">
                      <span className="v5-field-label">按卷过滤</span>
                      <select
                        className="v5-select"
                        value={chapterPartFilter}
                        onChange={(event) => setChapterPartFilter(event.target.value)}
                      >
                        <option value="">全部卷（{chapters.length} 章）</option>
                        {parts.map((part) => (
                          <option key={part.id} value={part.id}>
                            {part.title}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}
                  <input
                    type="search"
                    className="v5-chapter-search"
                    value={chapterSearch}
                    onChange={(event) => setChapterSearch(event.target.value)}
                    placeholder="搜索章号或标题…"
                    aria-label="搜索要对比的章节"
                  />
                  <span className="style-hint">
                    已选 {selectedChapterIds.length} / 20 章 · 匹配 {filteredChapters.length} 章
                  </span>
                </div>
                <div className="v5-chapter-checklist" role="group" aria-label="勾选要对比的章节">
                  {filteredChapters.length === 0 ? (
                    <p className="style-hint">没有匹配的章节。</p>
                  ) : (
                    filteredChapters.map((ch) => {
                      const checked = selectedChapterIds.includes(ch.id);
                      return (
                        <label key={ch.id} className={`v5-chapter-check-pill${checked ? " is-selected" : ""}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleChapter(ch.id)}
                          />
                          <span>
                            第{ch.number}章 {ch.title}
                          </span>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>
            ) : null}

            <div className="style-run-bar">
              <label className="v5-checkbox-pill">
                <input
                  type="checkbox"
                  checked={skipAi}
                  onChange={(event) => setSkipAi(event.target.checked)}
                />
                <span>仅量化对比（跳过 AI 诊断建议）</span>
              </label>

              <button
                type="button"
                className="btn btn-primary v5-touch-btn"
                disabled={running || selectedWorkIds.length === 0}
                onClick={() => void handleRunCompare()}
              >
                {running ? "正在对比诊断…" : "开始对比诊断"}
              </button>
            </div>

            {runError ? (
              <div className="style-alert is-danger" role="alert">
                {runError}
              </div>
            ) : null}
          </div>

          {history.length > 1 ? (
            <div className="v5-history-bar">
              <label className="v5-select-field">
                <span className="v5-field-label">历史对比报告</span>
                <select
                  className="v5-select"
                  value={activeReport?.id ?? ""}
                  onChange={(event) => setActiveReportId(event.target.value)}
                >
                  {history.map((item) => {
                    const titles = item.workIds
                      .map((id) => item.workTitles?.[id] ?? id)
                      .join(" / ");
                    return (
                      <option key={item.id} value={item.id}>
                        {item.createdAt.slice(0, 16).replace("T", " ")} · {titles}
                      </option>
                    );
                  })}
                </select>
              </label>
            </div>
          ) : null}

          {activeReport ? (
            <div className="style-report">
              {activeReport.statsOnlyWorks && activeReport.statsOnlyWorks.length > 0 ? (
                <div className="style-alert is-warning" role="status">
                  部分参考作品尚未完成完整 AI 拆书，已基于确定性文本统计指标完成对照。
                </div>
              ) : null}

              {activeReport.errorMessage ? (
                <div className="style-alert is-danger" role="alert">
                  {activeReport.errorMessage}
                </div>
              ) : null}

              <div className="style-result-card">
                <h3>量化差距表</h3>
                {activeReport.gaps.length === 0 ? (
                  <p className="style-hint">暂无量化指标记录。</p>
                ) : (
                  <div className="v5-table-scroll">
                    <table className="v5-gap-table">
                      <thead>
                        <tr>
                          <th>指标</th>
                          <th>本书</th>
                          <th>参考均值</th>
                          <th>差距</th>
                          <th>倾向</th>
                        </tr>
                      </thead>
                      <tbody>
                        {activeReport.gaps.map((row) => (
                          <tr key={row.metric}>
                            <td>{row.label}</td>
                            <td>{formatNum(row.userValue, row.unit)}</td>
                            <td>{formatNum(row.referenceAvg, row.unit)}</td>
                            <td>
                              {row.delta > 0 ? "+" : ""}
                              {formatNum(row.delta, row.unit)}
                            </td>
                            <td>
                              <span className={`v5-dir-tag is-${row.direction}`}>
                                {directionText(row.direction)}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="style-result-card">
                <h3>双曲线节奏对照</h3>
                <RhythmCompareSvg seriesList={activeReport.rhythmSeries} onOpenChapter={onOpenChapter} />
              </div>

              <div className="style-result-card">
                <h3>AI 改进建议</h3>
                {activeReport.summary ? (
                  <p className="style-summary">{activeReport.summary}</p>
                ) : null}
                {activeReport.suggestions.length === 0 ? (
                  <p className="style-hint">本次报告未生成 AI 建议（可能开启了仅量化对比或尚无明显差距）。</p>
                ) : (
                  <ul className="v5-suggestion-list">
                    {activeReport.suggestions.map((item) => (
                      <li key={item.id} className="v5-suggestion-card">
                        <div className="v5-suggestion-head">
                          <span className="v5-badge">{item.dimension}</span>
                          {item.anchor?.chapterId && onOpenChapter ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-outline v5-touch-btn"
                              onClick={() => onOpenChapter(item.anchor!.chapterId)}
                            >
                              定位原文章
                            </button>
                          ) : null}
                        </div>
                        <p className="v5-suggestion-reason">
                          <strong>差距原因：</strong>
                          {item.reason}
                        </p>
                        <p className="v5-suggestion-action">
                          <strong>调整建议：</strong>
                          {item.action}
                        </p>
                        {item.anchor?.quote ? (
                          <blockquote className="style-quote">
                            「{item.anchor.quote}」
                            {item.anchorMissing ? "（原文已变动，仅供参考）" : ""}
                          </blockquote>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
