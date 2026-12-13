import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { CorruptTrashRecord, TrashItemKind, TrashItemView, TrashListResponse } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { CheckIcon, ClockIcon, CloseIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { ActionGuard } from "../../lib/action-guard";
import { api, errorMessage, jsonBody } from "../../lib/api";
import { formatDateTime, formatRelativeTime } from "../../lib/format";
import "./trash.css";

export interface TrashModalProps {
  open: boolean;
  bookId?: string;
  onClose: () => void;
  onChanged?: () => void;
}

type KindFilter = "all" | TrashItemKind;

const KIND_TABS: ReadonlyArray<{ value: KindFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "book", label: "书籍" },
  { value: "chapter", label: "章节" },
  { value: "line", label: "剧情线" },
  { value: "deconstruct", label: "拆书记录" },
];

function kindBadgeLabel(kind: TrashItemKind): string {
  if (kind === "book") return "整本书";
  if (kind === "chapter") return "章节";
  if (kind === "deconstruct") return "拆书记录";
  return "剧情线";
}

type PendingConfirm =
  | { id: string; mode: "restore" }
  | { id: string; mode: "purge" }
  | null;

export function TrashModal({ open, bookId, onClose, onChanged }: TrashModalProps): ReactNode {
  const { showToast } = useToast();
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [data, setData] = useState<TrashListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const guard = useMemo(() => new ActionGuard(undefined, 250), []);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      guard.invalidate("trash-action");
    };
  }, [guard]);

  const loadTrash = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    const params = new URLSearchParams();
    if (bookId) params.set("bookId", bookId);
    if (kindFilter !== "all") params.set("kind", kindFilter);
    const qs = params.toString();
    try {
      const result = await api<TrashListResponse>(`/api/trash${qs ? `?${qs}` : ""}`, { signal });
      if (!mountedRef.current || signal?.aborted) return;
      setData(result);
    } catch (caught: unknown) {
      if (signal?.aborted || (caught instanceof DOMException && caught.name === "AbortError")) return;
      if (!mountedRef.current) return;
      setError(errorMessage(caught, "回收站读不了，请稍后再试"));
    } finally {
      if (mountedRef.current && !signal?.aborted) {
        setLoading(false);
      }
    }
  }, [bookId, kindFilter]);

  useEffect(() => {
    if (!open) {
      setPendingConfirm(null);
      guard.invalidate("trash-action");
      return;
    }
    const controller = new AbortController();
    void loadTrash(controller.signal);
    return () => controller.abort();
  }, [open, loadTrash, guard]);

  function handleSelectKind(next: KindFilter): void {
    if (next === kindFilter) return;
    setPendingConfirm(null);
    guard.invalidate("trash-action");
    setKindFilter(next);
  }

  async function runRestore(item: TrashItemView, event: MouseEvent<HTMLButtonElement>): Promise<void> {
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const round = guard.begin({ scope: "trash-action", objectId: `restore:${item.id}` }, pointer);
    if (!round) return;
    setBusyId(item.id);
    setError(null);
    try {
      await api<{ ok: boolean }>(`/api/trash/${encodeURIComponent(item.id)}/restore`, {
        method: "POST",
      });
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setPendingConfirm(null);
      showToast(`已还原「${item.title}」`, "success");
      await loadTrash();
      onChanged?.();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "还原失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusyId(null);
    }
  }

  async function runPurge(
    target: TrashItemView | CorruptTrashRecord,
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const round = guard.begin({ scope: "trash-action", objectId: `purge:${target.id}` }, pointer);
    if (!round) return;
    setBusyId(target.id);
    setError(null);
    try {
      await api<{ ok: boolean }>(`/api/trash/${encodeURIComponent(target.id)}`, {
        method: "DELETE",
        body: jsonBody({ confirmed: true }),
      });
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setPendingConfirm(null);
      showToast(`已彻底删除「${target.title || target.id}」`, "info");
      await loadTrash();
      onChanged?.();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "彻底删除失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusyId(null);
    }
  }

  const items = data?.items ?? [];
  const corrupt = data?.corrupt ?? [];
  const retentionDays = data?.retentionDays ?? 30;

  return (
    <Modal open={open} title="回收站" onClose={() => { if (busyId === null) onClose(); }}>
      <div className="trash-modal-body">
        <div className="trash-toolbar">
          <div className="trash-tabs" role="tablist" aria-label="按类型筛选回收站">
            {KIND_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={kindFilter === tab.value}
                className={`btn btn-sm btn-outline trash-tab${kindFilter === tab.value ? " is-active" : ""}`}
                onClick={() => handleSelectKind(tab.value)}
                disabled={busyId !== null}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <span className="trash-retention-note">
            <ClockIcon size="xs" className="icon-baseline" /> 默认保留 {retentionDays} 天
          </span>
        </div>

        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <div className="stack-xs">
              <span>{error}</span>
              <div>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => void loadTrash()}
                  disabled={loading}
                >
                  <RefreshIcon size="sm" />
                  重试
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {loading && !data ? (
          <div className="stack-sm" aria-label="正在加载回收站">
            <div className="skeleton skeleton-xs" />
            <div className="skeleton skeleton-xs" />
          </div>
        ) : items.length === 0 && corrupt.length === 0 ? (
          <div className="empty-state empty-state-center">
            <p className="empty-text">回收站里空空的。删除的书籍、章节、剧情线或拆书记录会暂存在这里，方便随时找回。</p>
          </div>
        ) : (
          <>
            {items.length > 0 ? (
              <ul className="trash-list" aria-label="可还原的回收条目">
                {items.map((item) => {
                  const confirmingRestore =
                    pendingConfirm?.id === item.id && pendingConfirm.mode === "restore";
                  const confirmingPurge =
                    pendingConfirm?.id === item.id && pendingConfirm.mode === "purge";
                  const isBusy = busyId === item.id;
                  return (
                    <li key={item.id} className="trash-item" data-trash-book-id={item.bookId}>
                      <div className="trash-item-head">
                        <span className="chip chip-accent">{kindBadgeLabel(item.kind)}</span>
                        <span className="trash-item-title">{item.title || "未命名条目"}</span>
                        <span className="spacer" />
                        <span
                          className={`chip ${item.remainingDays <= 3 ? "chip-warning" : "chip-muted"}`}
                        >
                          剩余 {item.remainingDays} 天
                        </span>
                      </div>

                      {item.summary ? (
                        <p className="trash-item-summary">{item.summary}</p>
                      ) : null}

                      <div className="trash-item-meta">
                        <span>删除于 {formatDateTime(item.deletedAt)}</span>
                        <span>· {formatRelativeTime(item.deletedAt)}</span>
                      </div>

                      {confirmingRestore ? (
                        <div className="trash-confirm-box" role="region" aria-label="确认还原">
                          <span>确认要还原「{item.title}」吗？还原后会回到原来的位置。</span>
                          <div className="trash-confirm-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={(event) => void runRestore(item, event)}
                              disabled={busyId !== null}
                            >
                              <CheckIcon size="sm" />
                              {isBusy ? "正在还原…" : "确认还原"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline"
                              onClick={() => setPendingConfirm(null)}
                              disabled={busyId !== null}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : confirmingPurge ? (
                        <div className="trash-confirm-box is-danger" role="region" aria-label="确认彻底删除">
                          <span>
                            彻底删除「{item.title}」后将永久清除，无法再找回。确定继续吗？
                          </span>
                          <div className="trash-confirm-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={(event) => void runPurge(item, event)}
                              disabled={busyId !== null}
                            >
                              <CloseIcon size="sm" />
                              {isBusy ? "正在删除…" : "确认彻底删除"}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline"
                              onClick={() => setPendingConfirm(null)}
                              disabled={busyId !== null}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="trash-item-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => setPendingConfirm({ id: item.id, mode: "restore" })}
                            disabled={busyId !== null}
                          >
                            <RefreshIcon size="sm" />
                            还原
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => setPendingConfirm({ id: item.id, mode: "purge" })}
                            disabled={busyId !== null}
                          >
                            <CloseIcon size="sm" />
                            彻底删除
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="hint">当前筛选条件下没有正常回收条目。</p>
            )}

            {corrupt.length > 0 ? (
              <section className="trash-corrupt-section" aria-label="异常回收条目">
                <div className="trash-corrupt-title">
                  <WarningIcon size="md" />
                  <span>异常条目（已隔离，不影响正常列表 · {corrupt.length} 项）</span>
                </div>
                <ul className="trash-list">
                  {corrupt.map((record) => {
                    const confirmingPurge =
                      pendingConfirm?.id === record.id && pendingConfirm.mode === "purge";
                    const isBusy = busyId === record.id;
                    return (
                      <li key={record.id} className="trash-item trash-item-corrupt">
                        <div className="trash-item-head">
                          <span className="chip chip-danger">数据异常</span>
                          <span className="trash-item-title">{record.title || record.id}</span>
                        </div>
                        <p className="trash-item-summary">异常原因：{record.reason}</p>
                        {confirmingPurge ? (
                          <div className="trash-confirm-box is-danger" role="region" aria-label="确认彻底删除异常条目">
                            <span>彻底删除这条异常记录后无法恢复，确定继续吗？</span>
                            <div className="trash-confirm-actions">
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                onClick={(event) => void runPurge(record, event)}
                                disabled={busyId !== null}
                              >
                                <CloseIcon size="sm" />
                                {isBusy ? "正在删除…" : "确认彻底删除"}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-outline"
                                onClick={() => setPendingConfirm(null)}
                                disabled={busyId !== null}
                              >
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="trash-item-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => setPendingConfirm({ id: record.id, mode: "purge" })}
                              disabled={busyId !== null}
                            >
                              <CloseIcon size="sm" />
                              彻底删除
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
          </>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void loadTrash()}
            disabled={loading || busyId !== null}
          >
            <RefreshIcon size="sm" />
            刷新
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose} disabled={busyId !== null}>
            完成
          </button>
        </div>
      </div>
    </Modal>
  );
}
