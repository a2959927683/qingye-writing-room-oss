import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  BETA_DIMENSIONS,
  BETA_PERSONAS,
  betaDimensionLabels,
  type BetaFinding,
  type BetaFindingKind,
  type BetaPersona,
  type BetaReport,
  type BetaRunView,
  type TextAnchor,
} from "../../../shared/types";
import { CloseIcon, EyeIcon, RefreshIcon, SparkleIcon, StopIcon, WarningIcon } from "../../components/icons";
import { useDialogBehavior } from "../../lib/dialog";
import { useBookEvents } from "../../lib/events";
import {
  getBetaReaderReport,
  getBetaReaderRun,
  setBetaFindingIgnored,
  startBetaReader,
  startBetaReaderRun,
  stopBetaReaderRun,
} from "../insights-api";
import { isPositiveBetaKind, useBetaHighlights } from "./beta-highlights";
import "./beta-reader.css";

export interface BetaReaderChapterOption {
  id: string;
  title: string;
  chapterNumber?: number;
}

export interface BetaReaderDrawerProps {
  open: boolean;
  onClose: () => void;
  bookId: string;
  lineId: string;
  chapterId: string;
  chapterTitle?: string;
  genreId?: string;
  contentKey?: string | number;
  editorRoot?: HTMLElement | null;
  chapters?: readonly BetaReaderChapterOption[];
  beforeStart?: () => Promise<boolean>;
  onLocateAnchor?: (anchor: TextAnchor) => boolean | void;
  onSelectChapter?: (chapterId: string) => void;
}

const PERSONA_META: Record<BetaPersona, { label: string; desc: string }> = {
  casual: { label: "普通读者", desc: "关注易读性、代入感与追更欲" },
  genre_fan: { label: "类型老读者", desc: "关注开篇钩子、节奏爽点与套路新意" },
  critical: { label: "挑剔读者", desc: "关注人物动机、逻辑漏洞与信息密度" },
};

const FINDING_KIND_LABELS: Record<BetaFindingKind, string> = {
  pacing_slow: "节奏拖沓",
  pacing_rushed: "推进过急",
  confusing: "不易理解",
  highlight: "读感亮点",
  emotional_peak: "情绪高点",
  wants_more: "想继续追更",
  boring_risk: "掉人风险",
};

type FindingFilter = "all" | "issues" | "highlights";

const EMPTY_FINDINGS: readonly BetaFinding[] = [];
const POLL_INTERVAL_MS = 2500;
const FINDINGS_BATCH_SIZE = 50;

