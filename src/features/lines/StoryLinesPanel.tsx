import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { StoryLine, StoryLineSummary } from "../../../shared/story-lines";
import { ChevronDownIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { ApiError } from "../../lib/api";
import { matchRoute, useLocation } from "../../lib/router";
import "./story-lines.css";

const LineMergeModal = lazy(() =>
  import("../line-merge/LineMergeModal").then((m) => ({ default: m.LineMergeModal })),
);

type LineListEntry = StoryLineSummary & { sourceLineName?: string; forkChapterNumber?: number };

export interface StoryLinesPanelProps {
  bookId?: string;
  activeLineId: string;
  activeLineName?: string;
  refreshKey?: number;

  requestedDelete?: StoryLine;
  onDeleteRequestHandled?: () => void;
  list: () => Promise<LineListEntry[]>;
  switchTo: (lineId: string) => Promise<unknown>;
  rename: (lineId: string, name: string) => Promise<unknown>;
  deleteLine: (lineId: string, confirmed: true) => Promise<unknown>;
  setOfficial?: (lineId: string) => Promise<unknown>;
  onOpenCompare?: () => void;
}

type LineAction = { type: "rename" | "delete"; line: StoryLine };

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

export function StoryLinesPanel({
  bookId, activeLineId, activeLineName, refreshKey, requestedDelete, onDeleteRequestHandled,
  list, switchTo, rename, deleteLine, setOfficial, onOpenCompare,
}: StoryLinesPanelProps) {
  const route = matchRoute(useLocation());
  const resolvedBookId = bookId ?? ("bookId" in route ? route.bookId : undefined);
  const [open, setOpen] = useState(false);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [lines, setLines] = useState<LineListEntry[]>([]);
  const [action, setAction] = useState<LineAction | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const fromExternalRef = useRef(false);
  const listRef = useRef(list);
  listRef.current = list;
  const listGeneration = useRef(0);
  const opGeneration = useRef(0);
  const load = useCallback(async () => {
    const id = ++listGeneration.current;
    setLoading(true);
    setError("");
    try {
      const data = await listRef.current();
      if (id === listGeneration.current) setLines(data);
    } catch (failure) {
      if (id === listGeneration.current) setError(messageOf(failure, "剧情线列表暂时读不了，请重试。"));
    } finally {
      if (id === listGeneration.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    if (open) void load();
    return () => { listGeneration.current += 1; };
  }, [load, open, refreshKey]);
  useEffect(() => () => { opGeneration.current += 1; }, []);

  useEffect(() => {
    if (!requestedDelete) return;
    opGeneration.current += 1;
    pendingRef.current = false;
    setPending(false);
    fromExternalRef.current = true;
    setError("");
    setAction({ type: "delete", line: requestedDelete });
    setOpen(true);
    onDeleteRequestHandled?.();
  }, [requestedDelete, onDeleteRequestHandled]);

  const close = () => {
    opGeneration.current += 1;
    pendingRef.current = false;
    setPending(false);
    if (action) {
      setAction(null);
      setError("");
      if (fromExternalRef.current) {
        fromExternalRef.current = false;
        setOpen(false);
      }
    } else {
      setOpen(false);
    }
  };

  const run = async (operation: () => Promise<unknown>, fallback: string, keepOpen: boolean) => {
    if (pendingRef.current) return;
    const generation = ++opGeneration.current;
    pendingRef.current = true;
    setPending(true);
    setError("");
    try {
      await operation();
      if (generation !== opGeneration.current) return;
      setAction(null);
      const stayOpen = keepOpen && !fromExternalRef.current;
      fromExternalRef.current = false;
      if (stayOpen) await load();
      else setOpen(false);
    } catch (failure) {
      if (generation === opGeneration.current) {
        setError(messageOf(failure, fallback));
      }
    } finally {
      if (generation === opGeneration.current) {
        pendingRef.current = false;
        setPending(false);
      }
    }
  };

  const currentName = activeLineName ?? lines.find(({ id }) => id === activeLineId)?.name;
  const triggerLabel = currentName ?? (activeLineId === "main" ? "主线" : "剧情线");
  const triggerAriaLabel = currentName
    ? "当前剧情线：" + currentName
    : activeLineId === "main"
      ? "当前剧情线：主线"
      : "剧情线";
  return (
    <>
      <button type="button" className="btn btn-sm btn-quiet story-line-trigger" title={triggerLabel} onClick={() => {
        opGeneration.current += 1;
        pendingRef.current = false;
        setPending(false);
        fromExternalRef.current = false;
        setAction(null);
        setError("");
        setOpen(true);
      }}
        aria-haspopup="dialog" aria-label={triggerAriaLabel}>
        <span>{triggerLabel}</span>
        <ChevronDownIcon size="xs" />
      </button>
      <Modal open={open} title={action?.type === "delete" ? "删除剧情线" : action?.type === "rename" ? "改名" : "剧情线"} onClose={close}>
        <div className="story-line-panel" aria-busy={pending || loading}>
          {error && <p className="story-line-error" role="alert">{error}</p>}
          {action?.type === "rename" && (
            <form className="story-line-form" onSubmit={(event) => {
              event.preventDefault();
              void run(() => rename(action.line.id, name), "剧情线名称没有保存，请重试。", true);
            }}>
              <label htmlFor="story-line-name">剧情线名称</label>
              <input id="story-line-name" className="input" name="name" value={name} maxLength={80} required
                disabled={pending} onChange={(event) => setName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
                    event.preventDefault();
                  }
                }} />
              <div className="story-line-actions">
                <button type="button" className="btn btn-quiet" onClick={close}>取消</button>
                <button type="submit" className="btn btn-primary" disabled={pending || !name.trim()}>保存名称</button>
              </div>
            </form>
          )}
          {action?.type === "delete" && (
            <>
              <p>删除「{action.line.name}」？这条线的待定清单会过期，正在使用它的设备会切到另一条线。</p>
              <div className="story-line-actions">
                <button type="button" className="btn btn-quiet" onClick={close}>取消</button>
                <button type="button" className="btn story-line-delete" disabled={pending}
                  onClick={() => void run(() => deleteLine(action.line.id, true), "剧情线没有删除，请重试。", true)}>确认删除</button>
              </div>
            </>
          )}
          {!action && (
            <>
              {loading && lines.length === 0 && <p role="status">正在读取剧情线…</p>}
              {!loading && error && <button type="button" className="btn btn-quiet" onClick={() => void load()}>重新读取</button>}
              {!loading && !error && lines.length === 0 && <p>这本书还没有可用的剧情线。</p>}
              {(onOpenCompare || resolvedBookId) && (
                <div className="story-line-actions">
                  {onOpenCompare && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline"
                      onClick={() => {
                        setOpen(false);
                        onOpenCompare();
                      }}
                    >
                      版本并排对比
                    </button>
                  )}
                  {resolvedBookId && (
                    <button
                      type="button"
                      className="btn btn-sm btn-outline"
                      disabled={lines.length < 2}
                      title={lines.length < 2 ? "至少需要两条剧情线才能跨线合并" : undefined}
                      onClick={() => {
                        setOpen(false);
                        setMergeOpen(true);
                      }}
                    >
                      跨线合并
                    </button>
                  )}
                </div>
              )}
              <ul className="story-line-list">
                {lines.map((line) => {
                  const current = line.id === activeLineId;
                  const sourceName = line.sourceLineName ?? lines.find(({ id }) => id === line.sourceLineId)?.name;
                  const branchChapter = line.forkChapterNumber ? "第 " + line.forkChapterNumber + " 章" : "";
                  const origin = line.sourceLineId
                    ? "分自" + (sourceName ? "「" + sourceName + "」" : "已归档的原线") + branchChapter
                    : "建书时创建";
                  return (
                    <li key={line.id} className="story-line-row">
                      <div>
                        <strong>{line.name}</strong>
                        {current && <span className="story-line-current">当前</span>}
                        {line.isOfficial && <span className="chip chip-accent">正式版</span>}
                      </div>
                      <p>{origin} · {dateFormat.format(new Date(line.createdAt))} · 写完 {line.doneChapterCount} 章</p>
                      <div className="story-line-actions">
                        <button type="button" className="btn btn-quiet" disabled={pending || loading || current}
                          onClick={() => void run(() => switchTo(line.id), "没有切换剧情线，请重试。", false)}>切换</button>
                        {setOfficial && (
                          <button type="button" className="btn btn-quiet" disabled={pending || loading || Boolean(line.isOfficial)}
                            onClick={() => void run(() => setOfficial(line.id), "未能设为正式版，请重试。", true)}>
                            {line.isOfficial ? "已是正式版" : "设为正式版"}
                          </button>
                        )}
                        <button type="button" className="btn btn-quiet" disabled={pending || loading}
                          onClick={() => { setName(line.name); setError(""); setAction({ type: "rename", line }); }}>改名</button>
                        <button type="button" className="btn btn-quiet" disabled={pending || loading || lines.length < 2}
                          title={lines.length < 2 ? "至少保留一条剧情线" : undefined}
                          onClick={() => { setError(""); setAction({ type: "delete", line }); }}>删除</button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      </Modal>
      {mergeOpen && resolvedBookId ? (
        <Suspense fallback={null}>
          <LineMergeModal
            open={mergeOpen}
            bookId={resolvedBookId}
            activeLineId={activeLineId}
            lines={lines}
            onClose={() => setMergeOpen(false)}
            onMerged={() => {
              void load();
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export function StoryLineOpenedNotice({ line, onStay, onStayConflict, onDismiss }: {
  line: StoryLine;
  onStay: (lineId: string) => Promise<unknown>;
  onStayConflict?: (lineId: string) => void;
  onDismiss: () => void;
}) {
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [hasConflict, setHasConflict] = useState(false);
  async function stay() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    setHasConflict(false);
    try {
      await onStay(line.id);
      onDismiss();
    } catch (failure) {
      if (failure instanceof ApiError && failure.code === "line_stay_conflict") {
        setHasConflict(true);
        setError(failure.message || "原线也有新改动，请对比合并后再回填。");
        onStayConflict?.(line.id);
      } else {
        setError(messageOf(failure, "没有回填，两条剧情线都已保留。"));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  return (
    <section className="story-line-notice" aria-label="剧情线通知">
      <p role="status">已开新线「{line.name}」，原线不变。</p>
      {error && <p className="story-line-error" role="alert">{error}</p>}
      <div className="story-line-actions">
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={() => void stay()}>留在原线</button>
        {hasConflict && onStayConflict ? (
          <button type="button" className="btn btn-sm btn-primary" onClick={() => onStayConflict(line.id)}>可视化对比合并</button>
        ) : null}
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={onDismiss}>关闭提示</button>
      </div>
    </section>
  );
}
