import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { ArchiveEntry, ChapterContent, ChapterDraftView, Proposal } from "../../shared/types";
import { api, errorMessage } from "../lib/api";
import type { Freshness } from "../lib/freshness";

export type RoomDraftView = ChapterDraftView & { versions?: Proposal[] };
export interface ChapterResponse {
  chapter: ChapterContent;
  draft: RoomDraftView;
  archives: ArchiveEntry[];
}

export function fetchChapter(bookId: string, id: string, signal?: AbortSignal) {
  return api<ChapterResponse>(`/api/books/${bookId}/chapters/${id}?includeArchives=0`, { signal });
}

interface NavigationOptions {
  bookId: string;
  lineId: string;
  routeChapterId?: string | null;
  freshness: Freshness;
  flush: () => Promise<boolean>;
  dirtyRef: RefObject<boolean>;
  onError: (message: string) => void;
}

export function useChapterNavigation({ bookId, lineId, routeChapterId, freshness, flush, dirtyRef, onError }: NavigationOptions) {
  const active = useRef<AbortController | null>(null);
  const [pendingChapterId, setPendingChapterId] = useState<string | null>(null);

  const cancel = useCallback(() => {
    if (!active.current) return;
    active.current.abort();
    active.current = null;
    setPendingChapterId(null);
  }, []);
  useLayoutEffect(() => cancel, [bookId, lineId, routeChapterId, cancel]);

  async function open(id: string, enter: (data: ChapterResponse) => void): Promise<boolean> {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setPendingChapterId(id);
    const round = freshness.current();
    const current = () => !request.signal.aborted && !freshness.isStale(round);
    async function saveEdits() {
      if (!await flush() || dirtyRef.current) throw new Error("这一章还没保存成功，先别切走");
    }
    try {
      if (dirtyRef.current) await saveEdits();
      if (!current()) return false;
      const data = await fetchChapter(bookId, id, request.signal);
      if (!current()) return false;

      if (dirtyRef.current) {
        await saveEdits();
        if (!current()) return false;
      }
      freshness.begin();
      enter(data);
      return true;
    } catch (error) {
      if (current()) onError(errorMessage(error, "这一章读不了"));
      return false;
    } finally {
      if (active.current === request) {
        active.current = null;
        setPendingChapterId(null);
      }
    }
  }
  return { open, cancel, pendingChapterId };
}
