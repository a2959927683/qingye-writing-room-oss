import type {
  BookSummary,
  ChapterContent,
  ContextItemView,
  LoreCard,
  ContextPackageView,
} from "../../shared/types";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { TopBar } from "../components/TopBar";
import { LoadingBlock, PageError } from "../components/page-data";
import {
  ArrowRightIcon,
  BookOpenIcon,
  ContextIcon,
  EyeIcon,
  WarningIcon,
} from "../components/icons";
import { api, jsonBody } from "../lib/api";
import { actionGuard } from "../lib/action-guard";
import { useBookEvents } from "../lib/events";
import { formatCount, formatDateTime } from "../lib/format";
import { Link, navigate } from "../lib/router";

type Group = ContextItemView["group"] | "旧章片段";
type ContextView = Omit<ContextPackageView, "items"> & {
  items: Array<Omit<ContextItemView, "group"> & { group: Group }>;
  excludedCards: Array<{ id: string; title: string }>;
  trimmedItems: Array<{ id: string; title: string; group: Group }>;
  selectionPending: boolean;
};
const GROUP_ORDER: Group[] = ["书", "记忆本", "资料卡", "章纲", "上一章", "旧章片段"];

const GROUP_NOTE: Record<Group, string> = {
  书: "这本书的基本信息",
  记忆本: "到上一章为止，人物和东西的状态",
  资料卡: "和这一章有关的资料",
  章纲: "本章和后面几章要发生的事（只看到这里，防剧透）",
  上一章: "上一章原文",
  旧章片段: "从前文精选的原文",
};

