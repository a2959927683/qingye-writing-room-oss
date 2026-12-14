import { useEffect, useState, type ReactNode } from "react";
import type { BookSummary, WorkflowSummaryView } from "../../shared/types";
import { Modal } from "../components/Modal";
import { TopBar } from "../components/TopBar";
import { ArrowRightIcon, BookOpenIcon, LeafIcon, PlusIcon, WarningIcon } from "../components/icons";
import { useToast } from "../context/Toast";
import { EmptyShelfOnboarding } from "../features/onboarding/EmptyShelfOnboarding";
import { TrashModal } from "../features/trash/TrashModal";
import { fetchBookWorkflow } from "../features/workflow/workflow-api";
import { api, jsonBody } from "../lib/api";
import { rememberBooks } from "../lib/book-cache";
import { formatCount, formatRelativeTime } from "../lib/format";
import { Link } from "../lib/router";
import { writingRoute } from "./authoring-routes";

type ShelfBook = BookSummary & { genreName?: string };

function shortWorkflowBadge(workflow: WorkflowSummaryView): { label: string; tone: "accent" | "warning" | "neutral" } {
  switch (workflow.currentStep) {
    case "new-book":
      return { label: "新建书稿", tone: "neutral" };
    case "lore":
      return { label: "待建资料", tone: "warning" };
    case "framework":
      return { label: "待搭框架", tone: "warning" };
    case "write":
      return { label: "写作中", tone: "accent" };
    case "memory":
      return { label: "待核记忆", tone: "warning" };
    case "read":
      return { label: "已成书", tone: "accent" };
  }
}

