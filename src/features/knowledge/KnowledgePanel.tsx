import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { MemoryRecordView } from "../../../shared/types";
import { quoteForDisplay } from "../../../shared/text";
import { CheckIcon, PlusIcon, RefreshIcon } from "../../components/icons";
import { errorMessage } from "../../lib/api";
import { useBookEvents } from "../../lib/events";
import {
  confirmKnowledgeRecord,
  fetchKnowledge,
  restoreKnowledgeRecord,
  revokeKnowledgeRecord,
} from "./knowledge-api";
import { KnowledgeAddForm } from "./KnowledgeAddForm";
import "./knowledge.css";

export interface KnowledgeChapterOption {
  id: string;
  number: number;
  title: string;
}

export interface KnowledgePanelProps {
  bookId: string;
  lineId?: string;
  enabled?: boolean;
  records?: readonly MemoryRecordView[];
  chapters?: readonly KnowledgeChapterOption[];
  subjects?: readonly string[];
  currentChapterId?: string | null;
  featuredSubjects?: readonly string[];
  variant?: "full" | "compact";
  readOnly?: boolean;
  onLocateQuote?: (anchor: { chapterId: string; quote: string; before?: string; after?: string }) => void;
  onChanged?: () => void;
}

export function KnowledgePanel({
  bookId,
  lineId,
  enabled: enabledProp,
  records: providedRecords,
  chapters = [],
  subjects: providedSubjects = [],
  currentChapterId = null,
  featuredSubjects = [],
  variant = "full",
  readOnly = false,
  onLocateQuote,
  onChanged,
}: KnowledgePanelProps): ReactNode {
  const [serverEnabled, setServerEnabled] = useState<boolean>(enabledProp ?? true);
  const [fetchedRecords, setFetchedRecords] = useState<MemoryRecordView[]>([]);
  const [loading, setLoading] = useState(providedRecords === undefined && enabledProp !== false);
  const [error, setError] = useState<string | null>(null);
  const [subjectFilter, setSubjectFilter] = useState("all");
  const [chapterFilter, setChapterFilter] = useState("all");
  const [showRevoked, setShowRevoked] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const loadRound = useRef(0);

  const effectiveEnabled = enabledProp ?? serverEnabled;
  const records = providedRecords ?? fetchedRecords;

  const refresh = useCallback(async () => {
    if (enabledProp === false) {
      setLoading(false);
      return;
    }
    const round = ++loadRound.current;
    try {
      const data = await fetchKnowledge(bookId, { lineId });
      if (round !== loadRound.current) return;
      setServerEnabled(data.enabled);
      setFetchedRecords(data.records);
      setError(null);
    } catch (caught) {
      if (round !== loadRound.current) return;
      setError(errorMessage(caught, "知情记录读取失败"));
    } finally {
      if (round === loadRound.current) setLoading(false);
    }
  }, [bookId, enabledProp, lineId]);

  useEffect(() => {
    if (providedRecords !== undefined || enabledProp === false) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void refresh();
  }, [enabledProp, providedRecords, refresh]);

  useBookEvents({
    bookId,
    lineId,
    enabled: effectiveEnabled && providedRecords === undefined,
    onEvent: (event) => {
      if (event.kind === "memory" || event.kind === "framework") void refresh();
    },
    onResync: () => {
      void refresh();
    },
  });

  const subjectOptions = useMemo(() => {
    const set = new Set<string>([...providedSubjects, ...featuredSubjects]);
    for (const rec of records) set.add(rec.subject);
    return [...set].filter(Boolean).sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [featuredSubjects, providedSubjects, records]);

  const featuredSet = useMemo(() => new Set(featuredSubjects), [featuredSubjects]);

  const visibleRecords = useMemo(() => {
    const clean = searchQuery.normalize("NFKC").trim().toLocaleLowerCase("zh-CN");
    return records
      .filter((rec) => {
        if (!showRevoked && rec.status === "revoked") return false;
        if (subjectFilter !== "all" && rec.subject !== subjectFilter) return false;
        if (chapterFilter !== "all" && rec.fromChapterId !== chapterFilter) return false;
        if (!clean) return true;
        const hay = [rec.subject, rec.content, rec.quote, rec.knowledgeTopic ?? ""]
          .join(" ")
          .normalize("NFKC")
          .toLocaleLowerCase("zh-CN");
        return hay.includes(clean);
      })
      .sort((a, b) => {
        const diff = (featuredSet.has(a.subject) ? 0 : 1) - (featuredSet.has(b.subject) ? 0 : 1);
        return diff !== 0 ? diff : b.fromChapterNumber - a.fromChapterNumber;
      });
  }, [chapterFilter, featuredSet, records, searchQuery, showRevoked, subjectFilter]);

  if (!effectiveEnabled) return null;

  async function runStatusAction(record: MemoryRecordView, action: "revoke" | "restore" | "confirm"): Promise<void> {
    if (busyId) return;
    setBusyId(record.id);
    setError(null);
    try {
      if (action === "revoke") await revokeKnowledgeRecord(bookId, record.id, lineId);
      else if (action === "restore") await restoreKnowledgeRecord(bookId, record.id, lineId);
      else await confirmKnowledgeRecord(bookId, record.id, lineId);
      await refresh();
      onChanged?.();
    } catch (caught) {
      setError(errorMessage(caught, "操作未能完成，请重试"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className={`knowledge-panel${variant === "compact" ? " is-compact" : ""}`} aria-label="人物知情记录">
      <div className="knowledge-toolbar">
        <div className="knowledge-filters">
          <select className="select knowledge-select" aria-label="按人物筛选知情" value={subjectFilter} onChange={(e) => setSubjectFilter(e.target.value)}>
            <option value="all">全部人物</option>
            {subjectOptions.map((name) => (
              <option key={name} value={name}>{featuredSet.has(name) ? `★ ${name}` : name}</option>
            ))}
          </select>
          {chapters.length > 0 ? (
            <select className="select knowledge-select" aria-label="按章节筛选知情" value={chapterFilter} onChange={(e) => setChapterFilter(e.target.value)}>
              <option value="all">全部章节</option>
              {chapters.map((ch) => <option key={ch.id} value={ch.id}>第 {ch.number} 章 · {ch.title}</option>)}
            </select>
          ) : null}
          {variant === "full" ? (
            <input type="search" className="input knowledge-search" aria-label="搜索知情事实或引文" placeholder="搜事实或引文…"
              value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => { if (!e.nativeEvent.isComposing && e.keyCode !== 229 && e.key === "Enter") e.preventDefault(); }} />
          ) : null}
        </div>
        <div className="knowledge-actions">
          <button type="button" className={`btn btn-sm ${showRevoked ? "btn-outline" : "btn-quiet"}`} aria-pressed={showRevoked}
            onClick={() => setShowRevoked((prev) => !prev)}>{showRevoked ? "隐藏已撤销" : "含已撤销"}</button>
          {!readOnly ? (
            <button type="button" className="btn btn-sm btn-outline" onClick={() => setAdding((prev) => !prev)}>
              <PlusIcon size="sm" />{adding ? "收起录入" : "补录知情"}
            </button>
          ) : null}
        </div>
      </div>

      {adding && !readOnly ? (
        <KnowledgeAddForm bookId={bookId} lineId={lineId} chapters={chapters} subjectOptions={subjectOptions}
          defaultChapterId={currentChapterId} onCancel={() => setAdding(false)}
          onCreated={async () => { setAdding(false); await refresh(); onChanged?.(); }} />
      ) : null}
      {error ? <p className="alert alert-error" role="alert">{error}</p> : null}

      {loading ? <p className="knowledge-empty" role="status">正在读取人物知情记录…</p> :
        visibleRecords.length === 0 ? <p className="knowledge-empty">暂无符合条件的人物知情记录。</p> : (
          <ul className="knowledge-list">
            {visibleRecords.map((record) => {
              const isRevoked = record.status === "revoked";
              const isPending = record.status === "pending_review";
              return (
                <li key={record.id} className={`knowledge-card${isRevoked ? " is-revoked" : ""}${isPending ? " is-pending" : ""}`}>
                  <div className="knowledge-card-head">
                    <strong className="knowledge-subject">{record.subject}</strong>
                    {record.fromChapterNumber > 0 ? <span className="chip chip-muted">自第 {record.fromChapterNumber} 章起</span> : null}
                    {featuredSet.has(record.subject) ? <span className="chip chip-accent">本章出场</span> : null}
                    {record.knowledgeTopic ? <span className="chip">{record.knowledgeTopic}</span> : null}
                    {isPending ? <span className="chip chip-warning">待核对</span> : null}
                    {isRevoked ? <span className="chip chip-danger">已撤销</span> : null}
                  </div>
                  <p className="knowledge-content">{record.content}</p>
                  {record.quote ? (onLocateQuote ? (
                    <button type="button" className="knowledge-quote-btn" onClick={() => onLocateQuote({
                      chapterId: record.fromChapterId, quote: record.quote, before: record.anchorBefore, after: record.anchorAfter,
                    })}>“{quoteForDisplay(record.quote)}”</button>
                  ) : <p className="knowledge-quote">“{quoteForDisplay(record.quote)}”</p>) : null}
                  {!readOnly ? (
                    <div className="knowledge-card-actions">
                      {isPending ? <button type="button" className="btn btn-sm btn-outline" disabled={busyId !== null}
                        onClick={() => void runStatusAction(record, "confirm")}><CheckIcon size="sm" />确认生效</button> : null}
                      {isRevoked ? <button type="button" className="btn btn-sm btn-outline" disabled={busyId !== null}
                        onClick={() => void runStatusAction(record, "restore")}><RefreshIcon size="sm" />恢复</button>
                        : <button type="button" className="btn btn-sm btn-quiet" disabled={busyId !== null}
                          onClick={() => void runStatusAction(record, "revoke")}>撤销</button>}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}
