import { createElement, lazy, useState, type ComponentType } from "react";

function preloadablePage<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  let ready: ComponentType<P> | undefined;
  let pending: ReturnType<typeof load> | undefined;
  function preload() {
    pending ??= load().then((module) => {
      ready = module.default;
      return module;
    }).catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  }
  const LazyPage = lazy(preload);
  function Page(props: P) {
    const [Component] = useState<ComponentType<P>>(() => ready ?? LazyPage);
    return createElement(Component, props);
  }
  return { Page, preload };
}

export const writingRoute = preloadablePage(async () => ({ default: (await import("./WritingRoomPage")).WritingRoomPage }));
export const readingRoute = preloadablePage(async () => ({ default: (await import("./ReadingPage")).ReadingPage }));

export const bookRoutes = {
  write: writingRoute,
  read: readingRoute,
  lore: preloadablePage(async () => ({ default: (await import("./LorePage")).LorePage })),
  framework: preloadablePage(async () => ({ default: (await import("./FrameworkPage")).FrameworkPage })),
  memory: preloadablePage(async () => ({ default: (await import("./MemoryPage")).MemoryPage })),
  insights: preloadablePage(async () => ({ default: (await import("./BookInsightsPage")).BookInsightsPage })),
};

export function warmBookRoute(section: keyof typeof bookRoutes): void {

  void bookRoutes[section].preload().catch(() => undefined);
}
