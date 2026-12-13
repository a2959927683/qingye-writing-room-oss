import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BatchWriteJobView } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { errorMessage } from "../../lib/api";
import { startBatchWriteApi } from "./usePrewriteAndBatch";
import "./writing-actions.css";

export interface BatchChapterOption {
  id: string;
  number: number;
  title: string;
  partTitle?: string;
  status: "draft" | "done";
  hasOutline: boolean;
  hasBody?: boolean;
}

export interface BatchWriteModalProps {
  open: boolean;
  bookId: string;
  lineId?: string;
  chapters: readonly BatchChapterOption[];
  defaultStartChapterId?: string | null;
  onClose: () => void;
  onStarted?: (job: BatchWriteJobView) => void;
  onSubmitBatch?: (input: {
    startChapterId: string;
    endChapterId: string;
    skipDone: boolean;
    skipWithBody: boolean;
  }) => Promise<BatchWriteJobView>;
}

export function BatchWriteModal({
  open,
  bookId,
  lineId,
  chapters,
  defaultStartChapterId = null,
  onClose,
  onStarted,
  onSubmitBatch,
}: BatchWriteModalProps): ReactNode {
  const [startId, setStartId] = useState("");
  const [endId, setEndId] = useState("");
  const [skipDone, setSkipDone] = useState(true);
  const [skipWithBody, setSkipWithBody] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const initializedRef = useRef(false);

  useEffect(() => {
    if (!open) {
      initializedRef.current = false;
      return;
    }
    if (initializedRef.current || chapters.length === 0) return;
    initializedRef.current = true;
    const preferredStart =
      chapters.find((c) => c.id === defaultStartChapterId) ??
      chapters.find((c) => c.status !== "done") ??
      chapters[0]!;
    const startIdx = Math.max(0, chapters.findIndex((c) => c.id === preferredStart.id));
    const endIdx = Math.min(chapters.length - 1, startIdx + 2);
    setStartId(preferredStart.id);
    setEndId(chapters[endIdx]!.id);
    setSubmitError(null);
  }, [chapters, defaultStartChapterId, open]);

  const validation = useMemo(() => {
    if (chapters.length === 0) {
      return { valid: false, message: "这本书还没有章节，请先搭建框架与章纲。", targetChapters: [] as BatchChapterOption[] };
    }
    const startIdx = chapters.findIndex((c) => c.id === startId);
    const endIdx = chapters.findIndex((c) => c.id === endId);
    if (startIdx < 0 || endIdx < 0) {
      return { valid: false, message: "请选择有效的起始与结束章节。", targetChapters: [] as BatchChapterOption[] };
    }
    if (startIdx > endIdx) {
      return { valid: false, message: "起始章节不能晚于结束章节。", targetChapters: [] as BatchChapterOption[] };
    }
    const slice = chapters.slice(startIdx, endIdx + 1);
    const targetChapters = slice.filter((ch) => {
      if (skipDone && ch.status === "done") return false;
      if (skipWithBody && ch.hasBody) return false;
      return true;
    });
    if (targetChapters.length === 0) {
      return { valid: false, message: "所选范围内没有待生成的章节（均被跳过选项排除）。", targetChapters };
    }
    const missingOutline = targetChapters.filter((ch) => !ch.hasOutline);
    if (missingOutline.length > 0) {
      const preview = missingOutline.slice(0, 8).map((ch) => ch.number).join("、");
      const summary =
        missingOutline.length > 8
          ? `第 ${preview} 章等共 ${missingOutline.length} 章`
          : `第 ${preview} 章`;
      return { valid: false, message: `${summary}缺少章纲，请先补齐后再连续生成。`, targetChapters };
    }
    return { valid: true, message: null, targetChapters };
  }, [chapters, endId, skipDone, skipWithBody, startId]);

  async function handleSubmit(): Promise<void> {
    if (!validation.valid || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const payload = {
        startChapterId: startId,
        endChapterId: endId,
        skipDone,
        skipWithBody,
      };
      const job = onSubmitBatch
        ? await onSubmitBatch(payload)
        : await startBatchWriteApi(bookId, payload, lineId);
      onStarted?.(job);
      onClose();
    } catch (caught) {
      setSubmitError(errorMessage(caught, "启动连续写多章失败，请检查后重试"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal open={open} title="连续写多章" onClose={() => { if (!submitting) onClose(); }}>
      <div className="batch-modal-body">
        <p className="hint">
          按章序逐章在后台生成草稿；未采纳的上一章连写草稿会作为临时上文衔接下一章，不提前覆盖正文也不污染记忆本。
        </p>

        <div className="batch-modal-grid">
          <label className="field">
            <span className="label">起始章</span>
            <select
              className="select"
              value={startId}
              disabled={submitting || chapters.length === 0}
              onChange={(event) => setStartId(event.target.value)}
            >
              {chapters.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  第 {ch.number} 章 · {ch.title}
                  {!ch.hasOutline ? "（缺章纲）" : ch.status === "done" ? "（已完成）" : ""}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">结束章</span>
            <select
              className="select"
              value={endId}
              disabled={submitting || chapters.length === 0}
              onChange={(event) => setEndId(event.target.value)}
            >
              {chapters.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  第 {ch.number} 章 · {ch.title}
                  {!ch.hasOutline ? "（缺章纲）" : ch.status === "done" ? "（已完成）" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="batch-modal-options">
          <label className="batch-check-label">
            <input
              type="checkbox"
              checked={skipDone}
              disabled={submitting}
              onChange={(event) => setSkipDone(event.currentTarget.checked)}
            />
            <span>跳过已标为「写完」的章节</span>
          </label>
          <label className="batch-check-label">
            <input
              type="checkbox"
              checked={skipWithBody}
              disabled={submitting}
              onChange={(event) => setSkipWithBody(event.currentTarget.checked)}
            />
            <span>跳过已有正文的章节</span>
          </label>
        </div>

        {validation.message ? (
          <p className="alert alert-warning" role="alert">
            {validation.message}
          </p>
        ) : (
          <p className="alert alert-success" role="status">
            预计按序生成 {validation.targetChapters.length} 章（
            {validation.targetChapters.length === 1
              ? `第 ${validation.targetChapters[0]!.number} 章`
              : `第 ${validation.targetChapters[0]!.number}–${validation.targetChapters[validation.targetChapters.length - 1]!.number} 章`}
            ）。
          </p>
        )}

        {submitError ? (
          <p className="alert alert-error" role="alert">
            {submitError}
          </p>
        ) : null}

        <div className="modal-actions">
          <button type="button" className="btn btn-outline" disabled={submitting} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!validation.valid || submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting ? "正在加入队列…" : "开始连续写章"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
