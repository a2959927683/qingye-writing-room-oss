import type {
  BookSummary,
  ContextPackageView,
  MemoryChapterView,
  MemoryListResponse,
  ReadingView,
} from "../../shared/types";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { WarningIcon } from "../components/icons";
import { api } from "../lib/api";

export function usePageData<T>(
  path: string,
  deps: unknown[] = [],
): {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  setData: (value: T) => void;
} {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<T>(path)
      .then((value) => {
        if (!cancelled) setData(value);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "这一页读不了，请稍后再试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };

  }, [path, key, ...deps]);

  const reload = useCallback(() => setKey((value) => value + 1), []);
  return { data, loading, error, reload, setData };
}

export function PageError({ message, onRetry }: { message: string; onRetry: () => void }): ReactNode {
  return (
    <div className="alert alert-error" role="alert">
      <WarningIcon size="lg" className="alert-icon" />
      <div className="stack-sm">
        <span>{message}</span>
        <button type="button" className="btn btn-sm btn-outline" onClick={onRetry}>
          重新加载
        </button>
      </div>
    </div>
  );
}

export function LoadingBlock(): ReactNode {
  return (
    <div className="stack" aria-label="正在加载">
      <div className="skeleton skeleton-md" />
      <div className="skeleton skeleton-xl" />
    </div>
  );
}

export type { BookSummary, ContextPackageView, MemoryChapterView, MemoryListResponse, ReadingView };
