import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { ApiErrorDetail, Proposal } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { ArrowRightIcon, CheckIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { ApiError, api, errorMessage, jsonBody } from "../../lib/api";
import { formatCount } from "../../lib/format";
import { Link } from "../../lib/router";
import "./paste-outline.css";

export interface PasteOutlineModalProps {
  open: boolean;
  bookId: string;
  partLabel: string;
  chapterLabel: string;
  onClose: () => void;
  onProposed: (count: number) => void;
}

interface PasteOutlineResponse {
  ok: boolean;
  count?: number;
  parts?: Proposal[];
  diagnostics?: string[];
  rawOutputPreview?: string;
  error?: ApiErrorDetail;
}

const MAX_OUTLINE_CHARS = 50_000;

export function PasteOutlineModal({
  open,
  bookId,
  partLabel,
  chapterLabel,
  onClose,
  onProposed,
}: PasteOutlineModalProps): ReactNode {
  const { showToast } = useToast();
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rawPreview, setRawPreview] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const [proposedCount, setProposedCount] = useState<number | null>(null);

  useEffect(() => {
    if (!open) {
      setError(null);
      setRawPreview(null);
      setDiagnostics([]);
      setProposedCount(null);
    }
  }, [open]);

  async function handleSubmit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    const trimmed = text.trim();
    if (!trimmed) {
      setError("请先粘贴要整理的章节大纲内容");
      return;
    }
    if (trimmed.length > MAX_OUTLINE_CHARS) {
      setError(`粘贴的大纲太长了（当前 ${formatCount(trimmed.length)} 字，上限 ${formatCount(MAX_OUTLINE_CHARS)} 字），请分批整理`);
      return;
    }

    setSubmitting(true);
    setError(null);
    setRawPreview(null);
    setDiagnostics([]);
    setProposedCount(null);
    try {
      const res = await api<PasteOutlineResponse>(
        `/api/books/${encodeURIComponent(bookId)}/framework/paste-outline`,
        {
          method: "POST",
          body: jsonBody({ outlineText: trimmed }),
        },
      );
      if (!res.ok) {
        const msg = res.error?.message || "大纲整理失败，请调整文本格式或重试";
        setError(msg);
        const preview = res.rawOutputPreview ?? res.error?.rawOutputPreview;
        if (typeof preview === "string" && preview.trim()) {
          setRawPreview(preview);
        }
        const diags = res.diagnostics ?? res.error?.diagnostics ?? [];
        if (diags.length > 0) setDiagnostics(diags);
        return;
      }

      const count = typeof res.count === "number" ? res.count : (res.parts?.length ?? 0);
      setProposedCount(count);
      if (Array.isArray(res.diagnostics) && res.diagnostics.length > 0) {
        setDiagnostics(res.diagnostics);
      }
      showToast(`已生成 ${count} 份待审批${partLabel}提案，审批前不会改动现有框架`, "success");
      onProposed(count);
    } catch (caught: unknown) {
      setError(errorMessage(caught, "大纲整理请求失败，请检查中转站配置或稍后再试"));
      if (caught instanceof ApiError) {
        const preview = caught.details.rawOutputPreview;
        if (typeof preview === "string" && preview.trim()) {
          setRawPreview(preview);
        }
        const diags = caught.details.diagnostics;
        if (Array.isArray(diags)) {
          setDiagnostics(diags.filter((item): item is string => typeof item === "string"));
        }
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal open={open} title="粘贴大纲起头" onClose={onClose}>
      <form className="paste-outline-body" onSubmit={(event) => void handleSubmit(event)}>
        <div className="alert" role="note">
          <SparkleIcon size="md" className="alert-icon" />
          <span>
            AI 会把纯文本或 Markdown 大纲整理成「{partLabel} / {chapterLabel}」待审批提案。
            在你逐条审批采纳前，现有框架不会被覆盖或改动。
          </span>
        </div>

        <label className="field">
          <span className="label">
            <span>粘贴已有大纲（支持纯文本或 Markdown）</span>
            <span className="count-text">
              {formatCount(text.trim().length)} / {formatCount(MAX_OUTLINE_CHARS)} 字
            </span>
          </span>
          <textarea
            className="textarea paste-outline-textarea"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder={`例如：\n# 第一${partLabel}：入局\n- 第 1 ${chapterLabel}：雨夜来信 —— 主角收到失踪兄长的匿名包裹\n- 第 2 ${chapterLabel}：旧档线索 —— 在档案室发现被撕去的三页记录`}
            disabled={submitting}
          />
        </label>

        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <div className="stack-xs">
              <span>{error}</span>
              {diagnostics.length > 0 ? (
                <ul className="diagnostic-list">
                  {diagnostics.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              ) : null}
              {rawPreview ? (
                <details className="raw-preview-details">
                  <summary>查看模型原始输出预览</summary>
                  <pre className="raw-output-preview">{rawPreview}</pre>
                </details>
              ) : null}
            </div>
          </div>
        ) : null}

        {proposedCount !== null ? (
          <div className="alert alert-success paste-outline-result" role="status">
            <div className="row row-wrap">
              <CheckIcon size="md" />
              <span>
                已整理生成 {proposedCount} 份待审批{partLabel}提案，现有框架尚未改动。
              </span>
            </div>
            {diagnostics.length > 0 ? (
              <ul className="diagnostic-list">
                {diagnostics.map((item, idx) => (
                  <li key={idx}>{item}</li>
                ))}
              </ul>
            ) : null}
            <div className="paste-outline-result-actions">
              <Link
                to={`/books/${bookId}/approval`}
                className="btn btn-sm btn-primary"
                onClick={onClose}
              >
                前往审批中心查看
                <ArrowRightIcon size="sm" />
              </Link>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => {
                  setText("");
                  setProposedCount(null);
                  setDiagnostics([]);
                }}
              >
                继续粘贴下一批
              </button>
            </div>
          </div>
        ) : null}

        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-outline"
            onClick={onClose}
            disabled={submitting}
          >
            关闭
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting || !text.trim()}
          >
            {submitting ? <span className="spinner" aria-hidden="true" /> : <SparkleIcon size="md" />}
            {submitting ? "AI 正在整理大纲…" : "AI 整理为待审批提案"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
