import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AiSettingsPublic } from "../../shared/types";
import { api } from "../lib/api";

interface AiSettingsContextValue {
  settings: AiSettingsPublic | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  setSettings: (settings: AiSettingsPublic) => void;
}

const AiSettingsContext = createContext<AiSettingsContextValue | null>(null);

export function AiSettingsProvider({ children }: { children: ReactNode }): ReactNode {
  const [settings, setSettingsState] = useState<AiSettingsPublic | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const hasLoadedRef = useRef(false);

  const setSettings = useCallback((next: AiSettingsPublic) => {
    hasLoadedRef.current = true;
    setSettingsState(next);
    setError(null);
    setLoading(false);
  }, []);

  const refresh = useCallback(async () => {
    if (!hasLoadedRef.current) setLoading(true);
    try {
      const data = await api<{ settings: AiSettingsPublic }>("/api/ai/settings");
      hasLoadedRef.current = true;
      setSettingsState(data.settings);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "中转站设置读不了");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (settings !== null) return;
    const retryIfUnloaded = () => {
      if (document.visibilityState === "hidden") return;
      void refresh();
    };
    window.addEventListener("focus", retryIfUnloaded);
    window.addEventListener("online", retryIfUnloaded);
    document.addEventListener("visibilitychange", retryIfUnloaded);
    return () => {
      window.removeEventListener("focus", retryIfUnloaded);
      window.removeEventListener("online", retryIfUnloaded);
      document.removeEventListener("visibilitychange", retryIfUnloaded);
    };
  }, [refresh, settings]);

  return (
    <AiSettingsContext.Provider value={{ settings, loading, error, refresh, setSettings }}>
      {children}
    </AiSettingsContext.Provider>
  );
}

export function useAiSettings(): AiSettingsContextValue {
  const value = useContext(AiSettingsContext);
  if (!value) throw new Error("useAiSettings 必须在 AiSettingsProvider 内使用");
  return value;
}
