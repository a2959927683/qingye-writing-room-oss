import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  LORE_LIMITS,
  type BookSummary,
  type BringMode,
  type CorruptLoreCard,
  type LoreField,
  type SeriesCardFork,
  type SeriesSummary,
  type SharedLoreCardView,
} from "../../shared/types";
import { Modal } from "../components/Modal";
import { TopBar } from "../components/TopBar";
import { CheckIcon, CloseIcon, PenIcon, WarningIcon } from "../components/icons";
import { useAiSettings } from "../context/AiSettings";
import { useToast } from "../context/Toast";
import { api, jsonBody, newRequestId } from "../lib/api";
import { getCachedBook } from "../lib/book-cache";
import { useBookEvents } from "../lib/events";
import { duplicateLoreNames, filterLoreCards, type LoreFilters, type LoreReferenceCard } from "../features/lore-ref/catalog";
import { CorruptLoreCardsPanel, EmptyLoreLibrary, LoreDeleteDialog, LoreLibraryFilters } from "../features/lore-ref/LoreLibraryControls";
import { LoreLibraryHeader } from "../features/lore/LoreLibraryHeader";
import { MobileDetailBack } from "../features/mobile/MobileDetailBack";
import { useReportPresence } from "../features/presence/PresenceProvider";
import { useDialogBehavior } from "../lib/dialog";
import { bringLabel, formatDateTime, formatCount } from "../lib/format";
import { Link, navigate } from "../lib/router";

interface CardForm {
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliases: string;
  exclusionWords: string;
  bring: BringMode;
  fields: LoreField[];
}

const EMPTY_FORM: CardForm = {
  category: "人物",
  name: "",
  summary: "",
  detail: "",
  aliases: "",
  exclusionWords: "",
  bring: "mentioned",
  fields: [],
};

const NARROW_QUERY = "(max-width: 1100px)";
const PHONE_QUERY = "(width < 768px)";
const LORE_BATCH_SIZE = 200;

function useMediaQuery(query: string): boolean {
  const [matched, setMatched] = useState(
    () => typeof window !== "undefined" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const handle = () => setMatched(media.matches);
    media.addEventListener("change", handle);
    handle();
    return () => media.removeEventListener("change", handle);
  }, [query]);
  return matched;
}

function formFromCard(card: LoreReferenceCard): CardForm {
  return {
    category: card.category,
    name: card.name,
    summary: card.summary,
    detail: card.detail,
    aliases: (card.aliases ?? []).join("、"),
    exclusionWords: card.exclusionWords?.join("、") ?? "",
    bring: card.bring,
    fields: card.fields,
  };
}

function sameForm(a: CardForm, b: CardForm): boolean {
  return (
    a.category === b.category &&
    a.name === b.name &&
    a.summary === b.summary &&
    a.detail === b.detail &&
    a.aliases === b.aliases &&
    a.exclusionWords === b.exclusionWords &&
    a.bring === b.bring &&
    a.fields.length === b.fields.length &&
    a.fields.every(
      (field, index) =>
        field.label === b.fields[index]?.label && field.value === b.fields[index]?.value,
    )
  );
}

function draftKey(
  editingCard: LoreReferenceCard | null,
  repairingCard: CorruptLoreCard | null,
  category: string,
): string {
  if (editingCard) return `card:${editingCard.id}`;
  if (repairingCard) return `corrupt:${repairingCard.id}`;
  return `new:${category}`;
}

