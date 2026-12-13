import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Chapter, Framework, PrewriteState, PrewriteStatusView } from "../../../shared/types.js";
import { deleteChapterPrewritesForScope, getChapterPrewriteRow, getDb, getProposalRow, listChapterPrewriteRows, upsertChapterPrewriteRow, type ChapterPrewriteRow } from "../db.js";
import { registerShutdownDrainer } from "../shutdown.js";
import { isConfigured } from "./ai.js";
import { getBookSettings } from "./books.js";
import { publish, subscribePersistent, type AppEvent } from "./events.js";
import { allChapters, frameworkVersion, normalizeChapterFreedom, readFramework, type ChapterWithHook } from "./framework.js";
import { listCards } from "./lore.js";
import { readChapterBody } from "./manuscript.js";
import { chapterNumberOf, loadMemory, statusOf } from "./memory.js";
import { discardChapterDraft, markProposalStale, pendingDraftForChapter } from "./proposals.js";
import { MAIN_LINE, assertBookId, assertChapterId, assertLineId, frameworkFile, isLineActive, registerBookPurgeListener } from "./storage.js";
import { abortWriteTaskForShutdown, preemptBackgroundWrites, stopWriteTask } from "./tasks.js";
import { runQueuedChapterWrite } from "./writing.js";
import { currentTenantId, runWithTenant, tenantScopeKey } from "../tenant.js";

const DEFAULT_DEBOUNCE_MS = 3000;
const STALE_REASON = "前文或章纲已更新，原预写稿已作废";
const RESTART_CANCEL_REASON = "服务重启，后台预写已取消";
const TRIGGER_EVENT_KINDS = new Set<string>([
  "framework",
  "manuscript",
  "lore",
  "memory",
  "settings",
  "proposal",
]);

interface QueuedPrewrite {
  bookId: string;
  lineId: string;
  anchorChapterId: string;
  targetChapterId: string;
  digest: string;
}

let initialized = false;
let draining = false;
const activeBookPrewrite = new Map<string, { lineId: string; targetChapterId: string; taskId: string | null }>();
// FIFO per tenant/book. Retouching the same target replaces its request, never a different target.
const pendingBookPrewrite = new Map<string, QueuedPrewrite>();
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

function debounceKey(bookId: string, lineId: string, targetChapterId: string): string {
  return tenantScopeKey(`${bookId}::${lineId}::${targetChapterId}`);
}

function readDebounceMs(): number {
  const raw = process.env.PREWRITE_DEBOUNCE_MS;
  if (raw !== undefined) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_DEBOUNCE_MS;
}

function clearDebounceTimer(bookId: string, lineId: string, targetChapterId: string): void {
  const key = debounceKey(bookId, lineId, targetChapterId);
  const existing = debounceTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    debounceTimers.delete(key);
  }
}

function clearTimersForScope(bookId: string, lineId?: string): void {
  const prefix = tenantScopeKey(lineId ? `${bookId}::${lineId}::` : `${bookId}::`);
  for (const [key, timer] of debounceTimers.entries()) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer);
      debounceTimers.delete(key);
    }
  }
}

function readFrameworkSync(bookId: string, lineId: string): Framework {
  try {
    const raw = fs.readFileSync(frameworkFile(bookId, lineId), "utf8");
    const parsed = JSON.parse(raw) as Framework;
    if (parsed && Array.isArray(parsed.parts)) return parsed;
  } catch {

  }
  return { parts: [] };
}

function findChapterMeta(
  framework: Framework,
  chapterId: string | null,
): { number: number | null; title: string | null } {
  if (!chapterId) return { number: null, title: null };
  const chapters = allChapters(framework);
  const index = chapters.findIndex((item) => item.id === chapterId);
  if (index < 0) return { number: null, title: null };
  return { number: index + 1, title: chapters[index]!.title };
}

function normalizePrewriteState(raw: string): PrewriteState {
  switch (raw) {
    case "idle":
    case "queued":
    case "writing":
    case "ready":
    case "stale":
    case "skipped_no_outline":
    case "skipped_has_body":
    case "failed":
    case "canceled":
      return raw;
    default:
      return "idle";
  }
}