export function ContextPage({
  bookId,
  chapterId,
  draftId = null,
}: {
  bookId: string;
  chapterId: string | null;
  draftId?: string | null;
}): ReactNode {
  const [resolvedChapterId, setResolvedChapterId] = useState<string | null>(chapterId);
  const [book, setBook] = useState<BookSummary | null>(null);
  const [chapter, setChapter] = useState<ChapterContent | null>(null);
  const [context, setContext] = useState<ContextView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openIds, setOpenIds] = useState<string[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const [cards, setCards] = useState<LoreCard[]>([]);
  const [addId, setAddId] = useState("");
  const [busyCardIds, setBusyCardIds] = useState<Set<string>>(() => new Set());
  const [actionError, setActionError] = useState<string | null>(null);
  const loadRevision = useRef(0);
  const bookPath = `/api/books/${bookId}`;
  const effectiveChapterId = chapterId ?? resolvedChapterId;
  const contextPath = effectiveChapterId ? `${bookPath}/context/${effectiveChapterId}` : "";
  const incoming = contextPath
    ? (draftId ? `${contextPath}?proposal=${encodeURIComponent(draftId)}` : contextPath)
    : "";

  useEffect(() => {
    setResolvedChapterId(chapterId);
  }, [chapterId]);

  useEffect(() => {
    if (chapterId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api<{ framework?: { parts?: Array<{ chapters?: Array<{ id: string }> }> } }>(`${bookPath}/framework`)
      .then((data) => {
        if (cancelled) return;
        const firstId = data.framework?.parts?.flatMap((p) => p.chapters ?? [])[0]?.id ?? null;
        if (!firstId) {
          setError("这本书还没有章节，请先在框架或写作室创建第一章后再查看资料包");
          setLoading(false);
          return;
        }
        setResolvedChapterId(firstId);
        navigate(`/books/${bookId}/context/${firstId}${draftId ? `?draft=${encodeURIComponent(draftId)}` : ""}`, {
          replace: true,
        });
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "资料包读不了，请稍后再试");
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, bookPath, chapterId, draftId, reloadKey]);

  const reloadContext = useCallback(async () => {
    if (!incoming) return;
    const round = ++loadRevision.current;
    const [next, result] = await Promise.all([
      api<ContextView>(incoming),
      draftId ? Promise.resolve({ cards: [] }) : api<{ cards: LoreCard[] }>(`${bookPath}/lore`),
    ]);
    if (round !== loadRevision.current) return;
    setContext(next);
    setCards(result.cards);
  }, [bookPath, draftId, incoming]);

  useEffect(() => {
    if (!effectiveChapterId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    Promise.all([
      api<{ book: BookSummary }>(bookPath),
      api<{ chapter: ChapterContent }>(`${bookPath}/chapters/${effectiveChapterId}`),
      reloadContext(),
    ])
      .then(([bookData, chapterData]) => {
        if (cancelled) return;
        setBook(bookData.book);
        setChapter(chapterData.chapter);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "资料包读不了，请稍后再试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bookPath, effectiveChapterId, reloadContext, reloadKey]);

  useBookEvents({
    bookId,
    lineId: book?.activeLineId ?? "main",
    enabled: Boolean(effectiveChapterId),
    onEvent(event) {
      if (draftId) return;
      const sameChapter = event.data.chapterId === effectiveChapterId;
      if (event.kind === "framework" || (event.kind === "lore" && (!event.data.contextOverride || sameChapter)) ||
        (event.kind === "memory" && (!event.data.contextSelectionReady || sameChapter))) {
        void reloadContext().catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "资料包读不了"));
      }
    },
    onResync() {
      if (!draftId) void reloadContext().catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "资料包读不了"));
    },
  });

  const groups = useMemo(() => {
    if (!context) return [];
    const normalized = query.normalize("NFKC").toLocaleLowerCase("zh-CN").trim();
    const matches = context.items.filter((item) => (!source || item.group === source) && (!normalized ||
      [item.title, item.summary, item.text, item.reason, item.source].join(" ")
        .normalize("NFKC").toLocaleLowerCase("zh-CN").includes(normalized)));
    return GROUP_ORDER.map((group) => ({
      group,
      items: matches.filter((item) => item.group === group),
    })).filter((entry) => entry.items.length > 0);
  }, [context, query, source]);

  async function changeCard(event: MouseEvent<HTMLButtonElement>, cardId: string, decision: "include" | "exclude" | null) {
    if (busyCardIds.has(cardId) || !cardId || draftId) return;
    const guard = actionGuard.begin({ scope: "context-card", objectId: cardId },
      event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined);
    if (!guard) return;
    setBusyCardIds((prev) => new Set(prev).add(cardId));
    setActionError(null);
    try {
      await api(`${contextPath}/cards/${cardId}`, { method: "PUT", body: jsonBody({ decision }) });
      await reloadContext();
      if (decision === "include") setAddId("");
    } catch (caught) {
      setActionError(caught instanceof Error ? caught.message : "没有更新本章的资料卡，请再试一次");
    } finally {
      actionGuard.finish(guard);
      setBusyCardIds((prev) => {
        const next = new Set(prev);
        next.delete(cardId);
        return next;
      });
    }
  }

  const excluded = context?.excludedCards ?? [];
  const included = new Set(context?.items.filter((item) => item.group === "资料卡").map(({ id }) => id));
  const addOptions = cards.filter(({ id }) => !included.has(id) && !excluded.some((item) => item.id === id));

  const outlineItems = context?.items.filter((item) => item.group === "章纲") ?? [];

  const lastOutlineNumber =
    context && outlineItems.length > 0
      ? context.chapterNumber + outlineItems.length - 1
      : context?.chapterNumber ?? 0;

  function toggle(id: string): void {
    setOpenIds((previous) =>
      previous.includes(id) ? previous.filter((entry) => entry !== id) : [...previous, id],
    );
  }

  return (
    <div className="app-frame">
      <TopBar book={book} section="write" onLineChanged={() => setReloadKey((key) => key + 1)} />
      <main className="app-main">
        <div className="page page-wide page-workbench page-context">
          <div className="row row-wrap">
            <div className="stack-sm">
              <span className="eyebrow">资料包</span>
              <h1 className="page-title page-title-sm">
                {chapter ? `第 ${context?.chapterNumber ?? ""} 章 ${chapter.title}` : "资料包"}
              </h1>
            </div>
            <span className="spacer" />
            <Link to={effectiveChapterId ? `/books/${bookId}/write?chapter=${effectiveChapterId}` : `/books/${bookId}/write`} className="btn btn-sm btn-outline">
              回到写作室
            </Link>
          </div>

          {error ? <PageError message={error} onRetry={() => setReloadKey((key) => key + 1)} /> : null}

          {loading ? <LoadingBlock /> : null}

          {context ? (
            <>
              <section className="context-head glass">
                <span className="context-head-icon">
                  <ContextIcon size="2xl" />
                </span>
                <div className="stack-sm">
                  <span className="context-head-title">
                    {context.snapshotOf
                      ? "这一版草稿是看着这些材料写的"
                      : "下次写这一章会带上的材料"}
                  </span>
                  <p className="section-note">{context.note}</p>
                  <span className="hint">
                    {formatCount(context.items.length)} 条材料 · 目标约 {formatCount(context.targetWords)} 字
                    {context.createdAt ? ` · ${formatDateTime(context.createdAt)}` : ""}
                  </span>
                </div>
                <span className="spacer" />
                {context.selectionPending ? <span className="chip chip-warning">精选未完成</span> : null}
                <span className="chip chip-accent">
                  <EyeIcon size="sm" />
                  防剧透：只给到第 {lastOutlineNumber} 章章纲
                </span>
              </section>

              {outlineItems.length > 0 ? (
                <div className="context-outline-note">
                  <WarningIcon size="md" />
                  <span>
                    章纲只看得到本章和后面 {Math.max(0, outlineItems.length - 1)} 章；
                    更后面的章纲和全书结局不会放进资料包，AI 写的时候看不到。
                  </span>
                </div>
              ) : null}

              <div className="context-tools">
                <div className="context-filters row row-wrap">
                  <input type="search" className="input" aria-label="搜索资料包" placeholder="搜索资料包" value={query} onChange={(event) => setQuery(event.target.value)} />
                  <select className="select" aria-label="按来源筛选" value={source} onChange={(event) => setSource(event.target.value)}>
                    <option value="">全部来源</option>
                    {GROUP_ORDER.map((group) => <option key={group}>{group}</option>)}
                  </select>
                  {draftId && effectiveChapterId ? <Link className="btn btn-outline" to={`/books/${bookId}/context/${effectiveChapterId}`}>调整下一版资料包</Link> : null}
                </div>
                {!draftId ? (
                  <section className="context-group context-add-bar stack-sm" aria-label="调整本章资料卡">
                    <div className="context-add-row row row-wrap">
                      <label className="context-add-label" htmlFor="context-add-card-select">添加资料卡</label>
                      <select
                        id="context-add-card-select"
                        className="select context-add-select"
                        value={addId}
                        onChange={(event) => setAddId(event.target.value)}
                      >
                        <option value="">{addOptions.length ? "请选择资料卡" : "没有其他资料卡"}</option>
                        {addOptions.map((card) => <option key={card.id} value={card.id}>{card.name} · {card.category}</option>)}
                      </select>
                      <button type="button" className="btn btn-sm btn-outline" disabled={busyCardIds.has(addId) || !addOptions.some(({ id }) => id === addId)}
                        onClick={(event) => void changeCard(event, addId, "include")}>带入本章</button>
                    </div>
                    {excluded.length > 0 ? <div className="context-adjustments">
                      <h2 className="context-group-title">已从本章移出</h2>
                      {excluded.map(({ id, title }) => <div className="row row-wrap" key={id}>
                        <span>{title}</span><span className="spacer" />
                        <button type="button" className="btn btn-outline" disabled={busyCardIds.has(id)} onClick={(event) => void changeCard(event, id, null)}>恢复默认</button>
                      </div>)}
                    </div> : null}
                  </section>
                ) : null}
              </div>
              {actionError ? <p className="alert alert-error" role="alert">{actionError}</p> : null}
              {context.trimmedItems?.length ? (
                <section className="context-group context-adjustments" aria-label="超限裁剪">
                  <h2 className="context-group-title">超限时裁掉的材料</h2>
                  <ul>{context.trimmedItems.map((item) => <li key={`${item.group}-${item.id}`}>{item.group} · {item.title}</li>)}</ul>
                </section>
              ) : null}
              {groups.length === 0 ? <p className="hint">没有符合条件的材料。</p> : null}
              <div className="context-groups">
                {groups.map(({ group, items }) => (
                  <section className="context-group" key={group} aria-label={`${group}材料`}>
                    <div className="context-group-head">
                      <h2 className="context-group-title">{group}</h2>
                      <span className="context-group-count">{items.length} 条</span>
                      <span className="spacer" />
                      <span className="hint">{GROUP_NOTE[group]}</span>
                    </div>
                    {items.map((item) => {
                      const open = openIds.includes(item.id);
                      return (
                        <div className={`context-item${open ? " is-open" : ""}`} key={`${group}-${item.id}`}>
                          <button
                            type="button"
                            className="context-item-head"
                            onClick={() => toggle(item.id)}
                            aria-expanded={open}
                          >
                            <span className="context-item-lead">
                              <span className="context-item-title">{item.title}</span>
                              <span className="context-item-summary">{item.summary}</span>
                            </span>
                            <span className="context-item-source">{item.source}</span>
                            <span className="spacer" />
                            <span className="context-item-reason" title={item.reason}>
                              {item.reason}
                            </span>
                            <ArrowRightIcon size="sm" className="context-item-arrow" />
                          </button>
                          {open ? <>
                            <pre className="context-item-body">{item.text}</pre>
                            {!draftId && item.group === "资料卡" ? <div className="context-adjustments">
                              <button type="button" className="btn btn-outline" disabled={busyCardIds.has(item.id)}
                                onClick={(event) => void changeCard(event, item.id, "exclude")}>从本章移出</button>
                            </div> : null}
                          </> : null}
                        </div>
                      );
                    })}
                  </section>
                ))}
              </div>

              <div className="context-foot">
                <BookOpenIcon size="md" />
                <span className="hint">
                  资料包是写章时真正给 AI 的那叠材料；每一版草稿都会留一份当时的快照。
                  章纲和上一章原文一定完整带上，未从本章移出的“总是带”资料卡也一样。
                  超预算时依次裁掉旧章材料、记忆本里的记录和可选资料卡。
                </span>
              </div>
            </>
          ) : null}
        </div>
      </main>
    </div>
  );
}
