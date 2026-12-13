import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { BookSummary } from "../../shared/types";
import { useAiSettings } from "../context/AiSettings";
import { useAuth } from "../features/auth/AuthContext";
import { useToast } from "../context/Toast";
import { BookLineIndicator } from "../features/lines/BookLineIndicator";
import { WorkflowGuideBar } from "../features/workflow/WorkflowGuideBar";
import { getCachedBook, rememberBook } from "../lib/book-cache";
import { goBack, Link, matchRoute, useLocation } from "../lib/router";
import { warmBookRoute } from "../pages/authoring-routes";
import {
  GearIcon,
  LeafIcon,
  ArrowLeftIcon,
  CheckIcon,
  WarningIcon,
  MenuIcon,
  DeconstructIcon,
  SeriesIcon,
} from "./icons";

export type TopBarSection =
  | "shelf"
  | "series"
  | "deconstruct"
  | "settings"
  | "new-book"
  | "book-settings"
  | "write"
  | "lore"
  | "framework"
  | "memory"
  | "insights"
  | "read"
  | "approval";

interface TopBarProps {
  book?: (BookSummary & { genreName?: string }) | null;
  section?: TopBarSection;
  pendingCount?: number;
  lineControl?: ReactNode;
  onLineChanged?: (nextLineId: string) => void;
}

const bookLinks = [
  { section: "write", label: "写作室" },
  { section: "lore", label: "资料库" },
  { section: "framework", label: "框架" },
  { section: "memory", label: "记忆本" },
  { section: "insights", label: "洞察" },
  { section: "read", label: "阅读" },
] as const;

function AccountButton({ compact = false }: { compact?: boolean }): ReactNode {
  const { authEnabled, user, logout } = useAuth();
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  if (!authEnabled || !user) return null;

  async function signOut(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await logout();
    } catch {
      showToast("未能确认退出，请检查网络并重试。", "error");
    } finally {
      setBusy(false);
    }
  }

  const button = (
    <button type="button" disabled={busy} aria-busy={busy}
      className={compact ? "btn btn-quiet topbar-compact-link" : "topbar-logout-btn"}
      onClick={() => void signOut()} aria-label="退出登录">
      {busy ? "退出中…" : compact ? "退出登录" : "退出"}
    </button>
  );
  return compact ? button : (
    <span className="topbar-user-pill" title={`当前账号：${user.username}`}>
      <span>{user.displayName}</span>
      {button}
    </span>
  );
}

function BookNavigation({ bookId, section, pendingCount, aiLabel }: {
  bookId: string;
  section: TopBarSection | undefined;
  pendingCount: number;
  aiLabel: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const id = useId();
  const container = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const bookPath = `/books/${bookId}`;

  useEffect(() => {
    if (!open) return;
    function closeOnOutside(event: PointerEvent): void {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOnOutside);
    return () => document.removeEventListener("pointerdown", closeOnOutside);
  }, [open]);

  function close(): void {
    setOpen(false);
  }

  return (
    <div className="topbar-book-navigation" ref={container} data-open={open}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        close();
        toggle.current?.focus();
      }}>
      <button className="btn btn-icon btn-quiet topbar-menu-toggle" type="button" ref={toggle}
        aria-expanded={open} aria-controls={id} aria-label="书内导航" onClick={() => setOpen(!open)}>
        <MenuIcon size="xl" />
      </button>
      <nav className="topbar-nav" aria-label="书内导航" id={id}>
        {bookLinks.map((item) => (
          <Link key={item.section} to={`${bookPath}/${item.section}`} onClick={close}
            onPointerEnter={() => warmBookRoute(item.section)}
            onFocus={() => warmBookRoute(item.section)}
            className={`nav-link${section === item.section || (item.section === "lore" && section === "approval") ? " is-active" : ""}`}
            aria-current={section === item.section ? "page" : undefined}>
            {item.label}
          </Link>
        ))}
        {pendingCount > 0 ? (
          <Link to={`${bookPath}/approval`} className="nav-link topbar-compact-link" onClick={close}
            aria-current={section === "approval" ? "page" : undefined}>
            <WarningIcon size="sm" /> 待审批 {pendingCount}
          </Link>
        ) : null}
        <Link to={`${bookPath}/settings`} className="nav-link topbar-compact-link" onClick={close}
          aria-current={section === "book-settings" ? "page" : undefined}>本书设置</Link>
        <Link to="/settings" className="nav-link topbar-compact-link" onClick={close}>设置 · {aiLabel}</Link>
        <AccountButton compact />
      </nav>
    </div>
  );
}

