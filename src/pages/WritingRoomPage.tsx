import { useDesktopLayout } from "../features/mobile/useDesktopLayout";
import { DraftPaper, DraftWordCount, useDraftText, type DraftSource } from "../features/writing/DraftPaper";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { StoryLine } from "../../shared/story-lines";
import type { ArchiveEntry, AutoAcceptReceipt, BookSummary, ChapterContent, Framework, MemoryChapterView, StartWritingResponse, WriteTask, WritingRoomData } from "../../shared/types";
import { createLiveValue } from "../lib/live-value";
import { fetchChapter, useChapterNavigation, type ChapterResponse, type RoomDraftView } from "./chapter-navigation";
import { EditorWordCountLabel } from "../features/writing/EditorLiveMeta";
import { countWords, joinContinuation } from "../../shared/text";
import { ChapterEditor, type EditorSelectionInfo } from "../components/ChapterEditor";
import { ChapterMemoryStrip } from "../components/MemoryPanels";
import { Modal } from "../components/Modal";
import { TopBar } from "../components/TopBar";
import {
  ChapterIcon,
  CheckIcon,
  CloseIcon,
  ContextIcon,
  GearIcon,
  LoreIcon,
  PenIcon,
  RefreshIcon,
  SparkleIcon,
  StopIcon,
  WarningIcon,
} from "../components/icons";
import { EditorLoreReferences } from "../features/lore-ref/EditorLoreReferences";
import type { LoreReferenceCard } from "../features/lore-ref/catalog";
import { PresenceChatPanel } from "../features/presence/PresenceChatPanel";
import { ChapterReviewPanel } from "../features/review/ChapterReviewPanel";
import { ChapterToolSplit } from "../features/writing/ChapterToolSplit";
import { DesktopBookSidebar } from "../features/mobile/DesktopBookSidebar";
import { ResponsiveWritingRoom } from "../features/mobile/ResponsiveWritingRoom";
import { useWritingRoomLayout } from "../features/writing/useWritingRoomLayout";
import { useWritingRoomContinuity } from "../features/writing/useWritingRoomContinuity";
import { useWritingRoomVersions } from "../features/writing/useWritingRoomVersions";
import { WritingTools } from "../features/writing/WritingTools";
import { useWritingPreferences } from "../features/writing/useWritingPreferences";
import { ImprovReviewPanel } from "../features/writing/ImprovReviewPanel";
import { PrewriteBanner } from "../features/writing/PrewriteBanner";
const BatchWriteModal = lazy(() => import("../features/writing/BatchWriteModal").then((m) => ({ default: m.BatchWriteModal })));
const OriginalityDialog = lazy(() => import("../features/deconstruct/OriginalityCheckModal").then((m) => ({ default: m.OriginalityCheckModal })));
import { ChapterFinder } from "../features/scale/ChapterFinder";
import { ChapterRailVirtualList } from "../features/scale/ChapterRailVirtualList";
const BetaReaderDrawer = lazy(() => import("../features/beta-reader/BetaReaderDrawer").then((m) => ({ default: m.BetaReaderDrawer })));
const AiTraceDrawer = lazy(() => import("../features/ai-trace/AiTraceDrawer").then((m) => ({ default: m.AiTraceDrawer })));
import { BatchProgressPill } from "../features/writing/BatchProgressPill";
import { usePrewriteAndBatch } from "../features/writing/usePrewriteAndBatch";
import { AutoAcceptBanner } from "../features/proposals/AutoAcceptBanner";
import { DraftVersions } from "../features/proposals/DraftVersions";
import type { ChecklistView } from "../features/proposals/ProposalChecklistPanel";
import { useAiSettings } from "../context/AiSettings";
import { ChapterSaveNotice } from "./ChapterSaveNotice";
import { useChapterAutosave } from "./chapter-autosave";
import { WritingChecklists } from "./WritingChecklists";
import { WritingRoomReferences } from "./WritingRoomReferences";
import { useToast } from "../context/Toast";
import { api, ApiError } from "../lib/api";
import { dialogStack, isImeComposing } from "../lib/dialog";
import { DraftGuard } from "../lib/draft-guard";

const ArchivePanel = lazy(async () => ({ default: (await import("../features/archives/ArchivePanel")).ArchivePanel }));
const SelectionAiPopover = lazy(async () => ({ default: (await import("../features/writing/SelectionAiPopover")).SelectionAiPopover }));
import { useBookEvents } from "../lib/events";
import { useFreshness } from "../lib/freshness";
import { formatCount } from "../lib/format";
import { Link, navigate } from "../lib/router";

type Drawer = "chapters" | "knowledge" | "lore" | "chat" | "archives" | null;
type PaperView = "draft" | "body";

type RoomData = Omit<WritingRoomData, "draft"> & { draft: RoomDraftView; lineId?: string; };
type WriteOptions = { confirm?: boolean; finishPrevious?: string; continueFrom?: string; fresh?: boolean; replaceTaskId?: string; bypassBranch?: boolean; };

const WRITE_STATE_LABEL: Record<WriteTask["status"], string> = {
  queued: "排队中",
  running: "正在写",
  complete: "写好了",
  stopped: "已停止",
  failed: "出错了",
  interrupted: "已中断",
  truncated: "已截断",
};

const NO_DRAFT: RoomDraftView = { proposal: null, task: null };


function OriginalityCheckModal({ source, ...props }: Omit<React.ComponentProps<typeof OriginalityDialog>, "draftText"> & { source: DraftSource }) {
  return <OriginalityDialog {...props} draftText={useDraftText(source)} />;
}

