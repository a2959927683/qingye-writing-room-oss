import type {
  AsOfResponse,
  MemoryChapterStatus,
  MemoryChapterView,
} from "../../shared/types";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { formatCount } from "../lib/format";
import { Link } from "../lib/router";
import { ChevronDownIcon, MemoryIcon, RefreshIcon } from "./icons";
import { quoteForDisplay } from "../../shared/text";

export function AsOfPanel({
  bookId,
  chapters,
  onChanged,
}: {
  bookId: string;
  chapters: MemoryChapterStatus[];

  onChanged?: () => void;
}): ReactNode {
  const [chapterNo, setChapterNo] = useState(() =>
    chapters.length > 0 ? String(chapters[chapters.length - 1]!.chapterNumber) : "1",
  );
  const userEditedRef = useRef(false);
  const autoInitializedRef = useRef(chapters.length > 0);
  const queriedChapter = useRef<string | null>(null);
  const [result, setResult] = useState<AsOfResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [resultOpen, setResultOpen] = useState(true);

  useEffect(() => {
    if (chapters.length === 0 || userEditedRef.current || autoInitializedRef.current) return;
    autoInitializedRef.current = true;
    setChapterNo(String(chapters[chapters.length - 1]!.chapterNumber));
  }, [chapters]);

  async function query(at: string): Promise<void> {
    const value = at.trim();
    if (!value) {
      setError("要看第几章？填一个章号");
      return;
    }
    const reference = chapters.find((chapter) => chapter.chapterId === value || String(chapter.chapterNumber) === value);
    const id = reference?.chapterId ?? value;
    setBusy(true);
    setError(null);
    try {
      const data = await api<AsOfResponse>(
        `/api/books/${bookId}/memory/as-of?chapter=${encodeURIComponent(id)}`,
      );
      queriedChapter.current = reference?.chapterId ?? null;
      setResult(data);
      setResultOpen(true);
      setChapterNo(String(data.chapterNumber));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "这一章查不了，请稍后再试");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(recordId: string): Promise<void> {
    if (busyId) return;
    setBusyId(recordId);
    try {
      await api(`/api/books/${bookId}/memory/records/${recordId}/revoke`, { method: "POST" });
      await query(queriedChapter.current ?? chapterNo);
      onChanged?.();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "撤销没有成功");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="asof-panel glass" aria-label="第 N 章时的状态">
      <div className="asof-head">
        <div className="asof-copy">
          <span className="eyebrow">查状态</span>
          <p className="asof-lead" id="asof-hint">
            按章号回看人物与物品当时状态（含该章及之前生效记录{chapters.length > 0 ? `，全书共 ${formatCount(chapters.length)} 章` : ""}）
          </p>
        </div>
        <span className="spacer" />
        <form
          className="asof-form"
          onSubmit={(event) => {
            event.preventDefault();
            void query(chapterNo);
          }}
        >
          <label className="asof-label" htmlFor="asof-chapter">
            第
          </label>
          <input
            id="asof-chapter"
            className="input asof-input"
            inputMode="numeric"
            value={chapterNo}
            onChange={(event) => {
              userEditedRef.current = true;
              setChapterNo(event.target.value);
            }}
            aria-describedby="asof-hint"
          />
          <span className="asof-label">章时</span>
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
            {busy ? <span className="spinner" /> : null}
            {busy ? "正在查…" : "查"}
          </button>
        </form>
      </div>
      {error ? (
        <div className="alert alert-error" role="alert">
          <span>{error}</span>
        </div>
      ) : null}
      {result ? (
        result.entries.length === 0 ? (
          <p className="asof-empty">第 {result.chapterNumber} 章时还没有记下任何状态。</p>
        ) : (
          <div className="asof-result">
            <div className="asof-result-head">
              <span className="hint">
                第 {result.chapterNumber} 章时共 {result.entries.length} 条
              </span>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-sm btn-quiet"
                onClick={() => setResultOpen((value) => !value)}
                aria-expanded={resultOpen}
                aria-controls="asof-result-list"
              >
                {resultOpen ? "收起结果" : "展开结果"}
              </button>
            </div>
            {resultOpen ? (
              <ul className="asof-list" id="asof-result-list">
                {result.entries.map((entry) => (
                  <li className="asof-item" key={entry.recordId}>
                    <div className="asof-item-head">
                      <span className="asof-subject">{entry.subject}</span>
                      <span className="chip chip-tight">{entry.category}</span>
                      <span className="asof-from">
                        从第 {entry.chapterNumber} 章{entry.chapterTitle ? `《${entry.chapterTitle}》` : ""}起
                      </span>
                      <span className="spacer" />
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet"
                        onClick={() => void revoke(entry.recordId)}
                        disabled={busyId === entry.recordId}
                      >
                        撤销这条
                      </button>
                    </div>
                    <p className="asof-content">{entry.content}</p>
                    <p className="asof-quote">{quoteForDisplay(entry.quote).slice(0, 90)}</p>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        )
      ) : null}
    </section>
  );
}

export interface ChapterMemoryStripProps {
  compact?: boolean;
  bookId: string;
  chapterStatus: "draft" | "done";
  memoryView: MemoryChapterView | null;
  memoryError: string | null;
  redoBusy: boolean;
  confirmBusy?: boolean;
  onRedo: () => void;
  onConfirmPending?: () => void;
}

export function ChapterMemoryStrip({
  compact = false,
  bookId,
  chapterStatus,
  memoryView,
  memoryError,
  redoBusy,
  confirmBusy = false,
  onRedo,
  onConfirmPending,
}: ChapterMemoryStripProps): ReactNode {
  const status = memoryView?.status;
  const notDone = chapterStatus !== "done";
  const active = status?.activeCount ?? 0;
  const pendingRecords = (memoryView?.records ?? []).filter((record) => record.status === "pending_review");
  const pending = status?.pendingCount ?? pendingRecords.length;
  const running = status?.status === "running" || status?.status === "queued";
  const failed = status?.status === "failed" || status?.status === "interrupted";

  const summary = running ? (status?.status === "queued" ? "排队中" : "正在记")
    : failed ? "没记上"
    : active > 0 ? `记了 ${active} 条`
    : notDone ? "写完才记" : "还没记";

  if (compact && !failed && !memoryError && pending === 0) {
    return (
      <details className="memory-strip memory-strip--compact">
        <summary>
          <MemoryIcon size="sm" /><span>本章记忆</span>
          <span>{status?.status === "complete" && !active ? "这一章没有新的确定事实要记。" : summary}</span>
          <ChevronDownIcon size="sm" />
        </summary>
        <p className="memory-strip-note">标为写完后，后台会记录本章新增的事实。</p>
        <Link className="rail-link" to={`/books/${bookId}/memory`}>打开记忆本</Link>
      </details>
    );
  }

  return (
    <div className="memory-strip">
      <div className="memory-strip-head">
        <MemoryIcon size="md" />
        <span className="memory-strip-title">记忆本</span>
        <span className="spacer" />
        <span className={running ? "chip chip-accent" : failed ? "chip chip-danger" : active ? "chip chip-success" : "chip"}>
          {running && <><span className="deco deco-memory status-deco" aria-hidden="true" /><span className="spinner" /></>}
          {summary}
        </span>
      </div>
      {memoryError ? (
        <p className="memory-strip-note memory-strip-error" role="alert">{memoryError}</p>
      ) : notDone ? (
        <p className="memory-strip-note">
          这一章还没标为写完。采纳 AI 的草稿或点“本章写完”，后台会自动记入记忆本。
        </p>
      ) : pending > 0 ? (
        <>
          <p className="memory-strip-note memory-strip-warning">
            有 {pending} 条核对没通过，放进了“待你看”，暂不生效。
          </p>
          {pendingRecords.length > 0 ? (
            <ul className="memory-strip-reasons" aria-label="待确认原因">
              {pendingRecords.slice(0, 3).map((record) => (
                <li key={record.id}>
                  <strong>{record.subject}</strong>：{record.checkNote || "核对没通过"}
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : failed && status?.error ? (
        <p className="memory-strip-note memory-strip-error" role="alert">
          {status.error.message}
        </p>
      ) : active > 0 ? (
        <p className="memory-strip-note">这一章已经记下，写下一章时会带上。</p>
      ) : status?.status === "complete" ? (
        <p className="memory-strip-note">这一章没有新的确定事实要记。</p>
      ) : null}
      <div className="memory-strip-actions">
        {chapterStatus === "done" ? (
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={onRedo}
            disabled={redoBusy || running}
          >
            {redoBusy || running ? <span className="spinner" /> : <RefreshIcon size="md" />}
            {running ? "正在记…" : "重记这一章"}
          </button>
        ) : null}
        {pending > 0 && onConfirmPending ? (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={onConfirmPending}
            disabled={confirmBusy}
          >
            {confirmBusy ? <span className="spinner" /> : null}
            全部确认生效
          </button>
        ) : null}
        {pending > 0 ? (
          <Link to={`/books/${bookId}/memory?pending=1`} className="btn btn-sm btn-outline">
            查看待确认 ({pending})
          </Link>
        ) : null}
        <Link to={`/books/${bookId}/memory`} className="btn btn-sm btn-quiet">
          <MemoryIcon size="md" />
          打开记忆本
        </Link>
      </div>
    </div>
  );
}
