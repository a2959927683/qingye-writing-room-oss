import { useSyncExternalStore } from "react";

const desktopQuery = "(min-width: 1200px)";

function subscribe(notify: () => void) {
  const query = window.matchMedia(desktopQuery);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
}

function matchesDesktop() {
  return window.matchMedia(desktopQuery).matches;
}

export function useDesktopLayout() {
  return useSyncExternalStore(subscribe, matchesDesktop, () => false);
}