function rowToView(row: ChapterPrewriteRow, framework: Framework): PrewriteStatusView {
  const meta = findChapterMeta(framework, row.target_chapter_id);
  return {
    bookId: row.book_id,
    lineId: row.line_id,
    anchorChapterId: row.anchor_chapter_id,
    targetChapterId: row.target_chapter_id,
    targetChapterNumber: meta.number,
    targetChapterTitle: meta.title,
    state: normalizePrewriteState(row.state),
    proposalId: row.proposal_id,
    draftId: row.draft_id,
    taskId: row.task_id,
    message: row.error_message,
    updatedAt: row.updated_at,
  };
}

function idleView(
  bookId: string,
  lineId: string,
  anchorChapterId: string | null = null,
  target: { id: string; number: number; title: string } | null = null,
  message: string | null = null,
): PrewriteStatusView {
  return {
    bookId,
    lineId,
    anchorChapterId,
    targetChapterId: target?.id ?? null,
    targetChapterNumber: target?.number ?? null,
    targetChapterTitle: target?.title ?? null,
    state: "idle",
    proposalId: null,
    draftId: null,
    taskId: null,
    message,
    updatedAt: null,
  };
}

function publishPrewriteEvent(view: PrewriteStatusView): void {
  publish(
    view.bookId,
    "prewrite",
    {
      lineId: view.lineId,
      anchorChapterId: view.anchorChapterId,
      targetChapterId: view.targetChapterId,
      targetChapterNumber: view.targetChapterNumber,
      state: view.state,
      proposalId: view.proposalId,
      draftId: view.draftId,
      taskId: view.taskId,
      message: view.message,
      updatedAt: view.updatedAt,
    },
    { type: "line", lineId: view.lineId },
  );
}

function hasForegroundTask(bookId: string): boolean {
  const row = getDb()
    .prepare(
      "SELECT 1 FROM tasks WHERE book_id = ? AND kind IN ('write', 'chat') AND status IN ('queued', 'running') LIMIT 1",
    )
    .get(bookId);
  return Boolean(row);
}

function hasConflictingChapterTask(bookId: string, lineId: string, chapterId: string): boolean {
  const row = getDb()
    .prepare(
      "SELECT 1 FROM tasks WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND kind IN ('write', 'batch_write') AND status IN ('queued', 'running') LIMIT 1",
    )
    .get(bookId, lineId, chapterId);
  return Boolean(row);
}

function wordCountVersionMap(bookId: string, lineId: string): Map<string, string> {
  const rows = getDb()
    .prepare("SELECT chapter_id, version FROM chapter_word_counts WHERE book_id = ? AND line_id = ?")
    .all(bookId, lineId) as Array<{ chapter_id: string; version: string }>;
  const map = new Map<string, string>();
  for (const row of rows) {
    map.set(row.chapter_id, row.version);
  }
  return map;
}

function contextOverrideList(bookId: string, lineId: string, chapterId: string): Array<{ cardId: string; decision: string }> {
  const rows = getDb()
    .prepare(
      "SELECT card_id, decision FROM context_overrides WHERE book_id = ? AND line_id = ? AND chapter_id = ? ORDER BY card_id ASC",
    )
    .all(bookId, lineId, chapterId) as Array<{ card_id: string; decision: string }>;
  return rows.map((row) => ({ cardId: row.card_id, decision: row.decision }));
}

export async function computePrewriteDigest(
  bookId: string,
  lineId: string,
  targetChapterId: string,
): Promise<string | null> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(targetChapterId);

  const framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework) as ChapterWithHook[];
  const targetIndex = chapters.findIndex((item) => item.id === targetChapterId);
  if (targetIndex < 0) return null;

  const target = chapters[targetIndex]!;
  const priorChapters = chapters.slice(0, targetIndex);
  const versionMap = wordCountVersionMap(bookId, lineId);

  const [settings, cards, memorySnap] = await Promise.all([
    getBookSettings(bookId, lineId),
    listCards(bookId, lineId),
    loadMemory(bookId, framework, lineId),
  ]);

  const priorSummaries = priorChapters.map((ch) => ({
    id: ch.id,
    title: ch.title,
    outline: ch.outline,
    status: ch.status,
    contentVersion: versionMap.get(ch.id) ?? "",
  }));

  const loreTimestamps = cards
    .map((card) => ({ id: card.id, updatedAt: card.updatedAt, version: card.version }))
    .sort((a, b) => a.id.localeCompare(b.id));

  let activeMemoryCount = 0;
  let latestMemoryAt = "";
  for (const record of memorySnap.all) {
    if (statusOf(record) !== "active") continue;
    const chNo = chapterNumberOf(framework, record.fromChapterId);
    if (chNo < 1 || chNo > targetIndex) continue;
    activeMemoryCount += 1;
    if (record.createdAt > latestMemoryAt) {
      latestMemoryAt = record.createdAt;
    }
  }

  const payload = {
    frameworkVersion: frameworkVersion(framework),
    target: {
      id: target.id,
      title: target.title,
      outline: target.outline,
      emotion: target.emotion,
      characters: target.characters,
      hook: target.hook ?? "",
      fields: target.fields ?? null,
      freedom: normalizeChapterFreedom(target.freedom),
    },
    priorChapters: priorSummaries,
    settings: {
      styleSample: settings.styleSample,
      styleNotes: settings.styleNotes,
      targetWords: settings.targetWords,
      lookahead: settings.lookahead,
      bannedWords: settings.bannedWords,
      preferences: settings.preferences,
    },
    contextOverrides: contextOverrideList(bookId, lineId, targetChapterId),
    loreTimestamps,
    memory: {
      activeCount: activeMemoryCount,
      latestAt: latestMemoryAt,
    },
  };

  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

