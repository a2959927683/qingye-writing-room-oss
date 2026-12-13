import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkflowStepId, WorkflowSummaryView } from "../../../shared/types";
import { api, errorMessage } from "../../lib/api";
import { useBookEvents, type BookEvent } from "../../lib/events";

export interface WorkflowStepMeta {
  id: WorkflowStepId;
  index: number;
  label: string;
}

export const WORKFLOW_STEPS: readonly WorkflowStepMeta[] = [
  { id: "new-book", index: 1, label: "建书" },
  { id: "lore", index: 2, label: "资料库" },
  { id: "framework", index: 3, label: "框架大纲" },
  { id: "write", index: 4, label: "写作" },
  { id: "memory", index: 5, label: "记忆核对" },
  { id: "read", index: 6, label: "阅读成书" },
] as const;

const REFRESH_EVENT_KINDS = new Set<BookEvent["kind"]>([
  "lore",
  "framework",
  "manuscript",
  "proposal",
  "memory",
  "prewrite",
  "batch_write",
  "settings",
  "line",
]);

function withLineQuery(path: string, lineId?: string): string {
  if (!lineId) return path;
  return `${path}?line=${encodeURIComponent(lineId)}`;
}

export async function fetchBookWorkflow(
  bookId: string,
  lineId?: string,
  options?: { bypassCache?: boolean },
): Promise<WorkflowSummaryView> {
  return api<WorkflowSummaryView>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/workflow`, lineId),
    options?.bypassCache ? { cache: "no-store" } : undefined,
  );
}

export interface UseBookWorkflowResult {
  workflow: WorkflowSummaryView | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

export function useBookWorkflow(
  bookId: string | null | undefined,
  lineId?: string,
): UseBookWorkflowResult {
  const [workflow, setWorkflow] = useState<WorkflowSummaryView | null>(null);
  const [loading, setLoading] = useState(Boolean(bookId));
  const [error, setError] = useState<string | null>(null);
  const requestVersion = useRef(0);
  const debounceTimer = useRef<number | undefined>(undefined);

  const refresh = useCallback(async (bypassCache = false) => {
    if (!bookId) {
      setWorkflow(null);
      setLoading(false);
      setError(null);
      return;
    }
    const version = ++requestVersion.current;
    try {
      const next = await fetchBookWorkflow(bookId, lineId, { bypassCache });
      if (version !== requestVersion.current) return;
      setWorkflow(next);
      setError(null);
    } catch (caught) {
      if (version !== requestVersion.current) return;
      setError(errorMessage(caught, "流程状态读取失败"));
    } finally {
      if (version === requestVersion.current) {
        setLoading(false);
      }
    }
  }, [bookId, lineId]);

  const scheduleRefresh = useCallback(() => {
    if (!bookId) return;
    if (debounceTimer.current !== undefined) {
      window.clearTimeout(debounceTimer.current);
    }
    debounceTimer.current = window.setTimeout(() => {
      debounceTimer.current = undefined;
      void refresh(true);
    }, 150);
  }, [bookId, refresh]);

  useEffect(() => {
    if (!bookId) {
      requestVersion.current += 1;
      setWorkflow(null);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    void refresh(false);
    return () => {
      if (debounceTimer.current !== undefined) {
        window.clearTimeout(debounceTimer.current);
        debounceTimer.current = undefined;
      }
    };
  }, [bookId, refresh]);

  const handleEvent = useCallback(
    (event: BookEvent) => {
      if (event.kind === "task") {

        if (event.data.status === "running" && typeof event.data.delta === "string") {
          return;
        }
        scheduleRefresh();
        return;
      }
      if (REFRESH_EVENT_KINDS.has(event.kind)) {
        scheduleRefresh();
      }
    },
    [scheduleRefresh],
  );

  useBookEvents({
    bookId: bookId ?? "",
    lineId,
    enabled: Boolean(bookId),
    onEvent: handleEvent,
    onResync: scheduleRefresh,
  });

  return { workflow, loading, error, refresh: () => refresh(true) };
}
