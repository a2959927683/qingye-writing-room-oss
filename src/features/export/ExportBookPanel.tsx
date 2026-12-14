import { useEffect, useRef, useState, type ReactNode } from "react";
import { BookOpenIcon, CheckIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { apiSessionRevision, getDeviceId, notifyUnauthorized } from "../../lib/api";
import { useBookEvents } from "../../lib/events";
import { listBookLines, type LineListEntry } from "../lines/lines-api";
import "./export-book.css";

type ExportFormat = "epub" | "docx" | "txt" | "backup";

const FORMAT_OPTIONS: ReadonlyArray<{
  format: ExportFormat;
  label: string;
  shortLabel: string;
  requiresDone: boolean;
}> = [
  { format: "epub", label: "导出 EPUB（.epub）", shortLabel: "EPUB", requiresDone: true },
  { format: "docx", label: "导出 Word（.docx）", shortLabel: "Word", requiresDone: true },
  { format: "txt", label: "导出分章 TXT（.zip）", shortLabel: "TXT", requiresDone: true },
  { format: "backup", label: "整书备份（.zip）", shortLabel: "备份", requiresDone: false },
];

function filenameFromDisposition(disposition: string | null, fallback: string): string {
  if (!disposition) return fallback;
  const starMatch = /filename\*=UTF-8''([^;\s]+)/i.exec(disposition);
  if (starMatch?.[1]) {
    try {
      return decodeURIComponent(starMatch[1]);
    } catch {
      return fallback;
    }
  }
  const plainMatch = /filename="?([^";]+)"?/i.exec(disposition);
  return plainMatch?.[1]?.trim() || fallback;
}

type ExportLine = Pick<LineListEntry, "id" | "name" | "doneChapterCount" | "isOfficial">;

interface ExportProps {
  bookId: string;
  bookTitle: string;
  deviceLineId: string;
  variant?: "full" | "compact";
}

export function exportPlan(
  bookId: string,
  lines: readonly ExportLine[],
  deviceLineId: string,
  selectedLineId: string | null,
) {
  // Only the initial default follows the official line. Never substitute another
  // manuscript when an explicitly selected line disappears.
  const id = selectedLineId ?? lines.find(line => line.isOfficial)?.id ?? deviceLineId;
  const target = lines.find(line => line.id === id);
  const actions = FORMAT_OPTIONS.map(item => ({
    ...item,
    url: target && (!item.requiresDone || target.doneChapterCount > 0)
      ? `/api/books/${bookId}/export?${new URLSearchParams({ format: item.format, line: target.id })}`
      : null,
  }));
  return { target, actions };
}

export function BookExport(props: ExportProps): ReactNode {
  const { bookId, deviceLineId } = props;
  const [lines, setLines] = useState<ExportLine[] | null>(null);
  const [selectedLineId, setSelectedLineId] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(current => current + 1);

  useBookEvents({
    bookId, lineId: deviceLineId,
    onEvent: ({ kind }) => {
      if (kind === "line" || kind === "framework" || kind === "trash") refresh();
    },
    onResync: refresh,
  });

  useEffect(() => {
    let current = true;
    void listBookLines(bookId).then(
      next => { if (current) setLines(next); },
      () => { if (current) setLines([]); },
    );
    return () => { current = false; };
  }, [bookId, deviceLineId, revision]);

  if (!lines) return <span className="export-book-note" role="status">正在读取导出剧情线…</span>;
  if (!lines.length) {
    return <button type="button" className="btn btn-sm btn-outline" onClick={refresh}>无法读取导出剧情线，重试</button>;
  }
  return (
    <ExportBookPanel {...props} lines={lines} selectedLineId={selectedLineId} onSelectLine={setSelectedLineId} />
  );
}

