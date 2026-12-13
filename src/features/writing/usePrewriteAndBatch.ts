import { useCallback, useEffect, useRef, useState } from "react";
import type { BatchWriteJobView, PrewriteStatusView } from "../../../shared/types";
import { api, errorMessage, jsonBody } from "../../lib/api";
import { useBookEvents, type BookEvent } from "../../lib/events";

function withLineQuery(path: string, params: Record<string, string | undefined> = {}): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) qs.set(key, value);
  }
  const encoded = qs.toString();
  return encoded ? `${path}?${encoded}` : path;
}

export async function touchPrewriteApi(
  bookId: string,
  chapterId: string,
  lineId?: string,
): Promise<PrewriteStatusView> {
  const { prewrite } = await api<{ prewrite: PrewriteStatusView }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/chapters/${encodeURIComponent(chapterId)}/prewrite/touch`, {
      line: lineId,
    }),
    { method: "POST", body: jsonBody({}) },
  );
  return prewrite;
}

export async function fetchPrewriteStatusApi(
  bookId: string,
  anchorChapterId?: string | null,
  lineId?: string,
): Promise<PrewriteStatusView> {
  const { prewrite } = await api<{ prewrite: PrewriteStatusView }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/prewrite/status`, {
      anchorChapterId: anchorChapterId ?? undefined,
      line: lineId,
    }),
  );
  return prewrite;
}

export async function cancelPrewriteApi(
  bookId: string,
  targetChapterId: string,
  lineId?: string,
): Promise<PrewriteStatusView> {
  const { prewrite } = await api<{ prewrite: PrewriteStatusView }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/prewrite/${encodeURIComponent(targetChapterId)}/cancel`, {
      line: lineId,
    }),
    { method: "POST", body: jsonBody({}) },
  );
  return prewrite;
}

export async function startBatchWriteApi(
  bookId: string,
  input: {
    startChapterId: string;
    endChapterId: string;
    skipDone?: boolean;
    skipWithBody?: boolean;
  },
  lineId?: string,
): Promise<BatchWriteJobView> {
  const { job } = await api<{ job: BatchWriteJobView }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/batch-write`, { line: lineId }),
    { method: "POST", body: jsonBody(input) },
  );
  return job;
}

export async function fetchActiveBatchWriteApi(
  bookId: string,
  lineId?: string,
): Promise<{ job: BatchWriteJobView | null; recentJobs: BatchWriteJobView[] }> {
  return api<{ job: BatchWriteJobView | null; recentJobs: BatchWriteJobView[] }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/batch-write/active`, { line: lineId }),
  );
}

export async function pauseBatchWriteApi(
  bookId: string,
  jobId: string,
  lineId?: string,
): Promise<BatchWriteJobView> {
  const { job } = await api<{ job: BatchWriteJobView }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/batch-write/${encodeURIComponent(jobId)}/pause`, {
      line: lineId,
    }),
    { method: "POST", body: jsonBody({}) },
  );
  return job;
}

