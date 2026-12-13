import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { BranchWriteSessionView, BranchWriteStatus, ChapterSyncStateView, Framework, WriteTask } from "../../../shared/types";
import { joinContinuation } from "../../../shared/text";
import { fetchForeshadowing } from "../foreshadowing/foreshadowing-api";
import { fetchSyncStates } from "../diagnostics/diagnostics-api";
import { fetchBranchSession, startBranchWriteApi } from "./branch-write-api";
import { BranchModeToggle, BranchWritingPanel } from "./BranchWritingControls";
import "../diagnostics/diagnostics.css";

const ForeshadowingModal = lazy(async () => ({ default: (await import("../foreshadowing/ForeshadowingModal")).ForeshadowingModal }));
const ConsistencyCheckModal = lazy(async () => ({ default: (await import("../diagnostics/ConsistencyCheckModal")).ConsistencyCheckModal }));
const ChapterDriftModal = lazy(async () => ({ default: (await import("../diagnostics/ChapterDriftModal")).ChapterDriftModal }));

interface UseWritingRoomContinuityArgs {
  bookId: string;
  lineId: string;
  chapterId: string | undefined;
  framework: Framework | null;
  configured: boolean;
  onStartNormalWrite: (options?: { fresh?: boolean; confirm?: boolean }) => Promise<void>;
  onRefreshDraft: () => Promise<void>;
  onRefreshFramework: () => Promise<void>;
  onSelectChapter: (chapterId: string) => Promise<boolean>;
  onLineRedirect: (lineId: string, openedLine: unknown) => void;
  onShowToast: (msg: string, kind?: "info" | "success" | "error") => void;
}

