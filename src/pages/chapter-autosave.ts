import { useCallback, useEffect, useRef, useState } from "react";
import type { ChapterContent } from "../../shared/types";
import { useAuth } from "../features/auth/AuthContext";
import { departChapterEdit } from "../features/lines/lines-api";
import { ApiError, api, apiSessionRevision, jsonBody, newRequestId } from "../lib/api";

type SavedChapter = ChapterContent & { lineId?: string };
import {
  createOfflineEditSessionId,
  discardOfflineChapter,
  flushOfflineChapter,
  listOfflineChapters,
  OFFLINE_READ_MESSAGE,
  stashOfflineChapter,
  type OfflineChapterSnapshot,
  type OfflineIssueSnapshot,
  type OfflineFlushResult,
} from "../lib/offline-store";

type SaveState = "saved" | "pending" | "saving" | "error" | "offline";
type FailedSave = Extract<OfflineFlushResult, { message: string }>;
const liveEditLock = (id: string) => `qingye-live-edit-${id}`;

async function sendChapter(snapshot: OfflineChapterSnapshot): Promise<SavedChapter> {
  const response = await api<{ chapter: SavedChapter }>(
    `/api/books/${snapshot.bookId}/chapters/${snapshot.chapterId}`, {
      method: "PUT",
      body: jsonBody({
        text: snapshot.text,
        baseVersion: snapshot.baseVersion,
        targetLineId: snapshot.lineId,
        clientMutationId: snapshot.clientMutationId,
        editSessionId: snapshot.editSessionId,
        clear: true,
      }),
      keepalive: new TextEncoder().encode(snapshot.text).length < 48_000,
    },
  );
  if (response?.chapter?.chapterId !== snapshot.chapterId || typeof response.chapter.version !== "string") {
    throw new Error("服务器没有确认这份正文已保存，本机仍保留暂存");
  }
  return response.chapter;
}

export type PrepareArchive = ReturnType<typeof useChapterAutosave>["prepareArchive"];

