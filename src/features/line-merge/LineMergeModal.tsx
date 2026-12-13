import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  MERGE_MAX_ITEMS,
  type LineMergeOpView,
  type MergeConsistencyStatus,
  type MergeDiffStatus,
  type MergeOpStatus,
  type MergePlan,
  type MergeProposalResult,
} from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { ArrowRightIcon, CheckIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { ApiError, api, errorMessage, jsonBody } from "../../lib/api";
import { useBookEvents } from "../../lib/events";
import { formatCount, formatDateTime } from "../../lib/format";
import { navigate } from "../../lib/router";
import { listBookLines, type LineListEntry } from "../lines/lines-api";
import {
  ProposalChecklistPanel,
  type ChecklistAcceptInput,
  type ChecklistAcceptResult,
  type ChecklistView,
} from "../proposals/ProposalChecklistPanel";
import { listLineMergeOps, planLineMerge, proposeLineMerge } from "../insights-api";
import "./line-merge.css";

export interface LineMergeModalProps {
  open: boolean;
  bookId: string;
  activeLineId: string;
  lines?: LineListEntry[];
  initialSourceLineId?: string;
  initialTargetLineId?: string;
  onClose: () => void;
  onMerged?: (result: { opId: string; proposalId: string; targetLineId: string }) => void;
  onOpenApproval?: (proposalId: string) => void;
  onOpenConsistencyReport?: (reportId: string, targetLineId: string) => void;
}

const DIFF_LABELS: Record<MergeDiffStatus, string> = {
  only_in_source: "仅来源线有",
  modified: "有差异",
  identical: "内容一致",
};

const OP_STATUS_LABELS: Record<MergeOpStatus, string> = {
  proposed: "待审批",
  accepted: "已采纳",
  discarded: "已放弃",
  failed: "失败",
};

const CONSISTENCY_LABELS: Record<MergeConsistencyStatus, string> = {
  none: "尚未触发",
  running: "一致性检查运行中…",
  complete: "一致性检查完成",
  partial: "一致性检查部分完成",
  failed: "一致性检查未完成",
};

function isChecklistView(value: unknown): value is ChecklistView {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ChecklistView>;
  return typeof candidate.id === "string" && Array.isArray(candidate.items);
}

function diffBadgeClass(status: MergeDiffStatus): string {
  if (status === "only_in_source") return "line-merge-badge line-merge-badge-add";
  if (status === "modified") return "line-merge-badge line-merge-badge-mod";
  return "line-merge-badge line-merge-badge-same";
}

export function LineMergeModal({
  open,
  bookId,
  activeLineId,
  lines: propLines,
  initialSourceLineId,
  initialTargetLineId,
  onClose,
  onMerged,
  onOpenApproval,
  onOpenConsistencyReport,
}: LineMergeModalProps): ReactNode {
  const { showToast } = useToast();
  const [loadedLines, setLoadedLines] = useState<LineListEntry[]>([]);
  const lines = propLines ?? loadedLines;

  const [sourceLineId, setSourceLineId] = useState(initialSourceLineId ?? "");
  const [targetLineId, setTargetLineId] = useState(initialTargetLineId ?? activeLineId);
  const [plan, setPlan] = useState<MergePlan | null>(null);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<"chapters" | "lore">("chapters");
  const [showIdentical, setShowIdentical] = useState(false);
  const [selectedChapters, setSelectedChapters] = useState<Set<string>>(() => new Set());
  const [selectedLore, setSelectedLore] = useState<Set<string>>(() => new Set());
  const [includeOutline, setIncludeOutline] = useState(true);
  const [targetPartIdForMissing, setTargetPartIdForMissing] = useState("");

  const [proposing, setProposing] = useState(false);
  const [proposalResult, setProposalResult] = useState<MergeProposalResult | null>(null);
  const [inlineChecklist, setInlineChecklist] = useState<ChecklistView | null>(null);
  const [loadingChecklist, setLoadingChecklist] = useState(false);

  const [ops, setOps] = useState<LineMergeOpView[]>([]);
  const [loadingOps, setLoadingOps] = useState(false);

  const loadOps = useCallback(async () => {
    setLoadingOps(true);
    try {
      const { ops: list } = await listLineMergeOps(bookId);
      setOps(list);
    } catch {

    } finally {
      setLoadingOps(false);
    }
  }, [bookId]);

  useEffect(() => {
    if (!open) return;
    void loadOps();
    if (propLines) return;
    let cancelled = false;
    listBookLines(bookId)
      .then((list) => {
        if (!cancelled) setLoadedLines(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open, bookId, propLines, loadOps]);

  useEffect(() => {
    if (!open || lines.length < 2) return;
    setTargetLineId((prev) => {
      if (initialTargetLineId && lines.some((l) => l.id === initialTargetLineId)) return initialTargetLineId;
      if (prev && lines.some((l) => l.id === prev)) return prev;
      return lines.some((l) => l.id === activeLineId) ? activeLineId : lines[0]!.id;
    });
    setSourceLineId((prev) => {
      if (initialSourceLineId && lines.some((l) => l.id === initialSourceLineId)) return initialSourceLineId;
      if (prev && lines.some((l) => l.id === prev) && prev !== activeLineId) return prev;
      return lines.find((l) => l.id !== (initialTargetLineId ?? activeLineId))?.id ?? lines[0]!.id;
    });
  }, [open, lines, activeLineId, initialSourceLineId, initialTargetLineId]);

  useBookEvents({
    bookId,
    enabled: open,
    onEvent(event) {
      if (event.kind === "line" || event.kind === "proposal" || event.kind === "diagnostics") {
        void loadOps();
      }
    },
    onResync() {
      void loadOps();
    },
  });

  const runPlan = useCallback(
    async (src: string, tgt: string) => {
      if (!src || !tgt || src === tgt) return;
      setLoadingPlan(true);
      setPlanError(null);
      setProposalResult(null);
      setInlineChecklist(null);
      try {
        const { plan: nextPlan } = await planLineMerge(bookId, src, tgt);
        setPlan(nextPlan);
        setSelectedChapters(
          new Set(nextPlan.chapters.filter((row) => row.diffStatus !== "identical").map((row) => row.chapterId)),
        );
        setSelectedLore(
          new Set(nextPlan.loreCards.filter((row) => row.diffStatus !== "identical").map((row) => row.cardId)),
        );
        setTargetPartIdForMissing(nextPlan.targetParts[0]?.id ?? "");
      } catch (caught) {
        setPlan(null);
        setPlanError(errorMessage(caught, "预览跨线差异失败，请稍后重试"));
      } finally {
        setLoadingPlan(false);
      }
    },
    [bookId],
  );

  useEffect(() => {
    if (!open || !sourceLineId || !targetLineId || sourceLineId === targetLineId) return;
    void runPlan(sourceLineId, targetLineId);
  }, [open, sourceLineId, targetLineId, runPlan]);

  const totalSelected = selectedChapters.size + selectedLore.size;
  const overLimit = totalSelected > MERGE_MAX_ITEMS;

  const hasMissingPartChapters = useMemo(
    () =>
      Boolean(
        plan?.chapters.some(
          (row) =>
            selectedChapters.has(row.chapterId) &&
            row.diffStatus === "only_in_source" &&
            !row.recommendedTargetPartId,
        ),
      ),
    [plan, selectedChapters],
  );

  const visibleChapters = useMemo(() => {
    if (!plan) return [];
    return showIdentical ? plan.chapters : plan.chapters.filter((row) => row.diffStatus !== "identical");
  }, [plan, showIdentical]);

  const visibleLore = useMemo(() => {
    if (!plan) return [];
    return showIdentical ? plan.loreCards : plan.loreCards.filter((row) => row.diffStatus !== "identical");
  }, [plan, showIdentical]);

  function selectAllChanged(): void {
    if (!plan) return;
    setSelectedChapters(
      new Set(plan.chapters.filter((row) => row.diffStatus !== "identical").map((row) => row.chapterId)),
    );
    setSelectedLore(
      new Set(plan.loreCards.filter((row) => row.diffStatus !== "identical").map((row) => row.cardId)),
    );
  }

  function clearSelection(): void {
    setSelectedChapters(new Set());
    setSelectedLore(new Set());
  }

  function swapLines(): void {
    if (!sourceLineId || !targetLineId) return;
    const prevSource = sourceLineId;
    setSourceLineId(targetLineId);
    setTargetLineId(prevSource);
  }

  async function handlePropose(): Promise<void> {
    if (!plan || proposing || totalSelected === 0 || overLimit) return;
    setProposing(true);
    setPlanError(null);
    try {
      const result = await proposeLineMerge(bookId, {
        sourceLineId: plan.sourceLineId,
        targetLineId: plan.targetLineId,
        chapterIds: Array.from(selectedChapters),
        loreIds: Array.from(selectedLore),
        includeOutline,
        targetPartIdForMissing: hasMissingPartChapters && targetPartIdForMissing ? targetPartIdForMissing : undefined,
      });
      setProposalResult(result);
      showToast(`已生成合并改动清单（共 ${result.itemCount} 项）`, "success");
      void loadOps();

      if (isChecklistView(result.checklist)) {
        setInlineChecklist(result.checklist);
      } else {
        setLoadingChecklist(true);
        try {
          const lineQuery = `?line=${encodeURIComponent(plan.targetLineId)}`;
          const data = await api<{ checklist: ChecklistView }>(
            `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(result.proposalId)}${lineQuery}`,
          );
          setInlineChecklist(data.checklist);
        } catch {
          setInlineChecklist(null);
        } finally {
          setLoadingChecklist(false);
        }
      }
    } catch (caught) {
      setPlanError(errorMessage(caught, "生成合并改动清单失败，请稍后重试"));
    } finally {
      setProposing(false);
    }
  }

  async function handleInlineAccept(input: ChecklistAcceptInput): Promise<ChecklistAcceptResult> {
    if (!proposalResult || !plan) throw new Error("缺少合并清单上下文");
    const lineQuery = `?line=${encodeURIComponent(plan.targetLineId)}`;
    try {
      const data = await api<{ checklist: ChecklistView; targetLineId?: string }>(
        `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(proposalResult.proposalId)}/accept${lineQuery}`,
        { method: "POST", body: jsonBody(input) },
      );
      showToast("合并改动已采纳，正在后台自动运行一致性检查", "success");
      void loadOps();
      onMerged?.({ opId: proposalResult.opId, proposalId: proposalResult.proposalId, targetLineId: plan.targetLineId });
      return data;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "proposal_conflict" && Array.isArray(caught.details.items)) {
        return { conflicts: caught.details.items as Array<{ id: string; current: unknown }> };
      }
      throw caught;
    }
  }

  async function handleInlineReject(ids: string[], reason?: string): Promise<ChecklistView> {
    if (!proposalResult || !plan) throw new Error("缺少合并清单上下文");
    const lineQuery = `?line=${encodeURIComponent(plan.targetLineId)}`;
    const { checklist } = await api<{ checklist: ChecklistView }>(
      `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(proposalResult.proposalId)}/reject${lineQuery}`,
      { method: "POST", body: jsonBody(reason ? { itemIds: ids, reason } : { itemIds: ids }) },
    );
    void loadOps();
    return checklist;
  }

  const lineNameMap = useMemo(() => new Map(lines.map((line) => [line.id, line.name])), [lines]);
  const latestConsistencyOp = useMemo(() => ops.find((op) => op.consistencyStatus !== "none") ?? null, [ops]);

  function openApprovalPage(proposalId: string): void {
    if (onOpenApproval) {
      onOpenApproval(proposalId);
    } else {
      onClose();
      navigate(`/books/${encodeURIComponent(bookId)}/approval`);
    }
  }

  return (
    <Modal open={open} title="跨线整章 / 资料卡合并" onClose={onClose}>
      <div className="line-merge-body">
        {latestConsistencyOp ? (
          <div
            className={`line-merge-banner${
              latestConsistencyOp.consistencyStatus === "complete"
                ? " is-success"
                : latestConsistencyOp.consistencyStatus === "partial"
                  ? " is-warn"
                  : latestConsistencyOp.consistencyStatus === "failed"
                    ? " is-danger"
                    : ""
            }`}
            role="status"
          >
            <span>
              {latestConsistencyOp.consistencyStatus === "complete" ? <CheckIcon size="sm" /> : <WarningIcon size="sm" />}{" "}
              最近合并（{lineNameMap.get(latestConsistencyOp.sourceLineId) ?? latestConsistencyOp.sourceLineId} →{" "}
              {lineNameMap.get(latestConsistencyOp.targetLineId) ?? latestConsistencyOp.targetLineId}）：
              {CONSISTENCY_LABELS[latestConsistencyOp.consistencyStatus]}
              {latestConsistencyOp.consistencyMessage ? `（${latestConsistencyOp.consistencyMessage}）` : ""}
            </span>
            {latestConsistencyOp.consistencyReportId && onOpenConsistencyReport ? (
              <button
                type="button"
                className="btn btn-sm btn-outline line-merge-touch-btn"
                onClick={() =>
                  onOpenConsistencyReport(latestConsistencyOp.consistencyReportId!, latestConsistencyOp.targetLineId)
                }
              >
                查看一致性报告
              </button>
            ) : null}
          </div>
        ) : null}

        {lines.length < 2 ? (
          <div className="line-merge-banner is-warn">
            <span>当前书只有一条剧情线，至少需要两条活跃剧情线才能执行跨线合并。</span>
          </div>
        ) : (
          <>
            <div className="line-merge-selectors">
              <div className="line-merge-field">
                <label className="line-merge-label" htmlFor="line-merge-source">来源剧情线（复制来源）</label>
                <select
                  id="line-merge-source"
                  className="line-merge-select"
                  value={sourceLineId}
                  disabled={loadingPlan || proposing}
                  onChange={(event) => setSourceLineId(event.target.value)}
                >
                  {lines.map((line) => <option key={line.id} value={line.id}>{line.name}</option>)}
                </select>
              </div>
              <button type="button" className="btn btn-outline line-merge-touch-btn" title="交换来源线与目标线" disabled={loadingPlan || proposing} onClick={swapLines}>
                <ArrowRightIcon size="sm" /> 交换
              </button>
              <div className="line-merge-field">
                <label className="line-merge-label" htmlFor="line-merge-target">目标剧情线（合入目标）</label>
                <select
                  id="line-merge-target"
                  className="line-merge-select"
                  value={targetLineId}
                  disabled={loadingPlan || proposing}
                  onChange={(event) => setTargetLineId(event.target.value)}
                >
                  {lines.map((line) => <option key={line.id} value={line.id}>{line.name}</option>)}
                </select>
              </div>
            </div>

            {sourceLineId && targetLineId && sourceLineId === targetLineId ? (
              <div className="line-merge-banner is-warn" role="alert">
                <span>来源线与目标线不能相同，请选择两条不同的剧情线。</span>
              </div>
            ) : null}

            {planError ? (
              <div className="line-merge-banner is-danger" role="alert">
                <span>{planError}</span>
                <button type="button" className="btn btn-sm btn-outline line-merge-touch-btn" onClick={() => void runPlan(sourceLineId, targetLineId)}>
                  <RefreshIcon size="sm" /> 重试
                </button>
              </div>
            ) : null}

            {proposalResult ? (
              <div className="line-merge-body">
                <div className="line-merge-banner is-success">
                  <span>
                    <CheckIcon size="sm" /> 已生成合并改动清单（{proposalResult.itemCount} 项，采纳时不会自动开第三条线，采纳后将自动运行一致性检查）。
                  </span>
                  <div className="line-merge-footer-actions">
                    <button type="button" className="btn btn-sm btn-outline line-merge-touch-btn" onClick={() => openApprovalPage(proposalResult.proposalId)}>
                      前往审批页
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet line-merge-touch-btn"
                      onClick={() => {
                        setProposalResult(null);
                        setInlineChecklist(null);
                      }}
                    >
                      返回重选
                    </button>
                  </div>
                </div>

                {loadingChecklist ? (
                  <p className="line-merge-row-meta">正在载入改动清单对比…</p>
                ) : inlineChecklist ? (
                  <ProposalChecklistPanel
                    checklist={inlineChecklist}
                    bookId={bookId}
                    lineId={plan?.targetLineId}
                    onAccept={handleInlineAccept}
                    onReject={handleInlineReject}
                    onChange={(next) => setInlineChecklist(next)}
                  />
                ) : (
                  <p className="line-merge-row-meta">请点击上方“前往审批页”查看并采纳此次合并改动清单。</p>
                )}
              </div>
            ) : loadingPlan ? (
              <p className="line-merge-row-meta">正在按永久章节与资料卡 ID 比对双线差异…</p>
            ) : plan ? (
              <>
                <div className="line-merge-summary-bar">
                  <span>
                    章节：新增 {plan.summary.chaptersOnlyInSource} · 差异 {plan.summary.chaptersModified} · 一致{" "}
                    {plan.summary.chaptersIdentical} ｜ 资料卡：新增 {plan.summary.loreOnlyInSource} · 差异{" "}
                    {plan.summary.loreModified}
                  </span>
                  <span>已选 <strong>{totalSelected}</strong> / {MERGE_MAX_ITEMS}</span>
                </div>

                <div className="line-merge-options">
                  <label className="line-merge-checkbox-label">
                    <input type="checkbox" checked={includeOutline} onChange={(event) => setIncludeOutline(event.target.checked)} />
                    同时合入章纲与完成状态
                  </label>
                  <label className="line-merge-checkbox-label">
                    <input type="checkbox" checked={showIdentical} onChange={(event) => setShowIdentical(event.target.checked)} />
                    显示内容一致条目
                  </label>
                  <div className="line-merge-footer-actions">
                    <button type="button" className="btn btn-sm btn-outline line-merge-touch-btn" onClick={selectAllChanged}>
                      全选差异与新增
                    </button>
                    <button type="button" className="btn btn-sm btn-quiet line-merge-touch-btn" onClick={clearSelection}>
                      清空
                    </button>
                  </div>
                </div>

                {hasMissingPartChapters && plan.targetParts.length > 0 ? (
                  <div className="line-merge-field">
                    <label className="line-merge-label" htmlFor="line-merge-missing-part">
                      目标线不存在对应部时，新增章节落入：
                    </label>
                    <select
                      id="line-merge-missing-part"
                      className="line-merge-select"
                      value={targetPartIdForMissing}
                      onChange={(event) => setTargetPartIdForMissing(event.target.value)}
                    >
                      {plan.targetParts.map((part) => <option key={part.id} value={part.id}>{part.title}</option>)}
                    </select>
                  </div>
                ) : null}

                <div className="line-merge-tabs" role="tablist" aria-label="合并条目分类">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "chapters"}
                    className={`line-merge-tab-btn${activeTab === "chapters" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("chapters")}
                  >
                    整章差异（{visibleChapters.length} / 已选 {selectedChapters.size}）
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "lore"}
                    className={`line-merge-tab-btn${activeTab === "lore" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("lore")}
                  >
                    资料卡差异（{visibleLore.length} / 已选 {selectedLore.size}）
                  </button>
                </div>

                {activeTab === "chapters" ? (
                  <div className="line-merge-list">
                    {visibleChapters.length === 0 ? (
                      <p className="line-merge-row-meta">双线没有差异或新增章节（可勾选“显示内容一致条目”查看全部）。</p>
                    ) : (
                      visibleChapters.map((row) => {
                        const checked = selectedChapters.has(row.chapterId);
                        return (
                          <article key={row.chapterId} className={`line-merge-row${checked ? " is-selected" : ""}`}>
                            <div className="line-merge-row-head">
                              <label className="line-merge-row-check">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(event) => {
                                    const isChecked = event.target.checked;
                                    setSelectedChapters((prev) => {
                                      const next = new Set(prev);
                                      if (isChecked) next.add(row.chapterId);
                                      else next.delete(row.chapterId);
                                      return next;
                                    });
                                  }}
                                />
                                <span className="line-merge-row-title">
                                  第 {row.sourceChapterNumber} 章 · {row.sourceTitle}
                                </span>
                              </label>
                              <span className={diffBadgeClass(row.diffStatus)}>{DIFF_LABELS[row.diffStatus]}</span>
                            </div>
                            <div className="line-merge-row-meta">
                              <span>来源部：{row.sourcePartTitle}</span>
                              <span>
                                字数：{formatCount(row.sourceWordCount)}
                                {row.targetWordCount !== null ? ` → 目标原 ${formatCount(row.targetWordCount)}` : "（目标线无此章）"}
                              </span>
                              {row.bodyChanged ? <span>正文有变</span> : null}
                              {row.outlineChanged ? <span>章纲有变</span> : null}
                            </div>
                            {row.sourceOutline || row.targetOutline ? (
                              <details className="line-merge-diff-details">
                                <summary>对比章纲摘要</summary>
                                <div className="line-merge-diff-grid">
                                  <div className="line-merge-diff-pane">
                                    <h4>来源线章纲</h4>
                                    <div>{row.sourceOutline || "（无）"}</div>
                                  </div>
                                  <div className="line-merge-diff-pane">
                                    <h4>目标线原章纲</h4>
                                    <div>{row.targetOutline || "（无）"}</div>
                                  </div>
                                </div>
                              </details>
                            ) : null}
                          </article>
                        );
                      })
                    )}
                  </div>
                ) : (
                  <div className="line-merge-list">
                    {visibleLore.length === 0 ? (
                      <p className="line-merge-row-meta">双线没有差异或新增资料卡（可勾选“显示内容一致条目”查看全部）。</p>
                    ) : (
                      visibleLore.map((row) => {
                        const checked = selectedLore.has(row.cardId);
                        return (
                          <article key={row.cardId} className={`line-merge-row${checked ? " is-selected" : ""}`}>
                            <div className="line-merge-row-head">
                              <label className="line-merge-row-check">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={(event) => {
                                    const isChecked = event.target.checked;
                                    setSelectedLore((prev) => {
                                      const next = new Set(prev);
                                      if (isChecked) next.add(row.cardId);
                                      else next.delete(row.cardId);
                                      return next;
                                    });
                                  }}
                                />
                                <span className="line-merge-row-title">[{row.category}] {row.name}</span>
                              </label>
                              <div className="line-merge-row-meta">
                                <span className={diffBadgeClass(row.diffStatus)}>{DIFF_LABELS[row.diffStatus]}</span>
                                {row.duplicateNameCardId ? (
                                  <span className="line-merge-badge line-merge-badge-warn">目标线存在同名不同 ID 卡片</span>
                                ) : null}
                              </div>
                            </div>
                            <div className="line-merge-diff-grid">
                              <div className="line-merge-diff-pane">
                                <h4>来源线摘要（v{row.sourceVersion}）</h4>
                                <div>{row.sourceSummary || "（无摘要）"}</div>
                              </div>
                              <div className="line-merge-diff-pane">
                                <h4>目标线原摘要{row.targetVersion !== null ? `（v${row.targetVersion}）` : ""}</h4>
                                <div>{row.targetSummary ?? "（目标线无此卡）"}</div>
                              </div>
                            </div>
                          </article>
                        );
                      })
                    )}
                  </div>
                )}

                {overLimit ? (
                  <div className="line-merge-banner is-danger" role="alert">
                    <span>单次合并最多勾选 {MERGE_MAX_ITEMS} 项，请减少勾选条目后再生成清单。</span>
                  </div>
                ) : null}

                <div className="line-merge-footer">
                  <button type="button" className="btn btn-outline line-merge-touch-btn" onClick={onClose}>关闭</button>
                  <div className="line-merge-footer-actions">
                    <button
                      type="button"
                      className="btn btn-primary line-merge-touch-btn"
                      disabled={proposing || totalSelected === 0 || overLimit}
                      onClick={() => void handlePropose()}
                    >
                      {proposing ? "生成清单中…" : `生成合并改动清单（${totalSelected} 项）`}
                    </button>
                  </div>
                </div>
              </>
            ) : null}
          </>
        )}

        <details className="line-merge-ops-section">
          <summary>近期合并记录（{loadingOps ? "读取中…" : ops.length} 条）</summary>
          {ops.length === 0 ? (
            <p className="line-merge-row-meta">暂无跨线合并记录。</p>
          ) : (
            <div className="line-merge-ops-list">
              {ops.map((op) => (
                <div className="line-merge-op-item" key={op.id}>
                  <div>
                    <strong>
                      {lineNameMap.get(op.sourceLineId) ?? op.sourceLineId} →{" "}
                      {lineNameMap.get(op.targetLineId) ?? op.targetLineId}
                    </strong>{" "}
                    · {op.chapterIds.length} 章 / {op.loreIds.length} 卡 · {formatDateTime(op.createdAt)}
                  </div>
                  <div className="line-merge-row-meta">
                    <span className="line-merge-badge line-merge-badge-same">{OP_STATUS_LABELS[op.status]}</span>
                    <span className="line-merge-badge line-merge-badge-same">一致性：{CONSISTENCY_LABELS[op.consistencyStatus]}</span>
                    {op.consistencyReportId && onOpenConsistencyReport ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet line-merge-touch-btn"
                        onClick={() => onOpenConsistencyReport(op.consistencyReportId!, op.targetLineId)}
                      >
                        看报告
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </details>
      </div>
    </Modal>
  );
}