export function ExportBookPanel({
  bookId, bookTitle, deviceLineId, lines, selectedLineId, onSelectLine, variant = "full",
}: ExportProps & {
  lines: readonly ExportLine[];
  selectedLineId: string | null;
  onSelectLine: (lineId: string) => void;
}): ReactNode {
  const [downloading, setDownloading] = useState<{
    format: ExportFormat;
    lineId: string;
    lines: readonly ExportLine[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const { showToast } = useToast();
  const choices = downloading?.lines ?? lines;
  const { target, actions } = exportPlan(bookId, choices, deviceLineId, downloading?.lineId ?? selectedLineId);

  async function triggerExport({ format, url: requestUrl }: typeof actions[number]): Promise<void> {
    if (busyRef.current || !target || !requestUrl) return;
    busyRef.current = true;
    const session = apiSessionRevision();
    setDownloading({ format, lineId: target.id, lines });
    setError(null);
    try {
      const response = await fetch(requestUrl, {
        headers: { "X-Device-Id": getDeviceId() },
        cache: "no-store",
      });
      if (session !== apiSessionRevision()) return;
      if (response.status === 401) {
        notifyUnauthorized();
        return;
      }
      if (!response.ok) {
        let message = "导出失败，请稍后重试";
        try {
          const parsed = (await response.json()) as { error?: { message?: string } };
          if (parsed?.error?.message) message = parsed.error.message;
        } catch {

        }
        throw new Error(message);
      }
      const blob = await response.blob();

      if (session !== apiSessionRevision()) return;
      if (!blob.size || /^(?:application\/json|text\/html)/i.test(blob.type)) {
        throw new Error("没有收到可用的导出文件，请重试");
      }
      const fallbackName = format === "backup"
        ? `${bookTitle || "作品"}-整书备份.zip`
        : format === "txt"
          ? `${bookTitle || "作品"}-章节文本.zip`
          : `${bookTitle || "作品"}.${format}`;
      const filename = filenameFromDisposition(response.headers.get("Content-Disposition"), fallbackName);
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = filename;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
      showToast(`已生成下载：${filename}（剧情线：${target.name}）`, "success");
    } catch (caught) {
      if (session !== apiSessionRevision()) return;
      const msg = caught instanceof TypeError ? "下载中断，请检查网络后重试"
        : caught instanceof Error ? caught.message : "导出没有成功，请稍后再试";
      setError(msg);
      showToast(msg, "error");
    } finally {
      setDownloading(null);
      busyRef.current = false;
    }
  }

  const compact = variant === "compact";
  return (
    <section className={compact ? "export-book-inline" : "export-book-panel"} aria-label="导出成书与整书备份">
      {!compact && (
        <div className="export-book-head">
          <h2 className="export-book-title">
            <BookOpenIcon size="md" className="icon-baseline" /> 导出成书与整书备份
          </h2>
          <p className="export-book-note">
            成书只收录所选剧情线已写完的正文。整书备份也包含已保存的未完稿正文，不含其他剧情线、存档历史、数据库或密钥。
          </p>
        </div>
      )}
      <div className="export-book-target">
        <label className="export-book-label">
          导出剧情线
          <select
            className="select"
            aria-label="导出剧情线"
            title={target?.name}
            value={target?.id ?? ""}
            disabled={downloading !== null}
            onChange={event => {
              if (busyRef.current) return;
              setError(null);
              onSelectLine(event.target.value);
            }}
          >
            {!target && <option value="" disabled>剧情线已不可用，请重选</option>}
            {choices.map(line => (
              <option key={line.id} value={line.id}>
                {line.name}{line.isOfficial ? "（正式版）" : line.id === deviceLineId ? "（当前）" : ""}
              </option>
            ))}
          </select>
        </label>
        {target && <span className="export-book-note" role="status">已写完 {target.doneChapterCount} 章</span>}
      </div>
      {!compact && target?.doneChapterCount === 0 && (
        <p className="export-book-note">这条线还没有写完的章节，可以先做整书备份。</p>
      )}
      {error && (
        <div className={compact ? "export-inline-error" : "alert alert-error"} role="alert">
          <WarningIcon size="md" className="alert-icon" />
          <span>{error}</span>
        </div>
      )}
      <div className={compact ? "export-book-formats" : "export-book-actions"}>
        {actions.map(item => {
          const busy = downloading?.format === item.format;
          return (
            <button
              key={item.format}
              type="button"
              className={compact ? "btn btn-sm btn-quiet export-dropdown-item" :
                `btn btn-sm ${item.format === "backup" ? "btn-outline" : "btn-primary"}`}
              disabled={downloading !== null || !item.url}
              aria-label={item.label}
              title={!target ? "请重新选择导出剧情线" : !item.url ? "写完至少一章后再导出" : item.label}
              onClick={() => void triggerExport(item)}
            >
              {busy ? <span className="spinner" /> : !compact && <CheckIcon size="sm" />}
              <span>{busy ? "生成中…" : compact ? item.shortLabel : item.label}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