function purgeBookPrewrites(bookId: string, lineId?: string): void {
  clearTimersForScope(bookId, lineId);
  const prefix = tenantScopeKey(lineId ? bookId + "::" + lineId + "::" : bookId + "::");
  for (const key of pendingBookPrewrite.keys()) if (key.startsWith(prefix)) pendingBookPrewrite.delete(key);
  const active = activeBookPrewrite.get(tenantScopeKey(bookId));
  if (active && (!lineId || active.lineId === lineId)) {
    if (active.taskId) {
      stopWriteTask(active.taskId);
    }
    preemptBackgroundWrites(bookId, active.lineId, active.targetChapterId);
    activeBookPrewrite.delete(tenantScopeKey(bookId));
  }
  const rows = listChapterPrewriteRows(bookId, lineId);
  for (const row of rows) {
    if (row.task_id) stopWriteTask(row.task_id);
  }
  if (lineId) {
    preemptBackgroundWrites(bookId, lineId);
  }
  deleteChapterPrewritesForScope(bookId, lineId);
}

function scheduleDebouncedRePrewrite(
  bookId: string,
  lineId: string,
  anchorChapterId: string,
  targetChapterId: string,
): void {
  clearDebounceTimer(bookId, lineId, targetChapterId);
  const key = debounceKey(bookId, lineId, targetChapterId);
  const tenantId = currentTenantId();
  const delay = readDebounceMs();
  const timer = setTimeout(() => {
    debounceTimers.delete(key);
    void runWithTenant(tenantId, () => touchPrewrite(bookId, lineId, anchorChapterId)).catch(() => undefined);
  }, delay);
  timer.unref();
  debounceTimers.set(key, timer);
}

async function handleBookChangeForPrewrites(bookId: string, lineId: string): Promise<void> {
  const rows = listChapterPrewriteRows(bookId, lineId).filter(
    (row) => row.state === "queued" || row.state === "writing" || row.state === "ready",
  );
  if (rows.length === 0) return;

  if (!isLineActive(bookId, lineId)) {
    purgeBookPrewrites(bookId, lineId);
    return;
  }

  let prewriteEnabled = true;
  try {
    const settings = await getBookSettings(bookId, lineId);
    prewriteEnabled = settings.prewriteEnabled;
  } catch {
    return;
  }

  const framework = await readFramework(bookId, lineId).catch(() => ({ parts: [] }) as Framework);

  for (const row of rows) {
    if (!prewriteEnabled) {
      cancelPrewrite(bookId, lineId, row.target_chapter_id);
      continue;
    }
    const newDigest = await computePrewriteDigest(bookId, lineId, row.target_chapter_id).catch(() => null);
    if (!newDigest) {
      cancelPrewrite(bookId, lineId, row.target_chapter_id);
      continue;
    }
    if (newDigest === row.input_digest) continue;

    if (row.state === "writing" || row.state === "queued") {
      if (row.task_id) stopWriteTask(row.task_id);
      preemptBackgroundWrites(bookId, lineId, row.target_chapter_id);
    }
    pendingBookPrewrite.delete(debounceKey(bookId, lineId, row.target_chapter_id));
    if (row.proposal_id) {
      try {
        markProposalStale(row.proposal_id, STALE_REASON);
      } catch {

      }
    }

    const updatedRow: ChapterPrewriteRow = {
      ...row,
      state: "stale",
      task_id: null,
      error_message: STALE_REASON,
      updated_at: new Date().toISOString(),
    };
    upsertChapterPrewriteRow(updatedRow);
    publishPrewriteEvent(rowToView(updatedRow, framework));

    scheduleDebouncedRePrewrite(bookId, lineId, row.anchor_chapter_id, row.target_chapter_id);
  }
}

