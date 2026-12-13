import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from "react";
import { AiSettingsProvider } from "./context/AiSettings";
import { ThemeProvider, useTheme } from "./context/ThemeContext";
import { ToastProvider } from "./context/Toast";
import { PresenceProvider } from "./features/presence/PresenceProvider";
import { presencePath, type DeviceRestoreTarget } from "./features/presence/presence-api";
import { startSpaceParallax } from "./features/themes/space-parallax";
import { Link, matchRoute, navigate, useLocation } from "./lib/router";
import { bookRoutes, readingRoute, writingRoute } from "./pages/authoring-routes";
import type { InsightsTab } from "./pages/BookInsightsPage";
import { ShelfPage } from "./pages/ShelfPage";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { AuthProvider, useAuth } from "./features/auth/AuthContext";
import { AuthPage } from "./pages/AuthPage";
import { TopBar, type TopBarSection } from "./components/TopBar";

const SettingsPage = lazy(async () => ({ default: (await import("./pages/SettingsPage")).SettingsPage }));
const SeriesPage = lazy(async () => ({ default: (await import("./pages/SeriesPage")).SeriesPage }));
const BookInsightsPage = bookRoutes.insights.Page;
const DeconstructPage = lazy(async () => ({ default: (await import("./pages/DeconstructPage")).DeconstructPage }));
const BookSettingsPage = lazy(async () => ({ default: (await import("./pages/BookSettingsPage")).BookSettingsPage }));
const ApprovalPage = lazy(async () => ({ default: (await import("./pages/ApprovalPage")).ApprovalPage }));
const FrameworkPage = bookRoutes.framework.Page;
const LorePage = bookRoutes.lore.Page;
const MemoryPage = bookRoutes.memory.Page;
const NewBookPage = lazy(async () => ({ default: (await import("./pages/NewBookPage")).NewBookPage }));
const ReadingPage = readingRoute.Page;

const INSIGHTS_TABS = new Set<string>(["graph", "timeline", "quality", "compare"]);

function SpaceParallaxEffect(): ReactNode {
  const { theme } = useTheme();
  useEffect(() => {
    if (theme !== "space") return;
    return startSpaceParallax();
  }, [theme]);
  return null;
}

const WritingRoomPage = writingRoute.Page;
const ContextPage = lazy(async () => {
  const module = await import("./pages/ContextPage");
  return { default: module.ContextPage };
});

