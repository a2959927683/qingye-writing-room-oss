import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  DeconstructBookMap,
  DeconstructChapter,
  DeconstructChapterCard,
  DeconstructJob,
  DeconstructWorkDetail,
  DeconstructWorkStatus,
  DeconstructWorkSummary,
} from "../../shared/types";
import { Modal } from "../components/Modal";
import { TopBar } from "../components/TopBar";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  DeconstructIcon,
  PlusIcon,
  RefreshIcon,
  WarningIcon,
} from "../components/icons";
import { useToast } from "../context/Toast";
import { DeconstructAskPanel } from "../features/deconstruct/DeconstructAskPanel";
import { DeconstructBoundaryView } from "../features/deconstruct/DeconstructBoundaryView";
import { DeconstructChapterCards } from "../features/deconstruct/DeconstructChapterCards";
import { DeconstructImportModal } from "../features/deconstruct/DeconstructImportModal";
import { DeconstructJobBar } from "../features/deconstruct/DeconstructJobBar";
import { DeconstructMapView } from "../features/deconstruct/DeconstructMapView";
import { DeconstructStyleView } from "../features/deconstruct/DeconstructStyleView";
import { DeconstructTechniquesView } from "../features/deconstruct/DeconstructTechniquesView";
import {
  deleteDeconstructWork,
  getDeconstructCards,
  getDeconstructMap,
  getDeconstructWorkDetail,
  listDeconstructWorks,
  type DeconstructTemplateMeta,
} from "../features/deconstruct/deconstruct-api";
import { useDeconstructEvents } from "../features/deconstruct/deconstruct-events";
import { TrashModal } from "../features/trash/TrashModal";
import { errorMessage } from "../lib/api";
import { formatCount, formatRelativeTime } from "../lib/format";
import { Link, navigate } from "../lib/router";
import "../features/deconstruct/deconstruct.css";

type DetailTab = "boundary" | "cards" | "map" | "style" | "techniques" | "ask";

const DETAIL_TABS: ReadonlyArray<{ id: DetailTab; label: string }> = [
  { id: "boundary", label: "卷章边界" },
  { id: "cards", label: "逐章卡片" },
  { id: "map", label: "全书图谱" },
  { id: "style", label: "文风分析" },
  { id: "techniques", label: "技法卡片" },
  { id: "ask", label: "拆书问答" },
];

function resolveTab(raw?: string): DetailTab {
  if (
    raw === "boundary" ||
    raw === "cards" ||
    raw === "map" ||
    raw === "style" ||
    raw === "techniques" ||
    raw === "ask"
  ) {
    return raw;
  }
  return "boundary";
}

function workStatusLabel(status: DeconstructWorkStatus): string {
  switch (status) {
    case "imported":
      return "已导入";
    case "analyzing":
      return "拆解中";
    case "paused":
      return "已暂停";
    case "partial":
      return "部分完成";
    case "complete":
      return "拆解完成";
    case "failed":
      return "拆解失败";
    case "corrupt":
      return "数据异常";
  }
}

function analysisModeLabel(mode: DeconstructWorkSummary["analysisMode"]): string {
  if (mode === "fast") return "快速档";
  if (mode === "full") return "完整档";
  return "未开始";
}