export function ShelfPage(): ReactNode {
  const [books, setBooks] = useState<ShelfBook[]>([]);
  const [workflows, setWorkflows] = useState<Record<string, WorkflowSummaryView>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [trashOpen, setTrashOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ShelfBook | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const { showToast } = useToast();

  async function confirmDeleteBook(): Promise<void> {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api(`/api/books/${deleteTarget.id}`, {
        method: "DELETE",
        body: jsonBody({ confirmed: true }),
      });
      const title = deleteTarget.title;
      setDeleteTarget(null);
      setReloadKey((key) => key + 1);
      showToast(`《${title}》已移入回收站（保留 30 天）`, "success");
    } catch (caught) {
      setDeleteError(caught instanceof Error ? caught.message : "删除书籍失败，请稍后重试");
    } finally {
      setDeleting(false);
    }
  }

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<{ books: ShelfBook[] }>("/api/books")
      .then((data) => {
        if (cancelled) return;

        if (data.books.length) void writingRoute.preload().catch(() => undefined);
        rememberBooks(data.books);
        setBooks(data.books);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "书架读不了，请稍后再试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  useEffect(() => {
    if (books.length === 0) {
      setWorkflows({});
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const queue = [...books];
      const next: Record<string, WorkflowSummaryView> = {};
      const concurrency = Math.min(4, queue.length);
      const worker = async () => {
        while (!cancelled && queue.length > 0) {
          const item = queue.shift();
          if (!item) break;
          try {
            const summary = await fetchBookWorkflow(item.id, item.activeLineId);
            if (!cancelled) next[item.id] = summary;
          } catch {

          }
        }
      };
      void Promise.all(Array.from({ length: concurrency }, () => worker())).then(() => {
        if (!cancelled) setWorkflows(next);
      });
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [books]);

  const latest = books[0] ?? null;
  const latestTarget = latest
    ? latest.pendingDraftCount > 0
      ? `/books/${latest.id}/approval`
      : `/books/${latest.id}/write`
    : "/books/new";

  return (
    <div className="app-frame">
      <TopBar section="shelf" />
      <main className="app-main">
        <div className="page shelf-page">
          <section className="shelf-hero glass">
            <div className="hero-copy">
              <span className="eyebrow">书架</span>
              <h1 className="hero-title">把故事<em>种</em>在纸上。</h1>
              <p className="hero-text">
                从一句梗概、一份大纲，或是脑海里的第一个场景开始。你可以先写正文，再慢慢补上人物和世界。
              </p>
              <div className="hero-actions">
                <Link to="/books/new" className="btn btn-primary">
                  <PlusIcon size="lg" />
                  新建一本书
                </Link>
                {latest && (
                  <Link to={latestTarget} className="btn btn-outline" title={latest.title}>
                    <span className="hero-current-title">继续写《{latest.title}》</span>
                    <ArrowRightIcon size="md" />
                  </Link>
                )}
              </div>
            </div>
            <div className="hero-art">
              <div className="hero-art-deco" aria-hidden="true">
                <LeafIcon />
                <BookOpenIcon />
              </div>
              <div className="hero-art-caption">
                <span className="hero-art-title">先看再采纳</span>
                <span className="hero-art-text">资料卡、章节和记忆都在自己的书里。AI 的建议，由你决定留不留。</span>
              </div>
            </div>
          </section>

          <div className="shelf-toolbar">
            <h2 className="section-title">你的书</h2>
            <span className="shelf-count">
              {loading ? "正在翻书架…" : `共 ${formatCount(books.length)} 本`}
            </span>
            <span className="spacer" />
            <button
              type="button"
              className="btn btn-sm btn-outline"
              onClick={() => setTrashOpen(true)}
            >
              回收站
            </button>
          </div>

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
          ) : loading ? (
            <div className="book-grid" role="status" aria-busy="true" aria-label="正在加载书架">
              {[0, 1, 2].map((item) => (
                <div className="skeleton skeleton-card" key={item} />
              ))}
            </div>
          ) : books.length === 0 ? (
            <EmptyShelfOnboarding />
          ) : (
            <div className="book-grid">
              {books.map((book) => {
                const workflow = workflows[book.id];
                const badge = workflow ? shortWorkflowBadge(workflow) : null;
                const target =
                  book.pendingDraftCount > 0
                    ? `/books/${book.id}/approval`
                    : `/books/${book.id}/write`;
                const synopsisText = book.synopsis.trim();
                return (
                  <article className="book-card-wrap" key={book.id} data-book-id={book.id}>
                    <Link to={target} className="book-card">
                      <div className="book-card-top">
                        {badge ? (
                          <span
                            className={`chip book-status-chip${badge.tone === "accent" ? " chip-accent" : badge.tone === "warning" ? " chip-warning" : ""}`}
                            title={workflow?.statusLabel}
                          >
                            {badge.label}
                          </span>
                        ) : book.pendingDraftCount > 0 ? (
                          <span className="chip chip-warning book-status-chip">
                            <WarningIcon size="xs" />
                            待审批
                          </span>
                        ) : book.approvedLoreCount > 0 ? (
                          <span className="chip chip-accent book-status-chip">
                            资料 {formatCount(book.approvedLoreCount)} 张
                          </span>
                        ) : (
                          <span className="chip book-status-chip">刚建好</span>
                        )}
                        <span className="spacer" />
                        <span className="chip book-genre-chip">{book.genreName ?? "小说"}</span>
                      </div>
                      <h3 className="book-card-title">{book.title}</h3>
                      {synopsisText ? (
                        <p className="book-card-synopsis">{synopsisText}</p>
                      ) : (
                        <p className="book-card-synopsis is-empty">
                          {workflow?.statusLabel || "暂无梗概，点击进入继续创作"}
                        </p>
                      )}
                      {synopsisText && workflow?.statusLabel ? (
                        <p className="book-card-progress" title={workflow.statusLabel}>
                          {workflow.statusLabel}
                        </p>
                      ) : null}
                      <div className="book-card-footer">
                        <span className="book-card-meta">
                          已写完 {book.doneChapterCount} 章
                        </span>
                        {book.officialLineId ? <span className="chip chip-accent">正式版</span> : null}
                        <span className="spacer" />
                        <span className="book-card-meta">
                          最近打开 · {formatRelativeTime(book.lastOpenedAt)}
                        </span>
                      </div>
                    </Link>
                    <div className="book-card-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet book-card-delete-btn"
                        aria-label={`删除《${book.title}》`}
                        onClick={() => {
                          setDeleteError(null);
                          setDeleteTarget(book);
                        }}
                      >
                        删除
                      </button>
                      <span className="spacer" />
                      {workflow?.nextAction ? (
                        <Link
                          to={workflow.nextAction.route}
                          className="btn btn-sm btn-outline book-card-next-btn"
                          title={workflow.nextAction.hint}
                        >
                          {workflow.nextAction.label}
                          <ArrowRightIcon size="sm" />
                        </Link>
                      ) : (
                        <Link to={target} className="btn btn-sm btn-outline book-card-next-btn">
                          进入写作室
                          <ArrowRightIcon size="sm" />
                        </Link>
                      )}
                    </div>
                  </article>
                );
              })}
              <Link to="/books/new" className="new-book-tile">
                <span className="new-book-tile-icon"><PlusIcon size="xl" /></span>
                <span className="hero-art-title">再种一本</span>
                <span className="book-card-meta">一句梗概，重新开一块地</span>
              </Link>
            </div>
          )}
        </div>
      </main>
      <TrashModal
        open={trashOpen}
        onClose={() => setTrashOpen(false)}
        onChanged={() => setReloadKey((key) => key + 1)}
      />
      <Modal
        open={deleteTarget !== null}
        title="移入回收站？"
        onClose={() => { if (!deleting) setDeleteTarget(null); }}
      >
        <div className="stack">
          <p>
            确定要删除《{deleteTarget?.title}》吗？整本书会进入回收站保留 30 天，期间随时可以一键还原。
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
              onClick={() => void confirmDeleteBook()}
            >
              {deleting ? "正在移入…" : "确认移入回收站"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