function NotFoundPage(): ReactNode {
  return (
    <div className="app-frame">
      <TopBar section="shelf" />
      <main className="app-main">
        <div className="page page-narrow">
          <section className="empty-shelf glass">
            <span className="deco deco-shelf empty-deco" aria-hidden="true" />
            <div className="stack">
              <h1 className="empty-title">这里没有页面</h1>
              <p className="empty-text">地址可能写错了，也可能这本书已经不在。回到书架重新找。</p>
              <div>
                <Link to="/" className="btn btn-primary">
                  回到书架
                </Link>
              </div>
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}

function fallbackSectionFor(routeName: ReturnType<typeof matchRoute>["name"]): TopBarSection {
  switch (routeName) {
    case "shelf":
    case "series":
    case "deconstruct":
    case "settings":
    case "new-book":
    case "book-settings":
    case "approval":
    case "lore":
    case "framework":
    case "memory":
    case "insights":
    case "read":
    case "write":
      return routeName;
    case "context":
    case "not-found":
      return "write";
  }
}

function PageFallback(): ReactNode {
  const route = matchRoute(useLocation());
  const section = fallbackSectionFor(route.name);
  const frameClass =
    route.name === "write"
      ? "app-frame is-writing"
      : route.name === "lore" || route.name === "read"
        ? "app-frame is-fill"
        : "app-frame";
  return (
    <div className={frameClass}>
      <TopBar section={section} />
      <main className="app-main">
        <div className="page" role="status" aria-busy="true" aria-label="正在打开页面">
          <div className="skeleton skeleton-sm" />
          <div className="skeleton skeleton-xl" />
        </div>
      </main>
    </div>
  );
}

function Routes(): ReactNode {
  const location = useLocation();
  const route = matchRoute(location);
  useEffect(() => {
    if (route.name !== "write") return;
    void readingRoute.preload().catch(() => undefined);
  }, [route.name]);
  switch (route.name) {
    case "shelf":
      return <ShelfPage />;
    case "series":
      return <SeriesPage key={route.seriesId ?? "list"} seriesId={route.seriesId} />;
    case "deconstruct":
      return <DeconstructPage key={route.workId ?? "list"} workId={route.workId} initialTab={route.tab} />;
    case "settings":
      return <SettingsPage />;
    case "new-book":
      return <NewBookPage />;
    case "book-settings":
      return <BookSettingsPage key={route.bookId} bookId={route.bookId} />;
    case "approval":
      return <ApprovalPage key={route.bookId} bookId={route.bookId} />;
    case "lore":
      return <LorePage key={route.bookId} bookId={route.bookId} cardId={route.cardId} />;
    case "framework":
      return <FrameworkPage key={route.bookId} bookId={route.bookId} />;
    case "memory":
      return <MemoryPage key={route.bookId} bookId={route.bookId} recordId={route.recordId} />;
    case "insights": {
      const initialTab = route.tab && INSIGHTS_TABS.has(route.tab) ? (route.tab as InsightsTab) : undefined;
      return <BookInsightsPage key={route.bookId} bookId={route.bookId} initialTab={initialTab} />;
    }
    case "context":
      return <ContextPage key={`${route.bookId}:${route.chapterId}:${route.draftId ?? ''}`} bookId={route.bookId} chapterId={route.chapterId} draftId={route.draftId} />;
    case "read":
      return <ReadingPage key={route.bookId} bookId={route.bookId} chapterId={route.chapterId} />;
    case "write":
      return (
          <WritingRoomPage key={route.bookId} bookId={route.bookId} initialChapterId={route.chapterId} />
      );
    default:
      return <NotFoundPage />;
  }
}

export function App(): ReactNode {
  const location = useLocation();
  const [initialRestore] = useState(() => window.location.pathname === "/");
  const handleRestore = useCallback((target: DeviceRestoreTarget) => {
    const nextPath = presencePath(target);
    if (target.kind === "shelf" && window.location.pathname === "/") return;
    navigate(nextPath, { replace: false });
  }, []);

  return (
    <ThemeProvider>
      <SpaceParallaxEffect />
      <AuthProvider>
        <AuthGate initialRestore={initialRestore} onRestore={handleRestore} location={location} />
      </AuthProvider>
    </ThemeProvider>
  );
}

function AuthGate({
  initialRestore,
  onRestore,
  location,
}: {
  initialRestore: boolean;
  onRestore: (target: DeviceRestoreTarget) => void;
  location: string;
}): ReactNode {
  const { authEnabled, loading, authError, user, refresh } = useAuth();
  if (loading) return <div className="auth-shell" role="status" aria-label="正在检查登录状态" aria-busy="true"><span className="spinner" /></div>;
  if (authError && !user) {
    return (
      <div className="auth-shell">
        <main className="auth-card stack" role="alert">
          <h1 className="auth-brand-title">暂时连不上服务</h1>
          <p className="auth-brand-sub">{authError}</p>
          <button type="button" className="btn btn-primary auth-submit" onClick={() => void refresh()}>
            重新连接
          </button>
        </main>
      </div>
    );
  }
  if (authEnabled && !user) return <AuthPage />;
  return (
    <AiSettingsProvider key={user?.id ?? "local"}>
      <ToastProvider>
        <PresenceProvider initialRestore={initialRestore} onRestore={onRestore} userId={user?.id}>
          <ErrorBoundary resetKey={location}>
            <Suspense fallback={<PageFallback />}>
              <Routes />
            </Suspense>
          </ErrorBoundary>
        </PresenceProvider>
      </ToastProvider>
    </AiSettingsProvider>
  );
}