export function useChapterAutosave(
  bookId: string,
  lineId: string,
  onLineRedirect?: (nextLineId: string) => void,
) {
  const ownerId = useAuth().user?.id;
  const [session] = useState(apiSessionRevision);
  const send = useCallback(async (snapshot: OfflineChapterSnapshot) => {

    if (session !== apiSessionRevision()) throw new ApiError("账号已切换，本机仍保留暂存", "session_changed");
    return sendChapter(snapshot);
  }, [session]);
  const [editSessionId, resetSessionId] = useState(createOfflineEditSessionId);
  const chapterIdRef = useRef("");
  const versionRef = useRef("");
  const textRef = useRef("");
  const dirtyRef = useRef(false);
  const composingRef = useRef(false);
  const activeScope = useRef(bookId + "/" + lineId);
  activeScope.current = bookId + "/" + lineId;
  const revision = useRef(0);
  const stashed = useRef<Promise<boolean>>(Promise.resolve(true));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const saveChain = useRef(Promise.resolve(true));
  const lastEditRef = useRef<{
    chapterId: string;
    lineId: string;
    editSessionId: string;
    clientMutationId: string;
    version: string;
  } | null>(null);
  const redirectRef = useRef(onLineRedirect);
  redirectRef.current = onLineRedirect;
  const [state, setStateRaw] = useState<SaveState>("saved");
  const stateRef = useRef<SaveState>("saved");
  const setState = useCallback((next: SaveState) => {
    if (stateRef.current === next) return;
    stateRef.current = next;
    setStateRaw(next);
  }, []);
  const [failure, setFailure] = useState<FailedSave | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let release: () => void = () => undefined;
    if (navigator.locks) {
      const held = new Promise<void>((resolve) => { release = resolve; });
      void navigator.locks.request(liveEditLock(editSessionId), () => held).catch(() => undefined);
    }
    return release;
  }, [editSessionId]);

  const adoptServer = useCallback((chapter: ChapterContent) => {
    clearTimeout(timer.current);
    chapterIdRef.current = chapter.chapterId;
    versionRef.current = chapter.version;
    textRef.current = chapter.text;
    dirtyRef.current = false;
    lastEditRef.current = null;
    ++revision.current;
    setState("saved");
    setError(null);
  }, [setState]);

  const recover = useCallback(async (): Promise<{ deferred: boolean }> => {
    let deferred = false;
    try {
      const snapshots = await listOfflineChapters(bookId, ownerId);
      for (const snapshot of snapshots) {
        if (snapshot.editSessionId === editSessionId) continue;
        const flush = () => flushOfflineChapter(snapshot, send);
        const result = navigator.locks
          ? await navigator.locks.request(liveEditLock(snapshot.editSessionId), { ifAvailable: true }, (lock) => lock ? flush() : null)
          : await flush();
        if (result === null) {
          deferred = true;
        } else if ("message" in result) {
          setFailure((current) => current ?? result);
          if (result.status === "network") break;
        } else {
          setFailure((current) => current?.snapshot.clientMutationId === snapshot.clientMutationId ? null : current);
        }
      }
    } catch {
      setError(OFFLINE_READ_MESSAGE);
    }
    return { deferred };
  }, [bookId, editSessionId, ownerId, send]);

  const saveNow = useCallback((): Promise<boolean> => {
    clearTimeout(timer.current);
    const atChapter = chapterIdRef.current;
    const run = saveChain.current.then(async () => {
      if (!dirtyRef.current || chapterIdRef.current !== atChapter || !atChapter) return true;
      const startRevision = revision.current;
      if (!await stashed.current) return false;
      setState("saving");
      try {
        const result = await flushOfflineChapter({ ownerId, bookId, lineId, chapterId: atChapter, editSessionId }, send);
        if (chapterIdRef.current !== atChapter) return result.status === "saved" || result.status === "empty";
        if ("message" in result) {
          setFailure(result);
          setError(result.message);
          setState(result.status === "network" ? "offline" : "error");
          return false;
        }
        if (result.status === "saved") {
          const saved = result.chapter as SavedChapter;
          versionRef.current = saved.version;
          lastEditRef.current = {
            chapterId: saved.chapterId,
            lineId: saved.lineId ?? lineId,
            editSessionId,
            clientMutationId: result.snapshot.clientMutationId,
            version: saved.version,
          };
          if (saved.lineId && saved.lineId !== lineId) {
            redirectRef.current?.(saved.lineId);
          }
        }
        if ((result.status === "saved" && result.chapter.text === textRef.current) || startRevision === revision.current) {
          dirtyRef.current = false;
        }
        setState(dirtyRef.current ? "pending" : "saved");
        setError(null);
        setFailure((previous) => previous?.snapshot.editSessionId === editSessionId ? null : previous);
        return true;
      } catch {
        setState("error");
        setError(OFFLINE_READ_MESSAGE);
        return false;
      }
    });
    saveChain.current = run;
    return run;
  }, [bookId, lineId, editSessionId, ownerId, send, setState]);

  const change = useCallback((text: string) => {
    const chapterId = chapterIdRef.current;
    if (!chapterId) return;
    textRef.current = text;
    dirtyRef.current = true;
    const editRevision = ++revision.current;
    setState("pending");
    stashed.current = stashOfflineChapter({
      ownerId, bookId, lineId, chapterId, editSessionId, baseVersion: versionRef.current, text,
    }).then((snapshot) => {
      lastEditRef.current = {
        chapterId,
        lineId,
        editSessionId,
        clientMutationId: snapshot.clientMutationId,
        version: versionRef.current,
      };
      return true;
    }, () => {
      if (revision.current === editRevision) {
        setState("error");
        setError(OFFLINE_READ_MESSAGE);
      }
      return false;
    });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { void saveNow(); }, 800);
  }, [bookId, lineId, editSessionId, ownerId, saveNow, setState]);

  const flush = useCallback(async () => {
    if (composingRef.current) {
      // compositionend may have scheduled the final syllable for the next frame.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        requestAnimationFrame(() => { clearTimeout(timer); resolve(); });
      });
    }
    if (composingRef.current || !await saveNow()) return false;
    if (dirtyRef.current && !await saveNow()) return false;
    return !dirtyRef.current && !composingRef.current;
  }, [saveNow]);

  const prepareArchive = useCallback(async () => {
    const chapterId = chapterIdRef.current;
    const sameTarget = () => activeScope.current === bookId + "/" + lineId && chapterIdRef.current === chapterId &&
      session === apiSessionRevision();
    if (!await flush() || !sameTarget() || failure) {
      throw new Error("正文尚未保存或存在冲突，请先处理后再试");
    }
    const savedRevision = revision.current;
    const edit = lastEditRef.current;
    if (edit && (edit.lineId !== lineId || edit.chapterId !== chapterId || edit.version !== versionRef.current)) {
      throw new Error("正在切换剧情线，请核对正文后再试");
    }
    const params = {
      targetLineId: lineId, chapterId: chapterId || undefined, version: versionRef.current,
      editSessionId: edit?.editSessionId, clientMutationId: edit?.clientMutationId,
    };
    return {
      params,
      isCurrent: () => sameTarget() && revision.current === savedRevision && !dirtyRef.current && !composingRef.current,
    };
  }, [bookId, lineId, session, flush, failure]);

  const depart = useCallback((useBeacon = false) => {
    const edit = lastEditRef.current;
    if (!edit || edit.chapterId !== chapterIdRef.current || session !== apiSessionRevision()) return;
    lastEditRef.current = null;
    departChapterEdit(bookId, {
      chapterId: edit.chapterId,
      targetLineId: edit.lineId,
      editSessionId: edit.editSessionId,
      clientMutationId: edit.clientMutationId,
      version: edit.version,
    }, useBeacon);
  }, [bookId, session]);

  useEffect(() => {
    const save = () => {
      if (dirtyRef.current) void saveNow();
      depart(true);
    };
    const reconnect = () => { void saveNow().then(recover); };
    const onVisibility = () => { if (document.visibilityState === "hidden") save(); };
    window.addEventListener("pagehide", save);
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer.current);
      save();
      window.removeEventListener("pagehide", save);
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [depart, recover, saveNow]);

  useEffect(() => {
    if (state !== "offline") return;
    const id = window.setInterval(() => {
      void saveNow().then(recover);
    }, 1_000);
    return () => window.clearInterval(id);
  }, [state, recover, saveNow]);

  async function resolve(
    snapshot: OfflineIssueSnapshot,
    current: ChapterContent,
    useLocal: boolean,
    mergedText?: string,
  ) {
    const initialRevision = revision.current;
    const latest = await listOfflineChapters(bookId, ownerId);
    const exact = latest.find((row) => row.editSessionId === snapshot.editSessionId && row.lineId === snapshot.lineId && row.chapterId === snapshot.chapterId);
    if (exact?.clientMutationId !== snapshot.clientMutationId) {
      throw new Error("本机暂存又有改动，请关闭对比后重新打开");
    }
    const targetLine = snapshot.conflictLineId ?? snapshot.lineId;
    const result: SavedChapter = typeof mergedText === "string" || useLocal
      ? await send({ ...snapshot, lineId: targetLine, text: mergedText ?? snapshot.text,
        baseVersion: current.version, clientMutationId: newRequestId() })
      : await currentChapterForComparison(snapshot);
    if (typeof mergedText !== "string" && !useLocal && result.version !== current.version) {
      throw new Error("服务器上的正文又变了，请重新比较，两份正文都还在");
    }
    if (revision.current !== initialRevision || !await discardOfflineChapter(snapshot) || revision.current !== initialRevision) {
      throw new Error("比较期间本机正文又有改动，请重新比较，最新暂存已保留");
    }
    if (snapshot.editSessionId === editSessionId) resetSessionId(createOfflineEditSessionId());
    setFailure(null);
    return { ...result, lineId: result.lineId ?? targetLine };
  }

  return {
    chapterIdRef, versionRef, textRef, dirtyRef, adoptServer, recover, saveNow, change, flush, prepareArchive, composingRef, depart,
    state, failure, warning: failure?.message ?? error, resolve,
  };
}

export async function currentChapterForComparison(snapshot: OfflineIssueSnapshot): Promise<ChapterContent> {
  try {
    const line = encodeURIComponent(snapshot.conflictLineId ?? snapshot.lineId);
    const result = await api<{ chapter: ChapterContent }>(
      `/api/books/${snapshot.bookId}/chapters/${snapshot.chapterId}?line=${line}&includeArchives=0`, { cache: "no-store" },
    );
    return result.chapter;
  } catch (caught) {
    if (caught instanceof ApiError) throw caught;
    throw new Error("服务器上的正文读不了，暂存正文仍保留在本机");
  }
}