export function WritingRoomPage({
  bookId,
  initialChapterId = null,
}: {
  bookId: string;
  initialChapterId?: string | null;
}): ReactNode {
  const [book, setBook] = useState<BookSummary | null>(null);
  const [framework, setFramework] = useState<Framework | null>(null);
  const [chapter, setChapter] = useState<ChapterContent | null>(null);
  const [draftView, setDraftView] = useState<RoomDraftView>(NO_DRAFT);
  const [archives, setArchives] = useState<ArchiveEntry[]>([]);
  const [lineId, setLineId] = useState("main");
  const archiveScope = bookId + ":" + lineId;
  const archiveRequest = useRef(0);
  const [archiveLoad, setArchiveLoad] = useState<{ scope: string; error: string | null } | null>(null);
  const archivesReady = archiveLoad?.scope === archiveScope && !archiveLoad.error;
  const [loreCards, setLoreCards] = useState<LoreReferenceCard[]>([]);
  const [otherTaskStates, setOtherTaskStates] = useState<Record<string, WriteTask["status"]>>({});
  const [selectedDraftId, setSelectedDraftId] = useState<string | null>(null);
  const [checklistId, setChecklistId] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get("checklist");
    } catch {
      return null;
    }
  });
  const [checklistLineId, setChecklistLineId] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get("line");
    } catch {
      return null;
    }
  });
  const [activeRightPanel, setActiveRightPanel] = useState<"chat" | "checklist" | "review">("chat");
  const [reviewOpenSignal, setReviewOpenSignal] = useState(0);
  const [loreError, setLoreError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [editorKey, setEditorKey] = useState(0);
  const [finishing, setFinishing] = useState(false);
  const liveMetaStore = useMemo(() => createLiveValue(0, window), []);
  const [hasText, setHasText] = useState(false);
  const [drawer, setDrawer] = useState<Drawer>(null);
  const referencesOpen = drawer === "lore" || drawer === "knowledge";
  const [selectedLoreIds, setSelectedLoreIds] = useState<readonly string[]>([]);
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [writeNotice, setWriteNotice] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<{ code: string; message: string } | null>(null);
  const [askConfirm, setAskConfirm] = useState<{ message: string; options: WriteOptions } | null>(null);
  const stream = useMemo(() => createLiveValue("", window), []);
  const [paperView, setPaperView] = useState<PaperView>("body");
  const [adoptConflict, setAdoptConflict] = useState<string | null>(null);
  const [handEditArchive, setHandEditArchive] = useState<string | null>(null);
  const [memoryView, setMemoryView] = useState<MemoryChapterView | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [redoBusy, setRedoBusy] = useState(false);
  const [confirmPendingBusy, setConfirmPendingBusy] = useState(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [selection, setSelection] = useState<EditorSelectionInfo | null>(null);
  const desktopLayout = useDesktopLayout();
  const [reviewDockHost, setReviewDockHost] = useState<HTMLDivElement | null>(null);
  const { showToast } = useToast();

  const { settings } = useAiSettings();
  const configured = settings?.configured ?? false;
  const redirectLineRef = useRef<(nextLineId: string, opened?: StoryLine) => void>(() => undefined);
  const autosave = useChapterAutosave(bookId, lineId, (nextLineId) => {
    redirectLineRef.current(nextLineId);
  });
  const { chapterIdRef, versionRef, textRef, dirtyRef, adoptServer, recover, change, saveNow, flush, depart } = autosave;
  const loadedReload = useRef<number | null>(null);
  const externalTask = useRef<string | null>(null);
  const pendingManuscriptRef = useRef<string | null>(null);

  const taskIdRef = useRef<string>("");

  const continueBaseRef = useRef<string>("");
  const continueRawRef = useRef<string>("");
  const adoptConflictRef = useRef<string | null>(null);

  const finishedPushRef = useRef<Map<string, WriteTask["status"]>>(new Map());

  const bufferedPushRef = useRef<{ taskId: string; delta: string } | null>(null);

  const draftGuard = useMemo(() => new DraftGuard(), []);
  const freshness = useFreshness();
  const chapterNavigation = useChapterNavigation({
    bookId, lineId, routeChapterId: initialChapterId, freshness, flush, dirtyRef,
    onError: (message) => showToast(message, "error"),
  });
  const switching = chapterNavigation.pendingChapterId !== null;

  const setDraftTask = useCallback(
    (view: RoomDraftView) => {
      setDraftView(view);
      taskIdRef.current = view.task?.id ?? "";
      draftGuard.adopt(view.task);
    },
    [draftGuard],
  );

  const taskErrorOf = useCallback((view: RoomDraftView): { code: string; message: string } | null => {
    const task = view.task;
    return task && ["failed", "truncated", "interrupted"].includes(task.status) ? task.error : null;
  }, []);

  const refreshFramework = useCallback(async (): Promise<void> => {
    try {
      const data = await api<{ framework: Framework }>(`/api/books/${bookId}/framework`);
      setFramework(data.framework);
    } catch {

    }
  }, [bookId]);

  const refreshMemory = useCallback(
    async (chapterId: string): Promise<void> => {
      if (!chapterId) return;
      try {
        const data = await api<MemoryChapterView>(
          `/api/books/${bookId}/memory/chapters/${chapterId}`,
        );
        if (chapterIdRef.current !== chapterId) return;
        setMemoryView(data);
        setMemoryError(null);
      } catch (caught) {
        if (chapterIdRef.current !== chapterId) return;
        setMemoryError(caught instanceof Error ? caught.message : "这一章的记忆状态读不了");
      }
    },
    [bookId, chapterIdRef],
  );

  const enterChapter = useCallback(({ chapter: next, draft }: Pick<ChapterResponse, "chapter" | "draft">) => {
    adoptServer(next);
    setChapter(next);
    setDraftTask(draft);
    continueBaseRef.current = "";
    continueRawRef.current = "";
    setSelectedDraftId(null);
    setMemoryView(null);
    setMemoryError(null);
    liveMetaStore.set(countWords(next.text));
    setHasText(next.text.trim().length > 0);
    stream.set(draft.task?.text ?? "");
    setWriteError(taskErrorOf(draft));
    setPaperView(draft.proposal || draft.task ? "draft" : "body");
    setEditorKey((key) => key + 1);
    void refreshMemory(next.chapterId);
  }, [adoptServer, liveMetaStore, refreshMemory, setDraftTask, stream, taskErrorOf]);

  const updateCleanChapter = useCallback((data: ChapterContent) => {
    adoptServer(data);
    setChapter(data);
    liveMetaStore.set(countWords(data.text));
    setHasText(data.text.trim().length > 0);
    setEditorKey((key) => key + 1);
  }, [adoptServer, liveMetaStore]);

  useEffect(() => {
    if (initialChapterId && chapterIdRef.current === initialChapterId && loadedReload.current === reloadKey) return;
    let cancelled = false;
    let deferredTimer: ReturnType<typeof setTimeout> | undefined;
    pendingManuscriptRef.current = null;
    setLoading(true);
    setError(null);
    recover()
      .then((recovery) =>
        cancelled
          ? null
          : api<RoomData>(`/api/books/${bookId}/writing-room`, {
              method: "POST",
              body: JSON.stringify({ chapterId: initialChapterId, includeArchives: false }),
            }).then((data) => ({ data, recovery })),
      )
      .then((loaded) => {
        if (cancelled || !loaded) return;
        const { data, recovery } = loaded;
        loadedReload.current = reloadKey;
        setLineId(data.lineId ?? "main");
        setBook(data.book);
        setFramework(data.framework);
        enterChapter(data);

        const targetId = data.chapter.chapterId;
        const pendingChapter = pendingManuscriptRef.current;
        pendingManuscriptRef.current = null;

        if (pendingChapter === "*" || pendingChapter === targetId || recovery.deferred) {
          const pullLatest = () => {
            const fromVersion = versionRef.current;
            void api<ChapterResponse>(`/api/books/${bookId}/chapters/${targetId}?includeArchives=0`)
              .then(({ chapter: latest }) => {
                if (
                  !cancelled &&
                  chapterIdRef.current === targetId &&
                  !dirtyRef.current &&
                  versionRef.current === fromVersion &&
                  latest.version !== fromVersion
                ) {
                  updateCleanChapter(latest);
                }
              })
              .catch(() => undefined);
          };
          pullLatest();
          if (recovery.deferred) {
            deferredTimer = setTimeout(() => {

              if (!cancelled) void recover().then(() => { if (!cancelled) pullLatest(); });
            }, 250);
          }
        }
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          if (initialChapterId && caught instanceof ApiError && caught.status === 404) {
            navigate(`/books/${bookId}/write`, { replace: true, scroll: false });
            return;
          }
          setError(caught instanceof Error ? caught.message : "写作室打不开，请稍后再试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      clearTimeout(deferredTimer);
    };
  }, [bookId, chapterIdRef, dirtyRef, enterChapter, initialChapterId, recover, reloadKey, updateCleanChapter, versionRef]);

  const refreshArchives = useCallback(async () => {
    const request = ++archiveRequest.current;
    try {
      const { archives } = await api<{ archives: ArchiveEntry[] }>("/api/books/" + bookId + "/archives", { cache: "no-store" });
      if (request !== archiveRequest.current) return;
      setArchives(archives);
      setArchiveLoad({ scope: archiveScope, error: null });
    } catch (caught) {
      if (request !== archiveRequest.current) return;
      setArchives([]);
      setArchiveLoad({ scope: archiveScope, error: caught instanceof Error ? caught.message : "暂时无法读取存档，请稍后重试" });
    }
  }, [bookId, archiveScope]);
  const openedBookId = book?.id;
  useEffect(() => {
    if (openedBookId === bookId) void refreshArchives();
    return () => { archiveRequest.current++; };
  }, [bookId, openedBookId, refreshArchives]);
  useEffect(() => {
    if (drawer === "archives") void refreshArchives();
  }, [drawer, refreshArchives]);

  const refreshLore = useCallback(async () => {
    try {
      const data = await api<{ cards: LoreReferenceCard[] }>(`/api/books/${bookId}/lore`);
      setLoreCards(data.cards);
      setLoreError(null);
    } catch (caught) {
      setLoreError(caught instanceof Error ? caught.message : "资料读不了");
    }
  }, [bookId]);
  useEffect(() => { if (openedBookId) void refreshLore(); }, [openedBookId, refreshLore, reloadKey]);

  const handleEditorChange = useCallback((text: string) => {
    change(text);
    liveMetaStore.set(countWords(text), "frame");
    setHasText(text.trim().length > 0);
  }, [change, liveMetaStore]);

  async function refreshChapterFromServer(restored = false): Promise<void> {
    const atChapter = chapterIdRef.current;
    const fromVersion = versionRef.current;
    if (!atChapter || dirtyRef.current) return;
    try {
      const { chapter: latest } = await api<ChapterResponse>(`/api/books/${bookId}/chapters/${atChapter}?includeArchives=0`);
      if (chapterIdRef.current !== atChapter || dirtyRef.current || versionRef.current !== fromVersion) return;
      if (latest.version !== fromVersion) {
        updateCleanChapter(latest);
        if (restored) setSelection(null);
      } else {
        setChapter((current) => current?.chapterId === atChapter ? { ...current, ...latest } : current);
      }
    } catch (caught) {
      if (restored && caught instanceof ApiError && caught.status === 404) {
        setSelection(null);
        setReloadKey((key) => key + 1);
        if (initialChapterId) {
          navigate(`/books/${bookId}/write`, { replace: true, scroll: false });
        }
      }

    }
  }

  const currentChapterId = chapter?.chapterId ?? "";
  const writingTask = draftView.task;
  const isWriting =
    writingTask !== null && (writingTask.status === "running" || writingTask.status === "queued");
  const versions = draftView.versions ?? [];
  const pendingDraft = versions.find((entry) => entry.id === selectedDraftId && entry.status === "pending") ?? draftView.proposal;
  const continuity = useWritingRoomContinuity({
    bookId,
    lineId,
    chapterId: currentChapterId || undefined,
    framework,
    configured,
    onStartNormalWrite: (opts) => startWriting({ ...(opts ?? {}), bypassBranch: true }),
    onRefreshDraft: () => refreshDraftView(true),
    onRefreshFramework: () => refreshFramework(),
    onSelectChapter: switchChapter,
    onLineRedirect: (nextId, opened) => redirectLineRef.current(nextId, opened as StoryLine | undefined),
    onShowToast: showToast,
  });

  useBookEvents({
    bookId,
    lineId,
    onEvent: (event) => {
      if (event.kind === "manuscript" && !event.data.conflictId) {
        const isRestored = event.data.restored === true;
        if (!currentChapterId) {
          pendingManuscriptRef.current = typeof event.data.chapterId === "string" ? event.data.chapterId : "*";
        } else if (isRestored || event.data.chapterId === currentChapterId) {
          void refreshChapterFromServer(isRestored);
          if (isRestored) {
            setAdoptConflict(null);
            adoptConflictRef.current = null;
            void refreshDraftView().catch(() => undefined);
            void api<{ book: BookSummary }>(`/api/books/${bookId}`).then(({ book: nextBook }) => setBook(nextBook)).catch(() => undefined);
          }
        }
      }
      if (event.kind === "lore") void refreshLore();
      if (event.kind === "proposal" && (event.data.autoAcceptReceipt || (event.data.autoAccepted && event.data.receipt))) setAutoReceipt((event.data.autoAcceptReceipt ?? event.data.receipt) as AutoAcceptReceipt);
      if (event.kind === "task" && event.data.taskKind !== "chat" && typeof event.data.chapterId === "string") {
        const taskChapter = event.data.chapterId;
        const status = event.data.status as WriteTask["status"];
        setOtherTaskStates((current) => current[taskChapter] === status ? current : { ...current, [taskChapter]: status });
      }
      if (event.kind === "task" && event.data.taskKind !== "chat" && event.data.taskKind !== "branch_write" && event.data.chapterId === currentChapterId) {
        const eventTaskId = typeof event.data.taskId === "string" ? event.data.taskId : "";
        const status = event.data.status as WriteTask["status"];
        const delta = typeof event.data.delta === "string" ? event.data.delta : "";
        if (eventTaskId && eventTaskId !== taskIdRef.current) {

          if (status === "running" && delta) {
            const buffer = bufferedPushRef.current;
            bufferedPushRef.current =
              buffer && buffer.taskId === eventTaskId
                ? { taskId: eventTaskId, delta: buffer.delta + delta }
                : { taskId: eventTaskId, delta };
          } else if (status !== "running" && status !== "queued") {
            if (finishedPushRef.current.size > 8) finishedPushRef.current.clear();
            finishedPushRef.current.set(eventTaskId, status);
          }
          if (!starting && !externalTask.current) {
            externalTask.current = eventTaskId;
            void refreshDraftView(true).catch(() => undefined).finally(() => { externalTask.current = null; });
          }
          return;
        }
        if (status === "running" && delta) {
          continueRawRef.current += delta;
          const base = continueBaseRef.current;
          const nextRaw = continueRawRef.current;
          stream.set(base ? joinContinuation(base, nextRaw) : stream.get() + delta, "frame");
          return;
        }

        if (status !== "running") {
          void refreshAfterTask(status, eventTaskId);
        }
      }
      if (event.kind === "proposal" && (event.data.chapterId === undefined || event.data.chapterId === currentChapterId)) {

        void refreshDraftView().catch(() => undefined);
      }
      if (event.kind === "archive") {
        void refreshArchives();
      }
      if (event.kind === "framework") {
        void refreshFramework();
        if (event.data.chapterId === currentChapterId) void refreshChapterFromServer();
      }
      if (event.kind === "memory") {
        void refreshMemory(currentChapterId);
      }
      continuity.handleBookEvent(event.kind, event.data);
    },
    onResync: () => {
      void refreshChapterFromServer();
      void refreshDraftView().catch(() => undefined);
      void refreshFramework();
      void refreshLore();
      void refreshMemory(currentChapterId);
    },
  });

  async function refreshDraftView(showTask = false): Promise<void> {
    if (!currentChapterId) return;
    const round = freshness.current();
    const chapterAtStart = currentChapterId;
    const data = await api<ChapterResponse>(`/api/books/${bookId}/chapters/${chapterAtStart}`);
    if (!applyDraftResponse(data, round, chapterAtStart)) return;
    if (showTask && data.draft.task) {
      setPaperView("draft");
      setWriteError(taskErrorOf(data.draft));
    } else if (data.draft.proposal && !data.draft.task && !dirtyRef.current) {
      setPaperView((view) => view === "body" ? "draft" : view);
    }
  }

  function applyDraftResponse(
    data: ChapterResponse,
    round: number,
    chapterAtStart: string,
  ): boolean {
    if (freshness.isStale(round) || chapterIdRef.current !== chapterAtStart) return false;
    const incoming = data.draft.task;
    if (!draftGuard.allows(incoming)) {
      if (data.archives.length > 0) setArchives(data.archives);
      return false;
    }
    setDraftView(data.draft);
    if (data.archives.length > 0) setArchives(data.archives);
    taskIdRef.current = incoming?.id ?? "";
    draftGuard.accept(incoming);
    continueBaseRef.current = "";
    continueRawRef.current = "";
    if (incoming) stream.set(incoming.text);
    return true;
  }

  async function refreshAfterTask(status: WriteTask["status"], taskId?: string): Promise<void> {

    const round = freshness.current();
    const chapterAtStart = currentChapterId;
    const stale = () => freshness.isStale(round) || chapterIdRef.current !== chapterAtStart;
    if (taskId) {

      if (stale()) return;
      if (taskIdRef.current && taskIdRef.current !== taskId) return;
      try {
        const data = await api<{ task: WriteTask; draft: RoomDraftView }>(
          `/api/books/${bookId}/tasks/${taskId}`,
        );
        if (stale()) return;
        if (taskIdRef.current && taskIdRef.current !== taskId) return;

        draftGuard.finish(taskId);
        setDraftView(data.draft);
        taskIdRef.current = data.draft.task?.id ?? "";
        stream.set(data.task.text);
      } catch {

      }
    }
    try {
      const data = await api<ChapterResponse>(
        `/api/books/${bookId}/chapters/${chapterAtStart}?includeArchives=0`,
      );

      if (!applyDraftResponse(data, round, chapterAtStart)) return;

      setWriteError(taskErrorOf(data.draft));
      if (status === "complete") {
        setPaperView("draft");
        setWriteNotice("这一章写好了，先读一遍，采纳后才成为正文。");
        setWriteError(null);
      } else if (status === "stopped") {
        setPaperView("draft");
        setWriteNotice("已停止，已写的部分保留为未完成草稿。");
        setWriteError(null);
      } else if (status === "failed" || status === "truncated" || status === "interrupted") {
        setPaperView("draft");
        setWriteNotice(null);
        setWriteError(
          taskErrorOf(data.draft) ?? {
            code: "write_failed",
            message: "写这一章的时候出错了，请稍后重试",
          },
        );
      }
    } catch {

    }
  }

  async function selectChapter(chapterId: string): Promise<void> {
    await switchChapter(chapterId);
  }

  async function switchChapter(chapterId: string, openBody = false): Promise<boolean> {
    if (!chapter) return false;
    if (chapterId === chapter.chapterId) {
      chapterNavigation.cancel();
      if (openBody) setPaperView("body");
      setDrawer(null);
      return true;
    }
    return chapterNavigation.open(chapterId, (data) => {
      depart(false);
      enterChapter(data);
      if (openBody) setPaperView("body");
      setSelectedLoreIds([]);
      setWriteNotice(null);
      setAskConfirm(null);
      setDrawer(null);
      navigate(`/books/${bookId}/write?chapter=${chapterId}`, { replace: true, scroll: false });
    });
  }

  async function handleFinish(): Promise<void> {
    if (!chapter || finishing || chapter.status === "done") return;
    if (!hasText) {
      showToast("先写一点正文，再标为写完", "info");
      return;
    }
    const round = freshness.current();
    const stale = () => freshness.isStale(round) || chapterIdRef.current !== chapter.chapterId;
    setFinishing(true);
    const ok = await flush();
    if (stale()) { setFinishing(false); return; }
    if (!ok) {
      showToast("正文还没保存成功，先别标写完", "error");
      setFinishing(false);
      return;
    }
    try {
      const data = await api<{
        chapter: ChapterContent;
        message: string;
        lineId?: string;
        openedLine?: StoryLine;
      }>(
        `/api/books/${bookId}/chapters/${chapter.chapterId}/finish`,
        { method: "POST" },
      );
      if (stale()) return;
      if (data.lineId && data.lineId !== lineId) {
        roomLayout.handleLineRedirect(data.lineId, data.openedLine);
        return;
      } else if (data.openedLine) {
        roomLayout.notifyOpenedLine(data.openedLine);
      }
      setChapter((previous) =>
        previous?.chapterId === data.chapter.chapterId ? { ...previous, status: data.chapter.status } : previous,
      );

      await refreshFramework();
      if (stale()) return;
      void refreshMemory(chapter.chapterId);
      showToast(data.message, "success");
      const archiveData = await api<{ archives: ArchiveEntry[] }>(
        `/api/books/${bookId}/archives`,
      ).catch(() => null);
      if (!stale() && archiveData) setArchives(archiveData.archives);
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "标写完失败，请稍后再试", "error");
    } finally {
      setFinishing(false);
    }
  }

  async function startWriting(options: WriteOptions = {}): Promise<void> {
    if (!chapter || starting || switching || (isWriting && !options.replaceTaskId) || !configured) return;
    if (continuity.branchEnabled && !options.bypassBranch && !options.continueFrom) {
      await continuity.startBranch({ confirm: options.confirm, fresh: options.fresh });
      return;
    }

    const round = freshness.begin();

    draftGuard.beginStart();
    setStarting(true);
    setSelectedDraftId(null);
    setWriteError(null);
    setAskConfirm(null);
    setAdoptConflict(null);
    adoptConflictRef.current = null;
    setHandEditArchive(null);
    try {
      const data = await api<StartWritingResponse & { lineId?: string; openedLine?: StoryLine }>(
        `/api/books/${bookId}/chapters/${chapter.chapterId}/write`,
        { method: "POST", body: JSON.stringify(options) },
      );
      if (freshness.isStale(round)) return;

      draftGuard.settleStart();
      if (data.lineId && data.lineId !== lineId) {
        roomLayout.handleLineRedirect(data.lineId, data.openedLine);
      } else if (data.openedLine) {
        roomLayout.notifyOpenedLine(data.openedLine);
      }
      if (!data.ok) {
        if (data.needsConfirm && data.message) {
          setAskConfirm({ message: `${data.message}。要接着写吗？`, options: { ...options, confirm: true, finishPrevious: data.finishPrevious } });
          return;
        }
        if (data.error?.code === "write_busy" && data.task) {
          setAskConfirm({ message: data.error.message, options: { ...options, replaceTaskId: data.task.id, fresh: true } });
          return;
        }
        setWriteError(data.error ?? { code: "write_failed", message: "写这一章没有成功" });
        return;
      }
      if (data.message) showToast(data.message, "info");

      void refreshFramework();
      taskIdRef.current = data.task?.id ?? "";

      draftGuard.adopt(data.task ?? null);
      continueBaseRef.current = options.continueFrom ?? "";
      continueRawRef.current = "";
      stream.set(options.continueFrom ?? "");

      setDraftView((previous) => ({ ...previous, task: data.task ?? null }));
      setPaperView("draft");
      setWriteNotice(
        options.continueFrom
          ? "正在接着往下写，文字会一段段出现；随时可以停止。"
          : "正在写这一章，文字会一段段出现；随时可以停止。",
      );

      const buffered = bufferedPushRef.current;
      if (data.task && buffered?.taskId === data.task.id) {
        bufferedPushRef.current = null;
        continueRawRef.current += buffered.delta;
        const base = options.continueFrom ?? "";
        const nextRaw = continueRawRef.current;
        stream.set(base ? joinContinuation(base, nextRaw) : stream.get() + buffered.delta);
      }
      const finishedStatus = data.task ? finishedPushRef.current.get(data.task.id) : undefined;
      if (finishedStatus) {
        finishedPushRef.current.delete(data.task!.id);
        await refreshAfterTask(finishedStatus, data.task!.id);
      }
    } catch (caught) {
      if (freshness.isStale(round)) return;
      draftGuard.settleStart();
      setWriteError({
        code: caught instanceof ApiError ? caught.code : "write_failed",
        message: caught instanceof Error ? caught.message : "写这一章没有成功，请稍后再试",
      });
    } finally {

      draftGuard.settleStart();
      setStarting(false);
    }
  }

  async function stopWriting(): Promise<void> {
    if (!writingTask || stopping) return;

    const round = freshness.current();
    const taskAtStop = writingTask.id;
    setStopping(true);
    try {
      const data = await api<{ task: WriteTask; draft: RoomDraftView }>(
        `/api/books/${bookId}/tasks/${taskAtStop}/stop`,
        { method: "POST" },
      );
      if (freshness.isStale(round)) return;

      if (taskIdRef.current && taskIdRef.current !== taskAtStop) return;
      draftGuard.finish(taskAtStop);
      setDraftView(data.draft);
      taskIdRef.current = data.draft.task?.id ?? taskAtStop;
      stream.set(data.task.text);
      setWriteNotice("已停止，已写的部分保留为未完成草稿。");
      setWriteError(null);
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "停止没有成功", "error");
    } finally {
      setStopping(false);
    }
  }

  async function adoptDraft(force = false): Promise<void> {
    if (!pendingDraft || adopting || (force && adoptConflictRef.current !== pendingDraft.id)) return;

    const round = freshness.begin();
    const atChapter = chapterIdRef.current;
    const stale = () => freshness.isStale(round) || chapterIdRef.current !== atChapter;
    setAdopting(true);
    try {
      if (!await flush()) {
        showToast("正文还有未能保存的改动，保存后再采纳", "error");
        return;
      }
      if (stale()) return;
      const data = await api<{
        lineId?: string;
        chapter: ChapterContent;
        message: string;
        draft: RoomDraftView;
        archives: ArchiveEntry[];
        handEditArchive: string | null;
      }>(`/api/books/${bookId}/drafts/${pendingDraft.id}/adopt`, {
        method: "POST",
        body: JSON.stringify(force ? { force: true } : {}),
      });
      if (stale() || data.chapter.chapterId !== atChapter) return;
      setDraftTask(data.draft);
      setArchives(data.archives);
      stream.set("");
      setWriteNotice(null);
      setWriteError(null);
      setAdoptConflict(null);
      adoptConflictRef.current = null;
      setHandEditArchive(data.handEditArchive);
      setPaperView("body");
      const targetLineId = data.lineId && data.lineId !== lineId ? data.lineId : lineId;
      if (data.lineId && data.lineId !== lineId) {
        roomLayout.handleLineRedirect(data.lineId);
        return;
      }
      if (chapterIdRef.current === data.chapter.chapterId && !dirtyRef.current) {
        const updated = await fetchChapter(bookId, data.chapter.chapterId);
        if (!stale() && !dirtyRef.current) enterChapter(updated);
      }

      if (stale()) return;
      await refreshFramework();
      await continuity.refreshSyncStates(targetLineId);
      if (stale()) return;
      void refreshMemory(data.chapter.chapterId);
      setBook((previous) =>
        previous ? { ...previous, doneChapterCount: previous.doneChapterCount + 1 } : previous,
      );
      showToast(data.message, "success");
      if (data.handEditArchive) {
        showToast("采纳前你写的正文已经单独存了一份，可在存档记录里找到", "info");
      }
    } catch (caught) {
      if (stale()) return;
      if (caught instanceof ApiError && caught.code === "draft_conflict") {

        setAdoptConflict(caught.message);
        adoptConflictRef.current = pendingDraft.id;
      } else {
        showToast(caught instanceof Error ? caught.message : "采纳没有成功", "error");
      }
    } finally {
      setAdopting(false);
    }
  }

  async function discardDraft(): Promise<void> {
    if (!pendingDraft || adopting) return;
    setConfirmDiscardOpen(false);
    freshness.begin();
    setAdopting(true);
    try {
      await api(`/api/books/${bookId}/drafts/${pendingDraft.id}/discard`, { method: "POST" });
      setDraftView((previous) => ({ ...previous, proposal: null }));
      stream.set("");
      setWriteNotice(null);
      setPaperView("body");
      showToast("草稿已丢弃，正文没有变", "info");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "丢弃没有成功", "error");
    } finally {
      setAdopting(false);
    }
  }

  const chapters = useMemo(() => framework?.parts.flatMap((part) => part.chapters) ?? [], [framework]);
  const chapterOptions = useMemo(() => chapters.map(({ id, title }, index) => ({ id, title, number: index + 1 })), [chapters]);
  const chapterIndex = chapter
    ? chapters.findIndex((item) => item.id === chapter.chapterId)
    : -1;
  const chapterNo = chapterIndex >= 0 ? chapterIndex + 1 : 1;
  const partTitle =
    framework?.parts.find((part) => part.chapters.some((item) => item.id === chapter?.chapterId))
      ?.title ?? "第一部";
  const done = chapter?.status === "done";
  const saveState = autosave.state;
  const saveLabel =
    saveState === "offline" ? "已暂存在本机" :
    saveState === "saved"
      ? "已保存"
      : saveState === "saving"
        ? "正在保存…"
        : saveState === "error"
          ? "保存失败"
          : "有未保存的改动";

  const snapshot = isWriting ? null : pendingDraft?.draft?.text ?? "";
  const draftSource = { stream, snapshot };
  const getDraftText = () => snapshot ?? stream.get();

  const draftStatus = isWriting
    ? WRITE_STATE_LABEL[writingTask.status]
    : pendingDraft?.draft?.status === "complete"
      ? "待采纳"
      : writingTask?.status === "truncated"
        ? "已截断 · 未完成草稿"
        : writingTask?.status === "interrupted"
          ? "已中断 · 未完成草稿"
          : pendingDraft?.draft?.status === "failed"
            ? "未完成 · 出错"
        : pendingDraft
          ? "未完成草稿"
          : "";
  const hasDraftView = Boolean(isWriting || pendingDraft);
  const showingDraft = hasDraftView && paperView === "draft";

  const onSwitchReload = useCallback(() => {
    freshness.begin();
    setSelectedDraftId(null);
    setDraftView(NO_DRAFT);
    setWriteNotice(null);
    setWriteError(null);
    setReloadKey((key) => key + 1);
  }, [freshness]);

  const switchPaneRef = useRef<(pane: "chat") => void>(() => undefined);

  const handleSwitchPanel = useCallback(
    (index: number) => {
      if (index === 0) {
        setChecklistId(null);
        setChecklistLineId(null);
        setActiveRightPanel("chat");
        setDrawer(null);
        switchPaneRef.current("chat");
        window.requestAnimationFrame(() => {
          const target = document.querySelector<HTMLElement>(
            ".writing-conversation .book-chat__composer textarea, .writing-conversation button",
          );
          target?.focus();
        });
        return;
      }
      if (index === 1) {
        setActiveRightPanel("checklist");
        setChecklistLineId(null);
        setChecklistId((current) => current ?? "all");
        return;
      }
      if (index === 2) {
        setChecklistId(null);
        setChecklistLineId(null);
        setActiveRightPanel("review");
        setReviewOpenSignal((count) => count + 1);
        if (!configured && !hasText && !showingDraft) {
          showToast("当前章节还没有正文或批注，写下正文或配置 AI 后即可请编辑审稿", "info");
        }
      }
    },
    [configured, hasText, showToast, showingDraft],
  );

  const versionsPanel = useWritingRoomVersions({
    bookId,
    lineId,
    chapterId: currentChapterId || undefined,
    framework,
    draftSpeculations: pendingDraft?.draft?.speculations,
    isWriting,
    onStopWriting: stopWriting,
    onArchivesUpdated: setArchives,
    prepareArchive: autosave.prepareArchive,
    onSelectChapter: (chId) => switchChapter(chId, true),
    onOpenChecklist: (id) => {
      setChecklistLineId(null);
      setChecklistId(id);
    },
    onLineSwitched: (nextId) => {
      setLineId(nextId);
      onSwitchReload();
    },
    onRefreshFramework: () => refreshFramework(),
    onSwitchPanel: handleSwitchPanel,
    onShowToast: showToast,
  });

  const [batchOpen, setBatchOpen] = useState(false);
  const [originalityOpen, setOriginalityOpen] = useState(false);
  const [betaReaderOpen, setBetaReaderOpen] = useState(false);
  const [aiTraceOpen, setAiTraceOpen] = useState(false);
  const { confirmMode, prewriteEnabled, updateConfirmMode } = useWritingPreferences(openedBookId, lineId, reloadKey, showToast);
  const [autoReceipt, setAutoReceipt] = useState<AutoAcceptReceipt | null>(null);
  const prewriteBatch = usePrewriteAndBatch({ bookId, lineId, chapterId: chapter?.chapterId ?? null, prewriteEnabled, onToast: showToast, onDraftUpdated: (targetId) => { if (targetId === currentChapterId) void refreshDraftView(); } });
  const roomLayout = useWritingRoomLayout({
    bookId,
    lineId,
    setLineId,
    chapterId: currentChapterId || null,
    textRef,
    chapterVersion: chapter?.version,
    bodyVisible: Boolean(chapter && !loading && !error && !showingDraft),
    beforeSwitchLine: flush,
    onSwitchReload,
    onErrorNotice: (message) => showToast(message, "error"),
    onOpenCompare: versionsPanel.openCompare,
    onStayConflict: (conflictLineId) => {
      void versionsPanel.openStayConflict(conflictLineId);
    },
  });
  redirectLineRef.current = roomLayout.handleLineRedirect;
  switchPaneRef.current = (pane) => {
    roomLayout.setTabletRail(pane);
    roomLayout.setPhonePane(pane);
  };


  useEffect(() => {
    if (!drawer) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || dialogStack.size > 0 || isImeComposing(event)) return;
      setDrawer(null);
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [drawer]);

  function renderChapterRail(insideDrawer = false): ReactNode {
    const directory = <ChapterRailVirtualList
      framework={framework}
      activeChapterId={chapter?.chapterId}
      onSelectChapter={selectChapter}
      pendingChapterId={chapterNavigation.pendingChapterId}
      taskStates={otherTaskStates}
      driftedIds={continuity.driftedMap}
      onOpenDrift={continuity.openDriftModal}
      prewriteChapterId={prewriteBatch.prewrite?.targetChapterId ?? null}
    />;
    return (
      <>
        <div className="chapter-rail-head">
          {!desktopLayout && <span className="rail-title">章节</span>}
          <span className="rail-count">{desktopLayout ? "全书 " : ""}{chapters.length} 章</span>
          {chapters.length > 1 && <ChapterFinder chapters={chapters} activeId={chapter?.chapterId} onSelect={selectChapter} />}
          {insideDrawer ? (
            <div className="rail-head-actions">
              <button
                type="button"
                className="btn btn-icon btn-sm btn-quiet"
                onClick={() => setDrawer(null)}
                aria-label="关闭章节"
              >
                <CloseIcon size="lg" />
              </button>
            </div>
          ) : null}
        </div>
        {desktopLayout || insideDrawer || roomLayout.tabletRail === "chapters"
          ? <ChapterToolSplit directory={directory} tools={renderWritingTools(true)} /> : directory}
        <div className="rail-foot chapter-directory-links">
          <Link
            to={`/books/${bookId}/context/${chapter?.chapterId ?? ""}${pendingDraft ? `?draft=${pendingDraft.id}` : ""}`}
            className="rail-link context-entry" aria-label="这一章的资料包"
          >
            <ContextIcon size="md" />
            资料包
          </Link>
          {!desktopLayout && (
          <button
            type="button"
            className="rail-link rail-link-button"
            onClick={() => setDrawer("lore")}
          >
            <LoreIcon size="md" />
            资料与记忆
          </button>
          )}
          <button
            type="button"
            className="rail-link rail-link-button"
            onClick={() => setDrawer("archives")}
          >
            <RefreshIcon size="md" />
            存档记录 {archivesReady && archives.length > 0 && <span className="rail-count">· {archives.length}</span>}
          </button>
          {!desktopLayout && !insideDrawer && roomLayout.tabletRail !== "chapters" && <Link to={`/books/${bookId}/settings`} className="rail-link"><GearIcon size="md" />本书设置</Link>}
        </div>
      </>
    );
  }

  async function redoMemory(): Promise<void> {
    if (!chapter || redoBusy) return;
    setRedoBusy(true);
    try {
      await api(`/api/books/${bookId}/memory/chapters/${chapter.chapterId}/redo`, {
        method: "POST",
      });
      await refreshMemory(chapter.chapterId);
      showToast("这一章正在后台重记，完成后右栏会更新", "info");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "重记没有开始", "error");
    } finally {
      setRedoBusy(false);
    }
  }

  async function confirmPendingMemory(): Promise<void> {
    if (!chapter || confirmPendingBusy) return;
    setConfirmPendingBusy(true);
    try {
      await api(`/api/books/${bookId}/memory/pending/confirm`, {
        method: "POST",
        body: JSON.stringify({ chapterId: chapter.chapterId }),
      });
      await refreshMemory(chapter.chapterId);
      showToast("已确认生效，写后续章节时会带上", "success");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "确认没有成功", "error");
    } finally {
      setConfirmPendingBusy(false);
    }
  }


  function renderLoreRail(expanded = false): ReactNode {
    const drawerExtras = chapter ? (
      <div className="writing-drawer-memory">
        <ChapterMemoryStrip compact={desktopLayout && chapter.status !== "done"}
          bookId={bookId}
          chapterStatus={chapter.status}
          memoryView={memoryView}
          memoryError={memoryError}
          redoBusy={redoBusy}
          confirmBusy={confirmPendingBusy}
          onRedo={() => void redoMemory()}
          onConfirmPending={() => void confirmPendingMemory()}
        />
        {hasDraftView && !showingDraft ? (
          <div className="lore-rail-head">
            <span className="rail-title">AI 草稿</span>
            <span className="rail-count">{draftStatus}</span>
            <div className="rail-head-actions">
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => {
                  setDrawer(null);
                  setPaperView("draft");
                }}
              >
                <SparkleIcon size="md" />
                看草稿
              </button>
            </div>
          </div>
        ) : null}
      </div>
    ) : undefined;
    return <WritingRoomReferences initialTab={drawer === "knowledge" ? "knowledge" : "lore"} bookId={bookId} lineId={lineId} cards={loreCards} records={memoryView?.records ?? []}
      knowledgeEnabled={book?.genre === "novel"} featuredSubjects={chapters[chapterIndex]?.characters ?? []} currentChapterId={chapter?.chapterId ?? null}
      chapters={chapterOptions} loreError={loreError} memoryError={memoryError}
      selected={selectedLoreIds} onSelect={setSelectedLoreIds} headerSlot={drawerExtras} close={expanded ? () => setDrawer(null) : undefined} />;
  }

  function renderChat(): ReactNode {
    const refsTrigger = (
      <button
        type="button"
        className="btn btn-sm btn-quiet book-chat__refs-trigger"
        onClick={() => setDrawer("lore")}
        title="查看资料卡与本章记忆本"
      >
        <LoreIcon size="sm" />
        资料与记忆
      </button>
    );
    return configured ? <PresenceChatPanel bookId={bookId} lineId={lineId} chapterId={currentChapterId}
      cardId={selectedLoreIds[0]} headerExtra={desktopLayout ? undefined : refsTrigger} onOpenChecklist={(id) => { setDrawer(null); setChecklistId(id); }} /> : (
      <div className="ai-gate ai-gate-rail">
        <span className="ai-gate-rail__icon" aria-hidden="true">
          <SparkleIcon size="lg" />
        </span>
        <span className="ai-gate-rail__title">AI 写作对话未接入</span>
        <p className="ai-gate-rail__desc">
          配置好中转站后，可直接在这里讨论剧情、查记忆，或让 AI 生成可逐项审阅的修改清单。
        </p>
        <Link to="/settings" className="btn btn-sm btn-outline ai-gate-rail__cta">
          先去设置填写中转站
        </Link>
      </div>
    );
  }

  function acceptedChecklist(checklist: ChecklistView, writing: StartWritingResponse | null, archive: string | null) {
    if (archive) setHandEditArchive(archive);
    if (writing?.error) setWriteError(writing.error);
    if (checklist.items.some((item) => item.status === "approved" && item.targetId === chapterIdRef.current && item.targetKind === "chapter_draft")) {
      setPaperView("body");
      setSelectedDraftId(null);
      setWriteNotice(null);
    }
    void refreshChapterFromServer();
    void refreshDraftView(Boolean(writing?.task)).catch(() => undefined);
    void refreshFramework();
    void continuity.refreshSyncStates();
    void refreshLore();
    void refreshMemory(currentChapterId);
    showToast("改动已处理", "success");
  }

  function renderArchiveRail(insideDrawer = false): ReactNode {
    if (!archivesReady) {
      const message = archiveLoad?.scope === archiveScope ? archiveLoad.error : null;
      return (
        <div className="rail-body stack-sm">
          <div className="chapter-rail-head">
            <span className="rail-title">存档记录</span>
            <button type="button" className="btn btn-sm btn-quiet" onClick={() => setDrawer(null)}>关闭存档记录</button>
          </div>
          {message ? (
            <>
              <div className="alert alert-error" role="alert">{message}</div>
              <button type="button" className="btn btn-sm" onClick={() => void refreshArchives()}>重新读取存档</button>
            </>
          ) : <span role="status">正在读取存档…</span>}
        </div>
      );
    }
    return (
      <Suspense fallback={null}>
        <ArchivePanel
          bookId={bookId}
          archives={archives}
          onArchivesUpdated={setArchives}
          prepareArchive={autosave.prepareArchive}
          insideDrawer={insideDrawer}
          onCloseDrawer={() => setDrawer(null)}
          onForkedLine={(nextLineId) => {
            setLineId(nextLineId);
            onSwitchReload();
          }}
          onOpenCompare={versionsPanel.openCompare}
          onRestored={() => {
            setSelection(null);
            setReloadKey((key) => key + 1);
          }}
        />
      </Suspense>
    );
  }

  function renderDraftHead(): ReactNode {
    return (
      <div className="draft-head">
        <span className="rail-title">AI 草稿</span>
        {isWriting ? (
          <span className="chip chip-accent">
            <span className="deco deco-writing status-deco" aria-hidden="true" />
            <span className="spinner" />
            {draftStatus}
          </span>
        ) : pendingDraft ? (
          <span className={`chip ${pendingDraft.draft?.status === "complete" ? "chip-accent" : "chip-warning"}`}>
            {draftStatus}
          </span>
        ) : (
          <span className="chip">还没有草稿</span>
        )}
        {pendingDraft && !isWriting ? (
          <span className="draft-head-count">
            {formatCount(countWords(getDraftText()))} 字 · 采纳前不算正文
          </span>
        ) : null}
        {pendingDraft && !isWriting ? (
          <div className="draft-actions">
            <button
              type="button"
              className="btn btn-sm btn-outline"
              onClick={() => void startWriting({ continueFrom: getDraftText() })}
              disabled={starting || adopting}
            >
              <PenIcon size="md" />
              接着写
            </button>
            <button
              type="button"
              className="btn btn-sm btn-outline"
              onClick={() => void startWriting({ fresh: true })}
              disabled={starting || adopting}
            >
              <RefreshIcon size="md" />
              {pendingDraft.draft?.status === "complete" ? "再写一版" : "重写"}
            </button>
            <button className="btn btn-sm btn-outline" type="button" onClick={() => setChecklistId(pendingDraft.id)}>查看草稿改动清单</button>
            <button
              type="button"
              className="btn btn-sm btn-quiet draft-discard"
              onClick={() => setConfirmDiscardOpen(true)}
              disabled={adopting}
            >
              丢弃
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary draft-adopt"
              onClick={() => void adoptDraft()}
              disabled={adopting}
            >
              {adopting ? <span className="spinner" /> : <CheckIcon size="md" />}
              {adopting ? "正在采纳…" : "采纳为正文"}
            </button>
          </div>
        ) : null}
      </div>
    );
  }

  if (loading && (!chapter || !book)) {
    return (
      <div className="app-frame is-writing">
        <TopBar book={book} section="write" />
        <main className="app-main writing-main">
          <div className="writing-grid writing-grid-skeleton">
            <div className="skeleton" />
            <div className="skeleton" />
            <div className="skeleton" />
          </div>
        </main>
      </div>
    );
  }

  if (error || !chapter || !book) {
    return (
      <div className="app-frame">
        <TopBar book={book} section="write" />
        <main className="app-main">
          <div className="page">
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <div className="stack-sm">
                <span>{error ?? "这一章打不开，请稍后再试"}</span>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => setReloadKey((key) => key + 1)}
                >
                  重新打开
                </button>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const renderWritingTools = (inline: boolean) => (
    <WritingTools
      inline={inline}
      bookId={bookId}
      chapterId={chapter.chapterId}
      lineId={lineId}
      pendingDraftId={pendingDraft?.id ?? null}
      freedom={chapters[chapterIndex]?.freedom ?? chapter.freedom}
      onFreedomChanged={() => void refreshFramework()}
      onFreedomError={(m) => showToast(m, "error")}
      confirmMode={confirmMode}
      onConfirmModeChange={updateConfirmMode}
      branchEnabled={continuity.branchEnabled}
      branchDisabled={continuity.branchToggleDisabled}
      onBranchToggle={(next) => continuity.setBranchEnabled(next)}
      foreshadowingEnabled={continuity.fshMeta.enabled}
      foreshadowingLabel={continuity.fshMeta.label}
      foreshadowingOverdue={continuity.fshMeta.overdueCount}
      onOpenForeshadowing={continuity.openFsh}
      onOpenConsistency={continuity.openConsistency}
      onOpenBatch={() => setBatchOpen(true)}
      onOpenOriginality={() => setOriginalityOpen(true)}
      onOpenBetaReader={() => setBetaReaderOpen(true)}
      onOpenAiTrace={() => setAiTraceOpen(true)}
    />
  );

  return (
    <div className="app-frame is-writing">
      <TopBar
        book={book}
        section="write"
        pendingCount={book.pendingDraftCount + book.pendingFrameworkCount}
        lineControl={roomLayout.lineControl}
      />
      <main className="app-main writing-main">
        <ResponsiveWritingRoom
          chapters={desktopLayout ? <DesktopBookSidebar directory={renderChapterRail()} references={renderLoreRail()}
            showReferences={referencesOpen} onChange={(show) => setDrawer(show ? "lore" : null)} /> : renderChapterRail()}
          conversation={drawer !== "chat" ? renderChat() : null}
          desktop={desktopLayout}
          references={!desktopLayout && !referencesOpen && renderLoreRail()}
          phonePane={roomLayout.phonePane}
          onPhonePaneChange={roomLayout.setPhonePane}
          tabletRail={roomLayout.tabletRail}
          onTabletRailChange={roomLayout.setTabletRail}
          activeRightPanel={activeRightPanel}
        >

          <section className="paper" aria-label="正文">
            <div className="chapter-toolbar">
              <div className="toolbar-head-row">
                <div className="toolbar-live">
                  <span className={`status-dot${done ? "" : " is-warning"}`} />
                  <span className="toolbar-live-text">
                    第 {chapterNo} 章 · {done ? "已写完" : "草稿"}
                  </span>
                  <span className="toolbar-divider" />
                  <span className={`save-state${saveState === "error" ? " is-error" : ""}`}>
                    {saveState === "saving" ? (
                      <span className="spinner" />
                    ) : saveState === "saved" ? (
                      <CheckIcon size="sm" />
                    ) : saveState === "offline" ? (
                      <span className="deco deco-offline status-deco" aria-hidden="true" />
                    ) : (
                      <WarningIcon size="sm" />
                    )}
                    {saveLabel}
                  </span>
                  {chapter.chapterId && continuity.driftedMap.has(chapter.chapterId) ? (
                    <button
                      type="button"
                      className="chapter-drift-badge"
                      onClick={() => continuity.openDriftModal(chapter.chapterId)}
                    >
                      框架与正文需确认
                    </button>
                  ) : null}
                </div>

                <div className="toolbar-inline-tools toolbar-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet mobile-rail-btn"
                    onClick={() => setDrawer("chapters")}
                  >
                    <ChapterIcon size="md" />
                    章节
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-quiet mobile-rail-btn is-pane-drawer"
                    onClick={() => setDrawer("lore")}
                  >
                    <LoreIcon size="md" />
                    资料
                  </button>
                  <button className="btn btn-sm btn-quiet mobile-rail-btn is-pane-drawer" type="button" onClick={() => setDrawer("chat")}>对话</button>
                  <button
                    type="button"
                    className="toolbar-tool mobile-rail-btn is-archive-drawer"
                    onClick={() => setDrawer("archives")}
                  >
                    <RefreshIcon size="md" />
                    存档
                  </button>
                  <WritingChecklists
                    key={bookId}
                    bookId={bookId}
                    lineId={lineId}
                    proposalLineId={checklistLineId}
                    versions={versions}
                    open={checklistId}
                    setOpen={(next) => {
                      if (!next || next === "all") setChecklistLineId(null);
                      setChecklistId(next);
                    }}
                    beforeAccept={flush}
                    onAccepted={acceptedChecklist}
                  />
                  {pendingDraft && !isWriting ? (
                    <button
                      type="button"
                      className={`btn btn-sm ${paperView === "draft" ? "btn-outline" : "btn-quiet"}`}
                      onClick={() => setPaperView((view) => (view === "draft" ? "body" : "draft"))}
                    >
                      <SparkleIcon size="md" />
                      {paperView === "draft" ? "回到正文" : "看草稿"}
                    </button>
                  ) : null}
                  {versionsPanel.renderToolbarButtons()}
                  {!desktopLayout && drawer !== "chapters" && renderWritingTools(false)}
                </div>

                <div className="toolbar-primary">
                  {isWriting ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-danger write-stop"
                      onClick={() => void stopWriting()}
                      disabled={stopping}
                    >
                      {stopping ? <span className="spinner" /> : <StopIcon size="md" />}
                      {stopping ? "正在停…" : "停止"}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-accent-soft write-start"
                      onClick={() => void startWriting()}
                      disabled={starting || switching || !chapter.outlineAvailable || !configured || continuity.branchActive || continuity.branchStarting}
                      title={
                        !configured ? "先去设置填写中转站" : chapter.outlineAvailable
                          ? undefined
                          : "这一章还没有章纲，先去框架里写清楚必须发生什么"
                      }
                    >
                      {starting || continuity.branchStarting ? <span className="spinner" /> : <SparkleIcon size="md" />}
                      {starting || continuity.branchStarting ? "正在起笔…" : "AI 写这一章"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm btn-primary chapter-finish"
                    onClick={() => void handleFinish()}
                    disabled={done || finishing || !hasText}
                    title={
                      done
                        ? "这一章已经标为写完"
                        : !hasText
                          ? "先写一点正文"
                          : "标为写完并生成存档"
                    }
                  >
                    {finishing ? <span className="spinner" /> : <CheckIcon size="md" />}
                    {done ? "已写完" : finishing ? "正在存档…" : "本章写完"}
                  </button>
                </div>
              </div>
            </div>

            {autosave.warning ? <ChapterSaveNotice message={autosave.warning} snapshot={autosave.failure?.snapshot}
              conflict={autosave.failure?.status === "conflict"}
              retry={() => { void saveNow().then(recover); }}
              resolve={async (snapshot, server, useLocal, mergedText) => {
                const round = freshness.current();
                const saved = await autosave.resolve(snapshot, server, useLocal, mergedText);
                if (!freshness.isStale(round) && saved.lineId === lineId && saved.chapterId === chapterIdRef.current) updateCleanChapter(saved);
              }} /> : null}
            {roomLayout.lineNoticeBanner}
            {roomLayout.anchorMissingBanner}
            {versionsPanel.renderBanners()}
            {continuity.renderBranchSection()}
            <BatchProgressPill job={prewriteBatch.batchJob} busy={prewriteBatch.batchBusy} onPause={prewriteBatch.pauseBatchWrite} onResume={prewriteBatch.resumeBatchWrite} onCancel={prewriteBatch.cancelBatchWrite} onOpenReviewList={() => setChecklistId("all")} onOpenChapter={(id) => void selectChapter(id)} />
            <PrewriteBanner prewrite={prewriteBatch.prewrite} currentChapterId={chapter.chapterId} busy={prewriteBatch.prewriteBusy || adopting} onOpenCompare={(pw) => { if (pw.targetChapterId && pw.targetChapterId !== chapter.chapterId) void selectChapter(pw.targetChapterId); setPaperView("draft"); }} onQuickAdopt={async (pw) => { if (!pw.proposalId) return; await api(`/api/books/${bookId}/drafts/${pw.proposalId}/adopt`, { method: "POST", body: JSON.stringify({}) }); prewriteBatch.clearPrewriteForChapter(pw.targetChapterId ?? ""); void refreshFramework(); void refreshChapterFromServer(); showToast("已采纳预写草稿", "success"); }} onJumpToTarget={(id) => void selectChapter(id)} onCancelPrewrite={prewriteBatch.cancelPrewrite} />
            <AutoAcceptBanner bookId={bookId} lineId={lineId} receipt={autoReceipt} onRolledBack={() => { setAutoReceipt(null); void refreshChapterFromServer(); void refreshDraftView(); showToast("已回退到采纳前存档", "success"); }} onDismiss={() => setAutoReceipt(null)} />
            <ImprovReviewPanel bookId={bookId} chapterId={chapter.chapterId} lineId={lineId} draftId={pendingDraft?.id ?? null} onOpenProposal={(id) => setChecklistId(id)} />

            {writeError ? (
              <div className="conflict-banner" role="alert">
                <WarningIcon size="md" />
                <span>{writeError.code === "context_too_long" ? "资料包太长，模型放不下" : writeError.message}</span>
                <span className="spacer" />
                {writeError.code === "context_too_long" ? <Link className="btn btn-sm btn-outline" to={`/books/${bookId}/context/${currentChapterId}`}>调整资料包</Link> : null}
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => {
                    setWriteError(null);
                    void startWriting({ continueFrom: getDraftText() || undefined });
                  }}
                  disabled={starting || isWriting}
                >
                  <RefreshIcon size="md" />
                  重试
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  onClick={() => setWriteError(null)}
                  aria-label="关闭错误提示"
                >
                  关闭
                </button>
              </div>
            ) : null}

            {adoptConflict ? (
              <div className="conflict-banner" role="alert">
                <WarningIcon size="md" />
                <span>{adoptConflict}</span>
                <span className="spacer" />
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  onClick={() => {
                    setAdoptConflict(null);
                    adoptConflictRef.current = null;
                  }}
                >
                  先不采纳
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void adoptDraft(true)}
                  disabled={adopting}
                >
                  {adopting ? <span className="spinner" /> : null}
                  存档后换成 AI 这版
                </button>
              </div>
            ) : null}

            {handEditArchive ? (
              <div className="conflict-banner notice-banner" role="status">
                <CheckIcon size="md" />
                <span>采纳前你写的正文已单独存了一份，可在“存档记录”里按时间找到。</span>
                <span className="spacer" />
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  onClick={() => setHandEditArchive(null)}
                >
                  知道了
                </button>
              </div>
            ) : null}

            {askConfirm ? (
              <div className="ask-banner" role="alert">
                <WarningIcon size="md" />
                <span>{askConfirm.message}</span>
                <span className="spacer" />
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  onClick={() => setAskConfirm(null)}
                >
                  先去处理
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void startWriting(askConfirm.options)}
                  disabled={starting}
                >
                  {askConfirm.options.finishPrevious ? "确认完稿并接着写" : askConfirm.options.replaceTaskId ? "停止并重写" : "接着写"}
                </button>
              </div>
            ) : null}

            <div className="paper-reading-area">
              <div className="paper-scroll" ref={roomLayout.paperScrollRef}>
                <div className={`paper-inner${showingDraft ? " is-draft" : ""}`}>
                  <span className="chapter-meta">
                    {partTitle ? `${partTitle} · ` : ""}第 {chapterNo} 章
                  </span>
                  <h1 key={`title-${chapter.chapterId}`} className="chapter-title">{chapter.title}</h1>
                  <DraftVersions key={currentChapterId} versions={versions} current={pendingDraft}
                    onSelect={(id) => { setSelectedDraftId(id); setPaperView("draft"); }} />
                  {hasDraftView ? (
                    <section
                      className="paper-draft"
                      aria-label="AI 草稿"
                      hidden={!showingDraft}
                    >
                      {renderDraftHead()}
                      {writeNotice ? <p className="draft-note draft-notice">{writeNotice}</p> : null}
                      <ChapterReviewPanel
                        bookId={bookId}
                        lineId={lineId}
                        chapterId={currentChapterId}
                        proposalId={pendingDraft?.id ?? null}
                        target="draft"
                        active={showingDraft && Boolean(pendingDraft?.id)}
                        openSignal={reviewOpenSignal}
                        contentKey={pendingDraft?.id}
                        dockContainer={reviewDockHost}
                        beforeRevise={flush}
                        onDraft={(id) => {
                          setSelectedDraftId(id);
                          setPaperView("draft");
                          void refreshDraftView();
                        }}
                      >
                        <DraftPaper key={writingTask?.id ?? pendingDraft?.id} {...draftSource}
                          scroller={roomLayout.paperScrollRef} visible={showingDraft}
                          discuss={showingDraft && configured && !isWriting ? {
                            bookId, lineId, title: chapter.title, onOpen: () => handleSwitchPanel(0),
                          } : undefined} />
                      </ChapterReviewPanel>
                      {!isWriting ? (
                        <p className="draft-note draft-foot-note">
                          这是 AI 写的草稿，还没有写进正文。点“采纳为正文”才会成为这一章的正式内容并存档。
                        </p>
                      ) : null}
                    </section>
                  ) : null}
                  { }
                  <div className="paper-body" hidden={showingDraft}>
                    {chapter.outline ? (
                      <details
                        className="chapter-outline chapter-outline-details"
                        key={`${chapter.chapterId}-${done ? "done" : "draft"}`}
                        open={!done && (desktopLayout || !hasText)}
                      >
                        <summary className="chapter-outline-summary">
                          <span className="chapter-outline-label">章纲 · 必须发生的事</span>
                          <span className="chapter-outline-preview">{chapter.outline}</span>
                        </summary>
                        <div className="chapter-outline-body">
                          <p className="chapter-outline-text">{chapter.outline}</p>
                          {chapter.emotion ? (
                            <span className="chapter-outline-emotion">情绪：{chapter.emotion}</span>
                          ) : null}
                        </div>
                      </details>
                    ) : (
                      <div className="chapter-outline is-empty">
                        <span className="chapter-outline-label">这一章还没有章纲</span>
                        <p className="chapter-outline-text">
                          AI 不会在没有章纲时开始写。先到
                          <Link to={`/books/${bookId}/framework`}>框架</Link>
                          里写清楚这一章必须发生什么。
                        </p>
                      </div>
                    )}
                    {!showingDraft && selection ? (
                      <Suspense fallback={null}>
                        <SelectionAiPopover
                          bookId={bookId}
                          chapterId={currentChapterId}
                          getBaseVersion={() => versionRef.current || chapter.version}
                          selection={selection}
                          configured={configured}
                          ensureSaved={flush}
                          onClearSelection={() => setSelection(null)}
                          onChecklistCreated={(id) => {
                            setDrawer(null);
                            setChecklistId(id);
                          }}
                        />
                      </Suspense>
                    ) : null}
                    <ChapterReviewPanel
                      bookId={bookId}
                      lineId={lineId}
                      chapterId={currentChapterId}
                      proposalId={null}
                      canReview={configured && hasText}
                      target="body"
                      active={!showingDraft}
                      openSignal={reviewOpenSignal}
                      contentKey={`${chapter.chapterId}-${editorKey}-${chapter.version}`}
                      dockContainer={reviewDockHost}
                      beforeRevise={flush}
                      onChecklist={(id) => {
                        setDrawer(null);
                        setChecklistId(id);
                      }}
                    >
                      <EditorLoreReferences cards={loreCards} onSelect={(ids) => { setSelectedLoreIds(ids); setDrawer("lore"); }}>
                        <ChapterEditor
                          key={`${chapter.chapterId}-${editorKey}`}
                          initialText={chapter.text}
                          activeSelection={!showingDraft && selection ? { from: selection.from, to: selection.to } : null}
                          onChange={handleEditorChange}
                          composingRef={autosave.composingRef}
                          onSelectionChange={setSelection}
                        />
                      </EditorLoreReferences>
                    </ChapterReviewPanel>
                  </div>
                </div>
              </div>
              <div className="paper-review-dock-host" ref={setReviewDockHost} />
            </div>

            <div className="paper-foot">
              <span>
                {showingDraft
                  ? <DraftWordCount {...draftSource} />
                  : <EditorWordCountLabel store={liveMetaStore} formatCount={formatCount} />}
              </span>
              <span>
                {showingDraft
                  ? isWriting
                    ? "文字逐字出现，随时可以停止"
                    : "采纳后才成为正文并存档"
                  : done
                    ? "这一章已标为写完"
                    : "自动保存 · 关掉页面前会再存一次"}
              </span>
            </div>
          </section>
        </ResponsiveWritingRoom>
      </main>

      {drawer && !(desktopLayout && referencesOpen) ? (
        <>
          <div className="drawer-backdrop" onClick={() => setDrawer(null)} aria-hidden="true" />
          <aside
            className="drawer"
            role="dialog"
            aria-modal="true"
            aria-label={
              drawer === "chapters" ? "章节" : referencesOpen ? "资料" : drawer === "chat" ? "对话" : "存档记录"
            }
          >
            <div className="drawer-body drawer-body-flush">
              {drawer === "chapters"
                ? renderChapterRail(true)
                : referencesOpen
                  ? renderLoreRail(true)
                  : drawer === "chat"
                    ? <div className="writing-chat-drawer">
                        <button type="button" className="btn btn-quiet" onClick={() => setDrawer(null)}>关闭对话</button>
                        {renderChat()}
                      </div>
                    : renderArchiveRail(true)}
            </div>
          </aside>
        </>
      ) : null}
      <Modal
        open={confirmDiscardOpen}
        title="丢掉这份草稿"
        onClose={() => setConfirmDiscardOpen(false)}
      >
        <div className="stack">
          <p className="hint">正文不会变，但这份草稿以后不再显示。</p>
          <div className="modal-actions">
            <button type="button" className="btn btn-outline" onClick={() => setConfirmDiscardOpen(false)}>
              取消
            </button>
            <button type="button" className="btn btn-danger" onClick={() => void discardDraft()} disabled={adopting}>
              {adopting ? <span className="spinner" /> : null}
              确认丢弃
            </button>
          </div>
        </div>
      </Modal>
      {continuity.renderModals()}
      {versionsPanel.renderModals()}
      {batchOpen ? <Suspense fallback={null}><BatchWriteModal open={batchOpen} bookId={bookId} lineId={lineId} chapters={chapters.map((c, idx) => ({ id: c.id, number: idx + 1, title: c.title, status: c.status, hasOutline: Boolean((c.outline ?? "").trim()) }))} defaultStartChapterId={chapter.chapterId} onClose={() => setBatchOpen(false)} onSubmitBatch={prewriteBatch.startBatchWrite} /></Suspense> : null}
      {originalityOpen ? <Suspense fallback={null}><OriginalityCheckModal open={originalityOpen} bookId={bookId} lineId={lineId} chapterId={chapter.chapterId} chapterTitle={chapter.title} source={{ stream, snapshot: paperView === "draft" ? snapshot : chapter.text }} onClose={() => setOriginalityOpen(false)} onLocateHit={(_hit, targetChapterId) => { setOriginalityOpen(false); if (targetChapterId && targetChapterId !== chapter.chapterId) void selectChapter(targetChapterId); }} /></Suspense> : null}
      {betaReaderOpen ? <Suspense fallback={null}><BetaReaderDrawer open={betaReaderOpen} onClose={() => setBetaReaderOpen(false)} bookId={bookId} lineId={lineId} chapterId={chapter.chapterId} chapterTitle={chapter.title} genreId={book.genre} contentKey={`${chapter.chapterId}-${editorKey}-${chapter.version}`} chapters={chapters.map((c, idx) => ({ id: c.id, title: c.title, chapterNumber: idx + 1 }))} beforeStart={flush} onLocateAnchor={() => { if (paperView === "draft") setPaperView("body"); }} onSelectChapter={(id) => { setBetaReaderOpen(false); void selectChapter(id); }} /></Suspense> : null}
      {aiTraceOpen ? <Suspense fallback={null}><AiTraceDrawer open={aiTraceOpen} onClose={() => setAiTraceOpen(false)} bookId={bookId} lineId={lineId} chapterId={chapter.chapterId} chapterTitle={chapter.title} contentKey={`${chapter.chapterId}-${editorKey}-${chapter.version}`} beforeScan={flush} onLocateAnchor={() => { if (paperView === "draft") setPaperView("body"); }} onChecklistCreated={(cl) => { setAiTraceOpen(false); setChecklistId(cl.id); }} onSelectChapter={(id) => { setAiTraceOpen(false); void selectChapter(id); }} /></Suspense> : null}
    </div>
  );
}
