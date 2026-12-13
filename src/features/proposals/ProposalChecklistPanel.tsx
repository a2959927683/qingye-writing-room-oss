import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { AutoAcceptReceipt, ProposalItemDecision, ProposalItemDecisions, ProposalItemStatus } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { actionGuard, type ActionPointer } from "../../lib/action-guard";
import { useDesktopShortcuts } from "../shortcuts/useDesktopShortcuts";
import { AutoAcceptBanner } from "./AutoAcceptBanner";
import { ParagraphDiff } from "./ParagraphDiff";
import { RejectReasonPopover } from "./RejectReasonPopover";
import "./proposals.css";

export interface ChecklistView {
  id: string;
  issue: string | null;
  autoAcceptReceipt?: AutoAcceptReceipt | null;
  items: Array<{
    id: string;
    status: ProposalItemStatus;
    targetKind: string;
    targetId: string;
    operation: "add" | "update" | "delete";
    before: unknown;
    after: unknown;
  }>;
}

export interface ChecklistAcceptInput {
  itemIds: string[];
  confirmDelete: boolean;
  decisions: ProposalItemDecisions;
}

export type ChecklistAcceptResult =
  | { checklist: ChecklistView; targetLineId?: string }
  | { conflicts: Array<{ id: string; current: unknown }> };

const TARGET_LABELS: Record<string, string> = {
  chapter_body: "正文", chapter_draft: "草稿", chapter_outline: "章纲", chapter: "章节",
  chapter_order: "章节顺序", lore_card: "资料卡", framework_part: "部", memory_record: "记忆", book_settings: "本书设置",
  foreshadowing: "伏笔与呼应",
};
const STATUS_LABELS: Record<ProposalItemStatus, string> = {
  pending: "待定", approved: "已采纳", rejected: "已拒绝", conflict: "有冲突",
  expired: "已过期", superseded: "未选用", skipped: "已跳过",
};
const OP_LABELS = { add: "新增", update: "修改", delete: "删除" };

interface Props {
  checklist: ChecklistView;
  bookId?: string;
  lineId?: string;
  autoAcceptReceipt?: AutoAcceptReceipt | null;
  onRolledBack?: (result: { proposalId: string; rollbackCommitHash: string; restoredPaths: string[] }) => void;
  onAccept(input: ChecklistAcceptInput): Promise<ChecklistAcceptResult>;
  onReject(ids: string[], reason?: string): Promise<ChecklistView>;
  onChange(checklist: ChecklistView): void;
}

function description(value: unknown): string {
  if (value === null || value === undefined || value === "") return "（空）";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(description).join("\n");
  if (typeof value === "object") {
    const data = value as Record<string, unknown>;
    const keys = ["title", "name", "subject", "outline", "emotion", "characters", "summary", "climax", "detail", "content", "category", "aliases", "fields", "chapters", "chapterIds"];
    const display = keys.filter((key) => data[key] != null).map((key) => description(data[key]));
    if (display.length) return display.join("\n");
    return Object.values(data).map(description).join("\n");
  }
  return String(value);
}

