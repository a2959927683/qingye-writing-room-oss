import {
  startTransition,
  useCallback,
  useSyncExternalStore,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";

const listeners = new Set<() => void>();

function currentHistoryIndex(): number {
  const state = window.history.state as { __qyIdx?: unknown } | null;
  return typeof state?.__qyIdx === "number" && Number.isFinite(state.__qyIdx) ? state.__qyIdx : 0;
}

if (typeof window !== "undefined") {
  const state = window.history.state as Record<string, unknown> | null;
  if (typeof state?.__qyIdx !== "number") {
    window.history.replaceState({ ...(state ?? {}), __qyIdx: 0 }, "", `${window.location.pathname}${window.location.search}`);
  }
}

function handlePopState(): void {
  startTransition(() => emit());
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener("popstate", handlePopState);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener("popstate", handlePopState);
    }
  };
}

function snapshot(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function navigate(
  to: string,
  options: { replace?: boolean; scroll?: boolean } = {},
): void {
  if (to === snapshot()) return;
  const idx = currentHistoryIndex();
  if (options.replace) window.history.replaceState({ __qyIdx: idx }, "", to);
  else window.history.pushState({ __qyIdx: idx + 1 }, "", to);
  if (options.scroll !== false) window.scrollTo({ top: 0, behavior: "auto" });
  startTransition(() => emit());
}

export function canGoBack(): boolean {
  return currentHistoryIndex() > 0;
}

export function goBack(fallback = "/"): void {
  if (currentHistoryIndex() > 0) {
    window.history.back();
    return;
  }
  navigate(fallback);
}

export function useLocation(): string {
  return useSyncExternalStore(subscribe, snapshot, () => "/");
}

interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  to: string;
  children: ReactNode;
  scroll?: boolean;
}

export function Link({ to, children, onClick, scroll = true, ...rest }: LinkProps): ReactNode {
  const handleClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>) => {
      onClick?.(event);
      if (event.defaultPrevented) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      event.preventDefault();
      navigate(to, { scroll });
    },
    [onClick, scroll, to],
  );
  return (
    <a href={to} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
}

export type Route =
  | { name: "shelf" }
  | { name: "series"; seriesId: string | null }
  | { name: "deconstruct"; workId: string | null; tab?: string }
  | { name: "settings" }
  | { name: "new-book" }
  | { name: "book-settings"; bookId: string }
  | { name: "approval"; bookId: string }
  | { name: "lore"; bookId: string; cardId: string | null }
  | { name: "framework"; bookId: string }
  | { name: "memory"; bookId: string; recordId: string | null }
  | { name: "insights"; bookId: string; tab?: string }
  | { name: "context"; bookId: string; chapterId: string | null; draftId: string | null }
  | { name: "read"; bookId: string; chapterId: string | null }
  | { name: "write"; bookId: string; chapterId: string | null }
  | { name: "not-found" };

export function seriesPath(seriesId?: string | null): string {
  return seriesId ? `/series/${encodeURIComponent(seriesId)}` : "/series";
}

export function bookInsightsPath(bookId: string, tab?: string): string {
  const base = `/books/${encodeURIComponent(bookId)}/insights`;
  return tab ? `${base}?tab=${encodeURIComponent(tab)}` : base;
}

export function matchRoute(path: string): Route {
  const [clean, search = ""] = path.split("?");
  const query = new URLSearchParams(search);
  let parts: string[];
  try {
    parts = (clean ?? "/").split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  } catch {
    return { name: "not-found" };
  }
  if (parts.length === 0) return { name: "shelf" };
  if (parts[0] === "series" && parts.length <= 2) {
    return { name: "series", seriesId: parts[1] ?? null };
  }
  if (parts[0] === "deconstruct" && parts.length <= 3) {
    const workId = parts[1] ?? null;
    const tab = query.get("tab") ?? parts[2] ?? undefined;
    return { name: "deconstruct", workId, tab };
  }
  if (parts.length === 1 && parts[0] === "settings") return { name: "settings" };
  if (parts.length === 2 && parts[0] === "books" && parts[1] === "new") {
    return { name: "new-book" };
  }
  if (parts[0] === "books" && parts[1]) {
    const bookId = parts[1];
    const chapterId = query.get("chapter");
    if (parts.length === 2) return { name: "write", bookId, chapterId };
    if (parts[2] === "settings" && parts.length === 3) return { name: "book-settings", bookId };
    if (parts[2] === "approval" && parts.length === 3) return { name: "approval", bookId };
    if (parts[2] === "lore") {
      return { name: "lore", bookId, cardId: parts[3] ?? null };
    }
    if (parts[2] === "framework" && parts.length === 3) return { name: "framework", bookId };
    if (parts[2] === "memory") {
      return { name: "memory", bookId, recordId: parts[3] ?? null };
    }
    if (parts[2] === "insights" && parts.length === 3) {
      return { name: "insights", bookId, tab: query.get("tab") ?? undefined };
    }
    if (parts[2] === "read" && parts.length === 3) return { name: "read", bookId, chapterId };
    if (parts[2] === "context" && (parts.length === 3 || parts.length === 4)) {
      return { name: "context", bookId, chapterId: parts[3] ?? chapterId ?? null, draftId: query.get("draft") };
    }
    if (parts[2] === "write" && parts.length === 3) return { name: "write", bookId, chapterId };
  }
  return { name: "not-found" };
}
