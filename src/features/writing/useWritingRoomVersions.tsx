import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  ArchiveEntry,
  DraftSpeculationItem,
  Framework,
  SourceAnnotationItem,
  SourcesListResponse,
} from "../../../shared/types";
import { api, jsonBody } from "../../lib/api";
import {
  getStayConflictDetail,
  resolveStayConflict,
  type StayConflictDetail,
} from "../lines/lines-api";
import { useDesktopShortcuts } from "../shortcuts/useDesktopShortcuts";
import { ManuscriptSearch } from "../search/ManuscriptSearch";
import { SourceAnnotationsBar } from "../sources/SourceAnnotationsBar";

const VersionCompareModal = lazy(async () => ({ default: (await import("../compare/VersionCompareModal")).VersionCompareModal }));
const ConflictMergeModal = lazy(async () => ({ default: (await import("../conflicts/ConflictMergeModal")).ConflictMergeModal }));
const SourcesPanelModal = lazy(async () => ({ default: (await import("../sources/SourcesPanelModal")).SourcesPanelModal }));
const TrashModal = lazy(async () => ({ default: (await import("../trash/TrashModal")).TrashModal }));

import type { PrepareArchive } from "../../pages/chapter-autosave";

export interface UseWritingRoomVersionsArgs {
  prepareArchive: PrepareArchive;
  bookId: string;
  lineId: string;
  chapterId: string | undefined;
  framework: Framework | null;
  draftSpeculations?: DraftSpeculationItem[];
  isWriting: boolean;
  onStopWriting: () => Promise<void> | void;
  onArchivesUpdated: (archives: ArchiveEntry[]) => void;
  onSelectChapter: (chapterId: string) => Promise<boolean>;
  onOpenChecklist: (proposalId: string) => void;
  onLineSwitched: (nextLineId: string) => void;
  onRefreshFramework: () => Promise<void> | void;
  onSwitchPanel?: (index: number) => void;
  onShowToast: (message: string, kind?: "info" | "success" | "error") => void;
}

