import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  DECONSTRUCT_LIMITS,
  type DeconstructSourceFormat,
} from "../../../shared/deconstruct";
import { Modal } from "../../components/Modal";
import { FileTextIcon, WarningIcon } from "../../components/icons";
import { api, errorMessage } from "../../lib/api";
import { formatCount } from "../../lib/format";
import {
  importDeconstructWork,
  type ImportDeconstructWorkResponse,
} from "./deconstruct-api";

interface GenreOption {
  id: string;
  name: string;
}

const FALLBACK_GENRES: GenreOption[] = [
  { id: "novel", name: "小说" },
  { id: "essay", name: "散文 / 随笔" },
  { id: "nonfiction", name: "纪实 / 非虚构" },
];

const ENCODING_OPTIONS = [
  { value: "", label: "自动检测（UTF-8 / GB18030 / UTF-16）" },
  { value: "utf-8", label: "UTF-8" },
  { value: "gb18030", label: "GB18030 / GBK" },
  { value: "utf-16le", label: "UTF-16LE" },
] as const;

export interface DeconstructImportModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (result: ImportDeconstructWorkResponse) => void;
  defaultGenreId?: string;
}

function detectFormat(filename: string): DeconstructSourceFormat | null {
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith(".txt")) return "txt";
  if (lower.endsWith(".epub")) return "epub";
  return null;
}