export function TopBar({ book, section, pendingCount = 0, lineControl, onLineChanged }: TopBarProps): ReactNode {
  const { settings, loading, error } = useAiSettings();
  const route = matchRoute(useLocation());
  rememberBook(book);
  const routeBookId = "bookId" in route ? route.bookId : null;
  const effectiveBook = book ?? getCachedBook(routeBookId);
  const activeSection: TopBarSection | undefined =
    section ?? (route.name === "series" ? "series" : route.name === "insights" ? "insights" : undefined);
  const configured = settings?.configured ?? false;
  const aiLabel = loading
    ? "检查中转站…"
    : error
      ? "设置读不了"
      : configured
        ? "中转站已配置"
        : "未配置中转站";
  const aiClass = error ? "is-off" : configured ? "is-on" : "is-off";

  return (
    <>
      <header
        className={`topbar glass${effectiveBook ? " topbar-in-book" : ""}`}
        style={!effectiveBook ? { flexWrap: "wrap", rowGap: "var(--space-1)", height: "auto" } : undefined}
      >
        <Link to="/" className="topbar-brand" aria-label="青野 · 回到书架">
          <span className="brand-mark">
            <LeafIcon size="xl" />
          </span>
          <span className="brand-copy">
            <span className="brand-name">青野</span>
            <span className="brand-sub">长文写作室</span>
          </span>
        </Link>

        <span className="topbar-divider" aria-hidden="true" />

        {effectiveBook ? (
          <>
            <div className="topbar-book">
              <button
                type="button"
                className="back-link"
                aria-label="返回上一页"
                title="返回上一页"
                onClick={() => goBack("/")}
              >
                <ArrowLeftIcon size="lg" />
              </button>
              <span className="book-title" title={effectiveBook.title}>
                {effectiveBook.title}
              </span>
              <span className="chip book-genre">{effectiveBook.genreName ?? "小说"}</span>
            </div>
            <div className="topbar-line">
              {lineControl ?? (
                <BookLineIndicator
                  bookId={effectiveBook.id}
                  activeLineId={effectiveBook.activeLineId}
                  onLineChanged={onLineChanged}
                />
              )}
            </div>
            <BookNavigation key={effectiveBook.id} bookId={effectiveBook.id} section={activeSection} pendingCount={pendingCount} aiLabel={aiLabel} />
          </>
        ) : (
          <>
            {activeSection !== "shelf" ? (
              <button
                type="button"
                className="back-link"
                aria-label="返回上一页"
                title="返回上一页"
                onClick={() => goBack("/")}
              >
                <ArrowLeftIcon size="lg" />
              </button>
            ) : null}
            {activeSection === "new-book" && <WorkflowGuideBar key="new-book" />}
            <nav
              className="topbar-nav"
              aria-label="主导航"
              style={{ flexWrap: "wrap", gap: "var(--space-1)", minWidth: 0 }}
            >
              <Link
                to="/"
                className={`nav-link${activeSection === "shelf" ? " is-active" : ""}`}
                aria-current={activeSection === "shelf" ? "page" : undefined}
              >
                书架
              </Link>
              <Link
                to="/deconstruct"
                className={`nav-link${activeSection === "deconstruct" ? " is-active" : ""}`}
                aria-current={activeSection === "deconstruct" ? "page" : undefined}
              >
                <DeconstructIcon size="sm" />
                <span>拆书库</span>
              </Link>
              <Link
                to="/series"
                className={`nav-link${activeSection === "series" ? " is-active" : ""}`}
                aria-current={activeSection === "series" ? "page" : undefined}
              >
                <SeriesIcon size="sm" />
                <span>系列</span>
              </Link>
            </nav>
          </>
        )}

        {effectiveBook && activeSection !== "settings" && activeSection !== "shelf" && (
          <WorkflowGuideBar key={effectiveBook.id} bookId={effectiveBook.id} lineId={effectiveBook.activeLineId} />
        )}
        <div className="topbar-right">
          {effectiveBook && pendingCount > 0 ? (
            <Link to={`/books/${effectiveBook.id}/approval`} className="ai-chip is-off approval-chip">
              <WarningIcon size="sm" />
              <span>待审批 {pendingCount}</span>
            </Link>
          ) : null}
          <Link
            to="/settings"
            className={`ai-chip ${aiClass}${activeSection === "settings" ? " is-active" : ""}`}
            aria-label={`设置 · ${aiLabel}`}
            title={`设置 · ${aiLabel}`}
            aria-current={activeSection === "settings" ? "page" : undefined}
          >
            {configured ? <CheckIcon size="sm" /> : <span className="status-dot is-warning" />}
            <span>{aiLabel}</span>
            <GearIcon size="sm" />
          </Link>
          <AccountButton />
        </div>
      </header>
    </>
  );
}
