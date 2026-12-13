import type {
  BookSummary,
  MemoryListResponse,
  MemoryRecordView,
} from "../../shared/types";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TopBar } from "../components/TopBar";
import { LoadingBlock, PageError } from "../components/page-data";
import {
  ClockIcon,
  CloseIcon,
  MemoryIcon,
  RefreshIcon,
  WarningIcon,
} from "../components/icons";
import { useToast } from "../context/Toast";
import { quoteForDisplay } from "../../shared/text";
import { actionGuard } from "../lib/action-guard";
import { api } from "../lib/api";
import { getCachedBook } from "../lib/book-cache";
import { useBookEvents } from "../lib/events";
import { formatDateTime } from "../lib/format";
import { Link, navigate, useLocation } from "../lib/router";
import { AsOfPanel } from "../components/MemoryPanels";
import { KnowledgePanel } from "../features/knowledge/KnowledgePanel";
import { MemoryRecordEditor } from "./MemoryRecordEditor";
import { VirtualList } from "../features/scale/VirtualList";
import { queryMemoryPage } from "../features/insights-api";

type MemoryEntry = MemoryRecordView & { loreCardDeleted?: boolean };
interface CorruptMemoryLine {
  lineNumber: number;
  reason: string;
  raw: string;
}
type MemoryPageData = Omit<MemoryListResponse, "categories" | "records"> & {
  categories: string[];
  records: MemoryEntry[];
  aspects: readonly string[];
  corruptLines?: CorruptMemoryLine[];
  total?: number;
  limit?: number;
  offset?: number;
  hasMore?: boolean;
  subjects?: Array<{ name: string; count: number }>;
};

type MemoryListRow =
  | { kind: "group"; key: string; label: string; count: number }
  | { kind: "record"; key: string; record: MemoryEntry };

const MEMORY_PAGE_SIZE = 80;
const CHAPTER_STRIP_COLLAPSED_LIMIT = 24;
const SEARCH_DEBOUNCE_MS = 250;

type GroupBy = "category" | "subject";