function stripFileExtension(filename: string): string {
  return filename.replace(/\.(txt|epub)$/i, "").trim();
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function DeconstructImportModal({
  open,
  onClose,
  onImported,
  defaultGenreId = "novel",
}: DeconstructImportModalProps): ReactNode {
  const fileInputId = useId();
  const titleInputId = useId();
  const authorInputId = useId();
  const genreSelectId = useId();
  const encodingSelectId = useId();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [genres, setGenres] = useState<GenreOption[]>(FALLBACK_GENRES);
  const [file, setFile] = useState<File | null>(null);
  const [format, setFormat] = useState<DeconstructSourceFormat | null>(null);
  const [title, setTitle] = useState("");
  const [titleTouched, setTitleTouched] = useState(false);
  const [author, setAuthor] = useState("");
  const [genreId, setGenreId] = useState(defaultGenreId);
  const [encoding, setEncoding] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let active = true;
    void api<{ genres: GenreOption[] }>("/api/genres")
      .then(({ genres: list }) => {
        if (!active || !Array.isArray(list) || list.length === 0) return;
        setGenres(list);
        setGenreId((prev) =>
          list.some((item) => item.id === prev) ? prev : list[0]?.id ?? prev,
        );
      })
      .catch(() => {
        if (active) setGenres(FALLBACK_GENRES);
      });
    return () => {
      active = false;
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      abortRef.current = null;
      setFile(null);
      setFormat(null);
      setTitle("");
      setTitleTouched(false);
      setAuthor("");
      setGenreId(defaultGenreId);
      setEncoding("");
      setDragOver(false);
      setSubmitting(false);
      setError(null);
    }
  }, [open, defaultGenreId]);

  function handleSelectFile(picked: File | null): void {
    if (!picked) return;
    const detected = detectFormat(picked.name);
    if (!detected) {
      setError("仅支持本地 .txt 或 .epub 书稿文件");
      return;
    }
    if (picked.size <= 0) {
      setError("所选文件为空，请重新选择有效书稿");
      return;
    }
    if (picked.size > DECONSTRUCT_LIMITS.maxUploadBytes) {
      const limitMb = Math.round(DECONSTRUCT_LIMITS.maxUploadBytes / (1024 * 1024));
      setError(`文件超过 ${limitMb} MB 上限，请拆分后再导入`);
      return;
    }
    setError(null);
    setFile(picked);
    setFormat(detected);
    if (!titleTouched || !title.trim()) {
      setTitle(stripFileExtension(picked.name));
    }
  }

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>): void {
    handleSelectFile(event.target.files?.[0] ?? null);
    event.target.value = "";
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    if (!submitting) setDragOver(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragOver(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragOver(false);
    if (submitting) return;
    handleSelectFile(event.dataTransfer.files?.[0] ?? null);
  }

  function handleTextKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
      event.preventDefault();
    }
  }

  function handleClearFile(): void {
    if (submitting) return;
    setFile(null);
    setFormat(null);
    setError(null);
  }

  function handleClose(): void {
    if (submitting) {
      abortRef.current?.abort();
      abortRef.current = null;
    }
    onClose();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    if (!file || !format) {
      setError("请先选择一个本地 TXT 或 EPUB 文件");
      return;
    }
    setSubmitting(true);
    setError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const result = await importDeconstructWork(
        {
          file,
          format,
          title: title.trim() || undefined,
          author: author.trim() || undefined,
          genreId: genreId || undefined,
          encoding: format === "txt" && encoding ? encoding : undefined,
        },
        controller.signal,
      );
      onImported(result);
      onClose();
    } catch (caught: unknown) {
      if (controller.signal.aborted) return;
      setError(errorMessage(caught, "导入失败，请确认文件格式完整后重试"));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setSubmitting(false);
    }
  }

  return (
    <Modal open={open} title="导入待拆书稿" onClose={handleClose}>
      <form className="deconstruct-import-form" onSubmit={(e) => void handleSubmit(e)}>
        <input
          id={fileInputId}
          ref={fileInputRef}
          type="file"
          accept=".txt,.epub,text/plain,application/epub+zip"
          className="sr-only"
          onChange={handleFileInputChange}
          disabled={submitting}
        />

        {!file ? (
          <div
            className={`deconstruct-dropzone${dragOver ? " is-dragover" : ""}`}
            role="button"
            tabIndex={0}
            aria-label="选择或拖拽本地 TXT 或 EPUB 文件"
            onClick={() => !submitting && fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                if (!submitting) fileInputRef.current?.click();
              }
            }}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
          >
            <FileTextIcon size="2xl" />
            <strong>点击选择或拖拽本地 TXT / EPUB 书稿</strong>
            <span className="deconstruct-import-hint">
              支持自动编码识别与章节边界切分；单文件上限{" "}
              {Math.round(DECONSTRUCT_LIMITS.maxUploadBytes / (1024 * 1024))} MB、
              {formatCount(DECONSTRUCT_LIMITS.maxTotalChars)} 字
            </span>
          </div>
        ) : (
          <div className="deconstruct-file-preview">
            <div className="deconstruct-field">
              <strong>{file.name}</strong>
              <span className="deconstruct-import-hint">
                格式：{format?.toUpperCase()} · 大小：{formatFileSize(file.size)}
              </span>
            </div>
            <div className="deconstruct-header-actions">
              <button
                type="button"
                className="btn btn-outline deconstruct-action-btn"
                onClick={() => fileInputRef.current?.click()}
                disabled={submitting}
              >
                更换文件
              </button>
              <button
                type="button"
                className="btn btn-quiet deconstruct-action-btn"
                onClick={handleClearFile}
                disabled={submitting}
              >
                移除
              </button>
            </div>
          </div>
        )}

        <div className="deconstruct-form-grid">
          <label className="deconstruct-field" htmlFor={titleInputId}>
            <span className="deconstruct-field-label">书名（可选，留空自动提取）</span>
            <input
              id={titleInputId}
              className="input"
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                setTitleTouched(true);
              }}
              onKeyDown={handleTextKeyDown}
              placeholder="例如：山海客栈"
              disabled={submitting}
            />
          </label>

          <label className="deconstruct-field" htmlFor={authorInputId}>
            <span className="deconstruct-field-label">作者（可选）</span>
            <input
              id={authorInputId}
              className="input"
              type="text"
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
              onKeyDown={handleTextKeyDown}
              placeholder="例如：佚名"
              disabled={submitting}
            />
          </label>

          <label className="deconstruct-field" htmlFor={genreSelectId}>
            <span className="deconstruct-field-label">文体拆解模板</span>
            <select
              id={genreSelectId}
              className="select"
              value={genreId}
              onChange={(e) => setGenreId(e.target.value)}
              disabled={submitting}
            >
              {genres.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>

          {format === "txt" ? (
            <label className="deconstruct-field" htmlFor={encodingSelectId}>
              <span className="deconstruct-field-label">TXT 文本编码</span>
              <select
                id={encodingSelectId}
                className="select"
                value={encoding}
                onChange={(e) => setEncoding(e.target.value)}
                disabled={submitting}
              >
                {ENCODING_OPTIONS.map((opt) => (
                  <option key={opt.value || "auto"} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>

        <p className="deconstruct-import-hint">
          安全与边界说明：仅支持导入你本地持有的 TXT / EPUB 文件，系统不会联网抓取任何外部书源；原书全文隔离存放在个人只读拆书库，写作 AI 仅可读取抽象分析结论与脱敏短样例。
        </p>

        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <span>{error}</span>
          </div>
        ) : null}

        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-quiet deconstruct-action-btn"
            onClick={handleClose}
          >
            取消
          </button>
          <button
            type="submit"
            className="btn btn-primary deconstruct-action-btn"
            disabled={submitting || !file}
          >
            {submitting ? "正在解析导入…" : "导入并自动分章"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
