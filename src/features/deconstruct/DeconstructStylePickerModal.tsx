import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type {
  DeconstructApplyStyleMode,
  DeconstructStyleProfile,
  DeconstructWorkSummary,
} from "../../../shared/types";
import { CheckIcon, RefreshIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { errorMessage } from "../../lib/api";
import { formatCount } from "../../lib/format";
import {
  applyDeconstructStyle,
  getDeconstructStyle,
  listDeconstructWorks,
  type ApplyDeconstructStyleResponse,
} from "./deconstruct-api";

export interface DeconstructStylePickerModalProps {
  open: boolean;
  bookId: string;
  lineId?: string;
  onClose: () => void;
  onApplied?: (result: ApplyDeconstructStyleResponse) => void;
}

function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "0%";
  return `${Math.round(ratio * 100)}%`;
}

export function DeconstructStylePickerModal({
  open,
  bookId,
  lineId,
  onClose,
  onApplied,
}: DeconstructStylePickerModalProps): ReactNode {
  const [works, setWorks] = useState<DeconstructWorkSummary[]>([]);
  const [loadingWorks, setLoadingWorks] = useState(false);
  const [worksError, setWorksError] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState("");
  const [selectedWorkId, setSelectedWorkId] = useState<string>("");

  const [previewStyle, setPreviewStyle] = useState<DeconstructStyleProfile | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const [mode, setMode] = useState<DeconstructApplyStyleMode>("replace");
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyWarnings, setApplyWarnings] = useState<string[]>([]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoadingWorks(true);
    setWorksError(null);
    setApplyError(null);
    setApplyWarnings([]);

    void listDeconstructWorks(controller.signal)
      .then((res) => {
        const active = (res.works ?? []).filter((w) => !w.corrupt && w.status !== "corrupt");
        setWorks(active);
        if (active.length > 0) {
          setSelectedWorkId((prev) => (active.some((w) => w.id === prev) ? prev : active[0].id));
        } else {
          setSelectedWorkId("");
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setWorksError(errorMessage(err, "加载拆书库列表失败"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingWorks(false);
      });

    return () => controller.abort();
  }, [open]);

  useEffect(() => {
    if (!open || !selectedWorkId) {
      setPreviewStyle(null);
      return;
    }
    const controller = new AbortController();
    setLoadingPreview(true);
    setPreviewError(null);

    void getDeconstructStyle(selectedWorkId, controller.signal)
      .then((res) => {
        setPreviewStyle(res.style);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setPreviewStyle(null);
        setPreviewError(errorMessage(err, "读取该书文风档案失败"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingPreview(false);
      });

    return () => controller.abort();
  }, [open, selectedWorkId]);

  const filteredWorks = useMemo(() => {
    const q = searchInput.trim().toLowerCase();
    if (!q) return works;
    return works.filter(
      (w) =>
        w.title.toLowerCase().includes(q) ||
        w.author.toLowerCase().includes(q) ||
        w.genreName.toLowerCase().includes(q),
    );
  }, [works, searchInput]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (filteredWorks.length > 0 && !filteredWorks.some((w) => w.id === selectedWorkId)) {
        setSelectedWorkId(filteredWorks[0].id);
      }
    }
  };

  const handleApply = async () => {
    if (!selectedWorkId) return;
    setApplying(true);
    setApplyError(null);
    setApplyWarnings([]);
    try {
      const res = await applyDeconstructStyle(selectedWorkId, {
        bookId,
        lineId,
        mode,
      });
      if (res.warnings?.length) setApplyWarnings(res.warnings);
      onApplied?.(res);
      onClose();
    } catch (err) {
      setApplyError(errorMessage(err, "应用拆书文风失败，请先确认该作品已完成拆书分析"));
    } finally {
      setApplying(false);
    }
  };

  const canApply = Boolean(selectedWorkId && previewStyle && previewStyle.status === "ready");

  return (
    <Modal open={open} title="从拆书库选用文风" onClose={onClose}>
      <div className="deconstruct-style-picker">
        <p className="deconstruct-subtitle">
          仅导入抽象文风说明与人名地名脱敏短样例，写作 AI 不会接触原书全文或具体情节。
        </p>

        {loadingWorks ? (
          <p className="deconstruct-subtitle" role="status">
            正在读取拆书库作品…
          </p>
        ) : worksError ? (
          <div className="deconstruct-diagnostics" role="alert">
            <WarningIcon size="sm" /> {worksError}
          </div>
        ) : works.length === 0 ? (
          <div className="deconstruct-empty">
            <p className="deconstruct-empty-title">拆书库暂无可用作品</p>
            <p className="deconstruct-empty-desc">
              请先前往顶栏「拆书库」导入本地 TXT 或 EPUB 作品并完成快速档或完整档拆书。
            </p>
          </div>
        ) : (
          <>
            <input
              type="search"
              className="input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="按书名、作者或文体筛选…"
              aria-label="筛选拆书作品"
            />

            <div className="deconstruct-technique-picker-list" role="radiogroup" aria-label="选择拆书作品">
              {filteredWorks.length === 0 ? (
                <p className="deconstruct-subtitle">没有匹配的拆书作品。</p>
              ) : (
                filteredWorks.map((work) => {
                  const selected = work.id === selectedWorkId;
                  return (
                    <button
                      key={work.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`deconstruct-technique-option${selected ? " is-checked" : ""}`}
                      onClick={() => setSelectedWorkId(work.id)}
                    >
                      <div className="deconstruct-job-info">
                        <div className="deconstruct-chart-head">
                          <strong>{work.title}</strong>
                          <span className="deconstruct-badge is-neutral">{work.genreName}</span>
                        </div>
                        <span className="deconstruct-subtitle">
                          {work.author ? `${work.author} · ` : ""}
                          {formatCount(work.chapterCount)} 章 · {formatCount(work.totalChars)} 字
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            {selectedWorkId && (
              <div className="deconstruct-chart-tooltip" aria-label="文风预览">
                {loadingPreview ? (
                  <span className="deconstruct-subtitle">正在读取文风预览…</span>
                ) : previewError ? (
                  <span className="deconstruct-work-error">{previewError}</span>
                ) : !previewStyle ? (
                  <span className="deconstruct-subtitle">该作品尚未生成文风档案。</span>
                ) : previewStyle.status !== "ready" ? (
                  <span className="deconstruct-subtitle">
                    该作品当前仅完成程序统计，尚未生成 AI 文风总结与脱敏样例。请先在拆书库运行快速档或完整档拆书。
                  </span>
                ) : (
                  <>
                    <div className="deconstruct-card-tags">
                      <span className="deconstruct-badge">
                        均句长 {previewStyle.stats.avgSentenceLength.toFixed(1)} 字
                      </span>
                      <span className="deconstruct-badge is-neutral">
                        对话占比 {formatPercent(previewStyle.stats.dialogueRatio)}
                      </span>
                      <span className="deconstruct-badge is-annot">
                        脱敏样例 {previewStyle.anonymizedExcerpts.length} 段
                      </span>
                    </div>
                    {previewStyle.aiSummary && (
                      <p className="deconstruct-card-summary">{previewStyle.aiSummary}</p>
                    )}
                  </>
                )}
              </div>
            )}

            <label className="deconstruct-field">
              <span className="deconstruct-field-label">应用方式</span>
              <select
                className="select"
                value={mode}
                onChange={(e) => setMode(e.target.value as DeconstructApplyStyleMode)}
              >
                <option value="replace">替换当前文风说明与样例（推荐）</option>
                <option value="merge_notes">保留当前文风说明并追加合并</option>
              </select>
            </label>
          </>
        )}

        {applyError && <p className="deconstruct-work-error">{applyError}</p>}
        {applyWarnings.length > 0 && (
          <p className="deconstruct-estimate-note">
            部分超长文风说明或样例已按系统上限安全裁剪。
          </p>
        )}

        <div className="deconstruct-work-actions">
          <button
            type="button"
            className="btn btn-quiet deconstruct-action-btn"
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary deconstruct-action-btn"
            disabled={!canApply || applying}
            onClick={() => void handleApply()}
          >
            {applying ? <RefreshIcon size="sm" /> : canApply ? <SparkleIcon size="sm" /> : <CheckIcon size="sm" />}
            {applying ? "正在应用…" : "应用为本书文风"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
