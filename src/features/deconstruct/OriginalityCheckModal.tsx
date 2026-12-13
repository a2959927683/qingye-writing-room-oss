import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  BookOriginalityCheckResult,
  DeconstructWorkSummary,
  OriginalityCheckResult,
  OriginalityOverlapHit,
} from "../../../shared/types";
import { ArrowRightIcon, CheckIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { errorMessage } from "../../lib/api";
import {
  checkBookOriginality,
  checkChapterOriginality,
  listDeconstructWorks,
} from "./deconstruct-api";

export type OriginalityCheckScope = "chapter" | "book";

const BOOK_HITS_BATCH_SIZE = 50;

export interface OriginalityCheckModalProps {
  open: boolean;
  bookId: string;
  lineId?: string;
  chapterId?: string | null;
  chapterTitle?: string;
  draftText?: string;
  defaultScope?: OriginalityCheckScope;
  onClose: () => void;
  onLocateHit?: (hit: OriginalityOverlapHit, chapterId: string) => void;
}

export function OriginalityCheckModal({
  open,
  bookId,
  lineId,
  chapterId,
  chapterTitle,
  draftText,
  defaultScope,
  onClose,
  onLocateHit,
}: OriginalityCheckModalProps): ReactNode {
  const initialScope: OriginalityCheckScope =
    defaultScope ?? (chapterId ? "chapter" : "book");

  const [scope, setScope] = useState<OriginalityCheckScope>(initialScope);
  const [works, setWorks] = useState<DeconstructWorkSummary[]>([]);
  const [selectedWorkId, setSelectedWorkId] = useState<string>("all");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [chapterResult, setChapterResult] = useState<OriginalityCheckResult | null>(null);
  const [bookResult, setBookResult] = useState<BookOriginalityCheckResult | null>(null);
  const [visibleBookHitsLimit, setVisibleBookHitsLimit] = useState(BOOK_HITS_BATCH_SIZE);

  useEffect(() => {
    if (!open) return;
    setScope(defaultScope ?? (chapterId ? "chapter" : "book"));
  }, [open, defaultScope, chapterId]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void listDeconstructWorks(controller.signal)
      .then((res) => {
        setWorks((res.works ?? []).filter((w) => !w.corrupt && w.status !== "corrupt"));
      })
      .catch(() => {

      });
    return () => controller.abort();
  }, [open]);

  const runCheck = useCallback(
    async (targetScope: OriginalityCheckScope, workFilter: string, signal?: AbortSignal) => {
      if (targetScope === "chapter" && !chapterId) {
        setError("当前未选中具体章节，已为你切换到全书查重。");
        setScope("book");
        return;
      }
      setLoading(true);
      setError(null);
      const workIds = workFilter !== "all" ? [workFilter] : undefined;
      try {
        if (targetScope === "chapter" && chapterId) {
          const res = await checkChapterOriginality(bookId, chapterId, {
            lineId,
            draftText,
            workIds,
            signal,
          });
          setChapterResult(res);
          setBookResult(null);
        } else {
          const res = await checkBookOriginality(bookId, {
            lineId,
            workIds,
            signal,
          });
          setBookResult(res);
          setChapterResult(null);
        }
      } catch (err) {
        if (signal?.aborted) return;
        setError(errorMessage(err, "原创性查重失败，请稍后重试"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [bookId, chapterId, draftText, lineId],
  );

  useEffect(() => {
    if (!open) return;
    setVisibleBookHitsLimit(BOOK_HITS_BATCH_SIZE);
    const controller = new AbortController();
    void runCheck(scope, selectedWorkId, controller.signal);
    return () => controller.abort();
  }, [open, scope, selectedWorkId, runCheck]);

  const flattenedBookHits = useMemo(() => {
    if (!bookResult?.chaptersWithHits) return [];
    const list: Array<{ hit: OriginalityOverlapHit; chapterId: string; chapterHeader: string }> = [];
    for (const chapterEntry of bookResult.chaptersWithHits) {
      const header = `第 ${chapterEntry.chapterNumber} 章 ${chapterEntry.chapterTitle}`;
      for (const hit of chapterEntry.hits) {
        list.push({ hit, chapterId: chapterEntry.chapterId, chapterHeader: header });
      }
    }
    return list;
  }, [bookResult]);

  const totalHits =
    scope === "chapter"
      ? chapterResult?.hits.length ?? 0
      : bookResult?.totalHits ?? 0;
  const checkedWorks =
    scope === "chapter"
      ? chapterResult?.checkedWorks ?? 0
      : bookResult?.checkedWorks ?? 0;
  const durationMs =
    scope === "chapter"
      ? chapterResult?.durationMs ?? 0
      : bookResult?.durationMs ?? 0;
  const hasResult = scope === "chapter" ? chapterResult !== null : bookResult !== null;

  const renderHitCard = (hit: OriginalityOverlapHit, hitChapterId: string, chapterHeader?: string) => (
    <article key={hit.id} className="deconstruct-originality-hit">
      <div className="deconstruct-originality-hit-head">
        <span>
          {chapterHeader ? `${chapterHeader} · ` : ""}
          命中《{hit.matchedWorkTitle}》第 {hit.matchedChapterNumber} 章 {hit.matchedChapterTitle}
        </span>
        <span className="deconstruct-status is-failed">连续重合 {hit.overlapLength} 字</span>
      </div>

      <p className="deconstruct-originality-snippet" aria-label="你的正文命中片段">
        <span className="deconstruct-field-label">当前正文：</span>
        {hit.anchor?.before ?? ""}
        <mark className="deconstruct-originality-match">{hit.anchor?.quote ?? ""}</mark>
        {hit.anchor?.after ?? ""}
      </p>

      {hit.matchedSnippet && (
        <p className="deconstruct-originality-snippet" aria-label="拆书库对照片段">
          <span className="deconstruct-field-label">拆书对照：</span>
          {hit.matchedSnippet}
        </p>
      )}

      {onLocateHit && (
        <div>
          <button
            type="button"
            className="btn btn-outline btn-sm deconstruct-action-btn"
            onClick={() => {
              onLocateHit(hit, hitChapterId);
              onClose();
            }}
          >
            定位到正文修改
            <ArrowRightIcon size="sm" />
          </button>
        </div>
      )}
    </article>
  );

  return (
    <Modal open={open} title="原创性防抄袭体检（13 字连续重合检查）" onClose={onClose}>
      <div className="deconstruct-originality-modal">
        <p className="deconstruct-subtitle">
          纯本地程序化滑窗比对（零 AI 费用），检查正文与拆书库原书是否存在 13 字及以上连续相同文字。
        </p>

        <div className="deconstruct-cards-toolbar">
          <div className="deconstruct-card-tags" role="tablist" aria-label="检查范围">
            {chapterId && (
              <button
                type="button"
                role="tab"
                aria-selected={scope === "chapter"}
                className={`deconstruct-tab${scope === "chapter" ? " is-active" : ""}`}
                onClick={() => setScope("chapter")}
              >
                当前章{chapterTitle ? `（${chapterTitle}）` : ""}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={scope === "book"}
              className={`deconstruct-tab${scope === "book" ? " is-active" : ""}`}
              onClick={() => setScope("book")}
            >
              全书已写正文
            </button>
          </div>

          <button
            type="button"
            className="btn btn-outline btn-sm deconstruct-action-btn"
            disabled={loading}
            onClick={() => void runCheck(scope, selectedWorkId)}
          >
            <RefreshIcon size="sm" />
            {loading ? "查重中…" : "重新查重"}
          </button>
        </div>

        {works.length > 0 && (
          <label className="deconstruct-field">
            <span className="deconstruct-field-label">对照拆书范围</span>
            <select
              className="select"
              value={selectedWorkId}
              onChange={(e) => setSelectedWorkId(e.target.value)}
            >
              <option value="all">全部活跃拆书作品（{works.length} 本）</option>
              {works.map((work) => (
                <option key={work.id} value={work.id}>
                  仅对照《{work.title}》
                </option>
              ))}
            </select>
          </label>
        )}

        {loading && (
          <div className="deconstruct-originality-summary" role="status">
            <span>正在逐章扫描连续重合片段…</span>
          </div>
        )}

        {error && (
          <div className="deconstruct-diagnostics" role="alert">
            <WarningIcon size="sm" /> {error}
          </div>
        )}

        {!loading && !error && hasResult && (
          <>
            <div className="deconstruct-originality-summary" role="status">
              <span>
                已比对 <strong>{checkedWorks}</strong> 本拆书作品 · 命中{" "}
                <strong>{totalHits}</strong> 处
              </span>
              <span className="deconstruct-subtitle">耗时 {durationMs} ms</span>
            </div>

            {checkedWorks === 0 ? (
              <div className="deconstruct-originality-clean">
                当前拆书库没有活跃拆书作品，无需比对。
              </div>
            ) : totalHits === 0 ? (
              <div className="deconstruct-originality-clean">
                <CheckIcon size="sm" /> 未发现与拆书库原书 13 字及以上连续雷同片段，当前正文原创性体检通过。
              </div>
            ) : (
              <div className="deconstruct-originality-list">
                {scope === "chapter" &&
                  chapterResult?.hits.map((hit) =>
                    renderHitCard(hit, hit.anchor?.chapterId || chapterId || ""),
                  )}

                {scope === "book" && (
                  <>
                    {flattenedBookHits
                      .slice(0, visibleBookHitsLimit)
                      .map((entry) =>
                        renderHitCard(entry.hit, entry.chapterId, entry.chapterHeader),
                      )}
                    {flattenedBookHits.length > visibleBookHitsLimit && (
                      <div>
                        <button
                          type="button"
                          className="btn btn-outline btn-sm deconstruct-action-btn"
                          onClick={() =>
                            setVisibleBookHitsLimit((prev) => prev + BOOK_HITS_BATCH_SIZE)
                          }
                        >
                          加载更多命中（已显示 {visibleBookHitsLimit} / {flattenedBookHits.length} 处）
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}

        <div className="deconstruct-work-actions">
          <span className="deconstruct-subtitle">修改重合句段后可点击“重新查重”即时复验。</span>
          <button
            type="button"
            className="btn btn-primary deconstruct-action-btn"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      </div>
    </Modal>
  );
}