export function ProposalChecklistPanel({
  checklist,
  bookId,
  lineId,
  autoAcceptReceipt,
  onRolledBack,
  onAccept,
  onReject,
  onChange,
}: Props): ReactNode {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [decisions, setDecisions] = useState<ProposalItemDecisions>({});
  const [conflicts, setConflicts] = useState<Record<string, unknown>>({});
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [confirmDeleteIds, setConfirmDeleteIds] = useState<string[] | null>(null);
  const [rejectIds, setRejectIds] = useState<string[] | null>(null);
  const [dismissedReceipt, setDismissedReceipt] = useState(false);
  const active = useRef(false);
  const unresolved = checklist.items.filter((item) => item.status === "pending" || item.status === "conflict");
  const chosen = unresolved.filter((item) => selected.has(item.id));
  const needsDecision = (id: string) => Object.hasOwn(conflicts, id) && !decisions[id];
  const effectiveReceipt = dismissedReceipt ? null : (autoAcceptReceipt ?? checklist.autoAcceptReceipt ?? null);

  async function runAction(
    kind: "accept" | "reject",
    ids: string[],
    confirmDelete = false,
    pointer?: ActionPointer,
    reason?: string,
  ): Promise<void> {
    if (active.current || !ids.length) return;
    const round = actionGuard.begin(
      { scope: "proposal-checklist-action", objectId: checklist.id },
      pointer,
    );
    if (!round) return;
    active.current = true;
    setWorking(true);
    setError(null);
    try {
      if (kind === "reject") {
        const result = await onReject(ids, reason);
        if (actionGuard.isCurrent(round)) {
          setRejectIds(null);
          onChange(result);
        }
      } else {
        const result = await onAccept({
          itemIds: ids,
          decisions: Object.fromEntries(ids.filter((id) => decisions[id]).map((id) => [id, decisions[id]!])),
          confirmDelete,
        });
        if (!actionGuard.isCurrent(round)) return;
        if ("conflicts" in result) {
          setConflicts(Object.fromEntries(result.conflicts.map(({ id, current }) => [id, current])));
          setSelected(new Set(ids));
        } else {
          setConflicts({});
          setDecisions({});
          onChange(result.checklist);
        }
      }
    } catch (caught) {
      if (actionGuard.isCurrent(round)) {
        setError(caught instanceof Error ? caught.message : "改动还没处理，请稍后重试");
      }
    } finally {
      actionGuard.finish(round);
      setWorking(false);
      active.current = false;
    }
  }

  function submitAction(kind: "accept" | "reject", all = false, pointer?: ActionPointer): void {
    if (active.current) return;
    const items = all ? unresolved : chosen;
    if (!items.length || (kind === "accept" && items.some((item) => needsDecision(item.id)))) return;
    const ids = items.map((item) => item.id);
    if (kind === "reject") {
      setRejectIds(ids);
      return;
    }
    const deletes = items.some((item) => item.operation === "delete" && !["keep_mine", "skip"].includes(decisions[item.id] ?? ""));
    if (deletes) {
      setConfirmDeleteIds(ids);
      return;
    }
    void runAction(kind, ids, false, pointer);
  }

  function handleActionClick(event: MouseEvent<HTMLButtonElement>, kind: "accept" | "reject", all = false): void {
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    submitAction(kind, all, pointer);
  }

  useDesktopShortcuts({
    enabled: !working && confirmDeleteIds === null && rejectIds === null && unresolved.length > 0,
    onAcceptProposal: () => submitAction("accept", chosen.length === 0),
  });

  return (
    <section className="proposal-checklist" data-shortcut-scope="proposals" aria-label="改动清单" aria-busy={working}>
      {bookId && effectiveReceipt ? (
        <AutoAcceptBanner
          bookId={bookId}
          lineId={lineId}
          receipt={effectiveReceipt}
          onRolledBack={(res) => {
            setDismissedReceipt(true);
            onRolledBack?.(res);
          }}
          onDismiss={() => setDismissedReceipt(true)}
        />
      ) : null}
      {error || checklist.issue ? <p role="alert">{error ?? checklist.issue}</p> : null}
      {checklist.items.map((item) => {
        const editable = item.status === "pending" || item.status === "conflict";
        const body = item.targetKind === "chapter_body" || item.targetKind === "chapter_draft";
        const conflict = Object.hasOwn(conflicts, item.id);
        const label = OP_LABELS[item.operation] + " " + (TARGET_LABELS[item.targetKind] ?? "内容");
        return (
          <article className="proposal-checklist-item" key={item.id}>
            <label className="proposal-selection">
              {editable && <input type="checkbox" disabled={working} checked={selected.has(item.id)} onChange={(event) => {
                const checked = event.currentTarget.checked;
                setSelected((previous) => {
                  const next = new Set(previous);
                  if (checked) next.add(item.id);
                  else next.delete(item.id);
                  return next;
                });
              }} />}
              {label} · {STATUS_LABELS[item.status]}
            </label>
            <details open={conflict || undefined}>
              <summary>查看前后对比</summary>
              {body ? <ParagraphDiff before={typeof item.before === "string" ? item.before : ""} after={typeof item.after === "string" ? item.after : ""} /> : (
                <div className="proposal-values">
                  <div><h4>原内容</h4><p>{description(item.before)}</p></div>
                  <div><h4>AI 提议</h4><p>{description(item.after)}</p></div>
                </div>
              )}
            </details>
            {conflict && editable && (
              <fieldset disabled={working} className="proposal-decisions">
                <legend>这处你已经改过</legend>
                <details><summary>查看现在的内容</summary><p>{description(conflicts[item.id])}</p></details>
                {([["apply", "用 AI 的"], ["keep_mine", "保留我的"], ["skip", "跳过这一条"]] as const).map(([value, label]) => (
                  <label key={value} className="proposal-selection">
                    <input type="radio" name={item.id} checked={decisions[item.id] === value} onChange={() => {
                      const decision: ProposalItemDecision = value;
                      setDecisions((previous) => ({ ...previous, [item.id]: decision }));
                    }} />{label}
                  </label>
                ))}
              </fieldset>
            )}
          </article>
        );
      })}
      {unresolved.length > 0 && (
        <div className="proposal-actions">
          <button type="button" className="btn btn-primary" disabled={working || unresolved.some((item) => needsDecision(item.id))}
            onClick={(event) => handleActionClick(event, "accept", true)}>整单采纳</button>
          <button type="button" className="btn btn-outline" disabled={working || !chosen.length || chosen.some((item) => needsDecision(item.id))}
            onClick={(event) => handleActionClick(event, "accept")}>采纳勾选</button>
          <button type="button" className="btn btn-outline" disabled={working || !chosen.length}
            onClick={(event) => handleActionClick(event, "reject")}>拒绝勾选</button>
          <button type="button" className="btn btn-quiet" disabled={working}
            onClick={(event) => handleActionClick(event, "reject", true)}>整单拒绝</button>
        </div>
      )}
      <RejectReasonPopover
        open={rejectIds !== null}
        busy={working}
        error={error}
        onCancel={() => setRejectIds(null)}
        onSubmit={async (reason) => {
          if (rejectIds?.length) {
            await runAction("reject", rejectIds, false, undefined, reason);
          }
        }}
      />
      <Modal
        open={confirmDeleteIds !== null}
        title="确认采纳删除"
        onClose={() => setConfirmDeleteIds(null)}
      >
        <div className="stack">
          <p className="hint">这些改动里包含删除操作。确认采纳并删除勾选的内容吗？</p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-outline"
              onClick={() => setConfirmDeleteIds(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={(event) => {
                const ids = confirmDeleteIds;
                const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
                setConfirmDeleteIds(null);
                if (ids?.length) void runAction("accept", ids, true, pointer);
              }}
            >
              确认采纳并删除
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
