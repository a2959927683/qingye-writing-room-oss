import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ReadingProgress, ReadingSettings, ReadingView, TextAnchor } from "../../shared/types";
import { useReportPresence } from "../features/presence/PresenceProvider";
import { resolvePresenceParagraphOffset } from "../features/presence/anchors";
import { firstVisibleReadingParagraph, makeReadingAnchor, readingParagraphs } from "../features/reading/anchors";
import { api, jsonBody } from "../lib/api";

export interface ReadingSessionView extends ReadingView {
  progress: ReadingProgress | null;
  progressOffset: number | null;
  progressMissing: boolean;
  settings: ReadingSettings;
}

type SettingsPatch = Partial<ReadingSettings>;

export function useReadingSettings(initial: ReadingSettings | undefined) {
  const [changed, setChanged] = useState<ReadingSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const queue = useRef(Promise.resolve());
  const pending = useRef(0);
  const settings = changed ?? initial ?? null;

  function update(patch: SettingsPatch) {
    if (!settings) return;
    setChanged((current) => ({ ...(current ?? settings), ...patch }));
    setError(null);
    const updateId = ++pending.current;
    queue.current = queue.current.then(async () => {
      try {
        const response = await api<{ settings: ReadingSettings }>("/api/reading/settings", {
          method: "PUT", body: jsonBody(patch), keepalive: true,
        });
        if (updateId === pending.current) setChanged(response.settings);
      } catch (caught) {
        if (updateId === pending.current) setError(caught instanceof Error ? caught.message : "阅读设置没有保存，请再试一次");
      }
    });
  }

  return { settings, update, error };
}

export function useReadingProgress(
  bookId: string,
  view: ReadingSessionView | null,
  scrollRef: RefObject<HTMLDivElement | null>,
  restoreOffset: number | null,
) {
  const chapter = view?.chapter ?? null;
  const isReadOnlyPreview = Boolean(view?.readOnly);
  const lineId = view?.lineId ?? view?.book.activeLineId ?? "main";
  const sameDeviceLine = Boolean(
    chapter &&
      !isReadOnlyPreview &&
      view?.lineId &&
      view?.deviceLineId &&
      view.lineId === view.deviceLineId,
  );
  const paragraphs = useMemo(() => readingParagraphs(chapter?.text ?? ""), [chapter?.text]);
  const { reportAnchor, restored } = useReportPresence(
    sameDeviceLine && chapter
      ? { bookId, lineId, view: "read", chapterId: chapter.id, selectedCardId: null }
      : null,
  );
  const effectiveRestoreOffset = useMemo(() => {
    if (isReadOnlyPreview) return null;
    if (restoreOffset !== null) return restoreOffset;
    if (sameDeviceLine && chapter && restored?.position.chapterId === chapter.id && restored.position.anchor) {
      return resolvePresenceParagraphOffset(chapter.text, restored.position.anchor);
    }
    return null;
  }, [chapter, isReadOnlyPreview, restoreOffset, restored, sameDeviceLine]);
  const [error, setError] = useState<string | null>(null);
  const queue = useRef(Promise.resolve());
  const loadedAnchor = view?.progress?.anchor;
  const queued = useRef<TextAnchor | null>(null);
  const send = useCallback((anchor: TextAnchor, paragraphIndex?: number) => {
    if (isReadOnlyPreview) return;
    if (sameDeviceLine) {
      reportAnchor(paragraphIndex !== undefined ? { ...anchor, paragraphIndex } : anchor);
    }
    if (JSON.stringify(queued.current) === JSON.stringify(anchor)) return;
    queued.current = anchor;
    queue.current = queue.current.then(async () => {
      try {
        await api(`/api/books/${bookId}/reading/progress?line=${encodeURIComponent(lineId)}`, {
          method: "PUT", body: jsonBody(paragraphIndex !== undefined ? { ...anchor, paragraphIndex } : anchor), keepalive: true,
        });
        setError(null);
      } catch (caught) {
        if (queued.current === anchor) queued.current = null;
        setError(caught instanceof Error ? caught.message : "阅读位置没有保存，请继续阅读后再试");
      }
    });
  }, [bookId, isReadOnlyPreview, lineId, reportAnchor, sameDeviceLine]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !chapter) return;
    queued.current = loadedAnchor ?? null;
    const paragraph = effectiveRestoreOffset === null
      ? null
      : scroller.querySelector<HTMLElement>(`[data-reading-offset="${effectiveRestoreOffset}"]`);
    if (paragraph) {
      scroller.scrollTop += paragraph.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    } else {
      scroller.scrollTop = 0;
    }
  }, [chapter, effectiveRestoreOffset, loadedAnchor, scrollRef]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || !chapter || !paragraphs.length) return;
    let pending: { anchor: TextAnchor; paragraphIndex: number } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    let lastTop = scroller.scrollTop;
    const savePending = () => {
      clearTimeout(timer);
      if (pending) {
        send(pending.anchor, pending.paragraphIndex);
        pending = null;
      }
    };
    const nodes = scroller.querySelectorAll<HTMLElement>("[data-reading-offset]");
    const onScroll = () => {
      if (lastTop === scroller.scrollTop) return;
      lastTop = scroller.scrollTop;
      const edge = scroller.getBoundingClientRect().top;
      const paragraphIndex = firstVisibleReadingParagraph(nodes, edge);
      const paragraph = paragraphs[paragraphIndex];
      if (!paragraph) return;
      pending = { anchor: makeReadingAnchor(chapter.id, chapter.text, paragraph), paragraphIndex };
      clearTimeout(timer);
      timer = setTimeout(savePending, 450);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") savePending();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", savePending);
    if (effectiveRestoreOffset === null && !view?.progressMissing) {
      send(makeReadingAnchor(chapter.id, chapter.text, paragraphs[0]!), 0);
    }
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", savePending);
      savePending();
    };
  }, [chapter, effectiveRestoreOffset, paragraphs, scrollRef, send, view?.progressMissing]);

  return { paragraphs, error };
}