const activePrewritePromises = new Set<Promise<void>>();

function drainBookPrewriteQueue(bookId: string): void {
  const key = tenantScopeKey(bookId);
  if (draining || activeBookPrewrite.has(key)) return;
  const next = [...pendingBookPrewrite].find(([id]) => id.startsWith(tenantScopeKey(bookId + "::")));
  if (!next || hasForegroundTask(bookId)) return;
  const [queueKey, item] = next;
  pendingBookPrewrite.delete(queueKey);
  const active = { lineId: item.lineId, targetChapterId: item.targetChapterId, taskId: null };
  activeBookPrewrite.set(key, active);
  const run = executePrewriteItem(item).catch(() => {
    console.error("[prewrite] 预写状态未能持久化，重启后将恢复", item.targetChapterId);
  }).finally(() => {
    activePrewritePromises.delete(run);
    if (activeBookPrewrite.get(key) === active) activeBookPrewrite.delete(key);
    drainBookPrewriteQueue(bookId);
  });
  activePrewritePromises.add(run);
}

async function executePrewriteItem(item: QueuedPrewrite): Promise<void> {
  const { bookId, lineId, anchorChapterId, targetChapterId, digest } = item;
  const currentRow = getChapterPrewriteRow(bookId, lineId, targetChapterId);
  if (!currentRow || currentRow.state !== "queued" || currentRow.input_digest !== digest) {
    return;
  }

  const settings = await getBookSettings(bookId, lineId).catch(() => null);
  const framework = await readFramework(bookId, lineId).catch(() => ({ parts: [] }) as Framework);
  const stillCurrent = (state: string) => {
    const row = getChapterPrewriteRow(bookId, lineId, targetChapterId);
    return !draining && row?.state === state && row.input_digest === digest;
  };
  if (!stillCurrent("queued")) return;
  if (!isLineActive(bookId, lineId) || !isConfigured() || !settings || !settings.prewriteEnabled ||
      hasConflictingChapterTask(bookId, lineId, targetChapterId)) {
    const skipped = { ...currentRow, state: "canceled", error_message: "预写条件已变化，任务未启动", updated_at: new Date().toISOString() };
    upsertChapterPrewriteRow(skipped);
    publishPrewriteEvent(rowToView(skipped, framework));
    return;
  }
  const writingRow: ChapterPrewriteRow = {
    ...currentRow,
    state: "writing",
    error_message: null,
    updated_at: new Date().toISOString(),
  };
  upsertChapterPrewriteRow(writingRow);
  publishPrewriteEvent(rowToView(writingRow, framework));

  let result: Awaited<ReturnType<typeof runQueuedChapterWrite>>;
  try {
    result = await runQueuedChapterWrite({
      bookId,
      lineId,
      chapterId: targetChapterId,
      mode: "prewrite",
      canStart: () => stillCurrent("writing") && !hasConflictingChapterTask(bookId, lineId, targetChapterId),
      onTaskCreated: (taskId) => {
        const active = activeBookPrewrite.get(tenantScopeKey(bookId));
        if (active && active.lineId === lineId && active.targetChapterId === targetChapterId) {
          active.taskId = taskId;
        }
        const latest = getChapterPrewriteRow(bookId, lineId, targetChapterId);
        if (latest && latest.state === "writing" && latest.input_digest === digest) {
          upsertChapterPrewriteRow({
            ...latest,
            task_id: taskId,
            updated_at: new Date().toISOString(),
          });
        }
      },
    });
  } catch (error) {
    const latest = getChapterPrewriteRow(bookId, lineId, targetChapterId);
    if (!latest || latest.input_digest !== digest || latest.state === "stale" || latest.state === "canceled") {
      return;
    }
    const message = error instanceof Error ? error.message : "后台预写启动失败";
    const failedRow: ChapterPrewriteRow = {
      ...latest,
      state: "failed",
      task_id: null,
      error_message: message,
      updated_at: new Date().toISOString(),
    };
    upsertChapterPrewriteRow(failedRow);
    publishPrewriteEvent(rowToView(failedRow, framework));
    return;
  }

  const latest = getChapterPrewriteRow(bookId, lineId, targetChapterId);
  if (!latest) {

    return;
  }

  if (latest.input_digest !== digest || latest.state === "stale" || latest.state === "canceled") {
    if (result.proposalId) {
      try {
        if (latest.state === "stale") {
          markProposalStale(result.proposalId, STALE_REASON);
        } else {
          discardChapterDraft(bookId, result.proposalId, lineId);
        }
      } catch {

      }
    }
    return;
  }

  const now = new Date().toISOString();
  if (result.status === "complete" && result.proposalId) {

    const readyRow: ChapterPrewriteRow = {
      book_id: bookId,
      line_id: lineId,
      target_chapter_id: targetChapterId,
      anchor_chapter_id: anchorChapterId,
      input_digest: digest,
      state: "ready",
      task_id: result.taskId,
      proposal_id: result.proposalId,
      draft_id: result.draftId,
      error_message: null,
      updated_at: now,
    };
    upsertChapterPrewriteRow(readyRow);
    publishPrewriteEvent(rowToView(readyRow, framework));
    return;
  }

  if (result.status === "stopped" && !draining) {
    if (result.proposalId) {
      try {
        discardChapterDraft(bookId, result.proposalId, lineId);
      } catch {

      }
    }
    const canceledRow: ChapterPrewriteRow = {
      ...latest,
      state: "canceled",
      task_id: result.taskId,
      proposal_id: null,
      draft_id: null,
      error_message: "后台预写已取消",
      updated_at: now,
    };
    upsertChapterPrewriteRow(canceledRow);
    publishPrewriteEvent(rowToView(canceledRow, framework));
    return;
  }

  const failedRow: ChapterPrewriteRow = {
    ...latest,
    state: "failed",
    task_id: result.taskId,
    proposal_id: result.proposalId,
    draft_id: result.draftId,
    error_message: result.errorMessage ?? "后台预写未能完成",
    updated_at: now,
  };
  upsertChapterPrewriteRow(failedRow);
  publishPrewriteEvent(rowToView(failedRow, framework));
}