export function useWritingRoomContinuity({
  bookId,
  lineId,
  chapterId,
  framework,
  configured,
  onStartNormalWrite,
  onRefreshDraft,
  onRefreshFramework,
  onSelectChapter,
  onLineRedirect,
  onShowToast,
}: UseWritingRoomContinuityArgs) {
  const [branchEnabled, setBranchEnabled] = useState(false);
  const [branchSession, setBranchSession] = useState<BranchWriteSessionView | null>(null);
  const [branchLiveText, setBranchLiveText] = useState("");
  const [branchError, setBranchError] = useState<string | null>(null);
  const [branchStarting, setBranchStarting] = useState(false);
  const [branchConfirm, setBranchConfirm] = useState<{ message: string; finishPrevious?: string; fresh?: boolean } | null>(null);

  const [syncStates, setSyncStates] = useState<ChapterSyncStateView[]>([]);
  const [fshMeta, setFshMeta] = useState<{ loaded: boolean; enabled: boolean; label: string; overdueCount: number }>({
    loaded: false,
    enabled: false,
    label: "",
    overdueCount: 0,
  });

  const [fshOpen, setFshOpen] = useState(false);
  const [consistencyOpen, setConsistencyOpen] = useState(false);
  const [driftChapterId, setDriftChapterId] = useState<string | null>(null);
  const [rewriteTarget, setRewriteTarget] = useState<string | null>(null);
  useEffect(() => {
    if (!rewriteTarget) return;
    setRewriteTarget(null);
    if (chapterId === rewriteTarget) void onStartNormalWrite({ fresh: true });
  }, [chapterId, rewriteTarget, onStartNormalWrite]);

  const activeBranchTaskRef = useRef<string | null>(null);
  const branchStageRef = useRef<BranchWriteStatus | null>(null);
  const branchBaseRef = useRef<string>("");
  const branchStreamRawRef = useRef<string>("");
  const syncSeqRef = useRef(0);
  useEffect(() => {
    activeBranchTaskRef.current = branchSession?.taskId ?? null;
    branchStageRef.current = branchSession?.status ?? null;
  }, [branchSession?.taskId, branchSession?.status]);

  const refreshSyncStates = useCallback(async (targetLineId?: string) => {
    const seq = ++syncSeqRef.current;
    try {
      const states = await fetchSyncStates(bookId, targetLineId ?? lineId);
      if (seq === syncSeqRef.current) setSyncStates(states);
    } catch {

    }
  }, [bookId, lineId]);

  const refreshForeshadowingMeta = useCallback(async () => {
    try {
      const res = await fetchForeshadowing(bookId, { lineId });
      setFshMeta({
        loaded: true,
        enabled: res.enabled,
        label: res.label || "伏笔",
        overdueCount: res.items.filter((i) => i.status === "open" && i.overdue).length,
      });
    } catch {

    }
  }, [bookId, lineId]);

  const refreshBranchSession = useCallback(async () => {
    if (!chapterId) {
      activeBranchTaskRef.current = null;
      branchStageRef.current = null;
      branchBaseRef.current = "";
      branchStreamRawRef.current = "";
      setBranchSession(null);
      return;
    }
    try {
      const session = await fetchBranchSession(bookId, chapterId, lineId);
      activeBranchTaskRef.current = session?.taskId ?? null;
      branchStageRef.current = session?.status ?? null;
      setBranchSession(session);
      if (session?.status === "writing_stage2") {
        branchBaseRef.current = session.partialText || "";
        if (!branchStreamRawRef.current) {
          setBranchLiveText(session.partialText || "");
        }
      } else {
        branchBaseRef.current = "";
        branchStreamRawRef.current = "";
        setBranchLiveText(session?.partialText ?? "");
      }
    } catch {
      activeBranchTaskRef.current = null;
      branchStageRef.current = null;
      branchBaseRef.current = "";
      branchStreamRawRef.current = "";
      setBranchSession(null);
    }
  }, [bookId, lineId, chapterId]);

  const roomReady = Boolean(chapterId);
  useEffect(() => {
    if (!roomReady) return;
    void refreshSyncStates();
    void refreshForeshadowingMeta();
  }, [roomReady, refreshSyncStates, refreshForeshadowingMeta]);

  useEffect(() => {
    setBranchError(null);
    setBranchConfirm(null);
    void refreshBranchSession();
  }, [refreshBranchSession]);

  const driftedMap = useMemo(() => {
    const map = new Map<string, ChapterSyncStateView>();
    for (const s of syncStates) {
      if (s.drifted) map.set(s.chapterId, s);
    }
    return map;
  }, [syncStates]);

  const handleBookEvent = useCallback(
    (kind: string, data: Record<string, unknown>) => {

      const pendingDraft = kind === "proposal" && data.kind === "chapter_draft" &&
        !data.status && typeof data.chapterId === "string";
      if (kind === "diagnostics" || kind === "framework" || kind === "manuscript" || (kind === "proposal" && !pendingDraft)) {
        void refreshSyncStates();
      }
      if (kind === "foreshadowing" || kind === "framework") {
        void refreshForeshadowingMeta();
      }
      if (kind === "task") {
        const isBranch = data.taskKind === "branch_write" ||
          data.kind === "branch_write" ||
          (typeof data.taskId === "string" && data.taskId === activeBranchTaskRef.current);
        if (isBranch && data.chapterId === chapterId) {
          const status = data.status as WriteTask["status"] | "choosing" | "completed" | undefined;
          const delta = typeof data.delta === "string" ? data.delta : "";
          if (status === "running" && delta) {
            branchStreamRawRef.current += delta;
            if (branchStageRef.current === "writing_stage2") {
              const base = branchBaseRef.current;
              const raw = branchStreamRawRef.current;
              setBranchLiveText(base ? joinContinuation(base, raw) : raw);
            } else {
              setBranchLiveText(branchStreamRawRef.current);
            }
          } else if (status !== "running") {
            branchStreamRawRef.current = "";
            void refreshBranchSession().then(() => {
              if (status === "completed") {
                void onRefreshDraft();
              }
            });
          }
        }
      }
    },
    [chapterId, refreshSyncStates, refreshForeshadowingMeta, refreshBranchSession, onRefreshDraft],
  );

  const startBranch = useCallback(
    async (options: { confirm?: boolean; finishPrevious?: string; fresh?: boolean } = {}) => {
      if (!chapterId || !configured || branchStarting) return;
      setBranchStarting(true);
      setBranchError(null);
      setBranchConfirm(null);
      branchStageRef.current = "writing_stage1";
      branchBaseRef.current = "";
      branchStreamRawRef.current = "";
      setBranchLiveText("");
      try {
        const res = await startBranchWriteApi(bookId, chapterId, options, lineId);
        if (res.lineId && res.lineId !== lineId && "openedLine" in res) {
          onLineRedirect(res.lineId, (res as { openedLine?: unknown }).openedLine);
        }
        if (!res.ok) {
          if (res.needsConfirm && res.message) {
            setBranchConfirm({ message: `${res.message}。要接着写吗？`, finishPrevious: res.finishPrevious, fresh: options.fresh });
            return;
          }
          setBranchError(res.error?.message || "启动边写边选失败");
          return;
        }
        void onRefreshFramework();
        if (res.session) {
          activeBranchTaskRef.current = res.session.taskId ?? null;
          setBranchSession(res.session);
        }
      } catch (err) {
        setBranchError(err instanceof Error ? err.message : "启动边写边选失败");
      } finally {
        setBranchStarting(false);
      }
    },
    [bookId, lineId, chapterId, configured, branchStarting, onLineRedirect, onRefreshFramework],
  );

  const renderToolbarItems = (): ReactNode => (
    <>
      <BranchModeToggle
        enabled={branchEnabled}
        disabled={branchStarting || branchSession?.status === "writing_stage1" || branchSession?.status === "writing_stage2"}
        onToggle={(next) => setBranchEnabled(next)}
      />
      {fshMeta.enabled ? (
        <button
          type="button"
          className="btn btn-sm toolbar-tool"
          onClick={() => setFshOpen(true)}
        >
          {fshMeta.label}
          {fshMeta.overdueCount > 0 ? <span className="toolbar-badge is-warning">{fshMeta.overdueCount} 超期</span> : null}
        </button>
      ) : null}
      <button
        type="button"
        className="btn btn-sm toolbar-tool"
        onClick={() => setConsistencyOpen(true)}
      >
        一致性检查
      </button>
      {chapterId && driftedMap.has(chapterId) ? (
        <button
          type="button"
          className="chapter-drift-badge"
          onClick={() => setDriftChapterId(chapterId)}
        >
          框架与正文需确认
        </button>
      ) : null}
    </>
  );

  const renderBranchSection = (): ReactNode => (
    <>
      {branchError ? (
        <div className="conflict-banner" role="alert">
          <span>{branchError}</span>
          <span className="spacer" />
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setBranchError(null)}>
            关闭
          </button>
        </div>
      ) : null}
      {branchConfirm ? (
        <div className="conflict-banner" role="status">
          <span>{branchConfirm.message}</span>
          <span className="spacer" />
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void startBranch({
            confirm: true, finishPrevious: branchConfirm.finishPrevious, fresh: branchConfirm.fresh,
          })}>
            {branchConfirm.finishPrevious ? "确认完稿并接着写" : "仍然接着写"}
          </button>
          <button type="button" className="btn btn-sm btn-quiet" onClick={() => setBranchConfirm(null)}>
            取消
          </button>
        </div>
      ) : null}
      <BranchWritingPanel
        bookId={bookId}
        lineId={lineId}
        session={branchSession}
        liveText={branchLiveText}
        onSessionUpdated={(next) => {
          activeBranchTaskRef.current = next?.taskId ?? null;
          branchStageRef.current = next?.status ?? null;
          setBranchSession(next);
          if (next?.status === "writing_stage2") {
            branchBaseRef.current = next.partialText || "";
            branchStreamRawRef.current = "";
            setBranchLiveText(next.partialText || "");
          } else {
            branchBaseRef.current = "";
            branchStreamRawRef.current = "";
            if (next?.partialText) setBranchLiveText(next.partialText);
          }
          if (next?.status === "completed") void onRefreshDraft();
        }}
        onProposalCreated={() => {
          void onRefreshDraft();
          onShowToast("已转为待采纳草稿，可在草稿区查看或采纳", "success");
        }}
        onRestartStage1={() => void startBranch({ fresh: true })}
      />
    </>
  );

  const renderModals = (): ReactNode => (
    <Suspense fallback={null}>
      {framework && fshOpen ? (
        <ForeshadowingModal
          open
          label={fshMeta.label}
          bookId={bookId}
          lineId={lineId}
          framework={framework}
          currentChapterId={chapterId}
          onJumpChapter={(targetChId) => {
            setFshOpen(false);
            void onSelectChapter(targetChId);
          }}
          onClose={() => {
            setFshOpen(false);
            void refreshForeshadowingMeta();
          }}
        />
      ) : null}
      {consistencyOpen ? (
        <ConsistencyCheckModal
          open
          bookId={bookId}
          lineId={lineId}
          onJumpChapter={(targetChId) => void onSelectChapter(targetChId)}
          onChanged={() => {
            void onRefreshDraft();
            void refreshSyncStates();
          }}
          onClose={() => setConsistencyOpen(false)}
        />
      ) : null}
      {driftChapterId ? (
        <ChapterDriftModal
          open
          bookId={bookId}
          lineId={lineId}
          chapterId={driftChapterId}
          onClose={() => setDriftChapterId(null)}
          onResolved={() => {
            void refreshSyncStates();
            void onRefreshFramework();
          }}
          onRewriteFromOutline={(targetChId) => {
            if (targetChId === chapterId) {
              void onStartNormalWrite({ fresh: true });
            } else {
              void onSelectChapter(targetChId).then((opened) => {
                if (opened) setRewriteTarget(targetChId);
              });
            }
          }}
          onOpenConsistencyCheck={() => setConsistencyOpen(true)}
        />
      ) : null}
    </Suspense>
  );

  return {
    branchEnabled,
    setBranchEnabled,
    branchStarting,
    branchActive: branchSession?.status === "writing_stage1" || branchSession?.status === "writing_stage2",
    branchToggleDisabled: branchStarting || branchSession?.status === "writing_stage1" || branchSession?.status === "writing_stage2",
    fshMeta,
    openFsh: () => setFshOpen(true),
    openConsistency: () => setConsistencyOpen(true),
    driftedMap,
    openDriftModal: (chId: string) => setDriftChapterId(chId),
    startBranch,
    handleBookEvent,
    refreshSyncStates,
    renderToolbarItems,
    renderBranchSection,
    renderModals,
  };
}
