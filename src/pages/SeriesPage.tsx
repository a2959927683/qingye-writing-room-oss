import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  SERIES_LIMITS,
  type BookSummary,
  type SeriesDetailResponse,
  type SeriesMember,
  type SeriesView,
  type SharedLoreCardView,
} from "../../shared/types";
import { Modal } from "../components/Modal";
import { TopBar } from "../components/TopBar";
import { BookIcon, LoreIcon, PenIcon, PlusIcon, RefreshIcon, WarningIcon } from "../components/icons";
import { useToast } from "../context/Toast";
import { SeriesCardEditor } from "../features/series/SeriesCardEditor";
import {
  addBookToSeries,
  createSeries,
  deleteSeries,
  deleteSeriesCard,
  getSeriesDetail,
  listSeries,
  removeBookFromSeries,
  updateSeries,
  updateSeriesBookPosition,
} from "../features/insights-api";
import { api, errorMessage } from "../lib/api";
import { bringLabel, formatDateTime } from "../lib/format";
import { Link, navigate } from "../lib/router";
import "../features/series/series.css";

export interface SeriesPageProps {
  seriesId?: string | null;
}

type ShelfBook = BookSummary & { genreName?: string };

function isImeEnterBlocked(event: KeyboardEvent<HTMLInputElement>): boolean {
  return Boolean(event.nativeEvent.isComposing || event.keyCode === 229);
}