export async function drainPrewrites(): Promise<void> {
  draining = true;
  try {
    for (const timer of debounceTimers.values()) clearTimeout(timer);
    debounceTimers.clear();
    pendingBookPrewrite.clear();
    for (const active of activeBookPrewrite.values()) {
      if (active.taskId) abortWriteTaskForShutdown(active.taskId);
    }
    await Promise.allSettled([...activePrewritePromises]);
  } finally {
    draining = false;
  }
}

export function init(): void {
  if (initialized) return;
  initialized = true;
  registerShutdownDrainer("prewrite", drainPrewrites);

  registerBookPurgeListener((bookId, lineId) => {
    purgeBookPrewrites(bookId, lineId);
  });

  subscribePersistent((event: AppEvent) => {
    if (event.kind === "task") {
      const status = typeof event.data?.status === "string" ? event.data.status : "";
      if (status && status !== "running" && status !== "queued") {
        drainBookPrewriteQueue(event.bookId);
      }
      return;
    }

    if (!TRIGGER_EVENT_KINDS.has(event.kind)) return;
    if (event.kind === "proposal") {
      const source = typeof event.data?.source === "string" ? event.data.source : "";
      const status = typeof event.data?.status === "string" ? event.data.status : "";
      if (source === "prewrite" || status === "superseded") return;
    }
    const lineId = event.scope.type === "line" ? event.scope.lineId : MAIN_LINE;
    void handleBookChangeForPrewrites(event.bookId, lineId);
  });
}

export function recoverInterruptedPrewrites(): number {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM chapter_prewrites WHERE state IN ('writing','queued')")
    .all() as unknown as ChapterPrewriteRow[];
  for (const row of rows) {
    const saved = row.task_id ? db.prepare(`
      SELECT p.id, json_extract(p.payload_json,'$.draft.status') AS status
      FROM tasks t JOIN proposals p ON p.id=t.proposal_id
      WHERE t.id=? AND t.kind='prewrite' AND p.status='pending' AND json_valid(p.payload_json)
    `).get(row.task_id) : undefined;
    const proposalId = typeof saved?.id === "string" ? saved.id : null;
    const ready = saved?.status === "complete";
    upsertChapterPrewriteRow({
      ...row, state: ready ? "ready" : proposalId ? "failed" : "canceled",
      proposal_id: proposalId, draft_id: proposalId,
      error_message: ready ? null : proposalId ? "服务重启，已写部分保留在草稿中" : RESTART_CANCEL_REASON,
      updated_at: new Date().toISOString(),
    });
  }
  return rows.length;
}

