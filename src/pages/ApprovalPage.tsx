import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import {
  type BookSummary,
  type BringMode,
  type LoreField,
  type Proposal,
  type ProposalsResponse,
  type RewriteProposalResponse,
} from "../../shared/types";
import { TopBar } from "../components/TopBar";
import {
  ArrowRightIcon,
  CheckIcon,
  CloseIcon,
  EyeIcon,
  PenIcon,
  RefreshIcon,
  SparkleIcon,
  WarningIcon,
} from "../components/icons";
import { useToast } from "../context/Toast";
import { useAiSettings } from "../context/AiSettings";
import { ActionGuard } from "../lib/action-guard";
import { ApiError, api } from "../lib/api";
import { isImeComposing } from "../lib/dialog";
import { useDesktopShortcuts } from "../features/shortcuts/useDesktopShortcuts";
import { Link, navigate } from "../lib/router";

type Action = "approve" | "reject" | "rewrite" | "edit";

interface CardFailure {
  message: string;
  action: Exclude<Action, "edit">;
  diagnostics?: string[];
  rawOutputPreview?: string;
}

interface ActionResponse {
  proposal: Proposal;
  summary: ProposalsResponse;
}

interface BulkApproveResponse {
  approved: Proposal[];
  skippedCorruptCount: number;
  diagnostics?: string[];
  archive: string | null;
  summary: ProposalsResponse;
}

type ProposalView = Proposal & { corrupt?: boolean; corruptReason?: string };

interface PendingLoreForm {
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliasesText: string;
  bring: BringMode;
  fields: LoreField[];
}

type FocusIntent =
  | { kind: "card"; proposalId: string; action: Action }
  | { kind: "done" };

