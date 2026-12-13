import { useEffect, useRef, useState, type ReactNode } from "react";
import { getCachedLines, rememberLines } from "../../lib/book-cache";
import { useBookEvents } from "../../lib/events";
import { StoryLinesPanel } from "./StoryLinesPanel";
import {
  deleteBookLine,
  listBookLines,
  renameBookLine,
  setBookOfficialLine,
  switchBookLine,
  type LineListEntry,
} from "./lines-api";

export interface BookLineIndicatorProps {
  bookId: string;
  activeLineId?: string;
  onLineChanged?: (nextLineId: string) => void;
  onOpenCompare?: () => void;
}

export function BookLineIndicator({
  bookId,
  activeLineId,
  onLineChanged,
  onOpenCompare,
}: BookLineIndicatorProps): ReactNode {
  const [lineId, setLineId] = useState(activeLineId ?? "main");
  const [lines, setLines] = useState<LineListEntry[]>(() => getCachedLines(bookId));
  const [refreshKey, setRefreshKey] = useState(0);
  const mountedRef = useRef(true);
  const onLineChangedRef = useRef(onLineChanged);
  onLineChangedRef.current = onLineChanged;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (activeLineId) setLineId(activeLineId);
  }, [activeLineId]);

  useEffect(() => {
    setLines(getCachedLines(bookId));
  }, [bookId]);

  useEffect(() => {
    let cancelled = false;
    void listBookLines(bookId)
      .then((next) => {
        if (!cancelled && mountedRef.current) {
          rememberLines(bookId, next);
          setLines(next);
        }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [bookId, lineId, refreshKey]);

  useBookEvents({
    bookId,
    lineId,
    onEvent: (event) => {
      if (event.kind === "line") {
        setRefreshKey((key) => key + 1);
        if (event.data.action === "deleted" && event.data.lineId === lineId) {
          onLineChangedRef.current?.(lineId);
        }
      }
      if (event.kind === "presence" && event.data.action === "line_changed") {
        const nextLineId = typeof event.data.lineId === "string" ? event.data.lineId : "";
        if (nextLineId && nextLineId !== lineId) {
          setLineId(nextLineId);
          setRefreshKey((key) => key + 1);
          onLineChangedRef.current?.(nextLineId);
        }
      }
    },
    onResync: () => {
      setRefreshKey((key) => key + 1);
    },
  });

  const activeLineName = lines.find((item) => item.id === lineId)?.name;

  return (
    <StoryLinesPanel
      activeLineId={lineId}
      activeLineName={activeLineName}
      refreshKey={refreshKey}
      list={() => listBookLines(bookId)}
      switchTo={async (targetLineId) => {
        const line = await switchBookLine(bookId, targetLineId);
        if (!mountedRef.current) return line;
        setLineId(line.id);
        setRefreshKey((key) => key + 1);
        onLineChangedRef.current?.(line.id);
        return line;
      }}
      rename={async (targetLineId, name) => {
        const line = await renameBookLine(bookId, targetLineId, name);
        if (!mountedRef.current) return line;
        setLines((prev) => {
          const next = prev.map((item) => item.id === line.id ? { ...item, name: line.name } : item);
          rememberLines(bookId, next);
          return next;
        });
        setRefreshKey((key) => key + 1);
        return line;
      }}
      setOfficial={async (targetLineId) => {
        const res = await setBookOfficialLine(bookId, targetLineId);
        if (!mountedRef.current) return res;
        setRefreshKey((key) => key + 1);
        return res;
      }}
      onOpenCompare={onOpenCompare}
      deleteLine={async (targetLineId, confirmed) => {
        const fallback = await deleteBookLine(bookId, targetLineId, confirmed);
        if (!mountedRef.current) return fallback;
        setRefreshKey((key) => key + 1);
        if (targetLineId === lineId) {
          setLineId(fallback);
          onLineChangedRef.current?.(fallback);
        }
        return fallback;
      }}
    />
  );
}