export async function touchPrewrite(
  bookId: string,
  lineId: string = MAIN_LINE,
  anchorChapterId: string,
): Promise<PrewriteStatusView> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(anchorChapterId);

  if (!isLineActive(bookId, lineId)) {
    return idleView(bookId, lineId, anchorChapterId, null, "当前剧情线不可写，跳过后台预写");
  }

  const settings = await getBookSettings(bookId, lineId);
  if (settings.prewriteEnabled === false) {
    return idleView(bookId, lineId, anchorChapterId, null, "已关闭后台预写下一章");
  }

  if (!isConfigured()) {
    return idleView(bookId, lineId, anchorChapterId, null, "尚未配置中转站，跳过后台预写");
  }

  const framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework);
  const anchorIndex = chapters.findIndex((item) => item.id === anchorChapterId);
  if (anchorIndex < 0 || anchorIndex >= chapters.length - 1) {
    return idleView(bookId, lineId, anchorChapterId, null, "没有下一章可预写");
  }

  const anchor: Chapter = chapters[anchorIndex]!;
  const target: Chapter = chapters[anchorIndex + 1]!;
  const targetNumber = anchorIndex + 2;
  const targetMeta = { id: target.id, number: targetNumber, title: target.title };
  const now = new Date().toISOString();

  const targetBody = await readChapterBody(bookId, target.id, lineId);
  if (targetBody.text.trim().length > 0 || target.status === "done") {
    const row: ChapterPrewriteRow = {
      book_id: bookId,
      line_id: lineId,
      target_chapter_id: target.id,
      anchor_chapter_id: anchor.id,
      input_digest: "",
      state: "skipped_has_body",
      task_id: null,
      proposal_id: null,
      draft_id: null,
      error_message: "下一章已有正文或已写完，跳过预写",
      updated_at: now,
    };
    upsertChapterPrewriteRow(row);
    const view = rowToView(row, framework);
    publishPrewriteEvent(view);
    return view;
  }

  if (!target.outline.trim()) {
    const row: ChapterPrewriteRow = {
      book_id: bookId,
      line_id: lineId,
      target_chapter_id: target.id,
      anchor_chapter_id: anchor.id,
      input_digest: "",
      state: "skipped_no_outline",
      task_id: null,
      proposal_id: null,
      draft_id: null,
      error_message: "下一章缺少章纲，补齐章纲后将自动预写",
      updated_at: now,
    };
    upsertChapterPrewriteRow(row);
    const view = rowToView(row, framework);
    publishPrewriteEvent(view);
    return view;
  }

  const anchorBody = await readChapterBody(bookId, anchor.id, lineId);
  const anchorPendingDraft = pendingDraftForChapter(bookId, anchor.id, lineId);
  if (!anchorBody.text.trim() && !anchorPendingDraft?.draft?.text.trim()) {
    return idleView(bookId, lineId, anchor.id, targetMeta, "当前章还没有正文或待审草稿，暂不预写下一章");
  }

  if (hasConflictingChapterTask(bookId, lineId, target.id)) {
    const existing = getChapterPrewriteRow(bookId, lineId, target.id);
    return existing
      ? rowToView(existing, framework)
      : idleView(bookId, lineId, anchor.id, targetMeta, "下一章正在写作中，跳过后台预写");
  }

  const digest = await computePrewriteDigest(bookId, lineId, target.id);
  if (!digest) {
    return idleView(bookId, lineId, anchor.id, null, "目标章节不在框架里");
  }

  const existing = getChapterPrewriteRow(bookId, lineId, target.id);
  if (existing && existing.input_digest === digest) {
    if (existing.state === "writing" || existing.state === "queued") {
      return rowToView(existing, framework);
    }
    if ((existing.state === "ready" || existing.state === "failed") && existing.proposal_id) {
      const prop = getProposalRow(existing.proposal_id);
      if (prop && prop.status === "pending") {
        return rowToView(existing, framework);
      }
    }
  }

  if (existing && existing.input_digest !== digest) {
    if ((existing.state === "writing" || existing.state === "queued") && existing.task_id) {
      stopWriteTask(existing.task_id);
    }
    if (existing.proposal_id) {
      try {
        markProposalStale(existing.proposal_id, STALE_REASON);
      } catch {

      }
    }
  }

  clearDebounceTimer(bookId, lineId, target.id);

  const queuedRow: ChapterPrewriteRow = {
    book_id: bookId,
    line_id: lineId,
    target_chapter_id: target.id,
    anchor_chapter_id: anchor.id,
    input_digest: digest,
    state: "queued",
    task_id: null,
    proposal_id: null,
    draft_id: null,
    error_message: null,
    updated_at: now,
  };
  upsertChapterPrewriteRow(queuedRow);
  const queuedView = rowToView(queuedRow, framework);
  publishPrewriteEvent(queuedView);

  pendingBookPrewrite.set(debounceKey(bookId, lineId, target.id), {
    bookId,
    lineId,
    anchorChapterId: anchor.id,
    targetChapterId: target.id,
    digest,
  });
  drainBookPrewriteQueue(bookId);

  const latest = getChapterPrewriteRow(bookId, lineId, target.id);
  return latest ? rowToView(latest, framework) : queuedView;
}