export async function resumeBatchWriteApi(
  bookId: string,
  jobId: string,
  lineId?: string,
): Promise<BatchWriteJobView> {
  const { job } = await api<{ job: BatchWriteJobView }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/batch-write/${encodeURIComponent(jobId)}/resume`, {
      line: lineId,
    }),
    { method: "POST", body: jsonBody({}) },
  );
  return job;
}

export async function cancelBatchWriteApi(
  bookId: string,
  jobId: string,
  lineId?: string,
): Promise<BatchWriteJobView> {
  const { job } = await api<{ job: BatchWriteJobView }>(
    withLineQuery(`/api/books/${encodeURIComponent(bookId)}/batch-write/${encodeURIComponent(jobId)}/cancel`, {
      line: lineId,
    }),
    { method: "POST", body: jsonBody({}) },
  );
  return job;
}

function sendLocalNotification(title: string, body: string): void {
  if (typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;
  try {
    new Notification(title, { body });
  } catch {

  }
}

export interface InAppBatchNotice {
  id: number;
  message: string;
  kind: "info" | "success" | "error";
  chapterId?: string | null;
  jobId?: string | null;
}

export interface UsePrewriteAndBatchOptions {
  bookId: string;
  lineId?: string;
  chapterId?: string | null;
  isReadOnlyArchiveOrLine?: boolean;
  prewriteEnabled?: boolean;
  touchDebounceMs?: number;
  onToast?: (message: string, kind?: "info" | "success" | "error") => void;
  onDraftUpdated?: (chapterId: string) => void;
}

export interface UsePrewriteAndBatchResult {
  prewrite: PrewriteStatusView | null;
  batchJob: BatchWriteJobView | null;
  recentBatchJobs: BatchWriteJobView[];
  prewriteBusy: boolean;
  batchBusy: boolean;
  inAppNotice: InAppBatchNotice | null;
  dismissNotice: () => void;
  touchPrewrite: (targetChapterId?: string) => Promise<PrewriteStatusView | null>;
  refreshPrewriteStatus: (anchorChapterId?: string | null) => Promise<void>;
  cancelPrewrite: (targetChapterId: string) => Promise<void>;
  clearPrewriteForChapter: (targetChapterId: string) => void;
  refreshBatchActive: () => Promise<void>;
  startBatchWrite: (input: {
    startChapterId: string;
    endChapterId: string;
    skipDone?: boolean;
    skipWithBody?: boolean;
  }) => Promise<BatchWriteJobView>;
  pauseBatchWrite: (jobId: string) => Promise<void>;
  resumeBatchWrite: (jobId: string) => Promise<void>;
  cancelBatchWrite: (jobId: string) => Promise<void>;
}

export function usePrewriteAndBatch({
  bookId,
  lineId,
  chapterId = null,
  isReadOnlyArchiveOrLine = false,
  prewriteEnabled = true,
  touchDebounceMs = 1200,
  onToast,
  onDraftUpdated,
}: UsePrewriteAndBatchOptions): UsePrewriteAndBatchResult {
  const [anchorPrewrite, setAnchorPrewrite] = useState<PrewriteStatusView | null>(null);
  const [targetPrewrites, setTargetPrewrites] = useState<Record<string, PrewriteStatusView>>({});
  const [batchJob, setBatchJob] = useState<BatchWriteJobView | null>(null);
  const [recentBatchJobs, setRecentBatchJobs] = useState<BatchWriteJobView[]>([]);
  const [prewriteBusy, setPrewriteBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [inAppNotice, setInAppNotice] = useState<InAppBatchNotice | null>(null);

  const prewriteVersion = useRef(0);
  const batchVersion = useRef(0);
  const notifiedKeys = useRef<Set<string>>(new Set());
  const noticeCounter = useRef(0);
  const callbacksRef = useRef({ onToast, onDraftUpdated });
  callbacksRef.current = { onToast, onDraftUpdated };

  const recordPrewriteState = useCallback((next: PrewriteStatusView | null) => {
    setAnchorPrewrite(next);
    if (next?.targetChapterId) {
      const targetId = next.targetChapterId;
      setTargetPrewrites((prev) => ({ ...prev, [targetId]: next }));
    }
  }, []);

  const clearPrewriteForChapter = useCallback((targetChapterId: string) => {
    setTargetPrewrites((prev) => {
      if (!Object.hasOwn(prev, targetChapterId)) return prev;
      const copy = { ...prev };
      delete copy[targetChapterId];
      return copy;
    });
    setAnchorPrewrite((prev) => (prev?.targetChapterId === targetChapterId ? null : prev));
  }, []);

  const activeTargetPrewrite = chapterId ? targetPrewrites[chapterId] : undefined;
  const prewrite =
    activeTargetPrewrite &&
    ["queued", "writing", "ready", "stale", "failed"].includes(activeTargetPrewrite.state)
      ? activeTargetPrewrite
      : anchorPrewrite;

  const pushNotice = useCallback(
    (message: string, kind: "info" | "success" | "error", meta?: { chapterId?: string | null; jobId?: string | null }) => {
      noticeCounter.current += 1;
      setInAppNotice({ id: noticeCounter.current, message, kind, ...meta });
      callbacksRef.current.onToast?.(message, kind);
    },
    [],
  );

  const inspectBatchNotifications = useCallback(
    (job: BatchWriteJobView | null) => {
      if (!job) return;
      for (const item of job.items) {
        if (item.status === "draft_ready" || item.status === "auto_adopted") {
          const key = `item:${job.id}:${item.id}:${item.status}`;
          if (!notifiedKeys.current.has(key)) {
            notifiedKeys.current.add(key);
            callbacksRef.current.onDraftUpdated?.(item.chapterId);
            const msg =
              item.status === "auto_adopted"
                ? `连写第 ${item.chapterNumber} 章已自动采纳并留存档点`
                : `连写第 ${item.chapterNumber} 章草稿已就绪，可检视采纳`;
            pushNotice(msg, "info", { chapterId: item.chapterId, jobId: job.id });
          }
        }
      }
      if (job.status === "completed") {
        const key = `job-done:${job.id}:${job.updatedAt}`;
        if (!notifiedKeys.current.has(key)) {
          notifiedKeys.current.add(key);
          const readyCount = job.items.filter((i) => i.status === "draft_ready" || i.status === "auto_adopted").length;
          const summary = `连续写章已完成（共生成 ${readyCount} 章），可逐章检视并采纳`;
          pushNotice(summary, "success", { jobId: job.id });
          sendLocalNotification("连续写章完成", summary);
        }
      }
    },
    [pushNotice],
  );

  const refreshPrewriteStatus = useCallback(
    async (anchorChapterId?: string | null) => {
      if (!bookId || isReadOnlyArchiveOrLine) {
        setAnchorPrewrite(null);
        return;
      }
      const version = ++prewriteVersion.current;
      try {
        const next = await fetchPrewriteStatusApi(bookId, anchorChapterId ?? chapterId, lineId);
        if (version !== prewriteVersion.current) return;
        recordPrewriteState(next);
      } catch {

      }
    },
    [bookId, chapterId, isReadOnlyArchiveOrLine, lineId, recordPrewriteState],
  );

  const touchPrewrite = useCallback(
    async (targetChapterId?: string): Promise<PrewriteStatusView | null> => {
      const target = targetChapterId ?? chapterId;
      if (!bookId || !target || isReadOnlyArchiveOrLine || prewriteEnabled === false) {
        return null;
      }
      const version = ++prewriteVersion.current;
      try {
        const next = await touchPrewriteApi(bookId, target, lineId);
        if (version !== prewriteVersion.current) return null;
        recordPrewriteState(next);
        return next;
      } catch {
        return null;
      }
    },
    [bookId, chapterId, isReadOnlyArchiveOrLine, lineId, prewriteEnabled, recordPrewriteState],
  );

  const cancelPrewrite = useCallback(
    async (targetChapterId: string) => {
      if (!bookId || prewriteBusy) return;
      setPrewriteBusy(true);
      try {
        const next = await cancelPrewriteApi(bookId, targetChapterId, lineId);
        recordPrewriteState(next);
        callbacksRef.current.onToast?.("已取消后台预写", "info");
      } catch (caught) {
        callbacksRef.current.onToast?.(errorMessage(caught, "取消预写失败"), "error");
      } finally {
        setPrewriteBusy(false);
      }
    },
    [bookId, lineId, prewriteBusy, recordPrewriteState],
  );

  const refreshBatchActive = useCallback(async () => {
    if (!bookId) {
      setBatchJob(null);
      setRecentBatchJobs([]);
      return;
    }
    const version = ++batchVersion.current;
    try {
      const res = await fetchActiveBatchWriteApi(bookId, lineId);
      if (version !== batchVersion.current) return;
      const activeOrLatest = res.job ?? res.recentJobs[0] ?? null;
      setBatchJob(activeOrLatest);
      setRecentBatchJobs(res.recentJobs);
    } catch {

    }
  }, [bookId, lineId]);

  useEffect(() => {
    if (!bookId) return;
    const timer = window.setTimeout(() => {
      void refreshBatchActive();
    }, 250);
    return () => window.clearTimeout(timer);
  }, [bookId, lineId, refreshBatchActive]);

  useEffect(() => {
    if (!bookId || !chapterId || isReadOnlyArchiveOrLine) {
      prewriteVersion.current += 1;
      setAnchorPrewrite(null);
      if (isReadOnlyArchiveOrLine) setTargetPrewrites({});
      return;
    }
    if (prewriteEnabled === false) {
      void refreshPrewriteStatus(chapterId);
      return;
    }
    const timer = window.setTimeout(() => {
      void touchPrewrite(chapterId);
    }, touchDebounceMs);
    return () => window.clearTimeout(timer);
  }, [bookId, chapterId, isReadOnlyArchiveOrLine, lineId, prewriteEnabled, refreshPrewriteStatus, touchDebounceMs, touchPrewrite]);

  const handleBookEvent = useCallback(
    (event: BookEvent) => {
      if (event.kind === "prewrite") {
        const payload = event.data.prewrite as PrewriteStatusView | undefined;
        if (payload && typeof payload === "object") {
          recordPrewriteState(payload);
          if (payload.state === "ready" && payload.targetChapterId) {
            const key = `prewrite-ready:${payload.targetChapterId}:${payload.proposalId ?? ""}:${payload.draftId ?? ""}`;
            if (!notifiedKeys.current.has(key)) {
              notifiedKeys.current.add(key);
              callbacksRef.current.onDraftUpdated?.(payload.targetChapterId);
              const label = payload.targetChapterNumber ? `第 ${payload.targetChapterNumber} 章` : "下一章";
              pushNotice(`已提前写好${label}，可打开对比或直接采纳`, "info", { chapterId: payload.targetChapterId });
            }
          }
        } else {
          void refreshPrewriteStatus();
        }
        return;
      }
      if (event.kind === "batch_write") {
        const payload = event.data.job as BatchWriteJobView | undefined;
        if (payload && typeof payload === "object") {
          setBatchJob(payload);
          inspectBatchNotifications(payload);
        } else {
          void refreshBatchActive().then(() => {

          });
        }
      }
    },
    [inspectBatchNotifications, pushNotice, recordPrewriteState, refreshBatchActive, refreshPrewriteStatus],
  );

  const handleResync = useCallback(() => {
    void refreshPrewriteStatus();
    void refreshBatchActive();
  }, [refreshBatchActive, refreshPrewriteStatus]);

  useBookEvents({
    bookId,
    lineId,
    enabled: Boolean(bookId),
    onEvent: handleBookEvent,
    onResync: handleResync,
  });

  const startBatchWrite = useCallback(
    async (input: {
      startChapterId: string;
      endChapterId: string;
      skipDone?: boolean;
      skipWithBody?: boolean;
    }): Promise<BatchWriteJobView> => {
      setBatchBusy(true);
      try {
        const job = await startBatchWriteApi(bookId, input, lineId);
        setBatchJob(job);
        pushNotice(`已加入连续写章队列（共 ${job.totalCount} 章）`, "success", { jobId: job.id });
        return job;
      } finally {
        setBatchBusy(false);
      }
    },
    [bookId, lineId, pushNotice],
  );

  const runBatchControl = useCallback(
    async (fn: () => Promise<BatchWriteJobView>, fallback: string) => {
      if (batchBusy) return;
      setBatchBusy(true);
      try {
        const job = await fn();
        setBatchJob(job);
      } catch (caught) {
        callbacksRef.current.onToast?.(errorMessage(caught, fallback), "error");
      } finally {
        setBatchBusy(false);
      }
    },
    [batchBusy],
  );

  return {
    prewrite,
    batchJob,
    recentBatchJobs,
    prewriteBusy,
    batchBusy,
    inAppNotice,
    dismissNotice: () => setInAppNotice(null),
    touchPrewrite,
    refreshPrewriteStatus,
    cancelPrewrite,
    clearPrewriteForChapter,
    refreshBatchActive,
    startBatchWrite,
    pauseBatchWrite: (jobId) => runBatchControl(() => pauseBatchWriteApi(bookId, jobId, lineId), "暂停连写失败"),
    resumeBatchWrite: (jobId) => runBatchControl(() => resumeBatchWriteApi(bookId, jobId, lineId), "继续连写失败"),
    cancelBatchWrite: (jobId) => runBatchControl(() => cancelBatchWriteApi(bookId, jobId, lineId), "取消连写失败"),
  };
}
