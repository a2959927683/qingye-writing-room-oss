import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type {
  Chapter,
  ForeshadowingItem,
  ForeshadowingListResponse,
  ForeshadowingStatus,
  Framework,
} from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { actionGuard } from "../../lib/action-guard";
import { useBookEvents } from "../../lib/events";
import { errorMessage } from "../../lib/api";
import {
  createForeshadowingItem,
  deleteForeshadowingItem,
  fetchForeshadowing,
  updateForeshadowingItem,
} from "./foreshadowing-api";
import "./foreshadowing.css";

interface ForeshadowingPanelProps {
  bookId: string;
  lineId?: string;
  framework: Framework;
  chapterLabel?: string;
  currentChapterId?: string;
  onJumpChapter?: (chapterId: string) => void;
}

type FilterMode = "all" | "open" | "overdue" | "resolved" | "abandoned";

function flattenChapters(framework: Framework): Array<{ order: number; chapter: Chapter }> {
  const out: Array<{ order: number; chapter: Chapter }> = [];
  let idx = 0;
  for (const part of framework.parts) {
    for (const ch of part.chapters) {
      idx += 1;
      out.push({ order: idx, chapter: ch });
    }
  }
  return out;
}

export function ForeshadowingPanel({
  bookId,
  lineId,
  framework,
  chapterLabel,
  currentChapterId,
  onJumpChapter,
}: ForeshadowingPanelProps): ReactNode {
  const chapters = useMemo(() => flattenChapters(framework), [framework]);
  const [data, setData] = useState<ForeshadowingListResponse | null>(null);
  const chLabel = chapterLabel || data?.chapterLabel || "章";
  const chUnit = chLabel === "章" ? "章节" : chLabel;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterMode>("all");

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [plantedChapterId, setPlantedChapterId] = useState(
    currentChapterId || chapters[0]?.chapter.id || "",
  );
  const [plannedPayoffChapterId, setPlannedPayoffChapterId] = useState("");
  const [remindAfterChapters, setRemindAfterChapters] = useState(5);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const mountedRef = useRef(true);
  const scope = `foreshadowing:${bookId}:${lineId ?? "main"}`;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionGuard.invalidate(scope);
    };
  }, [scope]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchForeshadowing(bookId, {
        lineId,
      });
      setData(res);
    } catch (err) {
      setError(errorMessage(err, "伏笔与呼应列表加载失败"));
    } finally {
      setLoading(false);
    }
  }, [bookId, lineId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!plantedChapterId && (currentChapterId || chapters[0]?.chapter.id)) {
      setPlantedChapterId(currentChapterId || chapters[0]?.chapter.id || "");
    }
  }, [currentChapterId, chapters, plantedChapterId]);

  function openCreateForm() {
    setEditingId(null);
    setTitle("");
    setContent("");
    setPlantedChapterId(currentChapterId || chapters[0]?.chapter.id || "");
    setPlannedPayoffChapterId("");
    setRemindAfterChapters(5);
    setNote("");
    setShowForm(true);
    setError(null);
  }

  function openEditForm(item: ForeshadowingItem) {
    setEditingId(item.id);
    setTitle(item.title);
    setContent(item.content);
    setPlantedChapterId(item.plantedChapterId);
    setPlannedPayoffChapterId(item.plannedPayoffChapterId ?? "");
    setRemindAfterChapters(item.remindAfterChapters);
    setNote(item.note);
    setShowForm(true);
    setError(null);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) {
      setError("请填写标题");
      return;
    }
    if (!plantedChapterId) {
      setError("请选择埋设章");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      if (editingId) {
        await updateForeshadowingItem(
          bookId,
          editingId,
          {
            title: title.trim(),
            content: content.trim(),
            plantedChapterId,
            plannedPayoffChapterId: plannedPayoffChapterId || null,
            remindAfterChapters,
            note: note.trim(),
          },
          lineId,
        );
      } else {
        await createForeshadowingItem(
          bookId,
          {
            title: title.trim(),
            content: content.trim(),
            plantedChapterId,
            plannedPayoffChapterId: plannedPayoffChapterId || null,
            remindAfterChapters,
            note: note.trim(),
          },
          lineId,
        );
      }
      setShowForm(false);
      await load();
    } catch (err) {
      setError(errorMessage(err, "保存失败，请重试"));
    } finally {
      setSaving(false);
    }
  }

  async function runItemAction(
    item: ForeshadowingItem,
    event: MouseEvent<HTMLButtonElement> | undefined,
    fallbackError: string,
    work: () => Promise<void>,
  ): Promise<void> {
    if (busyIds.has(item.id)) return;
    const pointer = event?.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const round = actionGuard.begin({ scope, objectId: item.id }, pointer);
    if (!round) return;
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(item.id);
      return next;
    });
    setError(null);
    try {
      await work();
      if (mountedRef.current && actionGuard.isCurrent(round)) {
        await load();
      }
    } catch (err) {
      if (mountedRef.current && actionGuard.isCurrent(round)) {
        setError(errorMessage(err, fallbackError));
      }
    } finally {
      actionGuard.finish(round);
      if (mountedRef.current) {
        setBusyIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    }
  }

  async function handleStatusChange(
    item: ForeshadowingItem,
    status: ForeshadowingStatus,
    event?: MouseEvent<HTMLButtonElement>,
  ) {
    await runItemAction(item, event, "更新状态失败", () =>
      updateForeshadowingItem(
        bookId,
        item.id,
        {
          status,
          resolvedChapterId: status === "resolved" ? (currentChapterId || item.plannedPayoffChapterId || item.plantedChapterId) : null,
        },
        lineId,
      ).then(() => undefined),
    );
  }

  async function handleDelete(item: ForeshadowingItem, event?: MouseEvent<HTMLButtonElement>) {
    await runItemAction(item, event, "删除失败", () =>
      deleteForeshadowingItem(bookId, item.id, lineId),
    );
  }

  const label = data?.label || "伏笔";
  const items = data?.items ?? [];
  const filteredItems = items.filter((item) => {
    if (filter === "overdue") return item.status === "open" && item.overdue;
    if (filter === "all") return true;
    return item.status === filter;
  });

  useBookEvents({
    bookId,
    lineId,
    onEvent: (ev) => {
      if (ev.kind === "foreshadowing" || ev.kind === "framework") {
        void load();
      }
    },
    onResync: () => void load(),
  });

  if (loading && !data) {
    return <p className="meta-text">正在读取{label}记录…</p>;
  }

  if (data && !data.enabled) {
    return (
      <div className="fsh-panel">
        <p className="meta-text">
          当前文体模板暂未启用「{label}」追踪，可在文体模板管理中调整设置。
        </p>
      </div>
    );
  }

  return (
    <div className="fsh-panel">

      {error ? <p className="error-text" role="alert">{error}</p> : null}
      {data?.corruptFileError ? (
        <div className="fsh-corrupt" role="alert">{data.corruptFileError}</div>
      ) : null}
      {data?.corrupt.length ? (
        <div className="fsh-corrupt" role="alert">
          发现 {data.corrupt.length} 条损坏的{label}记录已自动隔离（原文件已保留不覆盖）：
          {data.corrupt.map((c) => (
            <div key={`${c.index}-${c.id ?? "bad"}`} className="mt-2">
              第 {c.index + 1} 条（{c.reason}）：<code>{c.raw.slice(0, 120)}</code>
            </div>
          ))}
        </div>
      ) : null}

      <div className="fsh-toolbar">
        <div className="fsh-filters" role="tablist" aria-label={`${label}筛选`}>
          {([
            ["all", `全部 (${items.length})`],
            ["open", `未回收 (${items.filter((i) => i.status === "open").length})`],
            ["overdue", `超期提醒 (${items.filter((i) => i.status === "open" && i.overdue).length})`],
            ["resolved", `已回收 (${items.filter((i) => i.status === "resolved").length})`],
            ["abandoned", `已放弃 (${items.filter((i) => i.status === "abandoned").length})`],
          ] as const).map(([key, text]) => (
            <button
              key={key}
              type="button"
              className={`fsh-filter-btn ${filter === key ? "is-active" : ""}`}
              onClick={() => setFilter(key)}
            >
              {text}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="btn btn-primary"
          onClick={openCreateForm}
          disabled={chapters.length === 0}
        >
          新增{label}
        </button>
      </div>

      {showForm ? (
        <form className="fsh-form" onSubmit={handleSave}>
          <label className="field">
            <span className="label">{label}标题</span>
            <input
              className="input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={`写清一条具体的${label}要点`}
              required
            />
          </label>
          <label className="field">
            <span className="label">说明与预期呼应</span>
            <textarea
              className="textarea"
              rows={2}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="怎么埋下、后续怎么接住或反转"
            />
          </label>
          <div className="fsh-form-row">
            <label className="field">
              <span className="label">埋设{chUnit}</span>
              <select
                className="select"
                value={plantedChapterId}
                onChange={(e) => setPlantedChapterId(e.target.value)}
              >
                {chapters.map((entry) => (
                  <option key={entry.chapter.id} value={entry.chapter.id}>
                    第 {entry.order} {chLabel} · {entry.chapter.title}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="label">计划回收{chUnit}（可选）</span>
              <select
                className="select"
                value={plannedPayoffChapterId}
                onChange={(e) => setPlannedPayoffChapterId(e.target.value)}
              >
                <option value="">暂不指定，按间隔{chLabel}数提醒</option>
                {chapters.map((entry) => (
                  <option key={entry.chapter.id} value={entry.chapter.id}>
                    第 {entry.order} {chLabel} · {entry.chapter.title}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="fsh-form-row">
            <label className="field">
              <span className="label">未指定回收{chLabel}时多少{chLabel}后提醒（1–100）</span>
              <input
                className="input"
                type="number"
                min={1}
                max={100}
                value={remindAfterChapters}
                onChange={(e) => setRemindAfterChapters(Math.max(1, Math.min(100, Number(e.target.value) || 5)))}
              />
            </label>
            <label className="field">
              <span className="label">备注</span>
              <input
                className="input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="补充注意事项"
              />
            </label>
          </div>
          <div className="fsh-actions">
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? "保存中…" : editingId ? "保存修改" : `保存${label}`}
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => setShowForm(false)}>
              取消
            </button>
          </div>
        </form>
      ) : null}

      {filteredItems.length === 0 ? (
        <p className="meta-text">
          {items.length === 0
            ? `还没有记录${label}。可以在写章时随手记下，防止写到后面忘掉前面埋的线。`
            : "当前筛选条件下没有记录。"}
        </p>
      ) : (
        <div className="fsh-list">
          {filteredItems.map((item) => {
            const isBusy = busyIds.has(item.id);
            return (
            <article
              key={item.id}
              className={`fsh-card ${item.status === "open" && item.overdue ? "is-overdue" : ""}`}
              aria-busy={isBusy}
            >
              <div className="fsh-card-head">
                <span className="fsh-card-title">{item.title}</span>
                <div className="fsh-badges">
                  {item.status === "open" && item.overdue ? (
                    <span className="fsh-badge is-overdue">已超期 {item.overdueChapters} {chLabel}</span>
                  ) : null}
                  {item.status === "resolved" ? (
                    <span className="fsh-badge is-resolved">已回收</span>
                  ) : item.status === "abandoned" ? (
                    <span className="fsh-badge">已放弃</span>
                  ) : (
                    <span className="fsh-badge">未回收</span>
                  )}
                </div>
              </div>
              {item.content ? <p className="meta-text">{item.content}</p> : null}
              <div className="fsh-meta">
                <span>
                  埋设：
                  {item.plantedChapterDeleted
                    ? `原埋设${chLabel}已删除`
                    : `第 ${item.plantedChapterNumber} ${chLabel}（${item.plantedChapterTitle}）`}
                </span>
                <span>
                  计划回收：
                  {item.plannedPayoffChapterDeleted
                    ? `原目标${chLabel}已删除（已回退按间隔提醒）`
                    : item.plannedPayoffChapterNumber
                      ? `第 ${item.plannedPayoffChapterNumber} ${chLabel}（${item.plannedPayoffChapterTitle}）`
                      : `埋设后 ${item.remindAfterChapters} ${chLabel}提醒`}
                </span>
                {item.resolvedChapterId ? (
                  <span>
                    实际回收：
                    {item.resolvedChapterDeleted
                      ? `原回收${chLabel}已删除`
                      : `第 ${item.resolvedChapterNumber} ${chLabel}`}
                  </span>
                ) : null}
              </div>
              {item.note ? <p className="meta-text">备注：{item.note}</p> : null}
              <div className="fsh-actions">
                {item.status === "open" ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={isBusy}
                    onClick={(event) => void handleStatusChange(item, "resolved", event)}
                  >
                    标记已回收
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={isBusy}
                    onClick={(event) => void handleStatusChange(item, "open", event)}
                  >
                    重设为未回收
                  </button>
                )}
                {item.status === "open" ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet"
                    disabled={isBusy}
                    onClick={(event) => void handleStatusChange(item, "abandoned", event)}
                  >
                    放弃这条
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={isBusy}
                  onClick={() => openEditForm(item)}
                >
                  编辑
                </button>
                {onJumpChapter && !item.plantedChapterDeleted ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet"
                    onClick={() => onJumpChapter(item.plantedChapterId)}
                  >
                    跳转埋设{chLabel}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={isBusy}
                  onClick={(event) => void handleDelete(item, event)}
                >
                  删除
                </button>
              </div>
            </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface ForeshadowingModalProps extends ForeshadowingPanelProps {
  open: boolean;
  label?: string;
  onClose: () => void;
}

export function ForeshadowingModal({
  open,
  label = "伏笔与呼应",
  onClose,
  ...rest
}: ForeshadowingModalProps): ReactNode {
  return (
    <Modal open={open} title={label} onClose={onClose}>
      <ForeshadowingPanel {...rest} />
    </Modal>
  );
}