export function getPrewriteStatus(
  bookId: string,
  lineId: string = MAIN_LINE,
  anchorChapterId?: string,
): PrewriteStatusView {
  assertBookId(bookId);
  assertLineId(lineId);
  if (anchorChapterId !== undefined) assertChapterId(anchorChapterId);

  const framework = readFrameworkSync(bookId, lineId);
  const chapters = allChapters(framework);

  if (anchorChapterId) {
    const anchorIndex = chapters.findIndex((item) => item.id === anchorChapterId);
    if (anchorIndex >= 0 && anchorIndex < chapters.length - 1) {
      const target = chapters[anchorIndex + 1]!;
      const row = getChapterPrewriteRow(bookId, lineId, target.id);
      if (row) return rowToView(row, framework);
      return idleView(bookId, lineId, anchorChapterId, {
        id: target.id,
        number: anchorIndex + 2,
        title: target.title,
      });
    }

    const directRow = getChapterPrewriteRow(bookId, lineId, anchorChapterId);
    if (directRow) return rowToView(directRow, framework);
    return idleView(bookId, lineId, anchorChapterId);
  }

  const rows = listChapterPrewriteRows(bookId, lineId);
  if (rows.length === 0) return idleView(bookId, lineId);
  const prioritized =
    rows.find((row) => row.state === "ready" || row.state === "writing" || row.state === "queued") ?? rows[0]!;
  return rowToView(prioritized, framework);
}

export function getReadyPrewriteChapterId(bookId: string, lineId: string = MAIN_LINE): string | null {
  assertBookId(bookId);
  assertLineId(lineId);
  const rows = listChapterPrewriteRows(bookId, lineId);
  for (const row of rows) {
    if (row.state !== "ready" || !row.proposal_id) continue;
    const prop = getProposalRow(row.proposal_id);
    if (prop && prop.status === "pending") {
      return row.target_chapter_id;
    }
  }
  return null;
}

export function cancelPrewrite(
  bookId: string,
  lineId: string = MAIN_LINE,
  targetChapterId: string,
): PrewriteStatusView {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(targetChapterId);

  clearDebounceTimer(bookId, lineId, targetChapterId);
  pendingBookPrewrite.delete(debounceKey(bookId, lineId, targetChapterId));

  const existing = getChapterPrewriteRow(bookId, lineId, targetChapterId);
  if (existing?.task_id) {
    stopWriteTask(existing.task_id);
  }
  preemptBackgroundWrites(bookId, lineId, targetChapterId);

  const framework = readFrameworkSync(bookId, lineId);
  const now = new Date().toISOString();
  const canceledRow: ChapterPrewriteRow = {
    book_id: bookId,
    line_id: lineId,
    target_chapter_id: targetChapterId,
    anchor_chapter_id: existing?.anchor_chapter_id ?? targetChapterId,
    input_digest: existing?.input_digest ?? "",
    state: "canceled",
    task_id: null,
    proposal_id: existing?.proposal_id ?? null,
    draft_id: existing?.draft_id ?? null,
    error_message: "已取消后台预写",
    updated_at: now,
  };
  upsertChapterPrewriteRow(canceledRow);
  const view = rowToView(canceledRow, framework);
  publishPrewriteEvent(view);
  return view;
}