export function LorePage({
  bookId,
  cardId,
}: {
  bookId: string;
  cardId: string | null;
}): ReactNode {
  const [book, setBook] = useState<BookSummary | null>(null);
  const [cards, setCards] = useState<LoreReferenceCard[]>([]);
  const [corruptCards, setCorruptCards] = useState<CorruptLoreCard[]>([]);
  const [series, setSeries] = useState<SeriesSummary | null>(null);
  const [sharedCards, setSharedCards] = useState<SharedLoreCardView[]>([]);
  const [seriesForks, setSeriesForks] = useState<SeriesCardFork[]>([]);
  const [promoteCard, setPromoteCard] = useState<LoreReferenceCard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState<LoreFilters>({});
  const [categories, setCategories] = useState<readonly string[]>([]);
  const [categoryFields, setCategoryFields] = useState<Record<string, string[]>>({});
  const [deleting, setDeleting] = useState<LoreReferenceCard | CorruptLoreCard | null>(null);
  const [visibleLimit, setVisibleLimit] = useState(LORE_BATCH_SIZE);
  const [generating, setGenerating] = useState(false);
  const activeCategory = filters.category ?? "all";
  const { settings } = useAiSettings();
  const configured = settings?.configured ?? false;
  const [reloadKey, setReloadKey] = useState(0);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingCard, setEditingCard] = useState<LoreReferenceCard | null>(null);
  const [repairingCard, setRepairingCard] = useState<CorruptLoreCard | null>(null);
  const [form, setForm] = useState<CardForm>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [draftRestored, setDraftRestored] = useState(false);

  const unsavedFormsRef = useRef<Map<string, CardForm>>(new Map());
  const baselineRef = useRef<CardForm>(EMPTY_FORM);

  const formRef = useRef<CardForm>(EMPTY_FORM);
  formRef.current = form;
  const modalSessionRef = useRef(0);
  const formErrorRef = useRef<HTMLDivElement>(null);
  const createRequestRef = useRef<string>(newRequestId());
  const { showToast } = useToast();
  const narrow = useMediaQuery(NARROW_QUERY);
  const phone = useMediaQuery(PHONE_QUERY);

  useEffect(() => {
    if (!formError) return;
    formErrorRef.current?.scrollIntoView({ block: "nearest" });
  }, [formError]);

  const refreshCards = useCallback(() => {
    setReloadKey((key) => key + 1);
  }, []);
  useBookEvents({
    bookId,
    lineId: book?.activeLineId ?? "main",
    onEvent: (event) => { if (event.kind === "lore" || event.kind === "proposal" || event.kind === "series") refreshCards(); },
    onResync: refreshCards,
  });

  useEffect(() => {
    let cancelled = false;
    if (reloadKey === 0) setLoading(true);
    setError(null);
    Promise.all([
      api<{ book: BookSummary }>(`/api/books/${bookId}`),
      api<{
        cards: LoreReferenceCard[];
        corruptCards?: CorruptLoreCard[];
        categories: string[];
        template?: { loreFields: Record<string, string[]> };
        series?: SeriesSummary | null;
        sharedCards?: SharedLoreCardView[];
        forks?: SeriesCardFork[];
      }>(`/api/books/${bookId}/lore`),
    ])
      .then(([bookData, loreData]) => {
        if (cancelled) return;
        setBook(bookData.book);
        setCards(loreData.cards);
        setCorruptCards(loreData.corruptCards ?? []);
        setCategories(loreData.categories);
        setCategoryFields(loreData.template?.loreFields ?? {});
        setSeries(loreData.series ?? null);
        setSharedCards(loreData.sharedCards ?? []);
        setSeriesForks(loreData.forks ?? []);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : "资料库读不了，请稍后再试");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [bookId, reloadKey]);

  const selectedCard = cardId ? cards.find((card) => card.id === cardId) ?? null : null;
  useReportPresence(book ? {
    bookId,
    lineId: book.activeLineId ?? "main",
    view: "lore",
    chapterId: null,
    selectedCardId: selectedCard?.id ?? null,
  } : null);
  const duplicateIds = useMemo(() => duplicateLoreNames(cards), [cards]);
  const visibleCards = useMemo(() => filterLoreCards(cards, filters), [cards, filters]);
  const visibleCategories = useMemo(
    () => (activeCategory === "all" ? categories : [activeCategory]),
    [activeCategory, categories],
  );
  useEffect(() => {
    setVisibleLimit(LORE_BATCH_SIZE);
  }, [bookId, filters]);
  const visibleCardsByCategory = useMemo(() => {
    const map = new Map<string, LoreReferenceCard[]>();
    for (const card of visibleCards) {
      const bucket = map.get(card.category);
      if (bucket) bucket.push(card);
      else map.set(card.category, [card]);
    }
    return map;
  }, [visibleCards]);
  const { displayedGroups, displayedCount, totalDisplayedPool } = useMemo(() => {
    let remaining = visibleLimit;
    let total = 0;
    const groups: Array<{ category: string; cards: LoreReferenceCard[] }> = [];
    for (const category of visibleCategories) {
      const categoryCards = visibleCardsByCategory.get(category) ?? [];
      total += categoryCards.length;
      if (categoryCards.length === 0) {
        if (activeCategory === category) {
          groups.push({ category, cards: [] });
        }
        continue;
      }
      if (remaining <= 0) continue;
      const slice = categoryCards.slice(0, remaining);
      remaining -= slice.length;
      groups.push({ category, cards: slice });
    }
    return {
      displayedGroups: groups,
      displayedCount: visibleLimit - remaining,
      totalDisplayedPool: total,
    };
  }, [activeCategory, visibleCategories, visibleCardsByCategory, visibleLimit]);
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { category } of cards) counts.set(category, (counts.get(category) ?? 0) + 1);
    return counts;
  }, [cards]);
  const cardFieldLabels = [...new Set([...(categoryFields[form.category] ?? []), ...form.fields.map(({ label }) => label)])];

  async function generateDraft(): Promise<void> {
    if (generating || !configured) return;
    if (book?.pendingDraftCount) {
      navigate(`/books/${bookId}/approval`);
      return;
    }
    setGenerating(true);
    setError(null);
    try {
      const result = await api<{ ok: boolean; error?: { message: string } }>(`/api/books/${bookId}/lore/draft`, { method: "POST" });
      if (!result.ok) {
        setError(result.error?.message ?? "资料库初稿没有生成，请稍后再试");
        return;
      }
      navigate(`/books/${bookId}/approval`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "资料库初稿没有生成，请稍后再试");
    } finally {
      setGenerating(false);
    }
  }

  async function removeCard(card: LoreReferenceCard | CorruptLoreCard): Promise<void> {
    await api(`/api/books/${bookId}/lore/${card.id}`, {
      method: "DELETE",
      body: jsonBody({ confirmed: true, ...("version" in card ? { version: card.version } : {}) }),
    });
    setCards((current) => current.filter(({ id }) => id !== card.id));
    setCorruptCards((current) => current.filter(({ id }) => id !== card.id));
    if (card.id === cardId) closeDetail();
    showToast("已删除资料卡，已有记忆记录仍保留", "success");
  }

  function openNewCard(): void {
    const category = activeCategory === "all" ? (categories.includes("人物") ? "人物" : categories[0] ?? "") : activeCategory;
    const blank: CardForm = { ...EMPTY_FORM, category };
    const keyed = unsavedFormsRef.current.get(draftKey(null, null, category));
    modalSessionRef.current += 1;
    setEditingCard(null);
    setRepairingCard(null);
    baselineRef.current = blank;
    setForm(keyed ?? blank);
    setDraftRestored(Boolean(keyed));
    setFormError(null);
    setModalOpen(true);
  }

  function openEditCard(card: LoreReferenceCard): void {
    const saved = formFromCard(card);
    const keyed = unsavedFormsRef.current.get(draftKey(card, null, card.category));
    modalSessionRef.current += 1;
    setEditingCard(card);
    setRepairingCard(null);
    baselineRef.current = saved;
    setForm(keyed ?? saved);
    setDraftRestored(Boolean(keyed));
    setFormError(null);
    setModalOpen(true);
  }

  function openRepairCard(card: CorruptLoreCard): void {
    const category = activeCategory === "all" ? (categories.includes("人物") ? "人物" : categories[0] ?? "") : activeCategory;
    const blank: CardForm = { ...EMPTY_FORM, category };
    const keyed = unsavedFormsRef.current.get(draftKey(null, card, category));
    modalSessionRef.current += 1;
    setEditingCard(null);
    setRepairingCard(card);
    baselineRef.current = blank;
    setForm(keyed ?? blank);
    setDraftRestored(Boolean(keyed));
    setFormError(null);
    setModalOpen(true);
  }

  const closeModal = useCallback(() => {
    modalSessionRef.current += 1;
    const current = formRef.current;
    if (!sameForm(current, baselineRef.current)) {
      unsavedFormsRef.current.set(draftKey(editingCard, repairingCard, current.category), current);
    }
    setSaving(false);
    setModalOpen(false);
    setEditingCard(null);
    setRepairingCard(null);
    setDraftRestored(false);
    setFormError(null);
  }, [editingCard, repairingCard]);

  function cancelEdit(): void {
    modalSessionRef.current += 1;
    unsavedFormsRef.current.delete(draftKey(editingCard, repairingCard, formRef.current.category));
    setSaving(false);
    setModalOpen(false);
    setEditingCard(null);
    setRepairingCard(null);
    setDraftRestored(false);
    setFormError(null);
  }

  function discardModalDraft(): void {
    unsavedFormsRef.current.delete(draftKey(editingCard, repairingCard, formRef.current.category));
    setForm(baselineRef.current);
    setDraftRestored(false);
    setFormError(null);
  }

  async function saveCard(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    event.stopPropagation();
    if (saving) return;
    setFormError(null);
    if (!form.name.trim()) {
      setFormError("请给这张卡起一个名字");
      return;
    }
    if (!form.summary.trim()) {
      setFormError("请写一句摘要，列表里会显示它");
      return;
    }
    const aliasList = form.aliases
      .split(/[,，、\n]/)
      .map((alias) => alias.trim())
      .filter(Boolean);
    const tooLongAlias = aliasList.find((alias) => alias.length > LORE_LIMITS.alias);
    if (tooLongAlias) {
      setFormError(
        `别名「${tooLongAlias.slice(0, 12)}…」最多 ${LORE_LIMITS.alias} 字，这条有 ${tooLongAlias.length} 字。别名要短到能在正文里被认出来，删短一点再保存。`,
      );
      return;
    }
    const session = modalSessionRef.current;
    const keyAtSubmit = draftKey(editingCard, repairingCard, form.category);
    const targetCardId = editingCard?.id ?? repairingCard?.id ?? null;
    const isRepair = repairingCard !== null;
    setSaving(true);
    try {
      const body = JSON.stringify({
        category: form.category,
        name: form.name.trim(),
        summary: form.summary.trim(),
        detail: form.detail.trim(),
        aliases: aliasList,
        exclusionWords: form.exclusionWords.split(/[,，、\n]/).map((word) => word.trim()).filter(Boolean),
        bring: form.bring,
        fields: form.fields.filter(({ value }) => value.trim()),
        ...(editingCard ? { version: editingCard.version } : !isRepair ? { requestId: createRequestRef.current } : {}),
      });
      const data = targetCardId
        ? await api<{ card: LoreReferenceCard }>(`/api/books/${bookId}/lore/${targetCardId}`, {
            method: "PUT",
            body,
          })
        : await api<{ card: LoreReferenceCard }>(`/api/books/${bookId}/lore`, {
            method: "POST",
            body,
          });
      createRequestRef.current = newRequestId();
      setCards((previous) => {
        const exists = previous.some((card) => card.id === data.card.id);
        return exists
          ? previous.map((card) => (card.id === data.card.id ? data.card : card))
          : [...previous, data.card];
      });
      if (isRepair) {
        setCorruptCards((previous) => previous.filter((card) => card.id !== data.card.id));
      }
      unsavedFormsRef.current.delete(keyAtSubmit);
      if (session !== modalSessionRef.current) return;

      if (activeCategory !== "all" && activeCategory !== data.card.category) {
        setFilters((current) => ({ ...current, category: data.card.category }));
      }
      setModalOpen(false);
      setEditingCard(null);
      setRepairingCard(null);
      setDraftRestored(false);
      setFormError(null);
      navigate(`/books/${bookId}/lore/${data.card.id}`, { scroll: false });
      showToast(isRepair ? "损坏资料卡已修复" : editingCard ? "资料卡已更新" : "资料卡已新建", "success");
    } catch (caught) {
      if (session === modalSessionRef.current) {
        setFormError(caught instanceof Error ? caught.message : "保存失败，请稍后再试");
      }
    } finally {
      if (session === modalSessionRef.current) setSaving(false);
    }
  }

  function closeDetail(): void {
    navigate(`/books/${bookId}/lore`, { scroll: false });
  }

  function renderDetail(): ReactNode {
    if (selectedCard) {
      return (
        <>
          <div className="lore-detail-head">
            <MobileDetailBack onBack={closeDetail}>返回资料列表</MobileDetailBack>
            <span className="deco deco-cards" aria-hidden="true" />
            <div className="lore-detail-heading">
              <span className="chip chip-accent">{selectedCard.category}</span>
              <h2 className="lore-detail-title">{selectedCard.name}</h2>
              {duplicateIds.has(selectedCard.id) ? <span className="chip chip-warning">有同名卡</span> : null}
            </div>
            <div className="lore-detail-actions">
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => openEditCard(selectedCard)}
              >
                <PenIcon size="md" />
                编辑
              </button>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => setPromoteCard(selectedCard)}
              >
                同步到系列
              </button>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setDeleting(selectedCard)}>删除</button>
              <button
                type="button"
                className="btn btn-icon btn-sm btn-quiet detail-close"
                onClick={closeDetail}
                aria-label="关闭详情"
              >
                <CloseIcon size="lg" />
              </button>
            </div>
          </div>
          <div className="lore-detail-body">
            <p className="lore-detail-summary">{selectedCard.summary}</p>
            {selectedCard.detail.trim() !== selectedCard.summary.trim() && <p className="lore-detail-text">{selectedCard.detail}</p>}
            {selectedCard.fields.length > 0 ? (
              <div className="lore-fields">
                {selectedCard.fields.map((field, index) => (
                  <div className="lore-field" key={`${selectedCard.id}-${field.label}-${index}`}>
                    <div className="lore-field-label">{field.label}</div>
                    <div className="lore-field-value">{field.value}</div>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="divider" />
            <div className="row row-wrap">
              <span className="chip chip-muted">带入方式 · {bringLabel(selectedCard.bring)}</span>
              {(selectedCard.aliases ?? []).length > 0 ? (
                <span className="count-text">别名：{(selectedCard.aliases ?? []).join("、")}</span>
              ) : null}
              {selectedCard.exclusionWords?.length ? <span className="count-text">排除词：{selectedCard.exclusionWords.join("、")}</span> : null}
            </div>
            <span className="meta-text" title={`卡片编号 ${selectedCard.id}`}>
              更新于 {formatDateTime(selectedCard.updatedAt)}
            </span>
          </div>
        </>
      );
    }
    if (cardId) {
      return (
        <div className="lore-empty-detail">
          <MobileDetailBack onBack={closeDetail}>返回资料列表</MobileDetailBack>
          <span className="deco deco-cards" aria-hidden="true" />
          <span className="lore-empty-detail-title">这张卡不在了</span>
          <p className="empty-text">可能已经被删除或移走。回到列表重新选一张。</p>
          <button type="button" className="btn btn-outline btn-sm" onClick={closeDetail}>
            回到列表
          </button>
        </div>
      );
    }
    return (
      <div className="lore-empty-detail">
        <span className="deco deco-cards" aria-hidden="true" />
        <span className="lore-empty-detail-title">点一张卡看详情</span>
        <p className="empty-text">
          选中左侧资料卡，即可查看设定、别名和带入方式。
        </p>
      </div>
    );
  }

  const drawerRef = useRef<HTMLElement>(null);
  const drawerOpen = narrow && !phone && selectedCard !== null;
  const mobileDetailOpen = phone && Boolean(selectedCard || cardId);
  useDialogBehavior({
    open: drawerOpen,
    onClose: closeDetail,
    containerRef: drawerRef,
    initialFocus: () => drawerRef.current?.querySelector<HTMLElement>(".detail-close") ?? null,
  });

  const detailDrawer = drawerOpen ? (
    <>
      <div className="lore-detail-backdrop" onClick={closeDetail} aria-hidden="true" />
      <aside
        className="lore-detail-panel glass is-open"
        role="dialog"
        aria-modal="true"
        aria-label="资料卡详情"
        ref={drawerRef}
        tabIndex={-1}
      >
        {renderDetail()}
      </aside>
    </>
  ) : null;

  const headerBook = book ?? getCachedBook(bookId);

  return (
    <div className="app-frame is-fill">
      <TopBar
        book={headerBook}
        section="lore"
        pendingCount={headerBook?.pendingDraftCount ?? 0}
        onLineChanged={refreshCards}
      />
      <main className="app-main lore-main">
        <div className="page page-wide lore-page">
          <LoreLibraryHeader
            loading={loading}
            onNew={openNewCard}
            bookId={bookId}
            lineId={book?.activeLineId}
            series={series}
            sharedCards={sharedCards}
            localCards={cards}
            forks={seriesForks}
            promoteLocalCard={promoteCard}
            onPromoteClose={() => setPromoteCard(null)}
            onForked={() => refreshCards()}
            onPromoted={() => refreshCards()}
            onChanged={refreshCards}
          />

          {book && book.pendingDraftCount > 0 ? (
            <div className="alert alert-warning" role="status">
              <WarningIcon size="lg" className="alert-icon" />
              <span>
                还有 {formatCount(book.pendingDraftCount)} 张资料库初稿没有审批。审批通过后才会出现在这里。
              </span>
              <span className="spacer" />
              <Link to={`/books/${bookId}/approval`} className="btn btn-sm btn-outline">
                去审批
              </Link>
            </div>
          ) : null}

          {error ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <div className="stack-sm">
                <span>{error}</span>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => setReloadKey((key) => key + 1)}
                >
                  重新加载
                </button>
              </div>
            </div>
          ) : null}

          {loading ? (
            <div className="lore-layout">
              <div className="skeleton skeleton-lg" />
              <div className="skeleton skeleton-xl" />
              <div className="skeleton skeleton-xl" />
            </div>
          ) : (
            <div className="lore-layout" data-mobile-detail={mobileDetailOpen}>
              {!phone && <aside className="lore-categories glass" aria-label="资料库类别">
                <span className="lore-categories-title">按类别看</span>
                <button type="button" className={`category-btn${activeCategory === "all" ? " is-active" : ""}`}
                  aria-pressed={activeCategory === "all"} onClick={() => setFilters((current) => ({ ...current, category: undefined }))}>
                  <span>全部</span><span className="category-count">{cards.length}</span>
                </button>
                {categories.map((category) => (
                  <button type="button" key={category} className={`category-btn${activeCategory === category ? " is-active" : ""}`}
                    aria-pressed={activeCategory === category} onClick={() => setFilters((current) => ({ ...current, category }))}>
                    <span>{category}</span><span className="category-count">{categoryCounts.get(category) ?? 0}</span>
                  </button>
                ))}
              </aside>}

              <section className="lore-list-panel glass" aria-label="资料卡列表">
                <div className="lore-list-head">
                  <span className="lore-list-title">
                    {activeCategory === "all" ? "全部资料" : activeCategory}
                  </span>
                  <span className="count-text" role="status" aria-atomic="true">
                    {visibleCards.length} 张
                    {activeCategory === "all" ? null : (
                      <span className="count-muted"> · 全库 {cards.length} 张</span>
                    )}
                  </span>
                </div>
                <div className="lore-filter-bar">
                  <LoreLibraryFilters value={filters} onChange={setFilters}
                    categories={phone ? categories.map((name) => ({ name, count: categoryCounts.get(name) ?? 0 })) : undefined} />
                </div>
                <div className="lore-list">
                  <CorruptLoreCardsPanel
                    cards={corruptCards}
                    onRepair={openRepairCard}
                    onDelete={(card) => setDeleting(card)}
                  />
                  {cards.length === 0 ? (
                    configured ? (
                      <EmptyLoreLibrary onCreate={openNewCard} onGenerate={() => void generateDraft()} generating={generating} />
                    ) : (
                      <div className="empty-state empty-state-center lore-empty">
                        <span className="deco deco-cards empty-deco" aria-hidden="true" />
                        <h2 className="empty-title">资料库还是空的</h2>
                        <p className="empty-text">把人物、地点和设定放进资料卡，写作时可以随手查。</p>
                        <button type="button" className="btn btn-primary" onClick={openNewCard}>新建资料卡</button>
                        <button type="button" className="btn btn-outline" disabled>让 AI 生成资料库初稿</button>
                        <Link to="/settings" className="btn btn-quiet">先去设置填写中转站</Link>
                      </div>
                    )
                  ) : visibleCards.length === 0 ? (
                    <div className="empty-state lore-empty-small"><p>没有找到符合条件的资料卡。</p>
                      <button className="btn btn-quiet" type="button" onClick={() => setFilters({})}>清除筛选</button>
                    </div>
                  ) : (
                    <>
                      {displayedGroups.map(({ category, cards: categoryCards }) => {
                        if (categoryCards.length === 0) {
                          return (
                            <div className="empty-state lore-empty-small" key={category}>
                              <span className="deco deco-cards empty-deco" aria-hidden="true" />
                              <p className="empty-text">这一类还没有资料卡。</p>
                              <button type="button" className="btn btn-sm btn-primary" onClick={openNewCard}>
                                新建一张「{category}」
                              </button>
                            </div>
                          );
                        }
                        return (
                          <div className="lore-group" key={category}>
                            <div className="lore-group-title">{category}</div>
                            {categoryCards.map((card) => (
                              <Link
                                key={card.id}
                                to={`/books/${bookId}/lore/${card.id}`}
                                scroll={false}
                                className={`lore-item${card.id === cardId ? " is-active" : ""}`}
                                aria-current={card.id === cardId ? "page" : undefined}
                              >
                                <div className="lore-item-top">
                                  <span className="lore-item-name">{card.name}</span>
                                  {duplicateIds.has(card.id) ? <span className="chip chip-warning">有同名卡</span> : null}
                                  <span
                                    className={`chip${
                                      card.bring === "always" ? " chip-accent" : ""
                                    }`}
                                  >
                                    {bringLabel(card.bring)}
                                  </span>
                                </div>
                                <span className="lore-item-summary">{card.summary}</span>
                                <span className="lore-item-meta">
                                  <span className="chip">{card.category}</span>
                                  {(card.aliases ?? []).length > 0 ? (
                                    <span className="count-text">
                                      别名 {(card.aliases ?? []).join("、")}
                                    </span>
                                  ) : null}
                                </span>
                              </Link>
                            ))}
                          </div>
                        );
                      })}
                      {displayedCount < totalDisplayedPool ? (
                        <div className="row row-wrap" style={{ justifyContent: "center", paddingBlock: "var(--space-2)" }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => setVisibleLimit((prev) => prev + LORE_BATCH_SIZE)}
                          >
                            加载更多资料卡（已显示 {displayedCount} / {totalDisplayedPool} 张）
                          </button>
                        </div>
                      ) : null}
                    </>
                  )}
                </div>
              </section>

              {narrow && !phone ? null : (
                <aside
                  className={`lore-detail-panel glass${selectedCard || mobileDetailOpen ? " is-open" : ""}`}
                  aria-label="资料卡详情"
                >
                  {renderDetail()}
                </aside>
              )}
            </div>
          )}
        </div>
      </main>

      {detailDrawer ? createPortal(detailDrawer, document.body) : null}
      {deleting ? <LoreDeleteDialog key={deleting.id} card={deleting} onCancel={() => setDeleting(null)} onDelete={removeCard} /> : null}

      <Modal
        open={modalOpen}
        title={repairingCard ? "修复损坏的资料卡" : editingCard ? "修改资料卡" : "新建资料卡"}
        onClose={closeModal}
      >
        <form onSubmit={(event) => void saveCard(event)} noValidate>
          {repairingCard ? (
            <div className="alert alert-warning form-alert stack-sm" role="status">
              <span>{repairingCard.reason}</span>
              <details className="raw-preview-details">
                <summary>查看损坏文件原文</summary>
                <pre className="raw-output-preview">{repairingCard.raw}</pre>
              </details>
            </div>
          ) : null}
          {draftRestored ? (
            <div className="alert form-alert row row-wrap" role="status">
              <PenIcon size="md" />
              <span>上次没保存的修改还留着，接着改完再保存就行。</span>
              <span className="spacer" />
              <button type="button" className="btn btn-sm btn-quiet" onClick={discardModalDraft}>
                放弃草稿
              </button>
            </div>
          ) : null}
          <div className="form-grid">
            <div className="field">
              <label className="label" htmlFor="card-category">
                类别
              </label>
              <select
                id="card-category"
                className="select"
                value={form.category}
                onChange={(event) =>
                  setForm((previous) => ({
                    ...previous,
                    category: event.target.value,
                  }))
                }
              >
                {categories.map((category) => (
                  <option key={category} value={category}>
                    {category}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="label" htmlFor="card-name">
                名字
              </label>
              <input
                id="card-name"
                className="input"
                value={form.name}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, name: event.target.value }))
                }
                placeholder="人物名、地名或设定名"
                maxLength={60}
              />
            </div>
            <div className="field span-2">
              <label className="label" htmlFor="card-summary">
                一句摘要
                <span className="label-note">列表里显示这一句</span>
              </label>
              <input
                id="card-summary"
                className="input"
                value={form.summary}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, summary: event.target.value }))
                }
                placeholder="一句话说清这张卡最关键的信息"
                maxLength={240}
              />
            </div>
            <div className="field span-2">
              <label className="label" htmlFor="card-detail">
                具体内容
                <span className="label-note">选填 · 写章时 AI 会读到它</span>
              </label>
              <textarea
                id="card-detail"
                className="textarea"
                value={form.detail}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, detail: event.target.value }))
                }
                placeholder="写清能用于写作的细节：身份、性格、动机、关系、规则……"
                rows={6}
                maxLength={6000}
              />
            </div>
            <div className="field span-2">
              <label className="label" htmlFor="card-aliases">
                别名
                <span className="label-note">
                  用逗号或顿号分隔，每个最多 {LORE_LIMITS.alias} 字
                </span>
              </label>
              <input
                id="card-aliases"
                className="input"
                value={form.aliases}
                onChange={(event) =>
                  setForm((previous) => ({ ...previous, aliases: event.target.value }))
                }
                placeholder="例如：晚晚、林校对"
                aria-describedby="card-aliases-hint"
              />
              <span className="field-hint" id="card-aliases-hint">
                别名是正文里能替换名字的短称呼，太长反而认不出来。
              </span>
            </div>
            {cardFieldLabels.length ? <details className="field span-2 lore-extra-fields">
              <summary className="btn btn-outline">更多{form.category}资料</summary>
              {cardFieldLabels.map((label) => (
                <label className="field" key={label}>
                  <span className="label">{label}</span>
                  <input className="input" value={form.fields.find((field) => field.label === label)?.value ?? ""}
                    onChange={(event) => {
                      const value = event.target.value;
                      setForm((current) => ({ ...current, fields: [...current.fields.filter((item) => item.label !== label), { label, value }] }));
                    }} />
                </label>
              ))}
            </details> : null}
            <label className="field span-2">
              <span className="label">排除词</span>
              <input className="input" value={form.exclusionWords}
                onChange={(event) => setForm((current) => ({ ...current, exclusionWords: event.target.value }))}
                placeholder="例如：碰到「晚晚安」时不匹配「晚晚」" />
              <span className="field-hint">用逗号或顿号分隔。正文出现这些词时，不弹出这张卡。</span>
            </label>
            <div className="field">
              <label className="label" htmlFor="card-bring">
                带入方式
              </label>
              <select
                id="card-bring"
                className="select"
                value={form.bring}
                onChange={(event) =>
                  setForm((previous) => ({
                    ...previous,
                    bring: event.target.value as BringMode,
                  }))
                }
              >
                <option value="always">总是带</option>
                <option value="mentioned">点名才带</option>
                <option value="never">不带</option>
              </select>
            </div>
          </div>

          {formError ? (
            <div className="alert alert-error form-alert" role="alert" ref={formErrorRef}>
              <WarningIcon size="lg" className="alert-icon" />
              <span>{formError}</span>
            </div>
          ) : null}

          <div className="modal-actions">
            <button type="button" className="btn btn-quiet" onClick={cancelEdit}>
              取消
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? <span className="spinner" /> : <CheckIcon size="lg" />}
              {saving ? "正在保存…" : repairingCard ? "保存并修复" : editingCard ? "保存修改" : "新建资料卡"}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