function parseWords(raw: string): string[] {
  return raw
    .split(/[、,，\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function ApprovalPage({ bookId }: { bookId: string }): ReactNode {
  const [book, setBook] = useState<BookSummary | null>(null);
  const [proposals, setProposals] = useState<ProposalView[]>([]);
  const [categories, setCategories] = useState<readonly string[]>([]);
  const [total, setTotal] = useState(0);
  const [pendingCount, setPendingCount] = useState(0);
  const [allHandled, setAllHandled] = useState(false);
  const [summaryDiagnostics, setSummaryDiagnostics] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyActions, setBusyActions] = useState<Record<string, Action>>({});
  const [approvingAll, setApprovingAll] = useState(false);
  const [failures, setFailures] = useState<Record<string, CardFailure>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<PendingLoreForm | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const { showToast } = useToast();
  const { settings } = useAiSettings();
  const configured = settings?.configured ?? false;
  const approvalGuard = useMemo(() => new ActionGuard(undefined, 250), []);
  const pageRef = useRef<HTMLDivElement>(null);
  const focusIntentRef = useRef<FocusIntent | null>(null);
  const latestPendingRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      approvalGuard.invalidate("approval-card");
    };
  }, [approvalGuard, bookId]);

  const anyBusy = Object.keys(busyActions).length > 0 || approvingAll;
  useEffect(() => {
    if (!focusIntentRef.current || editingId !== null) return;
    const intent = focusIntentRef.current;
    const scope = pageRef.current;
    if (!scope) return;
    focusIntentRef.current = null;
    if (intent.kind === "done") {
      const next = scope.querySelector<HTMLElement>(".approval-complete .btn-primary");
      (next ?? scope.querySelector<HTMLElement>(".approval-complete button"))?.focus();
      return;
    }
    const activeEl = document.activeElement;
    const current = [...scope.querySelectorAll<HTMLElement>(".proposal-card")].find(
      (card) => card.getAttribute("data-proposal-id") === intent.proposalId,
    );
    const activeInsideAnother =
      activeEl instanceof HTMLElement &&
      scope.contains(activeEl) &&
      activeEl !== document.body &&
      !current?.contains(activeEl);
    if (activeInsideAnother) return;
    const nextPending = scope.querySelector<HTMLElement>(
      '.proposal-card:not(.is-approved):not(.is-rejected) .proposal-actions .btn-primary:not([disabled])',
    );
    if (nextPending) {
      nextPending.focus();
      return;
    }
    current?.querySelector<HTMLElement>(".proposal-resolved")?.focus();
  }, [proposals, anyBusy, editingId]);

  function applySummary(summary: ProposalsResponse, replace = false): boolean {
    if (!replace && latestPendingRef.current !== null && summary.pendingCount > latestPendingRef.current) {
      return false;
    }
    latestPendingRef.current = summary.pendingCount;
    setProposals(summary.proposals as ProposalView[]);
    const cardCategories = (summary.proposals as ProposalView[])
      .map((item) => item.card?.category)
      .filter((item): item is string => typeof item === "string" && item.length > 0);
    setCategories((prev) => {
      const base = summary.categories?.length ? summary.categories : prev;
      return [...new Set([...base, ...cardCategories])];
    });
    setTotal(summary.total);
    setPendingCount(summary.pendingCount);
    setAllHandled(summary.allHandled);
    setSummaryDiagnostics(summary.diagnostics ?? []);
    return true;
  }

  useEffect(() => {
    let cancelled = false;
    latestPendingRef.current = null;
    setLoading(true);
    setError(null);
    Promise.all([
      api<{ book: BookSummary }>(`/api/books/${bookId}`),
      api<ProposalsResponse>(`/api/books/${bookId}/proposals`),
    ])
      .then(([bookData, proposalData]) => {
        if (cancelled) return;
        setBook(bookData.book);
        applySummary(proposalData, true);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "资料库初稿读不了，请稍后再试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, reloadKey]);

  function startInlineEdit(proposal: ProposalView): void {
    if (!proposal.card || busyActions[proposal.id]) return;
    setEditingId(proposal.id);
    setEditError(null);
    setEditForm({
      category: proposal.card.category,
      name: proposal.card.name,
      summary: proposal.card.summary,
      detail: proposal.card.detail,
      aliasesText: proposal.card.aliases.join("、"),
      bring: proposal.card.bring,
      fields: proposal.card.fields,
    });
  }

  async function saveInlineEdit(proposal: ProposalView): Promise<boolean> {
    if (!editForm || busyActions[proposal.id]) return false;
    if (!editForm.name.trim()) {
      setEditError("资料卡要有一个名字");
      return false;
    }
    setBusyActions((prev) => ({ ...prev, [proposal.id]: "edit" }));
    setEditError(null);
    try {
      const data = await api<ActionResponse>(`/api/books/${bookId}/proposals/${proposal.id}`, {
        method: "PUT",
        body: JSON.stringify({
          category: editForm.category,
          name: editForm.name,
          summary: editForm.summary,
          detail: editForm.detail,
          aliases: parseWords(editForm.aliasesText),
          bring: editForm.bring,
          fields: editForm.fields,
          revision: proposal.revision,
        }),
      });
      if (!mountedRef.current) return false;
      applySummary(data.summary);
      setEditingId(null);
      setEditForm(null);
      showToast(`已保存「${data.proposal.card?.name ?? editForm.name}」的修改`, "success");
      return true;
    } catch (caught) {
      if (!mountedRef.current) return false;
      setEditError(caught instanceof Error ? caught.message : "修改没有保存，请稍后再试");
      return false;
    } finally {
      if (mountedRef.current) {
        setBusyActions((prev) => {
          const next = { ...prev };
          delete next[proposal.id];
          return next;
        });
      }
    }
  }

  async function approveAll(event: MouseEvent<HTMLButtonElement>): Promise<void> {
    if (approvingAll || Object.keys(busyActions).length > 0) return;
    const round = approvalGuard.begin(
      { scope: "approval-card", objectId: "approve-all" },
      event?.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined,
    );
    if (!round) return;

    setApprovingAll(true);
    try {
      if (editingId && editForm) {
        const editingProposal = proposals.find((item) => item.id === editingId && item.status === "pending");
        if (editingProposal) {
          const saved = await saveInlineEdit(editingProposal);
          if (!saved) return;
        }
      }

      const data = await api<BulkApproveResponse>(`/api/books/${bookId}/proposals/approve-all`, {
        method: "POST",
      });
      if (!mountedRef.current || !approvalGuard.isCurrent(round)) return;
      applySummary(data.summary, true);
      setBook((previous) =>
        previous ? { ...previous, pendingDraftCount: data.summary.pendingCount } : previous,
      );
      if (data.approved.length > 0) {
        focusIntentRef.current = data.summary.allHandled ? { kind: "done" } : null;
        showToast(
          data.skippedCorruptCount > 0
            ? `已全部采纳 ${data.approved.length} 张资料卡，跳过 ${data.skippedCorruptCount} 张损坏卡片`
            : `已全部采纳 ${data.approved.length} 张资料卡，进入资料库`,
          data.skippedCorruptCount > 0 ? "info" : "success",
        );
      } else if (data.diagnostics?.length) {
        setSummaryDiagnostics((prev) => [...new Set([...prev, ...(data.diagnostics ?? [])])]);
        showToast("待审批的资料卡均已损坏，已跳过并保留原记录", "error");
      }
      if (data.diagnostics?.length) {
        setSummaryDiagnostics((prev) => [...new Set([...prev, ...(data.diagnostics ?? [])])]);
      }
    } catch (caught) {
      if (!mountedRef.current || !approvalGuard.isCurrent(round)) return;
      showToast(caught instanceof Error ? caught.message : "全部采纳没有成功，请稍后再试", "error");
    } finally {
      approvalGuard.finish(round);
      if (mountedRef.current) setApprovingAll(false);
    }
  }

  async function runAction(
    proposal: ProposalView,
    action: Exclude<Action, "edit">,
    event?: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    if (busyActions[proposal.id]) return;
    const round = approvalGuard.begin(
      { scope: "approval-card", objectId: proposal.id },
      event?.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined,
    );
    if (!round) return;
    setBusyActions((prev) => ({ ...prev, [proposal.id]: action }));
    setFailures((previous) => {
      const next = { ...previous };
      delete next[proposal.id];
      return next;
    });
    try {
      if (action === "rewrite") {
        const data = await api<RewriteProposalResponse>(
          `/api/books/${bookId}/proposals/${proposal.id}/rewrite`,
          { method: "POST" },
        );
        if (!mountedRef.current || !approvalGuard.isCurrent(round)) return;
        if (!data.ok || !data.proposal || !data.summary) {
          const message = data.error?.message ?? "重写没有成功，请稍后再试";
          setFailures((previous) => ({
            ...previous,
            [proposal.id]: {
              message,
              action,
              diagnostics: data.diagnostics,
              rawOutputPreview: data.rawOutputPreview,
            },
          }));
          showToast(message, "error");
          return;
        }
        applySummary(data.summary);
        if (editingId === proposal.id) setEditingId(null);
        focusIntentRef.current = { kind: "card", proposalId: proposal.id, action };
        showToast(`「${proposal.card?.name ?? "这张卡"}」重写好了，等你再看一遍`, "success");
        return;
      }
      const data = await api<ActionResponse>(
        `/api/books/${bookId}/proposals/${proposal.id}/${action}`,
        { method: "POST" },
      );
      if (!mountedRef.current || !approvalGuard.isCurrent(round)) return;
      const applied = applySummary(data.summary);
      if (editingId === proposal.id) setEditingId(null);
      if (applied) {
        setBook((previous) =>
          previous ? { ...previous, pendingDraftCount: data.summary.pendingCount } : previous,
        );
        focusIntentRef.current = data.summary.allHandled
          ? { kind: "done" }
          : { kind: "card", proposalId: proposal.id, action };
      }
      if (action === "approve") {
        showToast(`已采纳「${proposal.card?.name ?? "这张卡"}」，进入资料库`, "success");
      } else {
        showToast(`已否决「${proposal.card?.name ?? "这张卡"}」，没有进入资料库`, "info");
      }
    } catch (caught) {
      if (!mountedRef.current || !approvalGuard.isCurrent(round)) return;
      const apiErr = caught instanceof ApiError ? caught : null;
      const message = caught instanceof Error ? caught.message : "操作没有成功，请稍后再试";
      const rawOutputPreview = typeof apiErr?.details.rawOutputPreview === "string"
        ? apiErr.details.rawOutputPreview : undefined;
      const diagnostics = Array.isArray(apiErr?.details.diagnostics)
        ? apiErr.details.diagnostics.filter((item): item is string => typeof item === "string") : undefined;
      setFailures((previous) => ({
        ...previous,
        [proposal.id]: { message, action, rawOutputPreview, diagnostics },
      }));
      showToast(message, "error");
    } finally {
      approvalGuard.finish(round);
      if (mountedRef.current) {
        setBusyActions((prev) => {
          const next = { ...prev };
          delete next[proposal.id];
          return next;
        });
      }
    }
  }

  const handled = Math.max(0, total - pendingCount);
  const progress = total > 0 ? Math.round((handled / total) * 100) : 0;
  const pendingValidCount = proposals.filter((item) => item.status === "pending" && !item.corrupt && Boolean(item.card)).length;

  useDesktopShortcuts({
    enabled: editingId === null && pendingValidCount > 0,
    onAcceptProposal: () => {
      const card = document.activeElement?.closest<HTMLElement>(".proposal-card[data-proposal-id]");
      const pid = card?.getAttribute("data-proposal-id");
      if (!pid) return;
      const proposal = proposals.find((item) => item.id === pid && item.status === "pending" && !item.corrupt && Boolean(item.card));
      if (proposal) void runAction(proposal, "approve");
    },
  });
  const displayCategories = [...new Set([
    ...categories,
    ...proposals.map((item) => item.card?.category).filter((item): item is string => Boolean(item)),
  ])];

  return (
    <div className="app-frame">
      <TopBar
        book={book}
        section="approval"
        pendingCount={pendingCount}
        onLineChanged={() => {
          setEditingId(null);
          setEditForm(null);
          setReloadKey((key) => key + 1);
        }}
      />
      <main className="app-main">
        <div className="page page-workbench page-approval" ref={pageRef}>
          <div className="row">
            <Link to="/" className="btn btn-quiet btn-sm">
              回到书架
            </Link>
            {book ? <span className="hint">{book.title} · 资料库初稿</span> : null}
          </div>

          <header className="page-header">
            <span className="eyebrow">资料库初稿</span>
            <h1 className="page-title" tabIndex={-1}>
              逐条看看 AI 的初稿
            </h1>
            <p className="page-subtitle">
              采纳的卡会进入资料库，否决的不会，不满意就让它重写。处理完之前，这些卡都不算正式资料。
            </p>
          </header>

          {!configured && total > 0 ? (
            <div className="ai-gate">
              <WarningIcon size="lg" />
              <span>
                还没有配置中转站，重写暂时不可用；采纳和否决不受影响。{" "}
                <Link to="/settings">先去设置填写中转站</Link>
              </span>
            </div>
          ) : null}

          {error ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <div className="stack-sm">
                <span>{error}</span>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => setReloadKey((key) => key + 1)}
                >
                  重新加载
                </button>
              </div>
            </div>
          ) : null}

          {loading ? (
            <div className="stack">
              <div className="skeleton skeleton-xs" />
              <div className="skeleton skeleton-md" />
              <div className="skeleton skeleton-md" />
            </div>
          ) : total === 0 ? (
            <section className="empty-shelf glass">
              <span className="deco deco-cards empty-deco" aria-hidden="true" />
              <div className="stack">
                <h2 className="empty-title">没有待审批的资料卡</h2>
                <p className="empty-text">
                  这本书还没有生成过资料库初稿。你可以直接去资料库新建卡片，或者先去写作室试写第一章。
                </p>
                <div className="row row-wrap">
                  <Link to={`/books/${bookId}/lore`} className="btn btn-primary">
                    去资料库
                  </Link>
                  <Link to={`/books/${bookId}/write`} className="btn btn-outline">
                    去写作室
                  </Link>
                </div>
              </div>
            </section>
          ) : (
            <>
              {allHandled ? (
                <section className="approval-complete" aria-live="polite">
                  <span className="deco deco-branch complete-deco" aria-hidden="true" />
                  <div className="complete-copy">
                    <span className="eyebrow">资料库初稿处理完了</span>
                    <h2 className="complete-title">接着搭框架吗？</h2>
                    <p className="complete-text">
                      采纳的卡已经进入资料库。下一步按部与章把全书搭起来；也可以先翻翻资料库，确认没有漏掉什么。
                    </p>
                    <div className="complete-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => navigate(`/books/${bookId}/framework`)}
                      >
                        {(book?.pendingFrameworkCount ?? 0) > 0
                          ? `下一步：查看框架提案（${book?.pendingFrameworkCount} 份待审）`
                          : "接着搭框架 · 下一步：搭建章节大纲"}
                        <ArrowRightIcon size="lg" />
                      </button>
                      <Link to={`/books/${bookId}/lore`} className="btn btn-outline">
                        先看看资料库
                      </Link>
                    </div>
                  </div>
                </section>
              ) : null}

              <section className="stack-sm" aria-label="审批进度">
                <div className="approval-progress">
                  <span className="approval-progress-label">
                    已处理 <span className="approval-progress-count">{handled}</span> / {total} 张
                  </span>
                  <div className="row row-wrap" style={{ alignItems: "center" }}>
                    <span className="count-text">{progress}%</span>
                    {pendingValidCount > 0 ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        style={{ minHeight: "var(--control-h)" }}
                        disabled={anyBusy}
                        onClick={(event) => void approveAll(event)}
                      >
                        {approvingAll ? <span className="spinner" /> : <CheckIcon size="md" />}
                        {approvingAll ? "正在全部采纳…" : `全部采纳（${pendingValidCount} 张）`}
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="progress-track">
                  <div className="progress-fill" style={{ transform: `scaleX(${progress / 100})` }} />
                </div>
              </section>

              {summaryDiagnostics.length > 0 ? (
                <div className="alert alert-warning" role="status">
                  <WarningIcon size="md" className="alert-icon" />
                  <ul className="diagnostic-list">
                    {summaryDiagnostics.map((item, idx) => <li key={idx}>{item}</li>)}
                  </ul>
                </div>
              ) : null}

              {proposals.filter((proposal) => proposal.corrupt || !proposal.card).map((proposal) => {
                const busyAction = busyActions[proposal.id];
                return (
                  <article key={proposal.id} data-proposal-id={proposal.id} className="proposal-card" aria-busy={Boolean(busyAction)}>
                    <div className="proposal-top">
                      <span className="chip chip-danger">数据损坏</span>
                      <span className="spacer" />
                      {proposal.status === "pending" ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet"
                          disabled={Boolean(busyAction)}
                          onClick={(event) => void runAction(proposal, "reject", event)}
                        >
                          {busyAction === "reject" ? <span className="spinner" /> : <CloseIcon size="md" />}
                          否决这张坏卡
                        </button>
                      ) : (
                        <span className="chip">已否决</span>
                      )}
                    </div>
                    <p className="proposal-summary">{proposal.corruptReason ?? "这张待审批卡片内容损坏，已隔离显示。"}</p>
                  </article>
                );
              })}

              {displayCategories.map((category) => {
                const cards = proposals.filter(
                  (proposal) => proposal.card?.category === category,
                );
                if (cards.length === 0) return null;
                return (
                  <section className="category-section" key={category}>
                    <div className="category-head">
                      <h2 className="category-title">{category}</h2>
                      <span className="category-count">{cards.length} 张</span>
                      <span className="category-rule" />
                    </div>
                    <div className="proposal-list">
                      {cards.map((proposal) => {
                        const card = proposal.card;
                        if (!card) return null;
                        const isPending = proposal.status === "pending";
                        const busyAction = busyActions[proposal.id] ?? null;
                        const isBusy = busyAction !== null;
                        const isEditing = editingId === proposal.id && editForm !== null;
                        const failure = failures[proposal.id];
                        return (
                          <article
                            key={proposal.id}
                            data-proposal-id={proposal.id}
                            data-shortcut-scope={isPending ? "proposals" : undefined}
                            className={`proposal-card${
                              proposal.status === "approved"
                                ? " is-approved"
                                : proposal.status === "rejected"
                                  ? " is-rejected"
                                  : ""
                            }${isBusy ? " is-busy" : ""}`}
                            aria-busy={isBusy}
                          >
                            <div className="proposal-top">
                              <span className="chip chip-accent">{card.category}</span>
                              {proposal.revision > 0 ? (
                                <span className="chip chip-muted">重写版 {proposal.revision}</span>
                              ) : null}
                              <span className="spacer" />
                              {proposal.status === "approved" ? (
                                <span className="chip chip-success">
                                  <CheckIcon size="xs" />
                                  已采纳
                                </span>
                              ) : proposal.status === "rejected" ? (
                                <span className="chip">
                                  <CloseIcon size="xs" />
                                  已否决
                                </span>
                              ) : (
                                <span className="chip chip-warning">待审批</span>
                              )}
                            </div>

                            {isEditing && editForm ? (
                              <form
                                className="stack"
                                onSubmit={(event) => {
                                  event.preventDefault();
                                  void saveInlineEdit(proposal);
                                }}
                                onKeyDown={(event) => {
                                  if (event.key !== "Escape" || isImeComposing(event.nativeEvent)) return;
                                  event.preventDefault();
                                  event.stopPropagation();
                                  setEditingId(null);
                                  setEditForm(null);
                                }}
                              >
                                <div className="task-model-row">
                                  <label className="field">
                                    <span className="label">名称</span>
                                    <input
                                      className="input"
                                      value={editForm.name}
                                      onChange={(event) => setEditForm((prev) => prev ? { ...prev, name: event.target.value } : prev)}
                                    />
                                  </label>
                                  <label className="field">
                                    <span className="label">类别</span>
                                    <select
                                      className="select"
                                      value={editForm.category}
                                      onChange={(event) => setEditForm((prev) => prev ? { ...prev, category: event.target.value } : prev)}
                                    >
                                      {displayCategories.map((item) => (
                                        <option key={item} value={item}>{item}</option>
                                      ))}
                                    </select>
                                  </label>
                                </div>
                                <label className="field">
                                  <span className="label">一句话摘要</span>
                                  <input
                                    className="input"
                                    value={editForm.summary}
                                    onChange={(event) => setEditForm((prev) => prev ? { ...prev, summary: event.target.value } : prev)}
                                  />
                                </label>
                                <label className="field">
                                  <span className="label">具体内容</span>
                                  <textarea
                                    className="textarea"
                                    rows={4}
                                    value={editForm.detail}
                                    onChange={(event) => setEditForm((prev) => prev ? { ...prev, detail: event.target.value } : prev)}
                                  />
                                </label>
                                <div className="task-model-row">
                                  <label className="field">
                                    <span className="label">别名（顿号隔开）</span>
                                    <input
                                      className="input"
                                      value={editForm.aliasesText}
                                      onChange={(event) => setEditForm((prev) => prev ? { ...prev, aliasesText: event.target.value } : prev)}
                                    />
                                  </label>
                                  <label className="field">
                                    <span className="label">带入写作资料</span>
                                    <select
                                      className="select"
                                      value={editForm.bring}
                                      onChange={(event) => setEditForm((prev) => prev ? { ...prev, bring: event.target.value as BringMode } : prev)}
                                    >
                                      <option value="always">总是带</option>
                                      <option value="mentioned">点名才带</option>
                                      <option value="never">不自动带</option>
                                    </select>
                                  </label>
                                </div>
                                {editError ? (
                                  <div className="alert alert-error" role="alert">
                                    <WarningIcon size="md" />
                                    <span>{editError}</span>
                                  </div>
                                ) : null}
                                <div className="row row-wrap">
                                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => { setEditingId(null); setEditForm(null); }}>
                                    取消
                                  </button>
                                  <button type="submit" className="btn btn-sm btn-primary" disabled={isBusy}>
                                    {busyAction === "edit" ? <span className="spinner" /> : <CheckIcon size="md" />}
                                    保存修改
                                  </button>
                                </div>
                              </form>
                            ) : (
                              <>
                                <h3 className="proposal-name">{card.name}</h3>
                                <p className="proposal-summary">{card.summary}</p>
                                <p className="proposal-detail">{card.detail}</p>
                                {card.fields.length > 0 ? (
                                  <div className="proposal-fields">
                                    {card.fields.map((field, index) => (
                                      <div key={`${card.id}-${field.label}-${index}`}>
                                        <div className="proposal-field-label">{field.label}</div>
                                        <div className="proposal-field-value">{field.value}</div>
                                      </div>
                                    ))}
                                  </div>
                                ) : null}
                              </>
                            )}

                            {failure ? (
                              <div className="proposal-error stack-sm" role="alert">
                                <div className="row row-wrap">
                                  <WarningIcon size="md" />
                                  <span>{failure.message}</span>
                                  <span className="spacer" />
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-quiet"
                                    disabled={isBusy}
                                    onClick={(event) => void runAction(proposal, failure.action, event)}
                                  >
                                    再试一次
                                  </button>
                                </div>
                                {failure.diagnostics?.length ? (
                                  <ul className="diagnostic-list">
                                    {failure.diagnostics.map((item, idx) => <li key={idx}>{item}</li>)}
                                  </ul>
                                ) : null}
                                {failure.rawOutputPreview ? (
                                  <details className="raw-preview-details">
                                    <summary>查看模型原始输出预览</summary>
                                    <pre className="raw-output-preview">{failure.rawOutputPreview}</pre>
                                  </details>
                                ) : null}
                              </div>
                            ) : null}

                            {isPending && !isEditing ? (
                              <div className="proposal-actions">
                                {isBusy ? (
                                  <span className="proposal-loading">
                                    <span className="spinner" />
                                    {busyAction === "rewrite"
                                      ? "AI 正在重写这张卡…"
                                      : busyAction === "approve"
                                        ? "正在采纳…"
                                        : busyAction === "edit"
                                          ? "正在保存…"
                                          : "正在否决…"}
                                  </span>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-primary"
                                      onClick={(event) => void runAction(proposal, "approve", event)}
                                    >
                                      <CheckIcon size="md" />
                                      采纳
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-outline"
                                      onClick={() => startInlineEdit(proposal)}
                                    >
                                      <PenIcon size="md" />
                                      编辑
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-outline"
                                      disabled={!configured}
                                      title={configured ? undefined : "先去设置填写中转站"}
                                      onClick={(event) => void runAction(proposal, "rewrite", event)}
                                    >
                                      <RefreshIcon size="md" />
                                      重写
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn-sm btn-quiet"
                                      onClick={(event) => void runAction(proposal, "reject", event)}
                                    >
                                      <CloseIcon size="md" />
                                      否决
                                    </button>
                                    <span className="spacer" />
                                    <span className="hint">采纳后才进入资料库</span>
                                  </>
                                )}
                              </div>
                            ) : !isPending ? (
                              <div className="proposal-resolved" tabIndex={-1}>
                                {proposal.status === "approved" ? (
                                  <>
                                    <CheckIcon size="md" />
                                    已进入资料库
                                    <Link to={`/books/${bookId}/lore/${card.id}`} className="btn-link">
                                      <EyeIcon size="sm" />
                                      去看这张卡
                                    </Link>
                                  </>
                                ) : (
                                  <>
                                    <CloseIcon size="md" />
                                    没有进入资料库
                                  </>
                                )}
                              </div>
                            ) : null}
                          </article>
                        );
                      })}
                    </div>
                  </section>
                );
              })}

              {pendingCount > 0 ? (
                <p className="hint center-text">
                  <SparkleIcon size="sm" className="icon-baseline" /> 还有 {pendingCount} 张卡等你决定。
                  处理完会提示“接着搭框架吗？”。
                </p>
              ) : null}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
