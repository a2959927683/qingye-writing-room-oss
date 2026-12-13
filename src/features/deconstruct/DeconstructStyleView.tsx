import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  BookSummary,
  DeconstructApplyStyleMode,
  DeconstructStyleProfile,
} from "../../../shared/types";
import { CheckIcon, RefreshIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { api, errorMessage } from "../../lib/api";
import { formatCount } from "../../lib/format";
import {
  applyDeconstructStyle,
  getDeconstructStyle,
  type ApplyDeconstructStyleResponse,
} from "./deconstruct-api";

export interface DeconstructStyleViewProps {
  workId: string;
  workTitle?: string;
  style?: DeconstructStyleProfile | null;
  refreshVersion?: number;
  onApplied?: (result: ApplyDeconstructStyleResponse) => void;
  onRequestApplyStyle?: (workId: string) => void;
}

function formatPercent(ratio?: number | null): string {
  if (typeof ratio !== "number" || !Number.isFinite(ratio)) return "0%";
  return `${Math.round(ratio * 100)}%`;
}

function formatFixed(value?: number | null, digits = 1): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  return value.toFixed(digits);
}

function finiteOrZero(value?: number | null): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function DeconstructStyleView({
  workId,
  workTitle,
  style: externalStyle,
  refreshVersion = 0,
  onApplied,
  onRequestApplyStyle,
}: DeconstructStyleViewProps): ReactNode {
  const [loadedStyle, setLoadedStyle] = useState<DeconstructStyleProfile | null>(externalStyle ?? null);
  const [loading, setLoading] = useState(externalStyle === undefined);
  const [error, setError] = useState<string | null>(null);
  const hasLoadedRef = useRef(externalStyle !== undefined);

  const [applyModalOpen, setApplyModalOpen] = useState(false);
  const [books, setBooks] = useState<BookSummary[]>([]);
  const [loadingBooks, setLoadingBooks] = useState(false);
  const [selectedBookId, setSelectedBookId] = useState("");
  const [applyMode, setApplyMode] = useState<DeconstructApplyStyleMode>("replace");
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applySuccess, setApplySuccess] = useState<string | null>(null);

  const fetchStyle = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await getDeconstructStyle(workId, signal);
        if (signal?.aborted) return;
        setLoadedStyle(res.style ?? null);
        hasLoadedRef.current = true;
      } catch (err) {
        if (signal?.aborted) return;
        setError(errorMessage(err, "加载文风档案失败，请稍后重试"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [workId],
  );

  useEffect(() => {
    if (externalStyle !== undefined) {
      setLoadedStyle(externalStyle);
      setLoading(false);
      hasLoadedRef.current = true;
      return;
    }
    const controller = new AbortController();
    void fetchStyle(controller.signal, hasLoadedRef.current);
    return () => controller.abort();
  }, [externalStyle, fetchStyle, refreshVersion]);

  const openApplyDialog = async () => {
    if (onRequestApplyStyle) {
      onRequestApplyStyle(workId);
      return;
    }
    setApplyModalOpen(true);
    setApplyError(null);
    setApplySuccess(null);
    setLoadingBooks(true);
    try {
      const res = await api<{ books: BookSummary[] }>("/api/books");
      const activeBooks = res.books ?? [];
      setBooks(activeBooks);
      if (activeBooks.length > 0 && !selectedBookId) {
        setSelectedBookId(activeBooks[0].id);
      }
    } catch (err) {
      setApplyError(errorMessage(err, "加载书籍列表失败"));
    } finally {
      setLoadingBooks(false);
    }
  };

  const handleConfirmApply = async () => {
    if (!selectedBookId) {
      setApplyError("请先选择要应用文风的目标书籍");
      return;
    }
    setApplying(true);
    setApplyError(null);
    try {
      const res = await applyDeconstructStyle(workId, {
        bookId: selectedBookId,
        mode: applyMode,
      });
      const targetBook = books.find((b) => b.id === selectedBookId);
      const warningNote = res.warnings?.length
        ? "（部分超长内容已按段落上限安全裁剪）"
        : "";
      setApplySuccess(`已将本文风应用到《${targetBook?.title ?? selectedBookId}》${warningNote}`);
      setApplyModalOpen(false);
      onApplied?.(res);
    } catch (err) {
      setApplyError(errorMessage(err, "应用文风失败，请稍后重试"));
    } finally {
      setApplying(false);
    }
  };

  const style = externalStyle !== undefined ? externalStyle : loadedStyle;

  if (loading) {
    return (
      <div className="deconstruct-empty" role="status">
        <p className="deconstruct-empty-desc">正在加载文风档案…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="deconstruct-empty" role="alert">
        <WarningIcon size="xl" />
        <p className="deconstruct-empty-title">文风档案加载失败</p>
        <p className="deconstruct-empty-desc">{error}</p>
        <button
          type="button"
          className="btn btn-primary deconstruct-action-btn"
          onClick={() => void fetchStyle()}
        >
          <RefreshIcon size="sm" />
          重新加载
        </button>
      </div>
    );
  }

  if (!style) {
    return (
      <div className="deconstruct-empty">
        <p className="deconstruct-empty-title">暂无文风档案</p>
        <p className="deconstruct-empty-desc">
          导入作品后会自动计算句长、对话占比与标点节奏；运行快速档或完整档拆书后将补充 AI 文风总结与脱敏样例。
        </p>
      </div>
    );
  }

  const stats = style.stats;
  const punct = stats?.punctuationPer1k;
  const topConnectors = Array.isArray(stats?.topConnectors) ? stats.topConnectors : [];
  const topWords = Array.isArray(stats?.topWords) ? stats.topWords : [];
  const anonymizedExcerpts = Array.isArray(style.anonymizedExcerpts)
    ? style.anonymizedExcerpts
    : [];
  const canApply = style.status === "ready";

  return (
    <div className="deconstruct-style-view">
      <div className="deconstruct-chart-head">
        <div className="deconstruct-card-tags">
          <span className={`deconstruct-status is-${style.status === "ready" ? "complete" : style.status === "stats_only" ? "partial" : "failed"}`}>
            {style.status === "ready"
              ? "文风档案已就绪"
              : style.status === "stats_only"
                ? "仅程序统计（待 AI 生成总结与脱敏样例）"
                : style.status === "corrupt"
                  ? "文风档案损坏"
                  : "AI 文风生成失败"}
          </span>
        </div>
        <button
          type="button"
          className="btn btn-primary deconstruct-action-btn"
          disabled={!canApply}
          onClick={() => void openApplyDialog()}
          title={canApply ? "将脱敏后的文风说明与短样例应用到你的书" : "请先运行快速档或完整档拆书生成 AI 文风"}
        >
          <SparkleIcon size="sm" />
          一键设为某本书文风
        </button>
      </div>

      {applySuccess && (
        <div className="deconstruct-originality-clean" role="status">
          <CheckIcon size="sm" /> {applySuccess}
        </div>
      )}

      {(style.status === "failed" || style.status === "corrupt") && style.rawOutputPreview && (
        <div className="deconstruct-diagnostics" role="alert">
          <strong>AI 文风解析异常</strong>
          <pre className="deconstruct-raw-preview">{style.rawOutputPreview}</pre>
        </div>
      )}

      <section aria-label="程序化文风统计指标">
        <div className="deconstruct-stats-grid">
          <div className="deconstruct-stat-card">
            <span className="deconstruct-stat-label">平均句长 / 中位数</span>
            <span className="deconstruct-stat-value">
              {formatFixed(stats?.avgSentenceLength)} / {formatFixed(stats?.medianSentenceLength)} 字
            </span>
          </div>
          <div className="deconstruct-stat-card">
            <span className="deconstruct-stat-label">短句占比（≤15字）</span>
            <span className="deconstruct-stat-value">{formatPercent(stats?.shortSentenceRatio)}</span>
          </div>
          <div className="deconstruct-stat-card">
            <span className="deconstruct-stat-label">长句占比（≥45字）</span>
            <span className="deconstruct-stat-value">{formatPercent(stats?.longSentenceRatio)}</span>
          </div>
          <div className="deconstruct-stat-card">
            <span className="deconstruct-stat-label">对话占比</span>
            <span className="deconstruct-stat-value">{formatPercent(stats?.dialogueRatio)}</span>
          </div>
          <div className="deconstruct-stat-card">
            <span className="deconstruct-stat-label">平均段长 / 短段占比</span>
            <span className="deconstruct-stat-value">
              {formatFixed(stats?.avgParagraphLength, 0)} 字 / {formatPercent(stats?.shortParagraphRatio)}
            </span>
          </div>
          <div className="deconstruct-stat-card">
            <span className="deconstruct-stat-label">词汇丰富度（TTR）</span>
            <span className="deconstruct-stat-value">{formatPercent(stats?.vocabRichness)}</span>
          </div>
        </div>
      </section>

      <section className="deconstruct-chart-card" aria-label="标点节奏与高频词">
        <div className="deconstruct-chart-head">
          <h3 className="deconstruct-chart-title">标点节奏（每千字频次）</h3>
          <span className="deconstruct-subtitle">
            全书 {formatCount(finiteOrZero(stats?.totalChars))} 字 ·{" "}
            {formatCount(finiteOrZero(stats?.chapterCount))} 章 · 均章{" "}
            {formatCount(Math.round(finiteOrZero(stats?.avgChapterChars)))} 字
          </span>
        </div>
        <div className="deconstruct-word-cloud">
          <span className="deconstruct-word-chip">逗号 {formatFixed(punct?.comma)}</span>
          <span className="deconstruct-word-chip">句号 {formatFixed(punct?.period)}</span>
          <span className="deconstruct-word-chip">感叹号 {formatFixed(punct?.exclamation)}</span>
          <span className="deconstruct-word-chip">问号 {formatFixed(punct?.question)}</span>
          <span className="deconstruct-word-chip">省略号 {formatFixed(punct?.ellipsis)}</span>
          <span className="deconstruct-word-chip">破折号 {formatFixed(punct?.dash)}</span>
        </div>

        {topConnectors.length > 0 && (
          <>
            <h4 className="deconstruct-field-label">高频连接词 / 句式信号词（每千字）</h4>
            <div className="deconstruct-word-cloud">
              {topConnectors.slice(0, 12).map((item, idx) => (
                <span key={`${item.word}-${idx}`} className="deconstruct-word-chip">
                  {item.word} · {formatFixed(item.per1k)}
                </span>
              ))}
            </div>
          </>
        )}

        {topWords.length > 0 && (
          <>
            <h4 className="deconstruct-field-label">高频词组</h4>
            <div className="deconstruct-word-cloud">
              {topWords.slice(0, 20).map((item, idx) => (
                <span key={`${item.word}-${idx}`} className="deconstruct-word-chip">
                  {item.word} ({formatCount(finiteOrZero(item.count))})
                </span>
              ))}
            </div>
          </>
        )}
      </section>

      {style.aiSummary && (
        <section className="deconstruct-chart-card" aria-label="AI 文风总结">
          <div className="deconstruct-chart-head">
            <h3 className="deconstruct-chart-title">AI 文风总结</h3>
          </div>
          <p className="deconstruct-excerpt-text">{style.aiSummary}</p>
        </section>
      )}

      {style.styleNotesDraft && (
        <section className="deconstruct-chart-card" aria-label="可直接应用的文风说明草稿">
          <div className="deconstruct-chart-head">
            <h3 className="deconstruct-chart-title">写作指令草稿（应用后写入书籍文风设置）</h3>
            <span className="deconstruct-badge is-neutral">
              {formatCount(style.styleNotesDraft.length)} 字
            </span>
          </div>
          <p className="deconstruct-excerpt-text">{style.styleNotesDraft}</p>
        </section>
      )}

      <section className="deconstruct-chart-card" aria-label="脱敏短样例">
        <div className="deconstruct-chart-head">
          <h3 className="deconstruct-chart-title">
            脱敏文风短样例（{anonymizedExcerpts.length} 段）
          </h3>
          <span className="deconstruct-badge is-annot">
            人名地名已脱敏 · 写作 AI 仅见脱敏样例
          </span>
        </div>

        {anonymizedExcerpts.length === 0 ? (
          <p className="deconstruct-empty-desc">
            尚未生成脱敏短样例。运行快速档或完整档拆书后，会自动提取 4–5 段脱敏样例用于学习行文节奏。
          </p>
        ) : (
          <div className="deconstruct-excerpt-list">
            {anonymizedExcerpts.map((excerpt, idx) => {
              const maskedEntities = Array.isArray(excerpt?.maskedEntities)
                ? excerpt.maskedEntities
                : [];
              return (
                <article key={excerpt?.id || `excerpt-${idx}`} className="deconstruct-excerpt-card">
                  <div className="deconstruct-chart-head">
                    <strong>{excerpt?.label || "文风样例"}</strong>
                    <div className="deconstruct-card-tags">
                      <span
                        className={`deconstruct-status ${excerpt?.verifiedClean ? "is-complete" : "is-partial"}`}
                      >
                        {excerpt?.verifiedClean ? "已通过脱敏校验" : "建议人工复核专名"}
                      </span>
                      {maskedEntities.length > 0 && (
                        <span className="deconstruct-badge is-neutral">
                          已脱敏 {maskedEntities.length} 处专名
                        </span>
                      )}
                    </div>
                  </div>
                  <p className="deconstruct-excerpt-text">{excerpt?.text ?? ""}</p>
                </article>
              );
            })}
          </div>
        )}
      </section>

      <Modal
        open={applyModalOpen}
        title={`应用文风${workTitle ? ` · ${workTitle}` : ""}`}
        onClose={() => setApplyModalOpen(false)}
      >
        <div className="deconstruct-style-picker">
          <p className="deconstruct-subtitle">
            仅会写入脱敏后的文风说明与短样例，不会向目标书籍复制任何原书正文或人名情节。
          </p>

          {loadingBooks ? (
            <p className="deconstruct-subtitle">正在读取你的书籍列表…</p>
          ) : books.length === 0 ? (
            <p className="deconstruct-work-error">书架里还没有可应用的书籍，请先新建一本书。</p>
          ) : (
            <>
              <label className="deconstruct-field">
                <span className="deconstruct-field-label">选择目标书籍</span>
                <select
                  className="select"
                  value={selectedBookId}
                  onChange={(e) => setSelectedBookId(e.target.value)}
                >
                  {books.map((book) => (
                    <option key={book.id} value={book.id}>
                      {book.title}
                    </option>
                  ))}
                </select>
              </label>

              <label className="deconstruct-field">
                <span className="deconstruct-field-label">应用方式</span>
                <select
                  className="select"
                  value={applyMode}
                  onChange={(e) => setApplyMode(e.target.value as DeconstructApplyStyleMode)}
                >
                  <option value="replace">替换现有文风说明与样例</option>
                  <option value="merge_notes">保留现有文风说明并追加合并</option>
                </select>
              </label>
            </>
          )}

          {applyError && <p className="deconstruct-work-error">{applyError}</p>}

          <div className="deconstruct-work-actions">
            <button
              type="button"
              className="btn btn-quiet deconstruct-action-btn"
              onClick={() => setApplyModalOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary deconstruct-action-btn"
              disabled={applying || loadingBooks || !selectedBookId}
              onClick={() => void handleConfirmApply()}
            >
              {applying ? "正在应用…" : "确认应用文风"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