export function useWritingRoomVersions({
  bookId,
  lineId,
  chapterId,
  framework,
  draftSpeculations,
  isWriting,
  onStopWriting,
  onArchivesUpdated,
  prepareArchive,
  onSelectChapter,
  onOpenChecklist,
  onLineSwitched,
  onRefreshFramework,
  onSwitchPanel,
  onShowToast,
}: UseWritingRoomVersionsArgs) {
  const searchRef = useRef<{ open: () => void }>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sourcesState, setSourcesState] = useState<SourcesListResponse | null>(null);
  const toolsMenuRef = useRef<HTMLDetailsElement | null>(null);

  const closeToolsMenu = (): void => {
    if (toolsMenuRef.current) toolsMenuRef.current.open = false;
  };

  const [stayConflict, setStayConflict] = useState<StayConflictDetail | null>(null);
  const [stayConflictIndex, setStayConflictIndex] = useState(0);
  const [stayResolutions, setStayResolutions] = useState<
    Record<string, { choice: "keep_source" | "use_fork" | "merged"; content?: string }>
  >({});
  const [stayBusy, setStayBusy] = useState(false);
  const [stayError, setStayError] = useState<string | null>(null);

  const refreshSources = useCallback(async () => {
    try {
      const data = await api<SourcesListResponse>(`/api/books/${bookId}/sources`);
      setSourcesState(data);
    } catch {
      setSourcesState(null);
    }
  }, [bookId]);

  const roomReady = Boolean(chapterId);
  useEffect(() => {
    if (roomReady) void refreshSources();
  }, [roomReady, refreshSources, lineId]);

  const handleQuickArchive = useCallback(async () => {
    try {
      const stamp = new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
      const prepared = await prepareArchive();
      const res = await api<{ archives: ArchiveEntry[]; alreadyCurrent?: boolean; lineId: string }>(
        `/api/books/${bookId}/archives`,
        {
          method: "POST",
          body: jsonBody({ ...prepared.params, name: `快捷存档 ${stamp}` }),
        },
      );
      if (prepared.isCurrent()) {
        onArchivesUpdated(res.archives);
        if (res.lineId !== lineId) onLineSwitched(res.lineId);
      }
      onShowToast(res.alreadyCurrent ? "当前正文与上次手动存档一致" : "已通过快捷键保存手动存档点", "success");
    } catch (caught) {
      onShowToast(caught instanceof Error ? caught.message : "快捷存档失败", "error");
    }
  }, [bookId, lineId, prepareArchive, onArchivesUpdated, onLineSwitched, onShowToast]);

  useDesktopShortcuts({
    enabled: true,
    onSearch: () => searchRef.current?.open(),
    onSaveArchive: () => {
      void handleQuickArchive();
    },
    onStopOrClose: () => {
      if (isWriting) {
        void onStopWriting();
      }
    },
    onSwitchPanel,
  });

  const openStayConflict = useCallback(
    async (conflictLineId: string) => {
      setStayError(null);
      setStayBusy(true);
      try {
        const detail = await getStayConflictDetail(bookId, conflictLineId);
        if (detail.files.length === 0) {
          onShowToast("没有检测到需要手动合并的冲突文件", "info");
          return;
        }
        setStayConflict(detail);
        setStayConflictIndex(0);
        setStayResolutions({});
      } catch (caught) {
        onShowToast(caught instanceof Error ? caught.message : "合线冲突详情读取失败", "error");
      } finally {
        setStayBusy(false);
      }
    },
    [bookId, onShowToast],
  );

  const handleConfirmStayFile = useCallback(
    async (mergedText: string, intent: "local" | "remote" | "custom") => {
      if (!stayConflict) return;
      const currentFile = stayConflict.files[stayConflictIndex];
      if (!currentFile) return;

      const nextChoice: { choice: "keep_source" | "use_fork" | "merged"; content?: string } =
        intent === "remote"
          ? { choice: "keep_source" }
          : intent === "local"
            ? { choice: "use_fork" }
            : { choice: "merged", content: mergedText };

      const nextMap = { ...stayResolutions, [currentFile.path]: nextChoice };
      setStayResolutions(nextMap);

      if (stayConflictIndex + 1 < stayConflict.files.length) {
        setStayConflictIndex((idx) => idx + 1);
        return;
      }

      setStayBusy(true);
      setStayError(null);
      try {
        const prepared = await prepareArchive();
        const result = await resolveStayConflict(bookId, stayConflict, nextMap);
        setStayConflict(null);
        setStayResolutions({});
        onShowToast("合线冲突已合并并回填到原线", "success");
        if (prepared.isCurrent()) onLineSwitched(result.lineId);
      } catch (caught) {
        setStayError(caught instanceof Error ? caught.message : "提交合并结果失败，请重试");
      } finally {
        setStayBusy(false);
      }
    },
    [bookId, prepareArchive, onLineSwitched, onShowToast, stayConflict, stayConflictIndex, stayResolutions],
  );

  const handleConfirmSourceAnnotation = useCallback(
    async (annotationId: string) => {
      try {
        await api(`/api/books/${bookId}/sources/annotations/${annotationId}`, {
          method: "PUT",
          body: jsonBody({ confirmed: true }),
        });
        await refreshSources();
        onShowToast("已核实确认该条标注", "success");
      } catch (caught) {
        onShowToast(caught instanceof Error ? caught.message : "核实确认失败", "error");
      }
    },
    [bookId, onShowToast, refreshSources],
  );

  const chapterSourceAnnotations: SourceAnnotationItem[] =
    sourcesState?.enabled && chapterId
      ? sourcesState.annotations.filter((item) => item.chapterId === chapterId)
      : [];

  const unverifiedSpeculationCount =
    sourcesState?.enabled
      ? sourcesState.annotations.filter((a) => a.kind === "speculation" && !a.confirmed).length
      : 0;

  const renderToolbarButtons = (): ReactNode => (
    <details className="reading-controls" ref={toolsMenuRef}>
      <summary className="btn btn-sm toolbar-tool">
        更多工具
        {unverifiedSpeculationCount > 0 ? (
          <span className="toolbar-badge is-warning">{unverifiedSpeculationCount}</span>
        ) : null}
      </summary>
      <div className="reading-controls-body stack-sm">
        <button
          type="button"
          className="btn btn-sm btn-quiet"
          onClick={() => {
            closeToolsMenu();
            searchRef.current?.open();
          }}
          title="全书查找替换 (Ctrl+K)"
        >
          全书搜替
        </button>
        <button
          type="button"
          className="btn btn-sm btn-quiet"
          onClick={() => {
            closeToolsMenu();
            setCompareOpen(true);
          }}
        >
          版本对比
        </button>
        {sourcesState?.enabled ? (
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            onClick={() => {
              closeToolsMenu();
              setSourcesOpen(true);
            }}
          >
            素材库
            {unverifiedSpeculationCount > 0 ? (
              <span className="toolbar-badge is-warning">{unverifiedSpeculationCount} 待核实</span>
            ) : null}
          </button>
        ) : null}
        <button
          type="button"
          className="btn btn-sm btn-quiet"
          onClick={() => {
            closeToolsMenu();
            setTrashOpen(true);
          }}
        >
          回收站
        </button>
      </div>
    </details>
  );

  const renderBanners = (): ReactNode => (
    <>
      <ManuscriptSearch ref={searchRef} bookId={bookId} chapterId={chapterId}
        parts={framework?.parts ?? []} onSelectChapter={onSelectChapter}
        onProposalCreated={onOpenChecklist} onShowToast={onShowToast} />
      {sourcesState?.enabled &&
      (chapterSourceAnnotations.length > 0 || (draftSpeculations && draftSpeculations.length > 0)) ? (
        <SourceAnnotationsBar
          annotations={chapterSourceAnnotations}
          speculations={draftSpeculations}
          onOpenManager={() => setSourcesOpen(true)}
          onConfirmAnnotation={handleConfirmSourceAnnotation}
        />
      ) : null}
    </>
  );

  const activeStayFile = stayConflict?.files[stayConflictIndex] ?? null;

  const renderModals = (): ReactNode => (
    <Suspense fallback={null}>
      {compareOpen ? (
        <VersionCompareModal
          open
          bookId={bookId}
          activeLineId={lineId}
          onClose={() => setCompareOpen(false)}
        />
      ) : null}
      {trashOpen ? (
        <TrashModal
          open
          bookId={bookId}
          onClose={() => setTrashOpen(false)}
          onChanged={() => {
            void onRefreshFramework();
          }}
        />
      ) : null}
      {sourcesState?.enabled && sourcesOpen ? (
        <SourcesPanelModal
          open
          bookId={bookId}
          chapterId={chapterId ?? null}
          onClose={() => setSourcesOpen(false)}
          onChanged={() => {
            void refreshSources();
          }}
        />
      ) : null}
      {stayConflict && activeStayFile ? (
        <ConflictMergeModal
          key={stayConflict.opId + "/" + activeStayFile.path}
          open
          title={`合线冲突合并（${stayConflictIndex + 1}/${stayConflict.files.length} · ${activeStayFile.label}）`}
          comparingLines
          wholeFileOnly={activeStayFile.isJson}
          localLabel={activeStayFile.forkDeleted ? "新分岔线（删除文件）" : "新分岔线版本"}
          remoteLabel={activeStayFile.sourceDeleted ? "原线（删除文件）" : "原线最新版本"}
          localText={activeStayFile.forkText}
          remoteText={activeStayFile.sourceText}
          busy={stayBusy}
          error={stayError}
          onClose={() => {
            if (!stayBusy) setStayConflict(null);
          }}
          onConfirm={handleConfirmStayFile}
        />
      ) : null}
    </Suspense>
  );

  return {
    openSearch: () => searchRef.current?.open(),
    openCompare: () => setCompareOpen(true),
    openTrash: () => setTrashOpen(true),
    openSources: () => setSourcesOpen(true),
    sourcesEnabled: Boolean(sourcesState?.enabled),
    unverifiedSpeculationCount,
    openStayConflict,
    refreshSources,
    renderToolbarButtons,
    renderBanners,
    renderModals,
  };
}
