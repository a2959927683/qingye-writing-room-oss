import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { StoryLine } from "../../../shared/story-lines";
import { StoryLineOpenedNotice, StoryLinesPanel } from "../lines/StoryLinesPanel";
import {
  deleteBookLine,
  listBookLines,
  renameBookLine,
  setBookOfficialLine,
  stayBookLine,
  switchBookLine,
  type LineListEntry,
} from "../lines/lines-api";
import { useWritingPresence } from "../presence/useWritingPresence";
import type { WritingPhonePane, WritingTabletRail } from "../mobile/ResponsiveWritingRoom";
import { getDeviceId } from "../../lib/api";
import { getCachedLines, rememberLines } from "../../lib/book-cache";
import { useBookEvents } from "../../lib/events";

interface UseWritingRoomLayoutOptions {
  bookId: string;
  lineId: string;
  setLineId: (lineId: string) => void;
  chapterId: string | null;
  textRef: RefObject<string>;
  chapterVersion?: string;
  bodyVisible: boolean;
  beforeSwitchLine: () => Promise<boolean>;
  onSwitchReload: (nextLineId: string) => void;
  onErrorNotice: (message: string) => void;
  onOpenCompare?: () => void;
  onStayConflict?: (lineId: string) => void;
}

export function useWritingRoomLayout({
  bookId,
  lineId,
  setLineId,
  chapterId,
  textRef,
  chapterVersion,
  bodyVisible,
  beforeSwitchLine,
  onSwitchReload,
  onErrorNotice,
  onOpenCompare,
  onStayConflict,
}: UseWritingRoomLayoutOptions) {
  const [phonePane, setPhonePane] = useState<WritingPhonePane>("paper");
  const [tabletRail, setTabletRail] = useState<WritingTabletRail | null>(null);
  const [lines, setLines] = useState<LineListEntry[]>(() => getCachedLines(bookId));
  const [linesRefreshKey, setLinesRefreshKey] = useState(0);
  const [openedNotice, setOpenedNotice] = useState<StoryLine | null>(null);
  const [requestedDelete, setRequestedDelete] = useState<StoryLine | null>(null);
  const [dismissedAnchorKey, setDismissedAnchorKey] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLines(getCachedLines(bookId));
  }, [bookId]);

  const refreshLines = useCallback(async () => {
    try {
      const next = await listBookLines(bookId);
      if (mountedRef.current) {
        rememberLines(bookId, next);
        setLines(next);
      }
    } catch {

    }
  }, [bookId]);

  useEffect(() => {
    void refreshLines();
  }, [refreshLines, lineId, linesRefreshKey]);

  const { paperScrollRef, anchorMissing } = useWritingPresence({
    bookId,
    lineId,
    chapterId,
    textRef,
    textVersion: chapterVersion,
    bodyVisible,
  });

  const anchorNoticeKey = `${lineId}:${chapterId ?? ""}:${chapterVersion ?? ""}`;
  const showAnchorMissing = anchorMissing && dismissedAnchorKey !== anchorNoticeKey;

  const notifyOpenedLine = useCallback((line: StoryLine) => {
    setOpenedNotice(line);
    setLinesRefreshKey((key) => key + 1);
  }, []);

  const handleLineRedirect = useCallback((nextLineId: string, opened?: StoryLine) => {
    if (opened) setOpenedNotice(opened);
    setLinesRefreshKey((key) => key + 1);
    if (nextLineId && nextLineId !== lineId) {
      setLineId(nextLineId);
      onSwitchReload(nextLineId);
    }
  }, [lineId, onSwitchReload, setLineId]);

  useBookEvents({
    bookId,
    lineId,
    onEvent: (event) => {
      if (event.kind === "line") {
        setLinesRefreshKey((key) => key + 1);
        const action = event.data.action;
        if (action === "opened" && event.data.line && typeof event.data.line === "object") {
          const opened = event.data.line as StoryLine;
          setOpenedNotice(opened);
        } else if (action === "confirm_delete") {
          const requestedDevice = typeof event.data.deviceId === "string" ? event.data.deviceId : "";
          if (requestedDevice && requestedDevice !== getDeviceId()) return;
          const targetId = typeof event.data.lineId === "string" ? event.data.lineId : "";
          const targetName = typeof event.data.lineName === "string" ? event.data.lineName : "剧情线";
          if (targetId) {
            const matched = lines.find((item) => item.id === targetId);
            setRequestedDelete(matched ?? {
              id: targetId,
              bookId,
              name: targetName,
              sourceLineId: typeof event.data.sourceLineId === "string" ? event.data.sourceLineId : null,
              sourceCommit: null,
              forkChapterId: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              deletedAt: null,
            });
          }
        } else if (action === "deleted" && event.data.lineId === lineId) {
          onSwitchReload(lineId);
        }
      }
      if (event.kind === "presence" && event.data.action === "line_changed") {
        const nextLineId = typeof event.data.lineId === "string" ? event.data.lineId : "";
        if (nextLineId && nextLineId !== lineId) {
          setLineId(nextLineId);
          onSwitchReload(nextLineId);
        }
      }
    },
    onResync: () => {
      setLinesRefreshKey((key) => key + 1);
    },
  });

  const handleSwitchLine = useCallback(async (targetLineId: string) => {
    const ok = await beforeSwitchLine();
    if (!ok) {
      onErrorNotice("正文还没存好，先完成保存再切线");
      throw new Error("正文还没存好，先完成保存再切线");
    }
    const line = await switchBookLine(bookId, targetLineId);
    setOpenedNotice(null);
    setLineId(line.id);
    setLinesRefreshKey((key) => key + 1);
    onSwitchReload(line.id);
    return line;
  }, [beforeSwitchLine, bookId, onErrorNotice, onSwitchReload, setLineId]);

  const handleRenameLine = useCallback(async (targetLineId: string, name: string) => {
    const line = await renameBookLine(bookId, targetLineId, name);
    setOpenedNotice((current) => current?.id === line.id ? line : current);
    setLinesRefreshKey((key) => key + 1);
    return line;
  }, [bookId]);

  const handleDeleteLine = useCallback(async (targetLineId: string, confirmed: true) => {
    const fallback = await deleteBookLine(bookId, targetLineId, confirmed);
    setOpenedNotice((current) => current?.id === targetLineId ? null : current);
    setLinesRefreshKey((key) => key + 1);
    if (targetLineId === lineId) {
      setLineId(fallback);
      onSwitchReload(fallback);
    }
    return fallback;
  }, [bookId, lineId, onSwitchReload, setLineId]);

  const handleStayLine = useCallback(async (targetLineId: string) => {
    if (!await beforeSwitchLine()) throw new Error("正文尚未保存，请先处理后再合线");
    const sourceLineId = await stayBookLine(bookId, targetLineId);
    setOpenedNotice(null);
    setLineId(sourceLineId);
    setLinesRefreshKey((key) => key + 1);
    onSwitchReload(sourceLineId);
    return sourceLineId;
  }, [beforeSwitchLine, bookId, onSwitchReload, setLineId]);

  const handleSetOfficial = useCallback(async (targetLineId: string) => {
    const res = await setBookOfficialLine(bookId, targetLineId);
    setLinesRefreshKey((key) => key + 1);
    return res;
  }, [bookId]);

  const clearRequestedDelete = useCallback(() => setRequestedDelete(null), []);
  const activeLineName = lines.find((item) => item.id === lineId)?.name;

  const lineControl: ReactNode = (
    <StoryLinesPanel
      activeLineId={lineId}
      activeLineName={activeLineName}
      refreshKey={linesRefreshKey}
      requestedDelete={requestedDelete ?? undefined}
      onDeleteRequestHandled={clearRequestedDelete}
      list={() => listBookLines(bookId)}
      switchTo={handleSwitchLine}
      rename={handleRenameLine}
      setOfficial={handleSetOfficial}
      onOpenCompare={onOpenCompare}
      deleteLine={handleDeleteLine}
    />
  );

  const lineNoticeBanner: ReactNode = openedNotice ? (
    <StoryLineOpenedNotice
      line={openedNotice}
      onStay={handleStayLine}
      onStayConflict={onStayConflict}
      onDismiss={() => setOpenedNotice(null)}
    />
  ) : null;

  const anchorMissingBanner: ReactNode = showAnchorMissing ? (
    <div className="conflict-banner notice-banner" role="status">
      <span>原文已改动，找不到上次看到的那一段，已为你停在章首。</span>
      <span className="spacer" />
      <button
        type="button"
        className="btn btn-sm btn-quiet"
        onClick={() => setDismissedAnchorKey(anchorNoticeKey)}
      >
        关闭提示
      </button>
    </div>
  ) : null;

  return {
    phonePane,
    setPhonePane,
    tabletRail,
    setTabletRail,
    paperScrollRef,
    lineControl,
    lineNoticeBanner,
    anchorMissingBanner,
    notifyOpenedLine,
    handleLineRedirect,
  };
}