export function MemoryPage({
  bookId,
  recordId,
}: {
  bookId: string;
  recordId: string | null;
}): ReactNode {
  const [book, setBook] = useState<BookSummary | null>(null);
  const [data, setData] = useState<MemoryPageData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const location = useLocation();
  const pendingParam = useMemo(
    () => new URLSearchParams(location.split("?")[1] ?? "").get("pending") === "1",
    [location],
  );
  const [activeTab, setActiveTab] = useState<"memory" | "knowledge">("memory");
  const [groupBy, setGroupBy] = useState<GroupBy>("category");
  const [category, setCategory] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [chaptersExpanded, setChaptersExpanded] = useState(false);
  const [editing, setEditing] = useState<MemoryRecordView | "new" | null>(null);
  const [subject, setSubject] = useState<string | "all">("all");
  const [showPending, setShowPending] = useState(pendingParam);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [confirmAllBusy, setConfirmAllBusy] = useState(false);
  const { showToast } = useToast();

  const lastActionRef = useRef<string | null>(null);
  const loadVersion = useRef(0);

  useEffect(() => {
    if (pendingParam) setShowPending(true);
  }, [pendingParam]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQuery(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    setChaptersExpanded(false);
    let cancelled = false;
    api<{ book: BookSummary }>(`/api/books/${bookId}`)
      .then((bookData) => {
        if (!cancelled) setBook(bookData.book);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bookId]);

  useEffect(() => {
    setOffset(0);
  }, [bookId, category, debouncedQuery, groupBy, showPending, subject]);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    const memoryData = (await queryMemoryPage(bookId, {
      limit: MEMORY_PAGE_SIZE,
      offset,
      category: groupBy === "category" && category !== "all" ? category : undefined,
      subject: groupBy === "subject" && subject !== "all" ? subject : undefined,
      status: showPending ? "pending_review" : undefined,
      q: debouncedQuery.trim() || undefined,
    })) as MemoryPageData;
    if (version !== loadVersion.current) return;
    setData(memoryData);
  }, [bookId, category, debouncedQuery, groupBy, offset, showPending, subject]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    load()
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "记忆本读不了，请稍后再试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [load, reloadKey]);

  useBookEvents({
    bookId,
    lineId: book?.activeLineId ?? "main",
    onEvent: (event) => {
      if (event.kind === "memory" || event.kind === "framework" || event.kind === "lore") {
        void load().catch(() => undefined);
      }
    },
    onResync: () => {
      void load().catch(() => undefined);
    },
  });

  const records = useMemo(() => data?.records ?? [], [data]);
  const pending = records.filter((record) => record.status === "pending_review");

  const filtered = useMemo(() => {
    const clean = debouncedQuery.normalize("NFKC").trim().toLocaleLowerCase("zh-CN");
    return records.filter((record) => {

      if (groupBy === "category" && category !== "all" && record.category !== category) return false;
      if (clean && ![record.subject, record.content, record.category, record.aspect, record.quote, record.checkNote]
        .join(" ").normalize("NFKC").toLocaleLowerCase("zh-CN").includes(clean)) return false;
      if (showPending) return record.status === "pending_review";
      return record.status !== "pending_review";
    });
  }, [records, category, debouncedQuery, groupBy, showPending]);

  const subjectOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const record of filtered) {
      counts.set(record.subject, (counts.get(record.subject) ?? 0) + 1);
    }
    for (const option of data?.subjects ?? []) {
      counts.set(option.name, Math.max(counts.get(option.name) ?? 0, option.count));
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
  }, [data, filtered]);

  const activeSubject =
    groupBy === "subject" && subject !== "all" && subjectOptions.some((item) => item.name === subject) ? subject : "all";

  const visible = useMemo(
    () => filtered.filter((record) => activeSubject === "all" || record.subject === activeSubject),
    [filtered, activeSubject],
  );

  const selected = recordId ? records.find((record) => record.id === recordId) ?? null : null;
  const doneChapters = (data?.chapters ?? []).filter((row) => row.status !== "none");
  const visibleDoneChapters =
    chaptersExpanded || doneChapters.length <= CHAPTER_STRIP_COLLAPSED_LIMIT
      ? doneChapters
      : doneChapters.slice(0, CHAPTER_STRIP_COLLAPSED_LIMIT);

  async function toggleRecord(record: MemoryRecordView): Promise<void> {
    if (busyId) return;
    const revoking = record.status !== "revoked" && !(record.status === "pending_review" && (record.checkNote ?? "").includes("你撤销过"));
    setBusyId(record.id);
    lastActionRef.current = record.id;
    try {
      await api(
        `/api/books/${bookId}/memory/records/${record.id}/${revoking ? "revoke" : "restore"}`,
        { method: "POST" },
      );
      await load();
      showToast(revoking ? "已撤销这条记录，查询里不再生效" : "已恢复这条记录", revoking ? "info" : "success");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "这一步没有成功", "error");
    } finally {
      setBusyId(null);
    }
  }

  useEffect(() => () => {
    actionGuard.invalidate("memory-confirm");
  }, [bookId]);

  async function confirmSingle(record: MemoryRecordView): Promise<void> {
    if (busyId) return;
    const round = actionGuard.begin({ scope: "memory-confirm", objectId: record.id });
    if (!round) return;
    setBusyId(record.id);
    try {
      await api(`/api/books/${bookId}/memory/records/${record.id}/confirm`, { method: "POST" });
      await load();
      showToast("已确认生效，将在写后续章节和查询时带上", "success");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "确认没有成功", "error");
    } finally {
      actionGuard.finish(round);
      setBusyId(null);
    }
  }

  async function confirmAllPending(): Promise<void> {
    if (confirmAllBusy || pending.length === 0) return;
    setConfirmAllBusy(true);
    try {
      const result = await api<{ ok: boolean; count: number }>(`/api/books/${bookId}/memory/pending/confirm`, {
        method: "POST",
        body: JSON.stringify({}),
      });
      await load();
      showToast(`已全部确认生效（共 ${result.count} 条）`, "success");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "批量确认没有成功", "error");
    } finally {
      setConfirmAllBusy(false);
    }
  }

  async function redoChapter(chapterId: string, number: number): Promise<void> {
    try {
      await api(`/api/books/${bookId}/memory/chapters/${chapterId}/redo`, { method: "POST" });
      await load();
      showToast(`第 ${number} 章正在后台重记，完成后这里会更新`, "info");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "重记没有开始", "error");
    }
  }

  const groups =
    groupBy === "category"
      ? (data?.categories ?? []).map((name) => ({
          key: name as string,
          label: name as string,
          records: visible.filter((record) => record.category === name),
        }))
      : subjectOptions
          .filter((item) => activeSubject === "all" || item.name === activeSubject)
          .map((item) => ({
            key: item.name,
            label: item.name,
            records: visible.filter((record) => record.subject === item.name),
          }));

  const totalRecords = data?.total ?? visible.length;
  const hasMoreRecords = data?.hasMore ?? offset + records.length < totalRecords;
  const pageStart = totalRecords === 0 ? 0 : offset + 1;
  const pageEnd = Math.min(offset + Math.max(visible.length, records.length), totalRecords);
  const flatRows = useMemo<MemoryListRow[]>(() => {
    const out: MemoryListRow[] = [];
    for (const group of groups) {
      if (group.records.length === 0) continue;
      out.push({ kind: "group", key: `group:${group.key}`, label: group.label, count: group.records.length });
      for (const record of group.records) {
        out.push({ kind: "record", key: record.id, record });
      }
    }
    return out;
  }, [groups]);

  const headerBook = book ?? getCachedBook(bookId);
  const knowledgeEnabled = Boolean(data?.categories.includes("知情记录") || headerBook?.genre === "novel");

  return (
    <div className="app-frame">
      <TopBar
        book={headerBook}
        section="memory"
        pendingCount={(headerBook?.pendingDraftCount ?? 0) + (headerBook?.pendingFrameworkCount ?? 0)}
        onLineChanged={() => {
          setEditing(null);
          setReloadKey((key) => key + 1);
        }}
      />
      <main className="app-main">
        <div className="page page-wide page-workbench page-memory">
          <div className="row row-wrap">
            <div className="stack-sm">
              <span className="eyebrow">{headerBook?.title ?? "本书"}</span>
              <h1 className="page-title page-title-sm">记忆本</h1>
            </div>
            <span className="spacer" />
            <span className="chip">{records.filter((record) => record.status === "active").length} 条生效</span>
            {pending.length > 0 ? (
              <button
                type="button"
                className={`btn btn-sm ${showPending ? "btn-primary" : "btn-outline"}`}
                onClick={() => setShowPending((value) => !value)}
              >
                <WarningIcon size="md" />
                待你看 {pending.length}
              </button>
            ) : null}
            {pending.length > 0 && showPending ? (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void confirmAllPending()}
                disabled={confirmAllBusy}
              >
                {confirmAllBusy ? <span className="spinner" /> : null}
                全部确认生效
              </button>
            ) : null}
            <button type="button" className="btn btn-sm btn-outline" onClick={() => setEditing("new")} disabled={!data?.chapters.length}>新增记忆</button>
            <Link to={`/books/${bookId}/write`} className="btn btn-sm btn-outline">
              回到写作室
            </Link>
          </div>

          {error ? <PageError message={error} onRetry={() => setReloadKey((key) => key + 1)} /> : null}

          {loading ? (
            <LoadingBlock />
          ) : (
            <>
              {knowledgeEnabled ? (
                <div className="segmented" role="tablist" aria-label="记忆本视图切换">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "memory"}
                    className={`segmented-btn${activeTab === "memory" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("memory")}
                  >
                    记忆本
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeTab === "knowledge"}
                    className={`segmented-btn${activeTab === "knowledge" ? " is-active" : ""}`}
                    onClick={() => setActiveTab("knowledge")}
                  >
                    知情记录
                  </button>
                </div>
              ) : null}
              {knowledgeEnabled && activeTab === "knowledge" ? (
                <KnowledgePanel
                  bookId={bookId}
                  lineId={book?.activeLineId}
                  enabled
                  chapters={(data?.chapters ?? []).map((c) => ({
                    id: c.chapterId,
                    number: c.chapterNumber,
                    title: c.chapterTitle,
                  }))}
                  subjects={subjectOptions.map((item) => item.name)}
                  onChanged={() => void load()}
                />
              ) : (
                <>
              <AsOfPanel
                key={book?.activeLineId ?? "main"}
                bookId={bookId}
                chapters={data?.chapters ?? []}
                onChanged={() => void load()}
              />

              {data?.corruptLines && data.corruptLines.length > 0 ? (
                <div className="alert alert-warning stack-sm" role="status">
                  <div className="row row-wrap">
                    <WarningIcon size="md" className="alert-icon" />
                    <span>
                      记忆文件里有 {data.corruptLines.length} 行记录格式损坏，已隔离跳过，其余记忆继续生效。
                    </span>
                  </div>
                  <details className="raw-preview-details">
                    <summary>查看损坏行原文</summary>
                    <pre className="raw-output-preview">
                      {data.corruptLines
                        .map((line) => `第 ${line.lineNumber} 行（${line.reason}）：${line.raw}`)
                        .join("\n")}
                    </pre>
                  </details>
                </div>
              ) : null}

              {doneChapters.length > 0 ? (
                <section className="stack-sm" aria-label="每章记了什么">
                  <div className="row row-wrap">
                    <span className="eyebrow">每章记了什么</span>
                    <span className="hint">写完的章会在后台自动记；这里能看到记了几条、有没有失败</span>
                    {doneChapters.length > CHAPTER_STRIP_COLLAPSED_LIMIT ? (
                      <>
                        <span className="spacer" />
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet"
                          onClick={() => setChaptersExpanded((prev) => !prev)}
                          aria-expanded={chaptersExpanded}
                        >
                          {chaptersExpanded ? "收起章节状态" : `展开全部（共 ${doneChapters.length} 章）`}
                        </button>
                      </>
                    ) : null}
                  </div>
                  <div className="memory-chapter-strip">
                    {visibleDoneChapters.map((row) => (
                      <div className="memory-chapter-chip" key={row.chapterId}>
                        <span className="memory-chapter-num">第 {row.chapterNumber} 章</span>
                        <span className="memory-chapter-title">{row.chapterTitle}</span>
                        {row.status === "complete" ? (
                          <span className="chip chip-success">
                            记了 {row.activeCount} 条
                          </span>
                        ) : row.status === "failed" || row.status === "interrupted" ? (
                          <span className="chip chip-danger">{row.error?.message ?? "没记上"}</span>
                        ) : row.status === "stopped" ? (
                          <span className="chip chip-warning">已停止</span>
                        ) : (
                          <span className="chip chip-accent">
                            <span className="deco deco-memory status-deco" aria-hidden="true" />
                            <span className="spinner" />
                            {row.status === "queued" ? "排队中" : "正在记"}
                          </span>
                        )}
                        {row.pendingCount > 0 ? (
                          <span className="chip chip-warning">待你看 {row.pendingCount}</span>
                        ) : null}
                        <button
                          type="button"
                          className="btn btn-icon btn-sm btn-quiet"
                          onClick={() => void redoChapter(row.chapterId, row.chapterNumber)}
                          aria-label={`重记第 ${row.chapterNumber} 章`}
                          title="重记这一章"
                        >
                          <RefreshIcon size="sm" />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              <div className="memory-toolbar">
                <input
                  type="search"
                  className="input memory-search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
                      event.preventDefault();
                    }
                  }}
                  placeholder="搜索对象、内容或引文"
                  aria-label="搜索记忆"
                />
                <div className="segmented" role="group" aria-label="分区方式">
                  <button
                    type="button"
                    className={`segmented-btn${groupBy === "category" ? " is-active" : ""}`}
                    onClick={() => { setGroupBy("category"); setSubject("all"); }}
                  >
                    按类别
                  </button>
                  <button
                    type="button"
                    className={`segmented-btn${groupBy === "subject" ? " is-active" : ""}`}
                    onClick={() => { setGroupBy("subject"); setCategory("all"); }}
                  >
                    按人物
                  </button>
                </div>
                {groupBy === "category" ? (
                  <div className="filter-row">
                    <button
                      type="button"
                      className={`chip-filter${category === "all" ? " is-active" : ""}`}
                      onClick={() => setCategory("all")}
                    >
                      全部
                    </button>
                    {(data?.categories ?? []).map((name) => (
                      <button
                        type="button"
                        key={name}
                        className={`chip-filter${category === name ? " is-active" : ""}`}
                        onClick={() => setCategory(name)}
                      >
                        {name}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="filter-row">
                    <button
                      type="button"
                      className={`chip-filter${activeSubject === "all" ? " is-active" : ""}`}
                      onClick={() => setSubject("all")}
                    >
                      全部
                    </button>
                    {subjectOptions.map((item) => (
                      <button
                        type="button"
                        key={item.name}
                        className={`chip-filter${activeSubject === item.name ? " is-active" : ""}`}
                        onClick={() => setSubject(item.name)}
                      >
                        {item.name}
                        <span className="chip-filter-count">{item.count}</span>
                      </button>
                    ))}
                  </div>
                )}
                <span className="spacer" />
                <span className="hint">{totalRecords > visible.length ? `本页 ${visible.length} 条 · 共 ${totalRecords} 条` : `${visible.length} 条`}</span>
              </div>

              {records.length === 0 ? (
                <section className="empty-shelf glass memory-empty">
                  <span className="deco deco-memory empty-deco" aria-hidden="true" />
                  <div className="stack">
                    <h2 className="empty-title">还没有记录</h2>
                    <p className="empty-text">
                      一章写完（采纳 AI 的草稿，或手写后点“本章写完”），后台会自动读一遍，
                      把人物状态、关系、东西归谁这些记下来，每条都带原文出处。
                    </p>
                    <div>
                      <Link to={`/books/${bookId}/write`} className="btn btn-primary">
                        <MemoryIcon size="lg" />
                        去写第一章
                      </Link>
                    </div>
                  </div>
                </section>
              ) : showPending && pending.length === 0 ? (
                <section className="empty-state glass memory-empty">
                  <span className="deco deco-memory empty-deco" aria-hidden="true" />
                  <p className="empty-text">没有待你看的记录。核对都通过了。</p>
                </section>
              ) : visible.length === 0 ? (
                <section className="empty-state glass memory-empty">
                  <span className="deco deco-memory empty-deco" aria-hidden="true" />
                  <p className="empty-text">这一分区还没有记录。换个类别或人物看看。</p>
                </section>
              ) : (
                <div className="memory-layout">
                  <section className="memory-list-panel glass" aria-label="记忆列表">
                    {(() => {
                      const renderRecordButton = (record: (typeof visible)[number]) => (
                        <button
                          key={record.id}
                          type="button"
                          className={`memory-item${record.id === recordId ? " is-active" : ""}${
                            record.status === "revoked" ? " is-revoked" : ""
                          }`}
                          style={{ width: "100%" }}
                          onClick={() =>
                            navigate(`/books/${bookId}/memory/${record.id}`, { scroll: false })
                          }
                        >
                          <span className="memory-item-head">
                            <span className="memory-item-subject">{record.subject}</span>
                            <span className="chip chip-tight">{record.category}</span>
                            <span className="memory-item-from">
                              第 {record.fromChapterNumber} 章起
                            </span>
                          </span>
                          <span className="memory-item-content">{record.content}</span>
                          <span className="memory-item-foot">
                            <span className="memory-quote-mini">
                              {quoteForDisplay(record.quote).slice(0, 42)}…
                            </span>
                            {record.loreCardDeleted ? <span className="chip">资料卡已删除</span> : null}
                            {record.status === "revoked" ? (
                              <span className="chip chip-danger">已撤销</span>
                            ) : record.status === "superseded" ? (
                              <span className="chip">已被重记替换</span>
                            ) : record.status === "pending_review" ? (
                              <span className="chip chip-warning">待你看 · 不生效</span>
                            ) : null}
                          </span>
                          {record.status === "pending_review" && record.checkNote ? (
                            <span className="memory-check-note">原因：{record.checkNote}</span>
                          ) : null}
                        </button>
                      );
                      if (flatRows.length <= 24) {
                        return (
                          <div className="memory-list">
                            {groups
                              .filter((group) => group.records.length > 0)
                              .map((group) => (
                                <div className="memory-group" key={group.key}>
                                  <div className="memory-group-title">
                                    {group.label}
                                    <span className="memory-group-count">{group.records.length}</span>
                                  </div>
                                  {group.records.map(renderRecordButton)}
                                </div>
                              ))}
                          </div>
                        );
                      }
                      return (
                        <VirtualList
                          items={flatRows}
                          itemHeight={112}
                          height={560}
                          threshold={24}
                          getItemKey={(row) => row.key}
                          ariaLabel="记忆列表"
                          renderItem={(row) => {
                            if (row.kind === "group") {
                              return (
                                <div className="memory-group-title">
                                  {row.label}
                                  <span className="memory-group-count">{row.count}</span>
                                </div>
                              );
                            }
                            return renderRecordButton(row.record);
                          }}
                        />
                      );
                    })()}
                    {totalRecords > MEMORY_PAGE_SIZE || offset > 0 ? (
                      <div className="v5-pagination" aria-label="记忆分页">
                        <span className="v5-pagination-info">
                          第 {pageStart}–{pageEnd} 条 / 共 {totalRecords} 条
                        </span>
                        <div className="v5-pagination-actions">
                          <button
                            type="button"
                            className="v5-pagination-btn"
                            disabled={offset <= 0}
                            onClick={() => setOffset((prev) => Math.max(0, prev - MEMORY_PAGE_SIZE))}
                          >
                            上一页
                          </button>
                          <button
                            type="button"
                            className="v5-pagination-btn"
                            disabled={!hasMoreRecords}
                            onClick={() => setOffset((prev) => prev + MEMORY_PAGE_SIZE)}
                          >
                            下一页
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </section>

                  <aside className="memory-detail glass" aria-label="这条记忆的详情">
                    {selected ? (
                      <>
                        <div className="memory-detail-head">
                          <span className="chip chip-accent">{selected.category}</span>
                          <h2 className="memory-detail-title">{selected.subject}</h2>
                          <button
                            type="button"
                            className="btn btn-icon btn-sm btn-quiet"
                            onClick={() => navigate(`/books/${bookId}/memory`, { scroll: false })}
                            aria-label="关闭详情"
                          >
                            <CloseIcon size="lg" />
                          </button>
                        </div>
                        <p className="memory-detail-content">{selected.content}</p>
                        {selected.loreCardDeleted ? <span className="chip">资料卡已删除</span> : null}
                        <div className="memory-facts">
                          <div className="memory-fact">
                            <span className="memory-fact-label">记的是</span>
                            <span>
                              {selected.category} · {selected.aspect}
                            </span>
                          </div>
                          <div className="memory-fact">
                            <span className="memory-fact-label">从第几章起</span>
                            <span>
                              第 {selected.fromChapterNumber} 章
                              {selected.fromChapterTitle ? ` · ${selected.fromChapterTitle}` : ""}
                            </span>
                          </div>
                          <div className="memory-fact">
                            <span className="memory-fact-label">原文引文</span>
                            <div>
                              <blockquote className="memory-quote">{quoteForDisplay(selected.quote)}</blockquote>
                              {selected.anchorBefore || selected.anchorAfter ? (
                                <p className="memory-anchor" title="这句引文在原文里的前后文">
                                  {selected.anchorBefore ? (
                                    <span className="memory-anchor-side">…{selected.anchorBefore}</span>
                                  ) : null}
                                  <span className="memory-anchor-quote">{selected.quote}</span>
                                  {selected.anchorAfter ? (
                                    <span className="memory-anchor-side">{selected.anchorAfter}…</span>
                                  ) : null}
                                </p>
                              ) : (
                                <p className="memory-anchor is-missing">
                                  这条没有存到前后文，定位信息不足，只能按引文对照原文。
                                </p>
                              )}
                            </div>
                          </div>
                          <div className="memory-fact">
                            <span className="memory-fact-label">来源</span>
                            <span>
                              {selected.source === "auto" ? "档案员自动记录" : "你手动记的"} ·{" "}
                              {formatDateTime(selected.createdAt)}
                            </span>
                          </div>
                          {selected.checkNote ? (
                            <div className="memory-fact">
                              <span className="memory-fact-label">核对意见</span>
                              <span>{selected.checkNote}</span>
                            </div>
                          ) : null}
                        </div>
                        <div className="row row-wrap">
                          {selected.status === "pending_review" && !(selected.checkNote ?? "").includes("你撤销过") ? (
                            <button
                              type="button"
                              className="btn btn-primary"
                              onClick={() => void confirmSingle(selected)}
                              disabled={busyId === selected.id}
                            >
                              {busyId === selected.id ? <span className="spinner" /> : null}
                              确认生效
                            </button>
                          ) : null}
                          {selected.status !== "superseded" ? <button type="button" className="btn btn-outline" onClick={() => setEditing(selected)}>修改记忆</button> : null}
                          {selected.status === "revoked" || (selected.status === "pending_review" && (selected.checkNote ?? "").includes("你撤销过")) ? (
                            <button
                              type="button"
                              className="btn btn-outline"
                              onClick={() => void toggleRecord(selected)}
                              disabled={busyId === selected.id}
                            >
                              <ClockIcon size="md" />
                              恢复这条
                            </button>
                          ) : selected.status === "superseded" ? (
                            <p className="hint">这一章重记过，这条旧记录已经被新的替换，不能再撤销或恢复。</p>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-danger-soft"
                              onClick={() => void toggleRecord(selected)}
                              disabled={busyId === selected.id}
                            >
                              {busyId === selected.id ? <span className="spinner" /> : null}
                              撤销这条（查询里不再生效）
                            </button>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="memory-empty-detail">
                        <span className="deco deco-memory" aria-hidden="true" />
                        <span className="memory-detail-title">点一条看详情</span>
                        <p className="empty-text">
                          列表里先看是谁、发生了什么、从第几章起；点进去才展开原文引文和核对意见。
                        </p>
                      </div>
                    )}
                  </aside>
                </div>
              )}
                </>
              )}
            </>
          )}
        </div>
      </main>
      {editing && data ? (
        <MemoryRecordEditor bookId={bookId} record={editing === "new" ? null : editing}
          categories={data.categories} aspects={data.aspects ?? []} chapters={data.chapters} onClose={() => setEditing(null)}
          onSaved={(record) => {
            const wasNew = editing === "new";
            setEditing(null);
            if (wasNew && showPending) setShowPending(false);
            navigate(`/books/${bookId}/memory/${record.id}`, { scroll: false });
            void load().catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "记忆本读不了"));
            showToast("记忆已保存", "success");
          }} />
      ) : null}
    </div>
  );
}