function errorMessage(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

function isReportActive(report: BetaReport | null): boolean {
  return report?.status === "queued" || report?.status === "running";
}

function isRunActive(run: BetaRunView | null): boolean {
  return run?.status === "queued" || run?.status === "running";
}

function isImeEnter(event: KeyboardEvent<HTMLInputElement>): boolean {
  return event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229;
}

export function BetaReaderDrawer({
  open,
  onClose,
  bookId,
  lineId,
  chapterId,
  chapterTitle,
  genreId,
  contentKey,
  editorRoot,
  chapters = [],
  beforeStart,
  onLocateAnchor,
  onSelectChapter,
}: BetaReaderDrawerProps): ReactNode {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);

  const [persona, setPersona] = useState<BetaPersona>("casual");
  const [report, setReport] = useState<BetaReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [busyFindingIds, setBusyFindingIds] = useState<Set<string>>(() => new Set());
  const [focusedFindingId, setFocusedFindingId] = useState<string | null>(null);
  const [filter, setFilter] = useState<FindingFilter>("all");
  const [hideIgnored, setHideIgnored] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showRawOutput, setShowRawOutput] = useState(false);
  const [visibleFindingsLimit, setVisibleFindingsLimit] = useState(FINDINGS_BATCH_SIZE);

  const [batchOpen, setBatchOpen] = useState(false);
  const [batchSearch, setBatchSearch] = useState("");
  const [selectedChapterIds, setSelectedChapterIds] = useState<Set<string>>(() => new Set());
  const [batchRun, setBatchRun] = useState<BetaRunView | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  useDialogBehavior({ open, onClose, containerRef: panelRef, initialFocus: () => panelRef.current });

  const findings = report?.findings ?? EMPTY_FINDINGS;
  const highlights = useBetaHighlights({
    findings,
    active: open && report?.status === "complete",
    editorRoot,
    contentKey,
  });

  const dimensionLabels = useMemo(() => betaDimensionLabels(genreId), [genreId]);

  const loadReport = useCallback(
    async (silent = false) => {
      if (!open || !bookId || !chapterId) return;
      const seq = ++requestSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await getBetaReaderReport(bookId, chapterId, { persona, lineId });
        if (seq !== requestSeqRef.current) return;
        setReport(res.report);
        setError("");
      } catch (caught) {
        if (seq !== requestSeqRef.current) return;
        setError(errorMessage(caught, "无法读取试读报告，请稍后重试"));
      } finally {
        if (seq === requestSeqRef.current && !silent) setLoading(false);
      }
    },
    [bookId, chapterId, lineId, open, persona],
  );

  useEffect(() => {
    if (!open) return;
    setFocusedFindingId(null);
    setNotice("");
    setShowRawOutput(false);
    void loadReport(false);
  }, [loadReport, open]);

  useBookEvents({
    bookId,
    lineId,
    enabled: open,
    onEvent: (event) => {
      if (event.kind === "beta_reader") {
        const evChapterId = typeof event.data?.chapterId === "string" ? event.data.chapterId : null;
        if (!evChapterId || evChapterId === chapterId) void loadReport(true);
        if (batchRun && isRunActive(batchRun)) {
          void getBetaReaderRun(bookId, batchRun.id, lineId).then((res) => setBatchRun(res.run)).catch(() => {});
        }
      } else if (event.kind === "manuscript" && event.data?.chapterId === chapterId) {
        void loadReport(true);
      }
    },
    onResync: () => {
      void loadReport(true);
    },
  });

  const reportRunning = isReportActive(report);
  useEffect(() => {
    if (!open || !reportRunning) return;
    const timer = window.setInterval(() => void loadReport(true), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [loadReport, open, reportRunning]);

  useEffect(() => {
    setBatchRun(null);
    setBatchOpen(false);
    setBatchSearch("");
    setSelectedChapterIds(new Set());
    setBatchBusy(false);
  }, [bookId]);

  useEffect(() => {
    setVisibleFindingsLimit(FINDINGS_BATCH_SIZE);
  }, [bookId, chapterId, filter, hideIgnored, open, persona]);

  const runRunning = isRunActive(batchRun);
  const batchRunId = batchRun?.id ?? null;
  useEffect(() => {
    if (!open || !batchRunId || !runRunning) return;
    const timer = window.setInterval(() => {
      void getBetaReaderRun(bookId, batchRunId, lineId)
        .then((res) => {
          setBatchRun(res.run);
          if (res.run.completedChapterIds.includes(chapterId)) void loadReport(true);
        })
        .catch(() => {});
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [batchRunId, bookId, chapterId, lineId, loadReport, open, runRunning]);

  const completedChapterIdSet = useMemo(
    () => new Set(batchRun?.completedChapterIds ?? []),
    [batchRun?.completedChapterIds],
  );
  const failedChapterIdSet = useMemo(
    () => new Set(batchRun?.failedChapterIds ?? []),
    [batchRun?.failedChapterIds],
  );

  const filteredBatchChapters = useMemo(() => {
    const keyword = batchSearch.trim().toLowerCase();
    if (!keyword) return chapters;
    return chapters.filter((ch) => {
      const numText = ch.chapterNumber !== undefined ? `第${ch.chapterNumber}章` : "";
      return ch.title.toLowerCase().includes(keyword) || numText.toLowerCase().includes(keyword);
    });
  }, [batchSearch, chapters]);

  const { visibleFindings, issueCount, highlightCount, ignoredCount } = useMemo(() => {
    let issues = 0;
    let positive = 0;
    let ignored = 0;
    const list: BetaFinding[] = [];
    for (const item of findings) {
      if (item.ignored) ignored += 1;
      const isPos = isPositiveBetaKind(item.kind);
      if (isPos) positive += 1;
      else issues += 1;
      if (hideIgnored && item.ignored) continue;
      if (filter === "issues" && isPos) continue;
      if (filter === "highlights" && !isPos) continue;
      list.push(item);
    }
    return { visibleFindings: list, issueCount: issues, highlightCount: positive, ignoredCount: ignored };
  }, [filter, findings, hideIgnored]);

  const averageScore = useMemo(() => {
    if (!report?.scores) return null;
    const total = BETA_DIMENSIONS.reduce((sum, key) => sum + (report.scores?.[key] ?? 0), 0);
    return (total / BETA_DIMENSIONS.length).toFixed(1);
  }, [report]);

  const handleStartSingle = async (force: boolean) => {
    if (starting || reportRunning) return;
    setError("");
    setNotice("");
    setStarting(true);
    try {
      if (beforeStart && !(await beforeStart())) {
        setError("正文尚未保存完成，请先保存后再试读。");
        return;
      }
      const res = await startBetaReader(bookId, chapterId, { persona, force, lineId });
      setReport(res.report);
      setNotice(
        res.report.status === "complete"
          ? force ? "已重新生成本章试读反馈。" : "已载入本章最新试读反馈。"
          : "试读者正在阅读本章，可继续写作，完成后自动刷新。",
      );
    } catch (caught) {
      setError(errorMessage(caught, "触发试读失败，请检查中转站配置后重试。"));
    } finally {
      setStarting(false);
    }
  };

  const handleToggleIgnored = async (finding: BetaFinding) => {
    if (!report) return;
    setBusyFindingIds((prev) => new Set(prev).add(finding.id));
    setError("");
    try {
      const res = await setBetaFindingIgnored(bookId, chapterId, report.id, finding.id, !finding.ignored, lineId);
      setReport((prev) =>
        prev ? { ...prev, findings: prev.findings.map((item) => (item.id === finding.id ? res.finding : item)) } : prev,
      );
    } catch (caught) {
      setError(errorMessage(caught, "更新忽略状态失败，请重试。"));
    } finally {
      setBusyFindingIds((prev) => {
        if (!prev.has(finding.id)) return prev;
        const next = new Set(prev);
        next.delete(finding.id);
        return next;
      });
    }
  };

  const handleLocateFinding = (finding: BetaFinding) => {
    if (!finding.anchor) return;
    setFocusedFindingId(finding.id);
    setNotice("");
    const located = onLocateAnchor?.(finding.anchor) === true || highlights.locate(finding.anchor);
    if (!located) setNotice("未能定位到原文片段，正文可能已修改。");
  };

  const selectFirstN = (count: number) => {
    setSelectedChapterIds(new Set(chapters.slice(0, count).map((ch) => ch.id)));
  };

  const toggleChapterSelection = (id: string) => {
    setSelectedChapterIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleStartBatch = async () => {
    const chapterIds = [...selectedChapterIds];
    if (chapterIds.length === 0) {
      setError("请至少选择一章再启动批量试读。");
      return;
    }
    setBatchBusy(true);
    setError("");
    setNotice("");
    try {
      const res = await startBetaReaderRun(bookId, { chapterIds, persona, lineId });
      setBatchRun(res.run);
      setNotice(`已启动批量试读（共 ${chapterIds.length} 章，顺序执行，可随时停止）。`);
    } catch (caught) {
      setError(errorMessage(caught, "启动批量试读失败，请重试。"));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleStopBatch = async () => {
    if (!batchRun) return;
    setBatchBusy(true);
    setError("");
    try {
      const res = await stopBetaReaderRun(bookId, batchRun.id, lineId);
      setBatchRun(res.run);
      setNotice("已请求停止批量试读，已完成的章节报告会保留。");
    } catch (caught) {
      setError(errorMessage(caught, "停止批量试读失败，请重试。"));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!isImeEnter(event)) return;
    if (filteredBatchChapters.length === 1 && filteredBatchChapters[0]) {
      toggleChapterSelection(filteredBatchChapters[0].id);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="beta-drawer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside className="beta-drawer" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={panelRef} tabIndex={-1}>
        <header className="beta-drawer__head">
          <div className="beta-drawer__title-wrap">
            <h2 className="beta-drawer__title" id={titleId}>
              <SparkleIcon size="md" />
              <span>AI 试读者</span>
            </h2>
            {chapterTitle ? <p className="beta-drawer__subtitle" title={chapterTitle}>{chapterTitle}</p> : null}
          </div>
          <button type="button" className="btn btn-icon btn-sm btn-quiet beta-drawer__close" onClick={onClose} aria-label="关闭试读抽屉">
            <CloseIcon size="lg" />
          </button>
        </header>

        <div className="beta-drawer__body">
          <section className="beta-section" aria-label="读者人设">
            <div className="beta-persona-group" role="tablist" aria-label="选择读者人设">
              {BETA_PERSONAS.map((key) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={persona === key}
                  className={`beta-persona-btn${persona === key ? " is-active" : ""}`}
                  onClick={() => setPersona(key)}
                >
                  {PERSONA_META[key].label}
                </button>
              ))}
            </div>
            <p className="beta-persona-desc">{PERSONA_META[persona].desc}（只出读者意见，绝不自动改稿）</p>
          </section>

          <section className="beta-actions">
            <button
              type="button"
              className="btn btn-primary beta-action-btn"
              disabled={starting || reportRunning}
              aria-busy={starting || reportRunning}
              onClick={() => void handleStartSingle(Boolean(report))}
            >
              <RefreshIcon size="sm" />
              <span>{reportRunning ? "试读进行中…" : report ? "重新试读本章" : "开始试读本章"}</span>
            </button>
            {chapters.length > 0 ? (
              <button
                type="button"
                className={`btn btn-ghost beta-action-btn${batchOpen ? " is-active" : ""}`}
                onClick={() => setBatchOpen((prev) => !prev)}
                aria-expanded={batchOpen}
              >
                <span>批量试读</span>
              </button>
            ) : null}
          </section>

          {batchOpen && chapters.length > 0 ? (
            <section className="beta-batch-box" aria-label="批量试读">
              <div className="beta-batch-box__head">
                <strong className="beta-batch-box__title">批量试读（并发 1，可随时停止）</strong>
                <div className="beta-batch-presets">
                  <button type="button" className="btn btn-sm btn-ghost beta-mini-btn" onClick={() => selectFirstN(5)}>前 5 章</button>
                  <button type="button" className="btn btn-sm btn-ghost beta-mini-btn" onClick={() => selectFirstN(10)}>前 10 章</button>
                  <button type="button" className="btn btn-sm btn-ghost beta-mini-btn" onClick={() => setSelectedChapterIds(new Set())}>清空</button>
                </div>
              </div>
              <input
                type="search"
                className="beta-batch-search"
                value={batchSearch}
                onChange={(e) => setBatchSearch(e.target.value)}
                onKeyDown={handleBatchSearchKeyDown}
                placeholder="筛选章节标题或章号…"
                aria-label="筛选批量试读章节"
              />
              <ul className="beta-batch-list">
                {filteredBatchChapters.map((ch) => {
                  const isDone = completedChapterIdSet.has(ch.id);
                  const isFailed = failedChapterIdSet.has(ch.id);
                  return (
                    <li key={ch.id} className="beta-batch-item">
                      <label className="beta-batch-label">
                        <input
                          type="checkbox"
                          checked={selectedChapterIds.has(ch.id)}
                          onChange={() => toggleChapterSelection(ch.id)}
                          disabled={runRunning}
                        />
                        <span className="beta-batch-item__text">
                          {ch.chapterNumber !== undefined ? `第${ch.chapterNumber}章 ` : ""}
                          {ch.title}
                        </span>
                      </label>
                      {isDone ? (
                        <button type="button" className="beta-batch-status is-ok" onClick={() => onSelectChapter?.(ch.id)}>已完成</button>
                      ) : isFailed ? (
                        <span className="beta-batch-status is-danger">失败</span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {batchRun ? (
                <div className="beta-batch-progress" role="status">
                  <span>
                    进度：{batchRun.completedChapterIds.length} / {batchRun.chapterIds.length}
                    {batchRun.failedChapterIds.length > 0 ? `（失败 ${batchRun.failedChapterIds.length}）` : ""}
                    · 状态：{batchRun.status}
                  </span>
                </div>
              ) : null}
              <div className="beta-batch-foot">
                {runRunning ? (
                  <button type="button" className="btn btn-ghost beta-action-btn is-danger" disabled={batchBusy} onClick={() => void handleStopBatch()}>
                    <StopIcon size="sm" />
                    <span>停止批量试读</span>
                  </button>
                ) : (
                  <button type="button" className="btn btn-primary beta-action-btn" disabled={batchBusy || selectedChapterIds.size === 0} onClick={() => void handleStartBatch()}>
                    <span>开始批量试读（{selectedChapterIds.size} 章）</span>
                  </button>
                )}
              </div>
            </section>
          ) : null}

          {error ? (
            <p className="beta-banner is-danger" role="alert">
              <WarningIcon size="sm" />
              <span>{error}</span>
            </p>
          ) : null}

          {notice ? <p className="beta-banner is-info" role="status"><span>{notice}</span></p> : null}

          {report?.stale ? (
            <div className="beta-banner is-warning" role="status">
              <WarningIcon size="sm" />
              <div className="beta-banner__body">
                <span>本章正文在试读后已有修改，当前反馈已过期，部分引文可能无法定位。</span>
                <button type="button" className="btn btn-sm btn-ghost beta-inline-btn" disabled={starting || reportRunning} onClick={() => void handleStartSingle(true)}>
                  重新试读
                </button>
              </div>
            </div>
          ) : null}

          {loading ? (
            <p className="beta-empty">正在读取试读记录…</p>
          ) : !report ? (
            <div className="beta-empty-card">
              <p className="beta-empty-card__title">本章尚无「{PERSONA_META[persona].label}」试读报告</p>
              <p className="beta-empty-card__desc">试读者仅依据前文提要与本章正文给出真实读者反馈，不剧透后续章纲，也不会改动正文。</p>
            </div>
          ) : report.status === "queued" || report.status === "running" ? (
            <div className="beta-empty-card" role="status">
              <p className="beta-empty-card__title">试读者正在细读本章…</p>
              <p className="beta-empty-card__desc">后台运行不会阻塞写作，完成后将自动展示 6 维读者分与逐段点评。</p>
            </div>
          ) : report.status === "failed" || report.status === "interrupted" || report.status === "stopped" ? (
            <div className="beta-error-card" role="alert">
              <p className="beta-error-card__title">本次试读未能完成（{report.status}）</p>
              {report.error?.message ? <p className="beta-error-card__msg">{report.error.message}</p> : null}
              {report.rawOutputPreview ? (
                <div className="beta-raw-wrap">
                  <button type="button" className="btn btn-sm btn-ghost beta-mini-btn" onClick={() => setShowRawOutput((prev) => !prev)}>
                    {showRawOutput ? "收起原始输出预览" : "查看原始输出预览"}
                  </button>
                  {showRawOutput ? <pre className="beta-raw-pre">{report.rawOutputPreview}</pre> : null}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              {report.scores ? (
                <section className="beta-scores-card" aria-label="6 维读者评分">
                  <div className="beta-scores-card__head">
                    <h3 className="beta-card-title">6 维读者分</h3>
                    {averageScore !== null ? <span className="beta-avg-badge">均分 {averageScore} / 10</span> : null}
                  </div>
                  <div className="beta-scores-grid">
                    {BETA_DIMENSIONS.map((dim) => {
                      const clamped = Math.max(0, Math.min(10, report.scores?.[dim] ?? 0));
                      return (
                        <div key={dim} className="beta-score-row">
                          <div className="beta-score-row__meta">
                            <span className="beta-score-row__label">{dimensionLabels[dim]}</span>
                            <strong className="beta-score-row__val">{clamped.toFixed(1)}</strong>
                          </div>
                          <div className="beta-score-bar" role="progressbar" aria-label={dimensionLabels[dim]} aria-valuemin={0} aria-valuemax={10} aria-valuenow={clamped}>
                            <div className="beta-score-bar__fill" style={{ transform: `scaleX(${clamped / 10})` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              {report.verdict || report.summary ? (
                <section className="beta-summary-card" aria-label="读者总评">
                  <h3 className="beta-card-title">读者总评</h3>
                  {report.verdict ? <p className="beta-verdict">{report.verdict}</p> : null}
                  {report.summary ? <p className="beta-summary">{report.summary}</p> : null}
                </section>
              ) : null}

              <section className="beta-findings-section" aria-label="逐条试读发现">
                <div className="beta-findings-head">
                  <h3 className="beta-card-title">逐条发现（{findings.length}）</h3>
                  <div className="beta-filter-bar" role="group" aria-label="筛选发现类型">
                    <button type="button" className={`beta-filter-chip${filter === "all" ? " is-active" : ""}`} onClick={() => setFilter("all")}>全部 {findings.length}</button>
                    <button type="button" className={`beta-filter-chip${filter === "issues" ? " is-active" : ""}`} onClick={() => setFilter("issues")}>待改善 {issueCount}</button>
                    <button type="button" className={`beta-filter-chip${filter === "highlights" ? " is-active" : ""}`} onClick={() => setFilter("highlights")}>亮点 {highlightCount}</button>
                  </div>
                  {ignoredCount > 0 ? (
                    <label className="beta-hide-ignored">
                      <input type="checkbox" checked={hideIgnored} onChange={(e) => setHideIgnored(e.target.checked)} />
                      <span>隐藏已忽略（{ignoredCount}）</span>
                    </label>
                  ) : null}
                </div>

                {visibleFindings.length === 0 ? (
                  <p className="beta-empty">当前筛选条件下暂无发现条目。</p>
                ) : (
                  <>
                  <ul className="beta-finding-list">
                    {visibleFindings.slice(0, visibleFindingsLimit).map((finding) => {
                      const positive = isPositiveBetaKind(finding.kind);
                      const canLocate = Boolean(finding.anchor) && !finding.anchorMissing;
                      return (
                        <li
                          key={finding.id}
                          className={`beta-finding-item${positive ? " is-positive" : " is-issue"}${finding.ignored ? " is-ignored" : ""}${focusedFindingId === finding.id ? " is-focused" : ""}`}
                        >
                          <div className="beta-finding-item__head">
                            <span className={`beta-kind-badge${positive ? " is-positive" : " is-issue"}`}>{FINDING_KIND_LABELS[finding.kind]}</span>
                            <span className="beta-severity">强度 {finding.severity}/5</span>
                            {!finding.anchor ? (
                              <span className="beta-anchor-tag">整章意见</span>
                            ) : finding.anchorMissing ? (
                              <span className="beta-anchor-tag is-missing">原文已改动</span>
                            ) : null}
                            {finding.ignored ? <span className="beta-anchor-tag">已忽略</span> : null}
                          </div>
                          {finding.anchor?.quote ? <blockquote className="beta-finding-quote">{finding.anchor.quote}</blockquote> : null}
                          <p className="beta-finding-comment">{finding.readerComment}</p>
                          {finding.suggestion ? (
                            <p className="beta-finding-suggestion"><strong>参考方向：</strong>{finding.suggestion}</p>
                          ) : null}
                          <div className="beta-finding-actions">
                            {finding.anchor ? (
                              <button type="button" className="btn btn-sm btn-ghost beta-item-btn" disabled={!canLocate} onClick={() => handleLocateFinding(finding)}>
                                <EyeIcon size="sm" />
                                <span>{canLocate ? "定位原文" : "无法定位"}</span>
                              </button>
                            ) : null}
                            <button type="button" className="btn btn-sm btn-ghost beta-item-btn" disabled={busyFindingIds.has(finding.id)} onClick={() => void handleToggleIgnored(finding)}>
                              <span>{finding.ignored ? "恢复显示" : "忽略"}</span>
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  {visibleFindings.length > visibleFindingsLimit ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost beta-action-btn"
                      onClick={() => setVisibleFindingsLimit((prev) => prev + FINDINGS_BATCH_SIZE)}
                    >
                      <span>加载更多发现（已显示 {visibleFindingsLimit} / {visibleFindings.length}）</span>
                    </button>
                  ) : null}
                  </>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>,
    document.body,
  );
}
