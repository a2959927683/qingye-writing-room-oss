import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  isThemeId,
  readThemePreference,
  saveThemePreference,
  THEME_STORAGE_KEY,
  type ThemeId,
} from "../lib/theme";
import "../styles/theme-transitions.css";

interface ThemeContextValue {
  theme: ThemeId;
  setTheme: (theme: ThemeId) => void;
  storageError: string | null;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const panelSelector = [
  ".topbar", ".page", ".writing-grid", ".reading-shell",
  ".writing-tablet-bar", ".writing-phone-nav", ".theme-panel",
].join(", ");

function fadePanels(root: HTMLElement) {
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (reducedMotion.matches) return;

  const easing = getComputedStyle(root).getPropertyValue("--ease-out").trim();
  const fades: Animation[] = [];
  for (const panel of root.querySelectorAll<HTMLElement>(panelSelector)) {

    if (panel.parentElement?.closest(panelSelector)) continue;
    if (typeof panel.animate !== "function") continue;
    fades.push(panel.animate(
      [{ opacity: 0.88 }, { opacity: 1 }],
      { duration: 450, easing },
    ));
  }
  const cancel = () => {
    for (const fade of fades) fade.cancel();
  };
  const handleMotionChange = () => {
    if (reducedMotion.matches) cancel();
  };
  reducedMotion.addEventListener("change", handleMotionChange);
  return () => {
    reducedMotion.removeEventListener("change", handleMotionChange);
    cancel();
  };
}

export function ThemeProvider({ children }: { children: ReactNode }): ReactNode {
  const [choice, setChoice] = useState(() => ({ theme: readThemePreference(), preview: false }));
  const { theme } = choice;
  const [storageError, setStorageError] = useState<string | null>(null);

  const setTheme = useCallback((next: ThemeId) => {
    if (!isThemeId(next)) return;
    setChoice({ theme: next, preview: true });
    setStorageError(saveThemePreference(next)
      ? null
      : "已换主题，但浏览器无法保存这次选择。刷新后可能恢复原来的主题。");
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    const browserColor = document.querySelector('meta[name="theme-color"]');
    if (browserColor) {
      browserColor.setAttribute("content", getComputedStyle(root).getPropertyValue("--bg-fallback").trim());
    }

    if (choice.preview) return fadePanels(root);
  }, [choice, theme]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY && event.key !== null) return;
      const next = readThemePreference();
      setChoice((current) => current.theme === next ? current : { theme: next, preview: true });
      setStorageError(null);
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const value = useMemo(() => ({ theme, setTheme, storageError }), [theme, setTheme, storageError]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) throw new Error("useTheme 必须在 ThemeProvider 内使用");
  return value;
}
