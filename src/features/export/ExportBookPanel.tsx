import { useRef, useState, type ReactNode } from "react";
import { BookOpenIcon, CheckIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { apiSessionRevision, getDeviceId, notifyUnauthorized } from "../../lib/api";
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

export function ExportBookPanel({
  bookId,
  bookTitle,
  doneChapterCount,
  variant = "full",
}: {
  bookId: string;
  bookTitle: string;
  doneChapterCount: number;
  variant?: "full" | "compact";
}): ReactNode {
  const [downloading, setDownloading] = useState<ExportFormat | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const { showToast } = useToast();

  async function triggerExport(format: ExportFormat): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    const session = apiSessionRevision();
    setDownloading(format);
    setError(null);
    try {
      const response = await fetch(`/api/books/${bookId}/export?format=${format}`, {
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
      showToast(`已生成下载：${filename}`, "success");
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

  if (variant === "compact") {
    return (
      <section className="export-book-inline" aria-label="导出成书与整书备份">
        <span className="export-book-label">导出</span>
        <div className="export-book-formats">
          {FORMAT_OPTIONS.map((item) => {
            const disabled = downloading !== null || (item.requiresDone && doneChapterCount === 0);
            const title = item.requiresDone && doneChapterCount === 0
              ? "写完至少一章后再导出"
              : item.label;
            return (
              <button
                key={item.format}
                type="button"
                className="btn btn-sm btn-quiet export-dropdown-item"
                disabled={disabled}
                aria-label={item.label}
                title={title}
                onClick={() => void triggerExport(item.format)}
              >
                {downloading === item.format ? (
                  <span className="spinner" />
                ) : null}
                <span>{downloading === item.format ? "生成中…" : item.shortLabel}</span>
              </button>
            );
          })}
        </div>
      </section>
    );
  }

  return (
    <section className="export-book-panel" aria-label="导出成书与整书备份">
      <div className="export-book-head">
        <h2 className="export-book-title">
          <BookOpenIcon size="md" className="icon-baseline" /> 导出成书与整书备份
        </h2>
        <p className="export-book-note">
          只导出当前剧情线已采纳并写完的正式正文，不包含未采纳草稿。整书备份仅含书内容文件，不含内部仓库、数据库或密钥。
        </p>
        {doneChapterCount === 0 ? (
          <p className="export-book-note">还没有写完并采纳的章节，可先导出整书备份，写完一章后再导出成书。</p>
        ) : null}
      </div>

      {error ? (
        <div className="alert alert-error" role="alert">
          <WarningIcon size="md" className="alert-icon" />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="export-book-actions">
        {FORMAT_OPTIONS.map((item) => {
          const disabled = downloading !== null || (item.requiresDone && doneChapterCount === 0);
          return (
            <button
              key={item.format}
              type="button"
              className={`btn btn-sm ${item.format === "backup" ? "btn-outline" : "btn-primary"}`}
              disabled={disabled}
              onClick={() => void triggerExport(item.format)}
            >
              {downloading === item.format ? <span className="spinner" /> : <CheckIcon size="sm" />}
              {downloading === item.format ? "正在生成…" : item.label}
            </button>
          );
        })}
      </div>
    </section>
  );
}