export function SeriesPage({ seriesId = null }: SeriesPageProps): ReactNode {
  const { showToast } = useToast();
  const [seriesList, setSeriesList] = useState<SeriesView[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(seriesId ?? null);
  const [detail, setDetail] = useState<SeriesDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [seriesModalMode, setSeriesModalMode] = useState<"create" | "edit" | null>(null);
  const [seriesNameInput, setSeriesNameInput] = useState("");
  const [seriesDescInput, setSeriesDescInput] = useState("");
  const [savingSeries, setSavingSeries] = useState(false);
  const [seriesModalError, setSeriesModalError] = useState<string | null>(null);

  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deletingSeries, setDeletingSeries] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [addBookOpen, setAddBookOpen] = useState(false);
  const [shelfBooks, setShelfBooks] = useState<ShelfBook[]>([]);
  const shelfBookMap = useMemo(() => new Map(shelfBooks.map((b) => [b.id, b] as const)), [shelfBooks]);
  const [loadingBooks, setLoadingBooks] = useState(false);
  const [chosenBookId, setChosenBookId] = useState("");
  const [chosenPosition, setChosenPosition] = useState(1);
  const [bookBusy, setBookBusy] = useState(false);
  const [bookError, setBookError] = useState<string | null>(null);

  const [cardQuery, setCardQuery] = useState("");
  const [visibleSeriesCards, setVisibleSeriesCards] = useState(80);
  const [cardCategory, setCardCategory] = useState("全部");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingCard, setEditingCard] = useState<SharedLoreCardView | null>(null);

  useEffect(() => {
    setSelectedId(seriesId ?? null);
  }, [seriesId]);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      const { series } = await listSeries();
      setSeriesList(series);
      setSelectedId((prev) =>
        prev && series.some((item) => item.id === prev) ? prev : (series[0]?.id ?? null),
      );
    } catch (caught) {
      setListError(errorMessage(caught, "系列列表暂时读不了，请稍后重试"));
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    setLoadingDetail(true);
    setDetailError(null);
    try {
      const response = await getSeriesDetail(id);
      setDetail(response);
      return response;
    } catch (caught) {
      setDetailError(errorMessage(caught, "系列详情暂时读不了，请稍后重试"));
      return null;
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
    void api<{ books: ShelfBook[] }>("/api/books").then(({ books }) => setShelfBooks(books)).catch(() => undefined);
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  function selectSeries(id: string): void {
    setSelectedId(id);
    navigate(`/series/${encodeURIComponent(id)}`);
  }

  function openSeriesForm(mode: "create" | "edit"): void {
    setSeriesModalError(null);
    if (mode === "edit" && detail) {
      setSeriesNameInput(detail.series.name);
      setSeriesDescInput(detail.series.description);
    } else {
      setSeriesNameInput("");
      setSeriesDescInput("");
    }
    setSeriesModalMode(mode);
  }

  async function handleSaveSeries(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (!seriesModalMode || savingSeries) return;
    const trimmed = seriesNameInput.trim();
    if (!trimmed) {
      setSeriesModalError("请填写系列名称");
      return;
    }
    setSavingSeries(true);
    setSeriesModalError(null);
    try {
      if (seriesModalMode === "create") {
        const { series } = await createSeries({ name: trimmed, description: seriesDescInput.trim() });
        setSeriesModalMode(null);
        showToast(`已新建系列「${series.name}」`, "success");
        await loadList();
        selectSeries(series.id);
      } else if (detail) {
        const { series } = await updateSeries(detail.series.id, {
          name: trimmed,
          description: seriesDescInput.trim(),
        });
        setSeriesModalMode(null);
        showToast(`已更新系列「${series.name}」`, "success");
        await Promise.all([loadList(), loadDetail(detail.series.id)]);
      }
    } catch (caught) {
      setSeriesModalError(
        errorMessage(caught, seriesModalMode === "create" ? "新建系列失败，请稍后重试" : "更新系列失败，请稍后重试"),
      );
    } finally {
      setSavingSeries(false);
    }
  }

  async function handleDeleteSeries(): Promise<void> {
    if (!detail || deletingSeries) return;
    setDeletingSeries(true);
    setDeleteError(null);
    try {
      const deletedName = detail.series.name;
      await deleteSeries(detail.series.id);
      setDeleteOpen(false);
      showToast(`已软删系列「${deletedName}」，成员书正文不受影响`, "success");
      setDetail(null);
      setSelectedId(null);
      navigate("/series");
      await loadList();
    } catch (caught) {
      setDeleteError(errorMessage(caught, "删除系列失败，请稍后重试"));
    } finally {
      setDeletingSeries(false);
    }
  }

  async function openAddBookModal(): Promise<void> {
    if (!detail) return;
    setBookError(null);
    setChosenBookId("");
    setChosenPosition(detail.books.reduce((max, item) => Math.max(max, item.position), 0) + 1);
    setAddBookOpen(true);
    setLoadingBooks(true);
    try {
      const { books } = await api<{ books: ShelfBook[] }>("/api/books");
      setShelfBooks(books);
      const memberIds = new Set(detail.books.map((item) => item.bookId));
      const firstAvailable = books.find((book) => !memberIds.has(book.id));
      if (firstAvailable) setChosenBookId(firstAvailable.id);
    } catch (caught) {
      setBookError(errorMessage(caught, "书架列表暂时读不了，请稍后重试"));
    } finally {
      setLoadingBooks(false);
    }
  }

  async function handleAddBook(): Promise<void> {
    if (!detail || !chosenBookId || bookBusy) return;
    setBookBusy(true);
    setBookError(null);
    try {
      await addBookToSeries(detail.series.id, chosenBookId, {
        position: Math.max(1, Math.floor(Number(chosenPosition) || 1)),
      });
      setAddBookOpen(false);
      showToast("已将书籍加入系列", "success");
      await Promise.all([loadList(), loadDetail(detail.series.id)]);
    } catch (caught) {
      setBookError(errorMessage(caught, "加入系列失败（若书籍已在其他系列，请先移出）"));
    } finally {
      setBookBusy(false);
    }
  }

  async function handleMoveBook(member: SeriesMember, delta: -1 | 1): Promise<void> {
    if (!detail || bookBusy) return;
    const sorted = [...detail.books].sort((a, b) => a.position - b.position);
    const idx = sorted.findIndex((item) => item.bookId === member.bookId);
    const target = sorted[idx + delta];
    if (!target) return;
    setBookBusy(true);
    setDetailError(null);
    try {
      const nextPos = target.position === member.position ? member.position + delta : target.position;
      await updateSeriesBookPosition(detail.series.id, member.bookId, Math.max(1, nextPos));
      if (target.position !== member.position) {
        await updateSeriesBookPosition(detail.series.id, target.bookId, Math.max(1, member.position));
      }
      await loadDetail(detail.series.id);
    } catch (caught) {
      setDetailError(errorMessage(caught, "调整书籍顺序失败，请稍后重试"));
    } finally {
      setBookBusy(false);
    }
  }

  async function handleRemoveBook(member: SeriesMember): Promise<void> {
    if (!detail || bookBusy) return;
    setBookBusy(true);
    setDetailError(null);
    try {
      await removeBookFromSeries(detail.series.id, member.bookId);
      showToast(`已将《${member.bookTitle ?? shelfBookMap.get(member.bookId)?.title ?? member.bookId}》移出系列`, "success");
      await Promise.all([loadList(), loadDetail(detail.series.id)]);
    } catch (caught) {
      setDetailError(errorMessage(caught, "移出书籍失败，请稍后重试"));
    } finally {
      setBookBusy(false);
    }
  }

  async function handleRemoveCorruptCard(cardId: string): Promise<void> {
    if (!detail) return;
    try {
      await deleteSeriesCard(detail.series.id, cardId);
      showToast("已清理损坏的共享卡记录", "success");
      await Promise.all([loadList(), loadDetail(detail.series.id)]);
    } catch (caught) {
      setDetailError(errorMessage(caught, "清理损坏共享卡失败"));
    }
  }

  const sortedBooks = useMemo(
    () => [...(detail?.books ?? [])].sort((a, b) => a.position - b.position),
    [detail?.books],
  );

  const availableBooks = useMemo(() => {
    const existing = new Set((detail?.books ?? []).map((item) => item.bookId));
    return shelfBooks.filter((book) => !existing.has(book.id));
  }, [detail?.books, shelfBooks]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const card of detail?.cards ?? []) {
      if (card.category) set.add(card.category);
    }
    return ["全部", ...Array.from(set)];
  }, [detail?.cards]);

  const filteredCards = useMemo(() => {
    const q = cardQuery.trim().toLowerCase();
    return (detail?.cards ?? []).filter((card) => {
      if (cardCategory !== "全部" && card.category !== cardCategory) return false;
      if (!q) return true;
      return (
        card.name.toLowerCase().includes(q) ||
        card.summary.toLowerCase().includes(q) ||
        card.category.toLowerCase().includes(q) ||
        card.aliases.some((alias) => alias.toLowerCase().includes(q))
      );
    });
  }, [detail?.cards, cardCategory, cardQuery]);

  return (
    <div className="page-shell">
      <TopBar />
      <main className="series-page">
        <section className="glass-strong series-page-header">
          <div className="series-page-title-group">
            <h1 className="series-page-title">系列世界观空间</h1>
            <p className="series-page-subtitle">
              统一管理多部同世界观作品的共享资料卡与阅读顺序；成员书只读投影，AI 严禁跨书修改。
            </p>
          </div>
          <div className="series-page-actions">
            <button
              type="button"
              className="btn btn-outline series-touch-btn"
              disabled={loadingList}
              onClick={() => {
                void loadList();
                if (selectedId) void loadDetail(selectedId);
              }}
            >
              <RefreshIcon size="sm" /> 刷新
            </button>
            <button type="button" className="btn btn-primary series-touch-btn" onClick={() => openSeriesForm("create")}>
              <PlusIcon size="sm" /> 新建系列
            </button>
          </div>
        </section>

        {listError ? (
          <div className="series-alert" role="alert">
            <span>{listError}</span>
            <button type="button" className="btn btn-sm btn-outline series-touch-btn" onClick={() => void loadList()}>
              重试
            </button>
          </div>
        ) : null}

        <div className="series-layout">
          <aside className="glass-strong series-sidebar" aria-label="系列列表">
            <div className="series-sidebar-head">
              <h2 className="series-section-heading">全部系列（{seriesList.length}）</h2>
            </div>
            {loadingList ? (
              <p className="series-field-hint">正在读取系列列表…</p>
            ) : seriesList.length === 0 ? (
              <div className="series-empty">
                <span>还没有建立任何系列。</span>
                <button type="button" className="btn btn-primary series-touch-btn" onClick={() => openSeriesForm("create")}>
                  <PlusIcon size="sm" /> 创建第一个系列
                </button>
              </div>
            ) : (
              <div className="series-list" role="list">
                {seriesList.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`series-list-item${selectedId === item.id ? " is-active" : ""}`}
                    aria-current={selectedId === item.id ? "true" : undefined}
                    onClick={() => selectSeries(item.id)}
                  >
                    <span className="series-list-name">{item.name}</span>
                    <span className="series-list-meta">
                      <span>{item.bookCount} 部书</span>
                      <span>{item.cardCount} 张共享卡</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </aside>

          <section className="series-workspace" aria-label="系列详情工作区">
            {detailError ? <div className="series-alert" role="alert"><span>{detailError}</span></div> : null}

            {loadingDetail && !detail ? (
              <div className="glass-strong series-panel"><p className="series-field-hint">正在读取系列详情…</p></div>
            ) : !detail ? (
              <div className="glass-strong series-panel">
                <div className="series-empty"><span>请在左侧选择一个系列，或点击右上角“新建系列”。</span></div>
              </div>
            ) : (
              <>
                <div className="glass-strong series-panel">
                  <div className="series-panel-head">
                    <div>
                      <h2 className="series-detail-title">{detail.series.name}</h2>
                      <p className="series-detail-desc">{detail.series.description || "暂无系列简介"}</p>
                      <p className="series-card-meta">
                        更新于 {formatDateTime(detail.series.updatedAt)} · 共 {detail.books.length} 部成员书 · {detail.cards.length} 张共享资料卡
                      </p>
                    </div>
                    <div className="series-card-actions">
                      <button type="button" className="btn btn-outline series-touch-btn" onClick={() => openSeriesForm("edit")}>
                        <PenIcon size="sm" /> 改名 / 简介
                      </button>
                      <button
                        type="button"
                        className="btn btn-quiet series-touch-btn"
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteOpen(true);
                        }}
                      >
                        软删系列
                      </button>
                    </div>
                  </div>
                </div>

                <div className="glass-strong series-panel">
                  <div className="series-panel-head">
                    <h3 className="series-section-heading"><BookIcon size="md" /> 成员书顺序（{sortedBooks.length}）</h3>
                    <button type="button" className="btn btn-sm btn-outline series-touch-btn" disabled={bookBusy} onClick={() => void openAddBookModal()}>
                      <PlusIcon size="sm" /> 加入书籍
                    </button>
                  </div>
                  <p className="series-field-hint">
                    顺序位置用于控制共享卡的“可见起点”，避免后期设定剧透给早期作品；每本书至多归属一个系列。
                  </p>
                  {sortedBooks.length === 0 ? (
                    <div className="series-empty"><span>该系列暂未加入任何书籍。</span></div>
                  ) : (
                    <div className="series-books-list">
                      {sortedBooks.map((member, index) => (
                        <div className="series-book-row" key={member.bookId}>
                          <div className="series-book-info">
                            <span className="series-pos-badge">第 {member.position} 部</span>
                            <Link to={`/books/${encodeURIComponent(member.bookId)}/lore`} className="series-book-link">
                              《{member.bookTitle ?? shelfBookMap.get(member.bookId)?.title ?? member.bookId}》
                            </Link>
                            {member.bookGenre ? <span className="series-badge series-badge-muted">{member.bookGenre}</span> : null}
                          </div>
                          <div className="series-book-controls">
                            <button type="button" className="btn btn-sm btn-quiet series-touch-btn" disabled={bookBusy || index === 0} onClick={() => void handleMoveBook(member, -1)}>
                              上移
                            </button>
                            <button type="button" className="btn btn-sm btn-quiet series-touch-btn" disabled={bookBusy || index === sortedBooks.length - 1} onClick={() => void handleMoveBook(member, 1)}>
                              下移
                            </button>
                            <button type="button" className="btn btn-sm btn-outline series-touch-btn" disabled={bookBusy} onClick={() => void handleRemoveBook(member)}>
                              移出
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="glass-strong series-panel">
                  <div className="series-panel-head">
                    <h3 className="series-section-heading"><LoreIcon size="md" /> 共享资料卡（{detail.cards.length}）</h3>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary series-touch-btn"
                      onClick={() => {
                        setEditingCard(null);
                        setEditorOpen(true);
                      }}
                    >
                      <PlusIcon size="sm" /> 新建共享卡
                    </button>
                  </div>

                  <div className="series-filter-bar">
                    <input
                      type="search"
                      className="series-search-input"
                      placeholder="按名称、别名、分类或摘要筛选共享卡…"
                      aria-label="筛选共享资料卡"
                      value={cardQuery}
                      onChange={(event) => setCardQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && isImeEnterBlocked(event)) event.preventDefault();
                      }}
                    />
                    <div className="series-category-pills" role="group" aria-label="按分类筛选">
                      {categories.map((cat) => (
                        <button
                          key={cat}
                          type="button"
                          className={`series-pill-btn${cardCategory === cat ? " is-active" : ""}`}
                          onClick={() => setCardCategory(cat)}
                        >
                          {cat}
                        </button>
                      ))}
                    </div>
                  </div>

                  {detail.corruptCards && detail.corruptCards.length > 0 ? (
                    <div className="series-alert series-alert-warn" role="alert">
                      <span><WarningIcon size="sm" /> 有 {detail.corruptCards.length} 张共享卡数据损坏已隔离，不影响其他卡片。</span>
                      <div className="series-card-actions">
                        {detail.corruptCards.map((corrupt) => (
                          <button key={corrupt.id} type="button" className="btn btn-sm btn-outline series-touch-btn" onClick={() => void handleRemoveCorruptCard(corrupt.id)}>
                            清理 {corrupt.id}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : null}

                  {filteredCards.length === 0 ? (
                    <div className="series-empty">
                      <span>{detail.cards.length === 0 ? "还没有共享资料卡，点击“新建共享卡”创建跨书共用的核心设定。" : "没有符合筛选条件的共享卡。"}</span>
                    </div>
                  ) : (
                    <>
                    <div className="series-cards-grid">
                      {filteredCards.slice(0, visibleSeriesCards).map((card) => (
                        <article className="series-card-tile" key={card.id}>
                          <div className="series-card-tile-head">
                            <h4 className="series-card-name">{card.name}</h4>
                            <div className="series-card-badges">
                              <span className="series-badge series-badge-cat">{card.category}</span>
                              <span className="series-badge series-badge-muted">v{card.version}</span>
                            </div>
                          </div>
                          <p className="series-card-summary">{card.summary || "（暂无摘要）"}</p>
                          <div className="series-card-badges">
                            <span className="series-badge series-badge-muted">{bringLabel(card.bring)}</span>
                            <span className="series-badge series-badge-shared">
                              {card.visibleFromPosition === 0 ? "全部可见" : `第 ${card.visibleFromPosition} 部起可见`}
                            </span>
                          </div>
                          <div className="series-card-footer">
                            <span className="series-card-meta">{formatDateTime(card.updatedAt)}</span>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline series-touch-btn"
                              onClick={() => {
                                setEditingCard(card);
                                setEditorOpen(true);
                              }}
                            >
                              编辑 / 修订
                            </button>
                          </div>
                        </article>
                      ))}
                    </div>
                    {filteredCards.length > visibleSeriesCards ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline series-touch-btn series-load-more-btn"
                        onClick={() => setVisibleSeriesCards((c) => c + 80)}
                      >
                        加载更多共享卡（已显示 {visibleSeriesCards} / {filteredCards.length}）
                      </button>
                    ) : null}
                    </>
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </main>

      <Modal
        open={seriesModalMode !== null}
        title={seriesModalMode === "edit" ? "编辑系列信息" : "新建系列"}
        onClose={() => setSeriesModalMode(null)}
      >
        <form className="series-editor-form" onSubmit={(event) => void handleSaveSeries(event)}>
          {seriesModalError ? <div className="series-alert" role="alert"><span>{seriesModalError}</span></div> : null}
          <div className="series-field">
            <label className="series-field-label" htmlFor="series-form-name">
              系列名称（最多 {SERIES_LIMITS.name} 字）
            </label>
            <input
              id="series-form-name"
              type="text"
              className="series-input"
              maxLength={SERIES_LIMITS.name}
              value={seriesNameInput}
              disabled={savingSeries}
              placeholder="例如：苍穹纪元三部曲"
              onChange={(event) => setSeriesNameInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isImeEnterBlocked(event)) {
                  event.preventDefault();
                  void handleSaveSeries();
                }
              }}
            />
          </div>
          <div className="series-field">
            <label className="series-field-label" htmlFor="series-form-desc">
              系列简介（可选，最多 {SERIES_LIMITS.description} 字）
            </label>
            <textarea
              id="series-form-desc"
              className="series-textarea"
              maxLength={SERIES_LIMITS.description}
              rows={3}
              value={seriesDescInput}
              disabled={savingSeries}
              placeholder="说明这个系列共用的世界观、时间跨度或主线脉络"
              onChange={(event) => setSeriesDescInput(event.target.value)}
            />
          </div>
          <div className="series-modal-footer">
            <button type="button" className="btn btn-outline series-touch-btn" disabled={savingSeries} onClick={() => setSeriesModalMode(null)}>
              取消
            </button>
            <button type="submit" className="btn btn-primary series-touch-btn" disabled={savingSeries}>
              {savingSeries ? "保存中…" : seriesModalMode === "edit" ? "保存修改" : "创建系列"}
            </button>
          </div>
        </form>
      </Modal>

      <Modal open={deleteOpen} title="确认软删系列" onClose={() => setDeleteOpen(false)}>
        <div className="series-editor-form">
          {deleteError ? <div className="series-alert" role="alert"><span>{deleteError}</span></div> : null}
          <p className="series-detail-desc">
            软删系列「{detail?.series.name}」后，成员书的已有正文与本地资料卡完全不受影响，仅停止投影该系列的共享卡。确认继续吗？
          </p>
          <div className="series-modal-footer">
            <button type="button" className="btn btn-outline series-touch-btn" disabled={deletingSeries} onClick={() => setDeleteOpen(false)}>
              取消
            </button>
            <button type="button" className="btn btn-danger series-touch-btn" disabled={deletingSeries} onClick={() => void handleDeleteSeries()}>
              {deletingSeries ? "删除中…" : "确认软删"}
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={addBookOpen} title="加入书籍到系列" onClose={() => setAddBookOpen(false)}>
        <div className="series-editor-form">
          {bookError ? <div className="series-alert" role="alert"><span>{bookError}</span></div> : null}
          <div className="series-field">
            <label className="series-field-label" htmlFor="series-add-book-select">选择书籍</label>
            <select
              id="series-add-book-select"
              className="series-select"
              value={chosenBookId}
              disabled={bookBusy || loadingBooks}
              onChange={(event) => setChosenBookId(event.target.value)}
            >
              <option value="">
                {loadingBooks ? "正在读取书架…" : availableBooks.length === 0 ? "没有可加入的书籍" : "请选择一本书…"}
              </option>
              {availableBooks.map((book) => (
                <option key={book.id} value={book.id}>
                  《{book.title}》{book.genreName ? ` · ${book.genreName}` : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="series-field">
            <label className="series-field-label" htmlFor="series-add-book-pos">系列序号（第几部）</label>
            <input
              id="series-add-book-pos"
              type="number"
              min={1}
              max={999}
              className="series-input"
              value={chosenPosition}
              disabled={bookBusy}
              onChange={(event) => setChosenPosition(Math.max(1, Math.floor(Number(event.target.value) || 1)))}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !isImeEnterBlocked(event)) {
                  event.preventDefault();
                  void handleAddBook();
                }
              }}
            />
          </div>
          <div className="series-modal-footer">
            <button type="button" className="btn btn-outline series-touch-btn" disabled={bookBusy} onClick={() => setAddBookOpen(false)}>
              取消
            </button>
            <button type="button" className="btn btn-primary series-touch-btn" disabled={bookBusy || !chosenBookId} onClick={() => void handleAddBook()}>
              {bookBusy ? "加入中…" : "确认加入"}
            </button>
          </div>
        </div>
      </Modal>

      {detail ? (
        <SeriesCardEditor
          open={editorOpen}
          seriesId={detail.series.id}
          card={editingCard}
          books={sortedBooks}
          onClose={() => setEditorOpen(false)}
          onSaved={() => {
            setEditorOpen(false);
            void Promise.all([loadList(), loadDetail(detail.series.id)]);
          }}
          onDeleted={() => {
            setEditorOpen(false);
            void Promise.all([loadList(), loadDetail(detail.series.id)]);
          }}
          onConflictReload={async () => {
            const refreshed = await loadDetail(detail.series.id);
            if (!refreshed || !editingCard) return null;
            const latest = refreshed.cards.find((item) => item.id === editingCard.id) ?? null;
            if (latest) setEditingCard(latest);
            return latest;
          }}
        />
      ) : null}
    </div>
  );
}
