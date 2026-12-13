import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { AutoAcceptReceipt, Proposal, StartWritingResponse } from "../../shared/types";
import { Modal } from "../components/Modal";
import { AutoAcceptBanner } from "../features/proposals/AutoAcceptBanner";
import type { ChecklistAcceptInput, ChecklistAcceptResult, ChecklistView } from "../features/proposals/ProposalChecklistPanel";
import { ApiError, api, jsonBody } from "../lib/api";
import { useBookEvents } from "../lib/events";

const ProposalChecklistPanel = lazy(async () => ({
  default: (await import("../features/proposals/ProposalChecklistPanel")).ProposalChecklistPanel,
}));

interface AssemblyChecklist extends ChecklistView {
  source: "chat" | "writing" | "review";
  status: Proposal["status"];
}

export function WritingChecklists({
  bookId,
  lineId,
  proposalLineId,
  versions,
  open,
  setOpen,
  beforeAccept,
  onAccepted,
  autoAcceptReceipt = null,
  onRolledBack,
}: {
  bookId: string;
  lineId?: string;
  proposalLineId?: string | null;
  versions: readonly Proposal[];
  open: string | null;
  setOpen: (id: string | null) => void;
  beforeAccept: () => Promise<boolean>;
  onAccepted: (checklist: ChecklistView, writing: StartWritingResponse | null, handEditArchive: string | null) => void;
  autoAcceptReceipt?: AutoAcceptReceipt | null;
  onRolledBack?: () => void;
}): ReactNode {
  const base = `/api/books/${bookId}/checklists`;
  const [lists, setLists] = useState<AssemblyChecklist[]>([]);
  const [checklist, setChecklist] = useState<ChecklistView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [quickBusyId, setQuickBusyId] = useState<string | null>(null);
  const mutation = useRef(0);
  const listVersion = useRef(0);
  const panelVersion = useRef(0);
  const activeId = open && open !== "all" ? open : null;
  const effectiveLineId = activeId && proposalLineId ? proposalLineId : lineId;
  const lineQuery = effectiveLineId ? `?line=${encodeURIComponent(effectiveLineId)}` : "";
  const listQuery = lineId ? `?line=${encodeURIComponent(lineId)}` : "";

  const refresh = useCallback(async () => {
    const next = ++listVersion.current;
    try {
      const data = await api<{ checklists: AssemblyChecklist[] }>(`${base}${listQuery}`);
      if (next === listVersion.current) setLists(data.checklists);
    } catch (caught) {
      if (next === listVersion.current) setError(caught instanceof Error ? caught.message : "改动清单读不了");
    }
  }, [base, listQuery]);

  const load = useCallback(async (id: string) => {
    const next = ++panelVersion.current;
    try {
      const data = await api<{ checklist: ChecklistView }>(`${base}/${id}${lineQuery}`);
      if (next === panelVersion.current) setChecklist(data.checklist);
    } catch (caught) {
      if (next === panelVersion.current) setError(caught instanceof Error ? caught.message : "这张改动清单读不了");
    }
  }, [base, lineQuery]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setError(null);
    if (open) void refresh();
    if (activeId) void load(activeId);
    else ++panelVersion.current;
  }, [activeId, load, open, refresh]);

  useBookEvents({
    bookId,
    onEvent(event) {
      if (event.kind !== "proposal") return;
      void refresh();
      if (activeId && event.data.id === activeId && mutation.current === 0) void load(activeId);
    },
    onResync() {
      void refresh();
      if (activeId && mutation.current === 0) void load(activeId);
    },
  });

  async function accept(input: ChecklistAcceptInput): Promise<ChecklistAcceptResult> {
    if (!activeId) throw new Error("请先选择一张改动清单");
    if (!await beforeAccept()) throw new Error("正文还有未能保存的改动，保存后再采纳");
    ++panelVersion.current;
    ++mutation.current;
    try {
      const data = await api<{ checklist: ChecklistView; writing: StartWritingResponse | null; handEditArchive: string | null }>(
        `${base}/${activeId}/accept${lineQuery}`, { method: "POST", body: jsonBody(input) },
      );
      onAccepted(data.checklist, data.writing, data.handEditArchive);
      void refresh();
      return data;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "proposal_conflict" && Array.isArray(caught.details.items)) {
        return { conflicts: caught.details.items as Array<{ id: string; current: unknown }> };
      }
      throw caught;
    } finally {
      --mutation.current;
    }
  }

  async function reject(ids: string[], reason?: string): Promise<ChecklistView> {
    if (!activeId) throw new Error("请先选择一张改动清单");
    ++panelVersion.current;
    ++mutation.current;
    try {
      const { checklist } = await api<{ checklist: ChecklistView }>(`${base}/${activeId}/reject${lineQuery}`, {
        method: "POST", body: jsonBody(reason ? { itemIds: ids, reason } : { itemIds: ids }),
      });
      void refresh();
      return checklist;
    } finally {
      --mutation.current;
    }
  }

  async function quickAdoptDraft(proposalId: string): Promise<void> {
    if (quickBusyId) return;
    setQuickBusyId(proposalId);
    setError(null);
    try {
      if (!await beforeAccept()) {
        setError("正文还有未能保存的改动，保存后再采纳");
        return;
      }
      const { checklist: loaded } = await api<{ checklist: ChecklistView }>(`${base}/${proposalId}${listQuery}`);
      const pendingIds = loaded.items.filter((i) => i.status === "pending").map((i) => i.id);
      if (pendingIds.length === 0) {
        setOpen(proposalId);
        return;
      }
      const data = await api<{ checklist: ChecklistView; writing: StartWritingResponse | null; handEditArchive: string | null }>(
        `${base}/${proposalId}/accept${listQuery}`,
        { method: "POST", body: jsonBody({ itemIds: pendingIds, confirmDelete: false, decisions: {} }) },
      );
      onAccepted(data.checklist, data.writing, data.handEditArchive);
      void refresh();
      setOpen(null);
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "proposal_conflict") {
        setOpen(proposalId);
      } else {
        setError(caught instanceof Error ? caught.message : "直接采纳失败，请打开对比查看");
      }
    } finally {
      setQuickBusyId(null);
    }
  }

  const pending = lists.filter(({ status }) => status === "pending").length;
  const options = [
    ...versions.map((proposal, index) => ({
      id: proposal.id,
      label: proposal.draft?.source === "prewrite"
        ? `预写草稿第 ${versions.length - index} 版`
        : proposal.draft?.source === "batch_write"
          ? `连写草稿第 ${versions.length - index} 版`
          : `草稿第 ${versions.length - index} 版`,
      status: proposal.status,
      isDraft: true,
    })),
    ...lists.map((entry) => ({
      id: entry.id,
      label: entry.source === "chat" ? `对话改动 · ${entry.items.length} 条` : `审阅改动 · ${entry.items.length} 条`,
      status: entry.status,
      isDraft: false,
    })),
  ];
  const labels: Record<Proposal["status"], string> = { pending: "待处理", approved: "已采纳", rejected: "已拒绝", superseded: "未选用", rolled_back: "已回退" };

  return <>
    <button type="button" className="btn btn-sm toolbar-tool" onClick={() => setOpen("all")}>
      改动清单{pending ? <span className="toolbar-badge">{pending}</span> : null}
    </button>
    {open ? <Modal open title="改动清单" onClose={() => setOpen(null)}>
      <div className="stack" data-shortcut-scope="proposals" data-panel-dialog="checklist">
        {autoAcceptReceipt ? (
          <AutoAcceptBanner
            bookId={bookId}
            lineId={effectiveLineId}
            receipt={autoAcceptReceipt}
            onRolledBack={() => {
              void refresh();
              onRolledBack?.();
            }}
          />
        ) : null}
        {error ? <p role="alert" className="alert alert-error">{error}</p> : null}
        {activeId ? <button type="button" className="btn btn-quiet" onClick={() => setOpen("all")}>返回清单列表</button> :
          options.length ? options.map(({ id, label, status, isDraft }) => (
            <div className="row row-wrap" key={id}>
              <button className="btn btn-outline" type="button" style={{ flex: "1 1 auto" }} onClick={() => setOpen(id)}>
                {label} · {labels[status]}
              </button>
              {isDraft && status === "pending" ? (
                <>
                  <button className="btn btn-sm btn-outline" type="button" onClick={() => setOpen(id)}>
                    打开对比
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    type="button"
                    disabled={quickBusyId !== null}
                    onClick={() => void quickAdoptDraft(id)}
                  >
                    {quickBusyId === id ? "采纳中…" : "直接采纳此版"}
                  </button>
                </>
              ) : null}
            </div>
          )) : <p>暂无待看的改动。</p>}
        {activeId && checklist?.id === activeId ? (
          <Suspense fallback={<p role="status">正在读取改动…</p>}>
            <ProposalChecklistPanel
              key={activeId}
              checklist={checklist}
              bookId={bookId}
              lineId={effectiveLineId}
              onAccept={accept}
              onReject={reject}
              onChange={setChecklist}
              onRolledBack={() => {
                void refresh();
                onRolledBack?.();
              }}
            />
          </Suspense>
        ) : activeId && !error ? <p role="status">正在读取改动…</p> : null}
      </div>
    </Modal> : null}
  </>;
}