function DeconstructLibraryView(): ReactNode {
  const { showToast } = useToast();
  const [works, setWorks] = useState<DeconstructWorkSummary[]>([]);
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeconstructWorkSummary | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const refreshTimerRef = useRef<number | null>(null);
  const activeRequestRef = useRef<AbortController | null>(null);

  const loadWorks = useCallback(async (externalSignal?: AbortSignal) => {
    activeRequestRef.current?.abort();
    const controller = new AbortController();
    activeRequestRef.current = controller;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
        return;
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const signal = controller.signal;
    setError(null);
    try {
      const res = await listDeconstructWorks(signal);
      if (!mountedRef.current || signal.aborted) return;
      setWorks(res.works);
      setDiagnostics(res.diagnostics ?? []);
    } catch (caught: unknown) {
      if (signal.aborted || (caught instanceof DOMException && caught.name === "AbortError")) return;
      if (!mountedRef.current) return;
      setError(errorMessage(caught, "拆书库读不了，请稍后再试"));
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      if (activeRequestRef.current === controller) {
        activeRequestRef.current = null;
      }
      if (mountedRef.current && !signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    setLoading(true);
    const controller = new AbortController();
    void loadWorks(controller.signal);
    return () => {
      mountedRef.current = false;
      controller.abort();
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [loadWorks]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      if (mountedRef.current) void loadWorks();
    }, 350);
  }, [loadWorks]);

  useDeconstructEvents({
    onEvent: () => scheduleRefresh(),
    onResync: () => scheduleRefresh(),
  });

  async function confirmDelete(): Promise<void> {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await deleteDeconstructWork(deleteTarget.id);
      const title = deleteTarget.title;
      setDeleteTarget(null);
      showToast(`《${title}》已移入回收站（保留 30 天）`, "success");
      await loadWorks();
    } catch (caught: unknown) {
      setDeleteError(errorMessage(caught, "移入回收站失败，请稍后重试"));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="app-frame">
      <TopBar section="deconstruct" />
      <main className="app-main">
        <div className="deconstruct-page">
          <header className="deconstruct-header">
            <div className="deconstruct-header-copy">
              <h1 className="deconstruct-title">拆书库</h1>
              <p className="deconstruct-subtitle">
                导入本地 TXT / EPUB 作品，拆解卷章结构、情绪曲线、文风指标与抽象技法。只读独立存储，写作 AI 仅读取脱敏摘要与抽象技法，绝不接触原书全文。
              </p>
            </div>
            <div className="deconstruct-header-actions">
              <button
                type="button"
                className="btn btn-primary deconstruct-action-btn"
                onClick={() => setImportOpen(true)}
              >
                <PlusIcon size="md" />
                导入作品
              </button>
              <button
                type="button"
                className="btn btn-outline deconstruct-action-btn"
                onClick={() => setTrashOpen(true)}
              >
                回收站
              </button>
              <button
                type="button"
                className="btn btn-outline deconstruct-action-btn"
                onClick={() => {
                  setLoading(true);
                  void loadWorks();
                }}
                disabled={loading}
              >
                <RefreshIcon size="md" />
                刷新
              </button>
            </div>
          </header>

          {diagnostics.length > 0 ? (
            <div className="deconstruct-diagnostics" role="status">
              {diagnostics.map((msg, idx) => (
                <span key={idx}>{msg}</span>
              ))}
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
                  onClick={() => {
                    setLoading(true);
                    void loadWorks();
                  }}
                >
                  重试
                </button>
              </div>
            </div>
          ) : loading && works.length === 0 ? (
            <div className="deconstruct-grid" aria-label="正在加载拆书库">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="skeleton skeleton-card" />
              ))}
            </div>
          ) : works.length === 0 ? (
            <section className="deconstruct-empty">
              <DeconstructIcon size="2xl" />
              <h2 className="deconstruct-empty-title">拆书库还是空的</h2>
              <p className="deconstruct-empty-desc">
                上传一本本地 TXT 或 EPUB 电子书，程序会自动切分章节并计算文风统计；随后可按需启动快速档或完整档拆书。
              </p>
              <button
                type="button"
                className="btn btn-primary deconstruct-action-btn"
                onClick={() => setImportOpen(true)}
              >
                <PlusIcon size="md" />
                导入第一本拆书作品
              </button>
            </section>
          ) : (
            <section className="deconstruct-grid" aria-label="拆书作品列表">
              {works.map((work) => (
                <article
                  key={work.id}
                  className={`deconstruct-work-card${work.corrupt || work.status === "corrupt" ? " is-corrupt" : ""}`}
                  data-deconstruct-work-id={work.id}
                >
                  <div className="stack-sm">
                    <div className="deconstruct-work-head">
                      <h2 className="deconstruct-work-title">{work.title}</h2>
                      <span className={`deconstruct-status is-${work.status}`}>
                        {workStatusLabel(work.status)}
                      </span>
                    </div>
                    {work.author ? <p className="deconstruct-work-author">作者：{work.author}</p> : null}
                    <div className="deconstruct-work-meta">
                      <span className="deconstruct-badge is-neutral">{work.genreName || work.genreId}</span>
                      <span className="deconstruct-badge is-neutral">{work.sourceFormat.toUpperCase()}</span>
                      <span className="deconstruct-badge is-neutral">{analysisModeLabel(work.analysisMode)}</span>
                    </div>
                    <div className="deconstruct-work-meta">
                      <span>{formatCount(work.totalChars)} 字</span>
                      <span>· {work.chapterCount} 章</span>
                      <span>
                        · 已拆 {work.analyzedChapters}/{work.chapterCount} 章
                      </span>
                      <span>· 更新于 {formatRelativeTime(work.updatedAt)}</span>
                    </div>
                    {work.errorMessage ? (
                      <p className="deconstruct-work-error" role="alert">
                        {work.errorMessage}
                      </p>
                    ) : null}
                  </div>
                  <div className="deconstruct-work-actions">
                    <Link
                      to={`/deconstruct/${work.id}`}
                      className="btn btn-sm btn-primary deconstruct-action-btn"
                    >
                      {work.corrupt || work.status === "corrupt" ? "查看异常" : "进入拆书"}
                      <ArrowRightIcon size="sm" />
                    </Link>
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet deconstruct-action-btn"
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteTarget(work);
                      }}
                    >
                      移入回收站
                    </button>
                  </div>
                </article>
              ))}
            </section>
          )}
        </div>
      </main>

      <DeconstructImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(result) => {
          setImportOpen(false);
          showToast(`已导入《${result.work.title}》（共 ${result.chapters.length} 章）`, "success");
          navigate(`/deconstruct/${result.work.id}`);
        }}
      />

      <TrashModal
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        onChanged={() => void loadWorks()}
      />

      <Modal
        open={deleteTarget !== null}
        title="移入回收站？"
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
      >
        <div className="stack">
          <p>
            确定要将拆书作品《{deleteTarget?.title}》移入回收站吗？记录会保留 30 天，期间随时可以一键还原。
          </p>
          {deleteError ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="md" className="alert-icon" />
              <span>{deleteError}</span>
            </div>
          ) : null}
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-quiet"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? "正在移入…" : "确认移入回收站"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function DeconstructDetailView({
  workId,
  initialTab,
}: {
  workId: string;
  initialTab?: string;
}): ReactNode {
  const { showToast } = useToast();
  const [detail, setDetail] = useState<DeconstructWorkDetail | null>(null);
  const [cards, setCards] = useState<DeconstructChapterCard[]>([]);
  const [templateMeta, setTemplateMeta] = useState<DeconstructTemplateMeta | undefined>(undefined);
  const [syncedMap, setSyncedMap] = useState<DeconstructBookMap | null | undefined>(undefined);
  const [activeTab, setActiveTab] = useState<DetailTab>(() => resolveTab(initialTab));
  const [selectedChapterId, setSelectedChapterId] = useState<string | null>(null);
  const [filterCharacter, setFilterCharacter] = useState<string | null>(null);
  const [artifactVersion, setArtifactVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const refreshTimerRef = useRef<number | null>(null);
  const pendingBumpRef = useRef(false);
  const activeRequestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setActiveTab(resolveTab(initialTab));
  }, [initialTab]);

  const loadDetailAndCards = useCallback(
    async (externalSignal?: AbortSignal, bumpArtifacts = false) => {
      activeRequestRef.current?.abort();
      const controller = new AbortController();
      activeRequestRef.current = controller;
      const onExternalAbort = () => controller.abort();
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
          return;
        }
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const signal = controller.signal;
      setError(null);
      try {
        const [nextDetail, cardsRes] = await Promise.all([
          getDeconstructWorkDetail(workId, signal),
          getDeconstructCards(workId, signal).catch(() => ({
            cards: [] as DeconstructChapterCard[],
            templateMeta: undefined,
          })),
        ]);
        if (!mountedRef.current || signal.aborted) return;
        setDetail(nextDetail);
        setCards(cardsRes.cards);
        setTemplateMeta(cardsRes.templateMeta);
        setSelectedChapterId((prev) =>
          prev && nextDetail.chapters.some((c) => c.id === prev)
            ? prev
            : (nextDetail.chapters[0]?.id ?? null),
        );
        if (bumpArtifacts) {
          setArtifactVersion((v) => v + 1);
        }
      } catch (caught: unknown) {
        if (signal.aborted || (caught instanceof DOMException && caught.name === "AbortError")) return;
        if (!mountedRef.current) return;
        setError(errorMessage(caught, "拆书详情读不了，请稍后再试"));
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort);
        if (activeRequestRef.current === controller) {
          activeRequestRef.current = null;
        }
        if (mountedRef.current && !signal.aborted) setLoading(false);
      }
    },
    [workId],
  );

  useEffect(() => {
    mountedRef.current = true;
    setLoading(true);
    const controller = new AbortController();
    void loadDetailAndCards(controller.signal, false);
    return () => {
      mountedRef.current = false;
      controller.abort();
      activeRequestRef.current?.abort();
      activeRequestRef.current = null;
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
    };
  }, [loadDetailAndCards]);

  useEffect(() => {
    if (activeTab !== "map" || artifactVersion === 0) return;
    const controller = new AbortController();
    void getDeconstructMap(workId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || !mountedRef.current) return;
        setSyncedMap(res.map ?? null);
        if (res.templateMeta) setTemplateMeta(res.templateMeta);
      })
      .catch(() => {

      });
    return () => controller.abort();
  }, [workId, activeTab, artifactVersion]);

  const scheduleRefresh = useCallback(
    (bumpArtifacts = false) => {
      if (bumpArtifacts) pendingBumpRef.current = true;
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        const shouldBump = pendingBumpRef.current;
        pendingBumpRef.current = false;
        if (mountedRef.current) void loadDetailAndCards(undefined, shouldBump);
      }, 350);
    },
    [loadDetailAndCards],
  );

  useDeconstructEvents({
    workId,
    onEvent: (event) => {
      const action = typeof event.data?.action === "string" ? event.data.action : "";
      const shouldBump =
        action === "complete" ||
        action === "style_ready" ||
        action === "map_ready" ||
        action === "techniques_ready" ||
        action === "job_complete";
      scheduleRefresh(shouldBump);
    },
    onResync: () => scheduleRefresh(true),
  });

  function switchTab(nextTab: DetailTab): void {
    setActiveTab(nextTab);
    navigate(`/deconstruct/${encodeURIComponent(workId)}?tab=${nextTab}`, {
      replace: true,
      scroll: false,
    });
  }

  function jumpToChapterCard(chapterId: string): void {
    setSelectedChapterId(chapterId);
    switchTab("cards");
  }

  function handleSelectCharacter(characterName: string): void {
    setFilterCharacter(characterName);
    switchTab("cards");
  }

  function handleJobUpdated(job: DeconstructJob): void {
    setDetail((prev) => (prev ? { ...prev, latestJob: job } : prev));
    scheduleRefresh(job.status === "complete");
  }

  function handleChaptersChanged(nextChapters: DeconstructChapter[], activeChapterId?: string): void {
    setDetail((prev) =>
      prev
        ? {
            ...prev,
            chapters: nextChapters,
            work: { ...prev.work, chapterCount: nextChapters.length },
          }
        : prev,
    );
    if (activeChapterId) setSelectedChapterId(activeChapterId);
    void loadDetailAndCards(undefined, false);
  }

  function handleCardUpdated(updated: DeconstructChapterCard): void {
    setCards((prev) => {
      const idx = prev.findIndex((c) => c.chapterId === updated.chapterId);
      if (idx === -1) return [...prev, updated];
      return prev.map((c, i) => (i === idx ? updated : c));
    });
  }

  async function confirmDelete(): Promise<void> {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const title = detail?.work.title ?? workId;
      await deleteDeconstructWork(workId);
      setDeleteOpen(false);
      showToast(`《${title}》已移入回收站（保留 30 天）`, "success");
      navigate("/deconstruct");
    } catch (caught: unknown) {
      setDeleteError(errorMessage(caught, "移入回收站失败，请稍后重试"));
    } finally {
      setDeleting(false);
    }
  }

  const isJobActive =
    detail?.latestJob?.status === "running" || detail?.latestJob?.status === "queued";

  return (
    <div className="app-frame">
      <TopBar section="deconstruct" />
      <main className="app-main">
        <div className="deconstruct-page">
          {loading && !detail ? (
            <div className="stack" aria-label="正在加载拆书详情">
              <div className="skeleton skeleton-sm" />
              <div className="skeleton skeleton-xl" />
            </div>
          ) : error && !detail ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <div className="stack-sm">
                <span>{error}</span>
                <div className="row row-wrap">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => {
                      setLoading(true);
                      void loadDetailAndCards(undefined, true);
                    }}
                  >
                    重试
                  </button>
                  <Link to="/deconstruct" className="btn btn-sm btn-quiet">
                    返回拆书库
                  </Link>
                </div>
              </div>
            </div>
          ) : detail ? (
            <>
              <header className="deconstruct-header">
                <div className="deconstruct-header-copy">
                  <div className="deconstruct-work-meta">
                    <Link to="/deconstruct" className="btn btn-sm btn-quiet deconstruct-action-btn">
                      <ArrowLeftIcon size="sm" />
                      返回拆书库
                    </Link>
                    <span className={`deconstruct-status is-${detail.work.status}`}>
                      {workStatusLabel(detail.work.status)}
                    </span>
                    <span className="deconstruct-badge is-neutral">
                      {detail.work.genreName || detail.work.genreId}
                    </span>
                    <span className="deconstruct-badge is-neutral">
                      {detail.work.sourceFormat.toUpperCase()}
                    </span>
                  </div>
                  <h1 className="deconstruct-title">{detail.work.title}</h1>
                  <p className="deconstruct-subtitle">
                    {detail.work.author ? `作者：${detail.work.author} · ` : ""}
                    共 {formatCount(detail.work.totalChars)} 字 · {detail.chapters.length} 章 · 已拆{" "}
                    {detail.work.analyzedChapters} 章
                  </p>
                </div>
                <div className="deconstruct-header-actions">
                  <button
                    type="button"
                    className="btn btn-outline deconstruct-action-btn"
                    onClick={() => void loadDetailAndCards(undefined, true)}
                  >
                    <RefreshIcon size="md" />
                    刷新
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet deconstruct-action-btn"
                    disabled={isJobActive}
                    title={isJobActive ? "拆解运行中，请先暂停或停止后再移入回收站" : undefined}
                    onClick={() => {
                      setDeleteError(null);
                      setDeleteOpen(true);
                    }}
                  >
                    移入回收站
                  </button>
                </div>
              </header>

              {error ? (
                <div className="alert alert-error" role="alert">
                  <WarningIcon size="md" className="alert-icon" />
                  <span>{error}</span>
                </div>
              ) : null}

              <DeconstructJobBar
                work={detail.work}
                latestJob={detail.latestJob}
                onJobUpdated={handleJobUpdated}
                onWorkRefresh={() => scheduleRefresh(true)}
              />

              <nav className="deconstruct-tabs" role="tablist" aria-label="拆书视图切换">
                {DETAIL_TABS.map((tab) => {
                  const badge =
                    tab.id === "boundary"
                      ? detail.chapters.length
                      : tab.id === "cards"
                        ? cards.length
                        : tab.id === "techniques"
                          ? detail.techniqueCount
                          : null;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === tab.id}
                      className={`deconstruct-tab${activeTab === tab.id ? " is-active" : ""}`}
                      onClick={() => switchTab(tab.id)}
                    >
                      <span>{tab.label}</span>
                      {badge !== null && badge > 0 ? (
                        <span className="deconstruct-badge is-neutral">{badge}</span>
                      ) : null}
                    </button>
                  );
                })}
              </nav>

              <section role="tabpanel" aria-label={DETAIL_TABS.find((t) => t.id === activeTab)?.label}>
                {activeTab === "boundary" ? (
                  <DeconstructBoundaryView
                    workId={workId}
                    chapters={detail.chapters}
                    selectedChapterId={selectedChapterId}
                    onSelectChapter={setSelectedChapterId}
                    onChaptersChanged={handleChaptersChanged}
                    disabled={isJobActive}
                  />
                ) : activeTab === "cards" ? (
                  <DeconstructChapterCards
                    workId={workId}
                    genreId={detail.work.genreId}
                    chapters={detail.chapters}
                    cards={cards}
                    templateMeta={templateMeta}
                    selectedChapterId={selectedChapterId}
                    onSelectChapter={setSelectedChapterId}
                    onCardUpdated={handleCardUpdated}
                    onRefreshCards={() => void loadDetailAndCards(undefined, false)}
                    filterCharacter={filterCharacter}
                    onClearFilterCharacter={() => setFilterCharacter(null)}
                    disabled={isJobActive}
                  />
                ) : activeTab === "map" ? (
                  <DeconstructMapView
                    workId={workId}
                    genreId={detail.work.genreId}
                    map={syncedMap}
                    templateMeta={templateMeta}
                    onSelectChapter={jumpToChapterCard}
                    onSelectCharacter={handleSelectCharacter}
                    onMapRebuilt={(nextMap) => setSyncedMap(nextMap)}
                  />
                ) : activeTab === "style" ? (
                  <DeconstructStyleView
                    workId={workId}
                    workTitle={detail.work.title}
                    refreshVersion={artifactVersion}
                    onApplied={(res) => {
                      const extra = res.warnings?.length ? "（部分超长内容已按段安全截断）" : "";
                      showToast(`已将《${detail.work.title}》文风应用到目标书${extra}`, "success");
                    }}
                  />
                ) : activeTab === "techniques" ? (
                  <DeconstructTechniquesView
                    workId={workId}
                    chapters={detail.chapters}
                    refreshVersion={artifactVersion}
                    onSelectChapter={jumpToChapterCard}
                  />
                ) : (
                  <DeconstructAskPanel
                    workId={workId}
                    workTitle={detail.work.title}
                    analyzedChapters={detail.work.analyzedChapters}
                    onJumpToChapter={jumpToChapterCard}
                  />
                )}
              </section>
            </>
          ) : null}
        </div>
      </main>

      <Modal
        open={deleteOpen}
        title="移入回收站？"
        onClose={() => {
          if (!deleting) setDeleteOpen(false);
        }}
      >
        <div className="stack">
          <p>
            确定要将拆书作品《{detail?.work.title}》移入回收站吗？记录会保留 30 天，期间随时可以一键还原。
          </p>
          {deleteError ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="md" className="alert-icon" />
              <span>{deleteError}</span>
            </div>
          ) : null}
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-quiet"
              disabled={deleting}
              onClick={() => setDeleteOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? "正在移入…" : "确认移入回收站"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export function DeconstructPage({
  workId,
  initialTab,
}: {
  workId: string | null;
  initialTab?: string;
}): ReactNode {
  if (!workId) {
    return <DeconstructLibraryView />;
  }
  return <DeconstructDetailView key={workId} workId={workId} initialTab={initialTab} />;
}
