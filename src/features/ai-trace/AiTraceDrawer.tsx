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
  AI_TRACE_THRESHOLDS,
  type AiTraceBatchItem,
  type AiTraceFamily,
  type AiTraceHint,
  type AiTraceLevel,
  type AiTraceReport,
  type AiTraceSpan,
  type TextAnchor,
} from "../../../shared/types";
import { CheckIcon, CloseIcon, EyeIcon, RefreshIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import { useDialogBehavior } from "../../lib/dialog";
import { useBookEvents } from "../../lib/events";
import type { ChecklistView } from "../proposals/ProposalChecklistPanel";
import {
  addAiTraceIgnore,
  batchScanAiTrace,
  getAiTraceReport,
  proposeAiTraceRewrites,
  removeAiTraceIgnore,
  requestAiTraceHints,
  runAiTrace,
} from "../insights-api";
import { useAiTraceHighlights } from "./ai-trace-highlights";
import "./ai-trace.css";

export interface AiTraceDrawerProps {
  open: boolean;
  onClose: () => void;
  bookId: string;
  lineId: string;
  chapterId: string;
  chapterTitle?: string;
  contentKey?: string | number;
  editorRoot?: HTMLElement | null;
  beforeScan?: () => Promise<boolean>;
  onLocateAnchor?: (anchor: TextAnchor) => boolean | void;
  onChecklistCreated?: (checklist: ChecklistView) => void;
  onSelectChapter?: (chapterId: string) => void;
}

const FAMILY_LABELS: Record<AiTraceFamily, string> = {
  cliche: "高频 AI 腔",
  template: "机械过渡句式",
  uniformity: "段落节奏均匀",
  tell_emotion: "空泛情绪总结",
  edge_repeat: "首尾雷同",
  ngram_repeat: "重复句段",
  originality: "拆书原创度雷同",
};

const LEVEL_META: Record<AiTraceLevel, { label: string; tone: "ok" | "warning" | "danger" }> = {
  low: { label: "低风险", tone: "ok" },
  medium: { label: "中风险", tone: "warning" },
  high: { label: "高风险", tone: "danger" },
};

type DrawerTab = "chapter" | "batch";

const EMPTY_SPANS: readonly AiTraceSpan[] = [];
const POLL_INTERVAL_MS = 2500;
const TRACE_BATCH_SIZE = 50;

function errorMessage(caught: unknown, fallback: string): string {
  return caught instanceof Error && caught.message ? caught.message : fallback;
}

function isImeEnter(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): boolean {
  return event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229;
}

export function AiTraceDrawer({
  open,
  onClose,
  bookId,
  lineId,
  chapterId,
  chapterTitle,
  contentKey,
  editorRoot,
  beforeScan,
  onLocateAnchor,
  onChecklistCreated,
  onSelectChapter,
}: AiTraceDrawerProps): ReactNode {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);

  const [tab, setTab] = useState<DrawerTab>("chapter");
  const [report, setReport] = useState<AiTraceReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [includeOriginality, setIncludeOriginality] = useState(false);
  const includeOriginalityRef = useRef(includeOriginality);
  includeOriginalityRef.current = includeOriginality;
  const [familyFilter, setFamilyFilter] = useState<AiTraceFamily | "all">("all");
  const [hideIgnored, setHideIgnored] = useState(false);
  const [focusedSpanId, setFocusedSpanId] = useState<string | null>(null);
  const [busySpanIds, setBusySpanIds] = useState<Set<string>>(() => new Set());
  const [hintsRequesting, setHintsRequesting] = useState(false);

  const [selectedSpanIds, setSelectedSpanIds] = useState<Set<string>>(() => new Set());
  const [replacements, setReplacements] = useState<Record<string, string>>({});
  const [proposing, setProposing] = useState(false);
  const [createdChecklist, setCreatedChecklist] = useState<ChecklistView | null>(null);

  const [batchItems, setBatchItems] = useState<AiTraceBatchItem[] | null>(null);
  const [batchScanning, setBatchScanning] = useState(false);
  const [batchSearch, setBatchSearch] = useState("");
  const [visibleSpansLimit, setVisibleSpansLimit] = useState(TRACE_BATCH_SIZE);
  const [visibleBatchLimit, setVisibleBatchLimit] = useState(TRACE_BATCH_SIZE);

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useDialogBehavior({ open, onClose, containerRef: panelRef, initialFocus: () => panelRef.current });

  const spans = report?.spans ?? EMPTY_SPANS;
  const reportHints = report?.hints ?? null;

  const highlights = useAiTraceHighlights({
    spans,
    active: open && tab === "chapter",
    editorRoot,
    contentKey,
  });

  const hintsMap = useMemo(() => {
    const map = new Map<string, AiTraceHint>();
    if (reportHints) {
      for (const item of reportHints) map.set(item.spanId, item);
    }
    return map;
  }, [reportHints]);

  useEffect(() => {
    if (!reportHints || reportHints.length === 0) return;
    setReplacements((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of reportHints) {
        if (item.rewriteSample && next[item.spanId] === undefined) {
          next[item.spanId] = item.rewriteSample;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [reportHints]);

  const loadOrRunLocal = useCallback(
    async (silent = false) => {
      if (!open || !bookId || !chapterId) return;
      const seq = ++requestSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await getAiTraceReport(bookId, chapterId, lineId);
        if (seq !== requestSeqRef.current) return;
        if (res.report) {
          setReport(res.report);
          setError("");
        } else {
          const runRes = await runAiTrace(bookId, chapterId, {
            includeOriginality: includeOriginalityRef.current,
            lineId,
          });
          if (seq !== requestSeqRef.current) return;
          setReport(runRes.report);
          setError("");
        }
      } catch (caught) {
        if (seq !== requestSeqRef.current) return;
        setError(errorMessage(caught, "读取 AI 痕迹自查结果失败，请重试。"));
      } finally {
        if (seq === requestSeqRef.current && !silent) setLoading(false);
      }
    },
    [bookId, chapterId, lineId, open],
  );

  useEffect(() => {
    if (!open) return;
    setFocusedSpanId(null);
    setSelectedSpanIds(new Set());
    setReplacements({});
    setCreatedChecklist(null);
    setFamilyFilter("all");
    setVisibleSpansLimit(TRACE_BATCH_SIZE);
    setNotice("");
    void loadOrRunLocal(false);
  }, [loadOrRunLocal, open]);

  useEffect(() => {
    setVisibleSpansLimit(TRACE_BATCH_SIZE);
  }, [bookId, chapterId, familyFilter, hideIgnored, open]);

  useEffect(() => {
    setVisibleBatchLimit(TRACE_BATCH_SIZE);
  }, [batchItems, batchSearch, bookId]);

  useBookEvents({
    bookId,
    lineId,
    enabled: open,
    onEvent: (event) => {
      if (
        (event.kind === "diagnostics" || event.kind === "manuscript") &&
        (!event.data?.chapterId || event.data.chapterId === chapterId)
      ) {
        void getAiTraceReport(bookId, chapterId, lineId)
          .then((res) => { if (res.report) setReport(res.report); })
          .catch(() => {});
      }
    },
    onResync: () => {
      void getAiTraceReport(bookId, chapterId, lineId)
        .then((res) => { if (res.report) setReport(res.report); })
        .catch(() => {});
    },
  });

  const hintsRunning = report?.hintsStatus === "running";
  useEffect(() => {
    if (!open || !hintsRunning) return;
    const timer = window.setInterval(() => {
      void getAiTraceReport(bookId, chapterId, lineId)
        .then((res) => { if (res.report) setReport(res.report); })
        .catch(() => {});
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [bookId, chapterId, hintsRunning, lineId, open]);

  const { visibleSpans, activeCount, ignoredCount } = useMemo(() => {
    let active = 0;
    let ignored = 0;
    const list: AiTraceSpan[] = [];
    for (const span of spans) {
      if (span.ignored) ignored += 1;
      else active += 1;
      if (hideIgnored && span.ignored) continue;
      if (familyFilter !== "all" && span.family !== familyFilter) continue;
      list.push(span);
    }
    return { visibleSpans: list, activeCount: active, ignoredCount: ignored };
  }, [familyFilter, hideIgnored, spans]);

  const filteredBatchItems = useMemo(() => {
    if (!batchItems) return [];
    const keyword = batchSearch.trim().toLowerCase();
    if (!keyword) return batchItems;
    return batchItems.filter((item) => {
      const numText = `第${item.chapterNumber}章`;
      return item.chapterTitle.toLowerCase().includes(keyword) || numText.toLowerCase().includes(keyword);
    });
  }, [batchItems, batchSearch]);

  const handleRunLocalScan = async (force: boolean) => {
    if (scanning) return;
    setScanning(true);
    setError("");
    setNotice("");
    setCreatedChecklist(null);
    try {
      if (beforeScan && !(await beforeScan())) {
        setError("正文尚未保存完成，请先保存后再自查。");
        return;
      }
      const res = await runAiTrace(bookId, chapterId, { force, includeOriginality, lineId });
      setReport(res.report);
      setSelectedSpanIds(new Set());
      setNotice("已完成本地规则自查（零 AI 费用）。");
    } catch (caught) {
      setError(errorMessage(caught, "本地自查失败，请重试。"));
    } finally {
      setScanning(false);
    }
  };

  const handleToggleIgnore = async (span: AiTraceSpan) => {
    setBusySpanIds((prev) => new Set(prev).add(span.id));
    setError("");
    setNotice("");
    try {
      if (span.ignored) await removeAiTraceIgnore(bookId, span.fingerprint);
      else await addAiTraceIgnore(bookId, span.fingerprint);
      const res = await runAiTrace(bookId, chapterId, { force: true, includeOriginality, lineId });
      setReport(res.report);
      setSelectedSpanIds((prev) => {
        if (!prev.has(span.id)) return prev;
        const next = new Set(prev);
        next.delete(span.id);
        return next;
      });
    } catch (caught) {
      setError(errorMessage(caught, "更新忽略状态失败，请重试。"));
    } finally {
      setBusySpanIds((prev) => {
        if (!prev.has(span.id)) return prev;
        const next = new Set(prev);
        next.delete(span.id);
        return next;
      });
    }
  };

  const handleLocateSpan = (span: AiTraceSpan) => {
    if (!span.anchor) return;
    setFocusedSpanId(span.id);
    setNotice("");
    const located = onLocateAnchor?.(span.anchor) === true || highlights.locate(span.anchor);
    if (!located) setNotice("未能定位到原文片段，正文可能已修改。");
  };

  const handleRequestHints = async () => {
    if (!report || hintsRequesting || hintsRunning) return;
    const activeSpanIds = report.spans.filter((s) => !s.ignored).map((s) => s.id);
    if (activeSpanIds.length === 0) {
      setNotice("当前没有需要生成改写提示的有效命中项。");
      return;
    }
    setHintsRequesting(true);
    setError("");
    setNotice("");
    try {
      const res = await requestAiTraceHints(bookId, chapterId, report.id, {
        spanIds: selectedSpanIds.size > 0 ? [...selectedSpanIds] : activeSpanIds,
        lineId,
      });
      setReport(res.report);
      setNotice(
        res.report.hintsStatus === "complete"
          ? "已生成 AI 改写提示，可勾选并微调后加入改动清单。"
          : "正在生成 AI 改写提示，完成后自动显示。",
      );
    } catch (caught) {
      setError(errorMessage(caught, "生成 AI 改写提示失败，请检查中转站配置后重试。"));
    } finally {
      setHintsRequesting(false);
    }
  };

  const toggleSelectSpan = (span: AiTraceSpan) => {
    if (span.ignored) return;
    setSelectedSpanIds((prev) => {
      const next = new Set(prev);
      if (next.has(span.id)) {
        next.delete(span.id);
      } else {
        next.add(span.id);
        const hint = hintsMap.get(span.id);
        setReplacements((curr) =>
          curr[span.id] !== undefined ? curr : { ...curr, [span.id]: hint?.rewriteSample ?? (span.anchor?.quote ?? "") },
        );
      }
      return next;
    });
  };

  const handleProposeRewrites = async () => {
    if (!report || proposing || selectedSpanIds.size === 0) return;
    const items = [...selectedSpanIds]
      .map((spanId) => {
        const span = report.spans.find((s) => s.id === spanId);
        const hint = hintsMap.get(spanId);
        const replacement = (replacements[spanId] ?? hint?.rewriteSample ?? "").trim();
        return span ? { spanId, replacement } : null;
      })
      .filter((item): item is { spanId: string; replacement: string } => Boolean(item));

    if (items.some((item) => !item.replacement)) {
      setError("请为所有勾选条目填写替换后的文本，或先生成 AI 改写提示。");
      return;
    }

    setProposing(true);
    setError("");
    setNotice("");
    try {
      const res = await proposeAiTraceRewrites(bookId, chapterId, report.id, { items }, lineId);
      setCreatedChecklist(res.checklist);
      setNotice(`已将 ${items.length} 处改写加入改动清单，采纳前不会改动正文。`);
      onChecklistCreated?.(res.checklist);
    } catch (caught) {
      setError(errorMessage(caught, "加入改动清单失败，请重试。"));
    } finally {
      setProposing(false);
    }
  };

  const handleBatchScan = async () => {
    if (batchScanning) return;
    setBatchScanning(true);
    setError("");
    setNotice("");
    try {
      const res = await batchScanAiTrace(bookId, { includeOriginality, lineId });
      const sorted = [...res.items].sort((a, b) => b.score - a.score);
      setBatchItems(sorted);
      setNotice(`已完成全书 ${sorted.length} 章本地自查（零 AI 费用）。`);
    } catch (caught) {
      setError(errorMessage(caught, "全书批量扫描失败，请重试。"));
    } finally {
      setBatchScanning(false);
    }
  };

  const handleBatchSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!isImeEnter(event)) return;
    if (filteredBatchItems.length === 1 && filteredBatchItems[0]) {
      onSelectChapter?.(filteredBatchItems[0].chapterId);
    }
  };

  if (!open) return null;

  return createPortal(
    <div
      className="trace-drawer-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <aside className="trace-drawer" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={panelRef} tabIndex={-1}>
        <header className="trace-drawer__head">
          <div className="trace-drawer__title-wrap">
            <h2 className="trace-drawer__title" id={titleId}>
              <WarningIcon size="md" />
              <span>AI 痕迹自查</span>
            </h2>
            {chapterTitle ? <p className="trace-drawer__subtitle" title={chapterTitle}>{chapterTitle}</p> : null}
          </div>
          <button type="button" className="btn btn-icon btn-sm btn-quiet trace-drawer__close" onClick={onClose} aria-label="关闭 AI 痕迹自查抽屉">
            <CloseIcon size="lg" />
          </button>
        </header>

        <div className="trace-drawer__body">
          <div className="trace-disclaimer" role="note">
            <WarningIcon size="sm" />
            <span>统计特征参考，非平台官方判定。本地规则检测完全零费用；被标记“忽略此处”的条目不计入风险分。</span>
          </div>

          <div className="trace-tabs" role="tablist" aria-label="自查范围">
            <button type="button" role="tab" aria-selected={tab === "chapter"} className={`trace-tab-btn${tab === "chapter" ? " is-active" : ""}`} onClick={() => setTab("chapter")}>本章自查</button>
            <button type="button" role="tab" aria-selected={tab === "batch"} className={`trace-tab-btn${tab === "batch" ? " is-active" : ""}`} onClick={() => setTab("batch")}>全书批量扫描</button>
          </div>

          <label className="trace-checkbox-row">
            <input type="checkbox" checked={includeOriginality} onChange={(e) => setIncludeOriginality(e.target.checked)} />
            <span>叠加拆书库 13 字雷同检查（若已导入拆书作品）</span>
          </label>

          {error ? (
            <p className="trace-banner is-danger" role="alert">
              <WarningIcon size="sm" />
              <span>{error}</span>
            </p>
          ) : null}

          {notice ? (
            <div className="trace-banner is-info" role="status">
              <span>{notice}</span>
              {createdChecklist && onChecklistCreated ? (
                <button type="button" className="btn btn-sm btn-ghost trace-inline-btn" onClick={() => onChecklistCreated(createdChecklist)}>查看改动清单</button>
              ) : null}
            </div>
          ) : null}

          {tab === "chapter" ? (
            <>
              <section className="trace-actions">
                <button type="button" className="btn btn-primary trace-action-btn" disabled={scanning || loading} aria-busy={scanning} onClick={() => void handleRunLocalScan(true)}>
                  <RefreshIcon size="sm" />
                  <span>{scanning ? "自查中…" : "立即本地自查（零费用）"}</span>
                </button>
                <button type="button" className="btn btn-ghost trace-action-btn" disabled={!report || activeCount === 0 || hintsRequesting || hintsRunning} aria-busy={hintsRequesting || hintsRunning} onClick={() => void handleRequestHints()}>
                  <SparkleIcon size="sm" />
                  <span>{hintsRunning || hintsRequesting ? "生成提示中…" : "生成 AI 改写提示"}</span>
                </button>
              </section>

              {report?.stale ? (
                <div className="trace-banner is-warning" role="status">
                  <WarningIcon size="sm" />
                  <span>正文已更新，当前结果可能已过期，建议点击“立即本地自查”刷新。</span>
                </div>
              ) : null}

              {report?.hintsStatus === "failed" && report.hintsError ? (
                <p className="trace-banner is-danger" role="alert">
                  <WarningIcon size="sm" />
                  <span>AI 改写提示生成失败：{report.hintsError}</span>
                </p>
              ) : null}

              {loading ? (
                <p className="trace-empty">正在执行本地规则自查…</p>
              ) : !report ? (
                <p className="trace-empty">点击上方“立即本地自查”开始检测本章。</p>
              ) : (
                <>
                  <section className="trace-score-card" aria-label="AI 痕迹风险评估">
                    <div className="trace-score-card__main">
                      <div className="trace-score-num-wrap">
                        <strong className="trace-score-num">{report.score}</strong>
                        <span className="trace-score-max">/ 100</span>
                      </div>
                      <div className="trace-score-meta">
                        <span className={`trace-level-badge is-${(LEVEL_META[report.level] ?? LEVEL_META.low).tone}`}>{(LEVEL_META[report.level] ?? LEVEL_META.low).label}</span>
                        <span className="trace-score-hint">
                          有效命中 {activeCount} 处{ignoredCount > 0 ? ` · 已忽略 ${ignoredCount} 处` : ""}
                        </span>
                        <span className="trace-score-scale">
                          参考档位：0–{AI_TRACE_THRESHOLDS.lowMax} 低 / {AI_TRACE_THRESHOLDS.lowMax + 1}–{AI_TRACE_THRESHOLDS.mediumMax} 中 / {AI_TRACE_THRESHOLDS.highMin}+ 高
                        </span>
                      </div>
                    </div>
                  </section>

                  <section className="trace-breakdown-card" aria-label="规则族分布">
                    <div className="trace-breakdown-head">
                      <h3 className="trace-card-title">规则族分布</h3>
                      {familyFilter !== "all" ? (
                        <button type="button" className="btn btn-sm btn-ghost trace-mini-btn" onClick={() => setFamilyFilter("all")}>显示全部</button>
                      ) : null}
                    </div>
                    <div className="trace-breakdown-list">
                      {report.breakdown.map((row) => {
                        const isSelected = familyFilter === row.family;
                        const barPct = Math.min(100, Math.max(0, Math.round(row.score)));
                        return (
                          <button
                            key={row.family}
                            type="button"
                            className={`trace-family-row${isSelected ? " is-active" : ""}`}
                            onClick={() => setFamilyFilter((prev) => (prev === row.family ? "all" : row.family))}
                            aria-pressed={isSelected}
                          >
                            <div className="trace-family-row__top">
                              <span className="trace-family-row__name">{FAMILY_LABELS[row.family]}</span>
                              <span className="trace-family-row__stat">{row.activeHitCount} 处 · +{row.score}</span>
                            </div>
                            <div className="trace-family-bar" aria-hidden="true">
                              <div className="trace-family-bar__fill" style={{ transform: `scaleX(${barPct / 100})` }} />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </section>

                  <section className="trace-spans-section" aria-label="逐条命中明细">
                    <div className="trace-spans-head">
                      <h3 className="trace-card-title">命中明细（{visibleSpans.length}）</h3>
                      {ignoredCount > 0 ? (
                        <label className="trace-hide-ignored">
                          <input type="checkbox" checked={hideIgnored} onChange={(e) => setHideIgnored(e.target.checked)} />
                          <span>隐藏已忽略（{ignoredCount}）</span>
                        </label>
                      ) : null}
                    </div>

                    {visibleSpans.length === 0 ? (
                      <p className="trace-empty">{spans.length === 0 ? "未发现明显的统计特征命中。" : "当前筛选条件下暂无命中条目。"}</p>
                    ) : (
                      <>
                      <ul className="trace-span-list">
                        {visibleSpans.slice(0, visibleSpansLimit).map((span) => {
                          const hint = hintsMap.get(span.id);
                          const isSelected = selectedSpanIds.has(span.id);
                          const quoteText = span.anchor?.quote ?? "";
                          const canLocate = !span.anchorMissing && Boolean(quoteText);
                          return (
                            <li key={span.id} className={`trace-span-item${span.ignored ? " is-ignored" : ""}${focusedSpanId === span.id ? " is-focused" : ""}`}>
                              <div className="trace-span-item__head">
                                <label className="trace-select-toggle">
                                  <input
                                    type="checkbox"
                                    checked={isSelected}
                                    disabled={span.ignored || Boolean(span.anchorMissing)}
                                    onChange={() => toggleSelectSpan(span)}
                                    aria-label={`勾选加入改动清单：${quoteText.slice(0, 16)}`}
                                  />
                                  <span className="trace-family-badge">{FAMILY_LABELS[span.family]}</span>
                                </label>
                                {span.ignored ? <span className="trace-status-tag">已忽略</span> : null}
                                {span.anchorMissing ? <span className="trace-status-tag is-danger">原文已改动</span> : null}
                              </div>
                              <blockquote className="trace-span-quote">{quoteText}</blockquote>
                              <p className="trace-span-msg">{span.message}</p>
                              {hint ? (
                                <div className="trace-hint-box">
                                  <p className="trace-hint-text"><strong>改写方向：</strong>{hint.hint}</p>
                                  {hint.rewriteSample ? <p className="trace-hint-sample"><strong>参考示例：</strong>{hint.rewriteSample}</p> : null}
                                </div>
                              ) : null}
                              {isSelected ? (
                                <div className="trace-rewrite-field">
                                  <label className="trace-rewrite-label" htmlFor={`trace-rw-${span.id}`}>替换文本（将通过改动清单审批采纳）：</label>
                                  <textarea
                                    id={`trace-rw-${span.id}`}
                                    className="trace-rewrite-input"
                                    rows={2}
                                    value={replacements[span.id] ?? ""}
                                    onChange={(e) => setReplacements((prev) => ({ ...prev, [span.id]: e.target.value }))}
                                    onKeyDown={(e) => {
                                      if (isImeEnter(e) && (e.ctrlKey || e.metaKey)) {
                                        e.preventDefault();
                                        void handleProposeRewrites();
                                      }
                                    }}
                                    placeholder="输入改写后的句子…"
                                  />
                                </div>
                              ) : null}
                              <div className="trace-span-actions">
                                <button type="button" className="btn btn-sm btn-ghost trace-item-btn" disabled={!canLocate} onClick={() => handleLocateSpan(span)}>
                                  <EyeIcon size="sm" />
                                  <span>{canLocate ? "定位原文" : "无法定位"}</span>
                                </button>
                                <button type="button" className="btn btn-sm btn-ghost trace-item-btn" disabled={busySpanIds.has(span.id)} onClick={() => void handleToggleIgnore(span)}>
                                  <span>{span.ignored ? "恢复检测" : "忽略此处"}</span>
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                      {visibleSpans.length > visibleSpansLimit ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost trace-action-btn"
                          onClick={() => setVisibleSpansLimit((prev) => prev + TRACE_BATCH_SIZE)}
                        >
                          <span>加载更多命中（已显示 {visibleSpansLimit} / {visibleSpans.length}）</span>
                        </button>
                      ) : null}
                      </>
                    )}
                  </section>
                </>
              )}
            </>
          ) : (
            <section className="trace-batch-section" aria-label="全书批量扫描">
              <button type="button" className="btn btn-primary trace-action-btn" disabled={batchScanning} aria-busy={batchScanning} onClick={() => void handleBatchScan()}>
                <RefreshIcon size="sm" />
                <span>{batchScanning ? "全书扫描中…" : "立即扫描全书（零费用）"}</span>
              </button>
              {batchItems ? (
                <>
                  <input
                    type="search"
                    className="trace-batch-search"
                    value={batchSearch}
                    onChange={(e) => setBatchSearch(e.target.value)}
                    onKeyDown={handleBatchSearchKeyDown}
                    placeholder="按章号或标题筛选…"
                    aria-label="筛选全书扫描结果"
                  />
                  {filteredBatchItems.length === 0 ? (
                    <p className="trace-empty">没有符合筛选条件的章节。</p>
                  ) : (
                    <>
                    <ul className="trace-batch-list">
                      {filteredBatchItems.slice(0, visibleBatchLimit).map((item) => {
                        const levelMeta = LEVEL_META[item.level] ?? LEVEL_META.low;
                        return (
                          <li key={item.chapterId} className="trace-batch-item">
                            <button
                              type="button"
                              className={`trace-batch-row${item.chapterId === chapterId ? " is-current" : ""}`}
                              onClick={() => {
                                onSelectChapter?.(item.chapterId);
                                setTab("chapter");
                              }}
                            >
                              <div className="trace-batch-row__info">
                                <span className="trace-batch-row__title">第{item.chapterNumber}章 {item.chapterTitle}</span>
                                <span className="trace-batch-row__sub">有效命中 {item.activeSpanCount} 处</span>
                              </div>
                              <div className="trace-batch-row__right">
                                <strong className="trace-batch-row__score">{item.score}</strong>
                                <span className={`trace-level-badge is-${levelMeta.tone}`}>{levelMeta.label}</span>
                              </div>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                    {filteredBatchItems.length > visibleBatchLimit ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost trace-action-btn"
                        onClick={() => setVisibleBatchLimit((prev) => prev + TRACE_BATCH_SIZE)}
                      >
                        <span>加载更多章节（已显示 {visibleBatchLimit} / {filteredBatchItems.length}）</span>
                      </button>
                    ) : null}
                    </>
                  )}
                </>
              ) : (
                <p className="trace-empty">基于本地正文索引毫秒级扫描全书，按统计风险分由高到低排序，点击章节即可跳转查看。</p>
              )}
            </section>
          )}
        </div>

        {tab === "chapter" && selectedSpanIds.size > 0 ? (
          <footer className="trace-drawer__foot">
            <span className="trace-foot-summary">已勾选 {selectedSpanIds.size} 处</span>
            <button type="button" className="btn btn-primary trace-action-btn" disabled={proposing} aria-busy={proposing} onClick={() => void handleProposeRewrites()}>
              <CheckIcon size="sm" />
              <span>{proposing ? "生成中…" : `加入改动清单（${selectedSpanIds.size}）`}</span>
            </button>
          </footer>
        ) : null}
      </aside>
    </div>,
    document.body,
  );
}
