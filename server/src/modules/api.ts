import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { streamSSE } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type {
  AiTestResult,
  ArchiveEntry,
  AsOfEntry,
  AsOfResponse,
  BringMode,
  ChapterContent,
  ChapterFreedom,
  CreateBookResponse,
  DraftPart,
  FrameworkDraftResponse,
  MemoryChapterView,
  MemoryListResponse,
  Proposal,
  ProposalsResponse,
  StartWritingResponse,
  WriteTask,
  WritingRoomData,
} from "../../../shared/types.js";

import { AppError, serializeApiError } from "../errors.js";
import { readJsonBody, readOptionalJsonBody } from "../http-policy.js";
import { getCreatedRecord, getProposalRow, getTaskRow, insertCreatedRecord } from "../db.js";
import { currentHead, readFileIfExists } from "../git.js";
import { assertLineGitReady, lineWorktreeError } from "../worktree-guard.js";
import { currentTenantId, runWithTenant, tenantScopeKey } from "../tenant.js";
import { runWithRequestCache } from "../request-cache.js";
import { listModels, publicSettings, saveSettings, testConnection } from "./ai.js";
import {
  BOOK_SETTINGS_PATH,
  createBookRecord,
  getBookFile,
  getBookSettings,
  getBookTemplate,
  getOfficialLine,
  normalizeBookSetup,
  saveBookSettings,
  setOfficialLine,
  synopsisForDraft,
  type BookSettings,
  getBookSummary,
  listBooks,
} from "./books.js";
import { getBookSeries, getProjectedSeriesCards } from "./series.js";
import { registerAuthRoutes } from "./auth.js";
import { initInsightsRuntime, registerInsightsRoutes } from "./insights-routes.js";
import {
  allChapters,
  appendChapter,
  frameworkVersion,
  insertChapter,
  moveChapter,
  saveFrameworkPart,
  readFramework,
  saveChapterOutline,
  setChapterFreedom,
} from "./framework.js";
import { ChapterVersionConflict, ensureWritingChapter, getChapterConflictCopy, locateProposalAnchor, readChapterContent, saveChapterText } from "./manuscript.js";
import { annotateDeletedLoreReferences, createCard, deleteCard, deleteCorruptCard, getCard, getCardEntry, listCardsWithCorrupt, newCardId, repairCard, updateCard, type LoreCardInput } from "./lore.js";
import { acceptProposalItems, approveAllPendingLore, approveProposal, createProposalChecklist, getProposalChecklist, listChapterDrafts, listProposalChecklists, ProposalConflictError, registerProposalTarget, rejectProposalItems, type AcceptProposalOptions, adoptChapterDraft, discardChapterDraft, DraftConflictError, createLoreDraftProposals, listProposalsOfKind, proposalsSummary, rejectProposal, RollbackConflictError, rollbackAutoAcceptedProposal, updatePendingFrameworkProposal, updatePendingLoreProposal } from "./proposals.js";
import {
  MANUAL_ARCHIVE_PREFIX,
  assertBookId,
  assertCardId,
  assertChapterId,
  assertLineId,
  assertProposalId,
  assertRequestId,
  assertTaskId,
  bookDir,
  createManualArchive,
  defaultLineOf,
  effectiveBookLine,
  isLineActive,
  lineDir,
  listArchives,
  restoreBookArchive,
  withBookLock,
  withLineLock,
} from "./storage.js";
import {
  adoptPartialBranchDraft,
  continueChapterBranchWrite,
  generateFrameworkDraftResult,
  generateLoreDraft,
  getBranchSessionView,
  getChapterDraftView,
  getChapterReview,
  getLatestBranchSessionView,
  inferLoreFromManuscript,
  parseAndProposePasteOutline,
  proposeSelectionRewrite,
  addReaderAnnotation,
  deleteReaderAnnotation,
  retryChapterReview,
  rewriteProposal,
  setReviewAnnotationIgnored,
  startChapterBranchWrite,
  startChapterReview,
  startChapterWrite,
  startReviewRevision,
  stopBranchChapterWrite,
  stopChapterWrite,
  configurePreviousChapterFinish,
  listChapterImprovNotes,
  resolveImprovNote,
} from "./writing.js";
import {
  createForeshadowing,
  deleteForeshadowing,
  listForeshadowing,
  updateForeshadowing,
} from "./foreshadowing.js";
import {
  dismissChapterDrift,
  getChapterDriftDetail,
  getLatestReportView,
  listReportViews,
  proposeConsistencyFix,
  proposeOutlineFromBody,
  runBookAudit,
  runChapterOriginalityCheck,
  runConsistencyCheck,
  runFrameworkAudit,
  runOriginalityCheck,
  runPartAudit,
  setConsistencyIssueIgnored,
  syncBookChapterStates,
} from "./diagnostics.js";
import { exportBook, type BookExportFormat } from "./export.js";
import {
  adoptSentenceExpansion,
  getSentenceExpansionView,
  rewriteSentenceExpansion,
  startSentenceExpansion,
  subscribeSentenceExpansion,
} from "./sentence-expand.js";
import {
  compareVersions,
  configureStoryLines,
  departChapter,
  prepareArchiveTarget,
  finishChapterOnLine,
  forkFromArchive,
  getStayConflictDetail,
  listStoryLines,
  onChapterDeviceConnected,
  onChapterDeviceDisconnected,
  renameStoryLine,
  resolveStayConflicts,
  stayOnOriginalLine,
  switchStoryLine,
} from "./lines.js";
import { createBatchReplaceProposal, previewBatchReplace, searchManuscript } from "./search.js";
import {
  createSource,
  createSourceAnnotation,
  deleteSource,
  deleteSourceAnnotation,
  listSources,
  updateSource,
  updateSourceAnnotation,
} from "./sources.js";
import {
  listTrashItems,
  purgeTrashItem,
  restoreTrashItem,
  trashBook,
  trashChapter,
  trashDeconstructWork,
  trashStoryLine,
} from "./trash.js";
import { DECONSTRUCT_CHANNEL, currentSeq, eventsSince, publish, subscribe, type AppEvent } from "./events.js";
import { DECONSTRUCT_LIMITS, type DeconstructSourceFormat } from "../../../shared/deconstruct.js";
import {
  assertDeconstructChapterId,
  assertDeconstructJobId,
  assertDeconstructWorkId,
  estimateDeconstructCost,
  getDeconstructBookMap,
  getDeconstructChapterCards,
  getDeconstructChapterText,
  getDeconstructStyleProfile,
  getDeconstructTechniques,
  getDeconstructWorkDetail,
  importDeconstructWork,
  listAllActiveTechniques,
  listDeconstructWorks,
  mergeDeconstructChapters,
  splitDeconstructChapter,
  updateChapterCardByUser,
  updateDeconstructChapterMeta,
  updateDeconstructWorkMeta,
  type UserChapterCardPatch,
} from "./deconstruct.js";
import {
  analyzeDeconstructChapter,
  askDeconstructedBook,
  getDeconstructTemplateMeta,
} from "./deconstruct-ai.js";
import { rebuildAndReconcileDeconstructMap } from "./deconstruct-finalization.js";
import {
  cancelDeconstructJob,
  pauseDeconstructJob,
  resumeDeconstructJob,
  retryDeconstructJob,
  startDeconstructJob,
  stopDeconstructJob,
} from "./deconstruct-jobs.js";
import { getTask } from "./tasks.js";
import {
  allMemoryRuns,
  chapterStatusRows,
  memoryStatusOf,
  redoChapterMemory,
} from "./archivist.js";
import { isKnowledgeStateRecord } from "./memory-state.js";
import {
  addMemoryRecord,
  asOf,
  knowledgeAsOf,
  confirmMemoryRecord,
  confirmPendingMemoryRecords,
  editMemoryRecord,
  MEMORY_FILE,
  MEMORY_ASPECTS,
  chapterMemoryRecords,
  loadMemory,
  queryMemoryPage,
  recordView,
  restoreMemoryRecord,
  revokeMemoryRecord,
  subjectList,
} from "./memory.js";
import { getContextView, setContextCardOverride } from "./context.js";
import { readReadingView } from "./reading.js";
import {
  getReadingSettings,
  migrateLinePositions,
  publishDeviceLineChanged,
  resolveDeviceRestore,
  setDeviceLine,
  setDevicePosition,
  setReadingProgress,
  setReadingSettings,
} from "./presence.js";
import {
  createCustomGenreTemplate,
  deleteCustomGenreTemplate,
  listGenreTemplatesWithDiagnostics,
  updateCustomGenreTemplate,
} from "./genres.js";
import {
  confirmPendingPlan,
  conversationHistory,
  newConversation,
  rejectPendingPlan,
  resumeConversationWriteAfterChecklist,
  retryConversationReply,
  sendConversationMessage,
  stopConversationReply,
  type ConversationDependencies,
  type ConversationScope,
} from "./conductor.js";
import { cancelPrewrite, getPrewriteStatus, touchPrewrite } from "./prewrite.js";
import {
  cancelBatchWriteJob,
  getActiveBatchWriteJob,
  pauseBatchWriteJob,
  resumeBatchWriteJob,
  startBatchWriteJob,
} from "./batch-write.js";
import { getBookWorkflowSummary } from "./workflow.js";

type JsonObject = Record<string, unknown>;

const inFlightCreates = new Map<string, Promise<unknown>>();
const activeSseCleanups = new Set<() => void>();
const eventEpoch = randomUUID();

export function closeActiveSseStreams(): void {
  for (const close of [...activeSseCleanups]) {
    try {
      close();
    } catch {

    }
  }
  activeSseCleanups.clear();
}

function setSseHeaders(c: Context): void {
  c.header("Cache-Control", "no-store, no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");
}

function scopedRequestId(bookId: string, requestId: string): string {
  return `${bookId}::${requestId}`;
}

function dedupe<T>(key: string, work: () => Promise<T>): Promise<T> {
  const scopedKey = tenantScopeKey(key);
  const running = inFlightCreates.get(scopedKey) as Promise<T> | undefined;
  if (running) return running;
  const started = work().finally(() => {
    inFlightCreates.delete(scopedKey);
  });
  inFlightCreates.set(scopedKey, started);
  return started;
}

function optionalBooleanField(body: JsonObject, key: string, label: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new AppError("invalid_field_type", `${label}必须是开关值`, 400);
  }
  return value;
}

function optionalTextField(body: JsonObject, key: string, label: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new AppError(
      "invalid_field_type",
      `${label}必须是文字，这次传来的类型不对，原来的设置没有改动`,
      400,
    );
  }
  return value;
}

function stringField(body: JsonObject, key: string): string {
  const value = body[key];
  if (typeof value !== "string") return "";

  return value.trim();
}

function loreInput(body: JsonObject): LoreCardInput {
  return {
    category: stringField(body, "category"),
    name: stringField(body, "name"),
    summary: stringField(body, "summary"),
    detail: stringField(body, "detail"),
    aliases: Array.isArray(body.aliases)
      ? body.aliases.filter((item): item is string => typeof item === "string")
      : [],
    exclusionWords: stringList(body.exclusionWords),
    fields: Array.isArray(body.fields)
      ? body.fields.filter(
          (item): item is { label: string; value: string } =>
            Boolean(item) &&
            typeof item === "object" &&
            typeof (item as { label?: unknown }).label === "string" &&
            typeof (item as { value?: unknown }).value === "string",
        )
      : [],
    bring: stringField(body, "bring"),
    version: typeof body.version === "number" && Number.isFinite(body.version) ? body.version : undefined,
  };
}

function stringList(input: unknown): string[] | undefined {
  return Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : undefined;
}

function jsonObject(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

function optionalId(value: unknown, validate: (id: string) => string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new AppError("invalid_id", "请求中的编号格式不对", 400);
  return validate(value);
}

function recordId(value: string): string {
  if (!/^mem_[a-z0-9]{8,32}$/.test(value)) {
    throw new AppError("invalid_record_id", "这条记忆的编号不对", 400);
  }
  return value;
}

async function validateMemoryCategory(bookId: string, lineId: string, body: JsonObject): Promise<void> {
  if (body.category === undefined) return;
  const template = await getBookTemplate(bookId, lineId);
  if (!template.memoryRecords.some(({ category }) => category === body.category)) {
    throw new AppError("invalid_memory_record", "请选择当前文体的记忆类别", 400);
  }
}

function outlineInput(body: JsonObject) {
  return {
    title: stringField(body, "title"),
    outline: typeof body.outline === "string" ? body.outline : "",
    emotion: typeof body.emotion === "string" ? body.emotion : "",
    characters: stringList(body.characters) ?? [],
    hook: optionalTextField(body, "hook", "章末钩子"),
    version: optionalTextField(body, "version", "版本"),
    fields: jsonObject(body.fields),
  };
}

function assertReviewId(value: string): string {
  if (!/^review_[a-z0-9]{8,32}$/.test(value)) {
    throw new AppError("invalid_review_id", "审稿的编号不对", 400);
  }
  return value;
}

function assertAnnotationId(value: string): string {
  if (!/^annotation_[a-z0-9]{8,32}$/.test(value)) {
    throw new AppError("invalid_annotation_id", "批注的编号不对", 400);
  }
  return value;
}

function assertImprovNoteId(value: string): string {
  if (!/^improv_[a-z0-9]{8,32}$/.test(value)) {
    throw new AppError("invalid_improv_note_id", "这条即兴记录的编号不对", 400);
  }
  return value;
}

function assertBatchJobId(value: string): string {
  if (!/^batch_[a-z0-9]{8,32}$/.test(value)) {
    throw new AppError("invalid_batch_job_id", "这个连续生成任务的编号不对", 400);
  }
  return value;
}

function assertPlanId(value: string): string {
  if (!/^plan_[a-z0-9_-]{8,48}$/i.test(value)) {
    throw new AppError("invalid_plan_id", "执行计划编号不对", 400);
  }
  return value;
}

function requestDeviceId(c: Context): string | undefined {
  return optionalId(c.req.header("X-Device-Id") ?? c.req.query("device"), assertRequestId);
}

async function requestLineId(c: Context, bookId: string): Promise<string> {
  return defaultLineOf(bookId, requestDeviceId(c));
}

async function explicitOrRequestLineId(c: Context, bookId: string): Promise<string> {
  const explicitLine = optionalId(c.req.query("line"), assertLineId);
  if (explicitLine) {
    if (!isLineActive(bookId, explicitLine)) {
      throw new AppError("line_not_found", "这条剧情线不在当前书中", 404);
    }
    return explicitLine;
  }
  return requestLineId(c, bookId);
}

async function conversationScope(c: Context, bookId: string, input?: JsonObject): Promise<ConversationScope> {
  const deviceId = requestDeviceId(c);
  const lineId = await defaultLineOf(bookId, deviceId);
  return {
    bookId,
    lineId,
    deviceId,
    chapterId: optionalId(input?.chapterId, assertChapterId),
    cardId: optionalId(input?.cardId, assertCardId),
  };
}

const conversationDependencies: ConversationDependencies = {
  createChecklist(bookId, lineId, items, options) {
    return createProposalChecklist(bookId, lineId, items.map((item) => {
      if (item.targetKind === "memory_record") {

        return { ...item, anchor: null };
      }
      if (item.targetKind === "chapter_body" && item.anchor && typeof item.before === "string" && typeof item.after === "string") {
        const match = locateProposalAnchor(item.before, item.anchor, false);
        if (match === null) throw new AppError("proposal_anchor_missing", "原文已改动，找不到这段引文", 409);
        const suffixLength = item.before.length - match.end;
        return { ...item, before: item.anchor.quote, after: item.after.slice(match.start, item.after.length - suffixLength) };
      }
      return item;
    }), options);
  },
  setContextOverride: ({ bookId, lineId }, { chapterId, cardId, decision }) =>
    setContextCardOverride(bookId, lineId, chapterId, cardId, decision),
  getBookSettings: ({ bookId, lineId }) => getBookSettings(bookId, lineId),
};

function registerAssemblyProposalTargets(): void {
  registerProposalTarget("book_settings", {
    paths: () => [BOOK_SETTINGS_PATH],
    async read(bookId, lineId) {
      const value = await getBookSettings(bookId, lineId);
      return { value, version: value.version };
    },
    async apply(bookId, lineId, item) {
      const input = jsonObject(item.after);
      if (!input) throw new AppError("invalid_book_settings", "本书设置的改动格式不对", 400);
      const updated = await getBookSettings(bookId, lineId);
      await saveBookSettings(bookId, { ...input, version: updated.version }, lineId, { commit: false });
    },
  });
  registerProposalTarget("lore_card", {
    paths: (item) => ["lore/cards/" + assertCardId(item.targetId) + ".json"],
    async read(bookId, lineId, item) {
      try {
        const value = await getCard(bookId, item.targetId, lineId);
        return { value, version: String(value.version) };
      } catch (error) {
        if (error instanceof AppError && error.code === "card_not_found") return { value: null };
        throw error;
      }
    },
    async apply(bookId, lineId, item) {
      if (item.operation === "delete") {
        const { version } = await getCard(bookId, item.targetId, lineId);
        await deleteCard(bookId, item.targetId, { version, confirmed: true }, lineId, { commit: false });
        return;
      }
      const input = jsonObject(item.after);
      if (!input) throw new AppError("invalid_lore_card", "资料卡的改动格式不对", 400);
      if (item.operation === "add") {
        await createCard(bookId, loreInput(input), lineId, { id: item.targetId, commit: false });
      } else {
        const { version } = await getCard(bookId, item.targetId, lineId);
        await updateCard(bookId, item.targetId, { ...loreInput(input), version }, lineId, { commit: false });
      }
    },
  });
  registerProposalTarget("memory_record", {
    paths: () => [MEMORY_FILE],
    async read(bookId, lineId, item) {
      const framework = await readFramework(bookId, lineId);
      const record = (await loadMemory(bookId, framework, lineId)).all.find(({ id }) => id === item.targetId);
      const value = record ? recordView(record, framework) : null;
      return { value, version: value?.status };
    },
    async apply(bookId, lineId, item) {
      const input = jsonObject(item.after);
      const previous = jsonObject(item.before);
      if (item.operation === "delete" || (input?.status === "revoked" && previous?.status !== "revoked")) {
        await revokeMemoryRecord(bookId, recordId(item.targetId), lineId);
      } else if (input?.status === "active" && previous?.status === "revoked") {
        await restoreMemoryRecord(bookId, recordId(item.targetId), lineId);
      } else if (!input) {
        throw new AppError("invalid_memory_record", "记忆记录的改动格式不对", 400);
      } else if (item.operation === "add") {
        await validateMemoryCategory(bookId, lineId, input);
        await addMemoryRecord(bookId, lineId, input, { withinAcceptance: true });
      } else {
        await validateMemoryCategory(bookId, lineId, input);
        await editMemoryRecord(bookId, lineId, recordId(item.targetId), input, { withinAcceptance: true });
      }
    },
  });
}

function serializeAiFailure(error: AppError) {
  const detail = serializeApiError(error).body.error;
  return {
    ok: false as const,
    error: detail,
    ...(detail.diagnostics !== undefined ? { diagnostics: detail.diagnostics } : {}),
    ...(detail.rawOutputPreview !== undefined ? { rawOutputPreview: detail.rawOutputPreview } : {}),
  };
}

async function bookResponse(bookId: string, diagnostics?: string[]): Promise<CreateBookResponse> {
  const lineId = await defaultLineOf(bookId);
  return {
    ok: true,
    book: await getBookSummary(bookId, false, lineId),
    proposals: proposalsSummary(bookId, lineId).proposals,
    ...(diagnostics && diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

export function createApi(): Hono {
  const app = new Hono();
  app.use("*", (_c, next) => runWithRequestCache(() => next()));
  registerAuthRoutes(app);
  registerAssemblyProposalTargets();
  initInsightsRuntime();
  configureStoryLines({ setDeviceLine, migrateLinePositions, publishDeviceLineChanged });
  configurePreviousChapterFinish(finishChapterOnLine);

  app.get("/api/health", (c) => c.json({ ok: true }));
  app.get("/api/genres", (c) => {
    const { genres, corrupt } = listGenreTemplatesWithDiagnostics();
    return c.json({ genres, ...(corrupt.length > 0 ? { corrupt } : {}) });
  });

  app.post("/api/genres", async (c) => {
    const body = await readJsonBody(c);
    const genre = createCustomGenreTemplate(body as unknown as Parameters<typeof createCustomGenreTemplate>[0]);
    return c.json({ genre }, 201);
  });

  app.put("/api/genres/:id", async (c) => {
    const body = await readJsonBody(c);
    const genre = updateCustomGenreTemplate(c.req.param("id"), body as unknown as Parameters<typeof updateCustomGenreTemplate>[1]);
    return c.json({ genre });
  });

  app.delete("/api/genres/:id", (c) => {
    deleteCustomGenreTemplate(c.req.param("id"));
    return c.json({ ok: true });
  });

  app.post("/api/books/sentence-expand", async (c) => {
    const body = await readJsonBody(c);
    const expansion = startSentenceExpansion({ sentence: body.sentence, genre: body.genre });
    return c.json({ ok: true, expansion }, 201);
  });

  app.get("/api/books/sentence-expand/:id", (c) => {
    const expansion = getSentenceExpansionView(c.req.param("id"));
    return c.json({ expansion });
  });

  app.get("/api/books/sentence-expand/:id/stream", (c) => {
    const id = c.req.param("id");
    getSentenceExpansionView(id);
    setSseHeaders(c);
    return streamSSE(c, async (stream) => {
      let closed = false;
      let stop: () => void = () => undefined;
      let timer: ReturnType<typeof setInterval> | undefined;
      let queue = Promise.resolve();
      let unsubscribe: () => void = () => undefined;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        activeSseCleanups.delete(cleanup);
        clearInterval(timer);
        unsubscribe();
        stop();
      };
      activeSseCleanups.add(cleanup);
      stream.onAbort(cleanup);
      const send = (event: string, data: unknown) => {
        queue = queue
          .then(() => {
            if (closed || stream.aborted) return;
            return stream.writeSSE({ event, data: JSON.stringify(data) });
          })
          .catch(() => { stream.abort(); });
      };
      const sub = subscribeSentenceExpansion(id, (ev) => {
        send(ev.type, ev.data);
        if (ev.type === "done" || ev.type === "error") {
          void queue.finally(() => cleanup());
        }
      });
      unsubscribe = sub.unsubscribe;
      send("snapshot", { expansion: sub.initial });
      if (sub.initial.status !== "streaming") {
        await queue;
        cleanup();
        return;
      }
      await new Promise<void>((resolve) => {
        stop = resolve;
        timer = setInterval(() => {
          queue = queue
            .then(() => {
              if (closed || stream.aborted) return;
              return stream.writeSSE({ event: "ping", data: "1" });
            })
            .catch(() => stream.abort());
        }, 15_000);
        timer.unref();
      });
      cleanup();
    });
  });

  app.post("/api/books/sentence-expand/:id/rewrite", async (c) => {
    const body = await readJsonBody(c);
    const expansion = rewriteSentenceExpansion(c.req.param("id"), {
      sentence: body.sentence,
      bookTitle: body.bookTitle,
      synopsis: body.synopsis,
      chapterTitle: body.chapterTitle,
      cards: body.cards,
    });
    return c.json({ ok: true, expansion });
  });

  app.post("/api/books/sentence-expand/:id/adopt", async (c) => {
    const body = await readJsonBody(c);
    const result = await adoptSentenceExpansion(c.req.param("id"), {
      bookTitle: body.bookTitle,
      synopsis: body.synopsis,
      chapterTitle: body.chapterTitle,
      chapterText: body.chapterText,
      cards: body.cards,
    });
    return c.json({ ok: true, ...result }, 201);
  });

  app.get("/api/presence", async (c) => {
    const deviceId = requestDeviceId(c);
    if (!deviceId) throw new AppError("missing_device_id", "缺少设备编号，请刷新页面后再试", 400);
    return c.json({ target: await resolveDeviceRestore(deviceId) });
  });

  app.put("/api/presence", async (c) => {
    const deviceId = requestDeviceId(c);
    if (!deviceId) throw new AppError("missing_device_id", "缺少设备编号，请刷新页面后再试", 400);
    return c.json({ position: await setDevicePosition(deviceId, await readJsonBody(c)) });
  });

  app.get("/api/books", async (c) => c.json({ books: await listBooks(requestDeviceId(c)) }));

  app.post("/api/books", async (c) => {
    const body = await readJsonBody(c);
    const input = {
      title: stringField(body, "title"),
      synopsis: stringField(body, "synopsis"),
      genre: optionalTextField(body, "genre", "文体"),
      setup: jsonObject(body.setup),
    };
    const skipAi = body.skipAi === true;
    const seed = normalizeBookSetup(input);
    const synopsis = synopsisForDraft(seed);
    if (!skipAi && !synopsis) throw new AppError("invalid_synopsis", "请写一句梗概，或填写文体设定", 400);
    const rawRequestId = stringField(body, "requestId");
    const requestId = rawRequestId ? assertRequestId(rawRequestId) : "";

    if (requestId) {
      const existing = getCreatedRecord(requestId);

      if (existing && existing.kind === "book") {
        return c.json(await bookResponse(existing.book_id), 200);
      }
    }

    const run = async (): Promise<CreateBookResponse> => {
      if (requestId) {
        const existing = getCreatedRecord(requestId);
        if (existing && existing.kind === "book") return bookResponse(existing.book_id);
      }

      if (body.skipAi === true) {
        const book = await createBookRecord(input);
        if (requestId) {
          insertCreatedRecord({
            request_id: requestId,
            book_id: book.id,
            line_id: book.defaultLineId,
            kind: "book",
            result_json: JSON.stringify({ bookId: book.id }),
            created_at: new Date().toISOString(),
          });
        }
        return bookResponse(book.id);
      }

      let draft;
      try {
        draft = await generateLoreDraft({
          title: seed.title,
          synopsis,
          categories: seed.template.loreCategories,
          characterCategory: seed.template.characterCategory,
        });
      } catch (error) {
        if (error instanceof AppError) {

          return serializeAiFailure(error);
        }
        throw error;
      }

      const book = await createBookRecord({ ...input, title: seed.title || draft.title });
      try {
        await createLoreDraftProposals(book.id, draft.cards, book.defaultLineId);
        if (requestId) {
          insertCreatedRecord({
            request_id: requestId,
            book_id: book.id,
            line_id: book.defaultLineId,
            kind: "book",
            result_json: JSON.stringify({ bookId: book.id }),
            created_at: new Date().toISOString(),
          });
        }
        return await bookResponse(book.id, draft.diagnostics);
      } catch (error) {
        await fs.rm(bookDir(book.id), { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    };

    const result = requestId ? await dedupe(`book:${requestId}`, run) : await run();
    return c.json(result, result.ok ? 201 : 200);
  });

  app.get("/api/books/:id", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const deviceId = requestDeviceId(c);
    const lineId = await defaultLineOf(bookId, deviceId);
    return c.json({ book: await getBookSummary(bookId, true, lineId, deviceId) });
  });

  app.delete("/api/books/:id", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await readOptionalJsonBody(c);
    const trashItem = await trashBook(bookId, body.confirmed === true);
    invalidateArchiveCache(bookId);
    return c.json({ ok: true, trashItem });
  });

  app.get("/api/trash", async (c) => {
    const rawBookId = c.req.query("bookId");
    const rawKind = c.req.query("kind");
    const kind = rawKind === "book" || rawKind === "chapter" || rawKind === "line" || rawKind === "deconstruct" ? rawKind : undefined;
    return c.json(await listTrashItems({
      ...(rawBookId ? { bookId: assertBookId(rawBookId) } : {}),
      ...(kind ? { kind } : {}),
    }));
  });

  app.post("/api/trash/:trashId/restore", async (c) => {
    const result = await restoreTrashItem(c.req.param("trashId"));
    invalidateArchiveCache(result.bookId);
    return c.json({ ok: true, restored: result });
  });

  app.delete("/api/trash/:trashId", async (c) => {
    const body = await readOptionalJsonBody(c);
    await purgeTrashItem(c.req.param("trashId"), body.confirmed !== false);
    return c.json({ ok: true });
  });

  app.get("/api/books/:id/lines", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    await requestLineId(c, bookId);
    return c.json({ lines: await listStoryLines(bookId) });
  });

  app.post("/api/books/:id/lines/:lineId/switch", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = assertLineId(c.req.param("lineId"));
    return c.json({ line: await switchStoryLine(bookId, lineId, requestDeviceId(c)) });
  });

  app.put("/api/books/:id/lines/:lineId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = assertLineId(c.req.param("lineId"));
    const body = await readJsonBody(c);
    return c.json({ line: await renameStoryLine(bookId, lineId, stringField(body, "name")) });
  });

  app.delete("/api/books/:id/lines/:lineId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = assertLineId(c.req.param("lineId"));
    const body = await readOptionalJsonBody(c);
    const result = await trashStoryLine(bookId, lineId, body.confirmed === true);
    invalidateArchiveCache(bookId, lineId);
    return c.json({ ...result, lineId });
  });

  app.post("/api/books/:id/lines/fork-archive", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const deviceId = requestDeviceId(c);
    const sourceLineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const result = await forkFromArchive(bookId, stringField(body, "commitHash"), {
      name: optionalTextField(body, "name", "新剧情线名称"),
      sourceLineId: optionalId(body.sourceLineId, assertLineId) ?? sourceLineId,
      deviceId: body.switchTo === false ? undefined : deviceId,
    });
    invalidateArchiveCache(bookId, result.line.id);
    return c.json({ ok: true, ...result }, 201);
  });

  app.put("/api/books/:id/official-line", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await readJsonBody(c);
    const lineId = assertLineId(stringField(body, "lineId"));
    const book = await setOfficialLine(bookId, lineId);
    return c.json({ ok: true, book, officialLineId: lineId });
  });

  app.get("/api/books/:id/compare", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const left = c.req.query("left") ?? "";
    const right = c.req.query("right") ?? "";
    return c.json(await compareVersions(bookId, left, right));
  });

  app.post("/api/books/:id/lines/:lineId/stay", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = assertLineId(c.req.param("lineId"));
    return c.json(await stayOnOriginalLine(bookId, lineId, requestDeviceId(c)));
  });

  app.get("/api/books/:id/lines/:lineId/stay-conflict", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = assertLineId(c.req.param("lineId"));
    return c.json(await getStayConflictDetail(bookId, lineId));
  });

  app.post("/api/books/:id/lines/:lineId/stay/resolve", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = assertLineId(c.req.param("lineId"));
    const body = await readJsonBody(c);
    const rawRes = jsonObject(body.resolutions) ?? {};
    const resolutions: Record<string, { choice: "keep_source" | "use_fork" | "merged"; content?: string }> = Object.create(null);
    for (const [k, v] of Object.entries(rawRes)) {
      const obj = jsonObject(v);
      const choice = obj?.choice;
      if (!obj || (choice !== "keep_source" && choice !== "merged" && choice !== "use_fork")) {
        throw new AppError("line_stay_incomplete", "请选择有效的冲突处理方式", 400);
      }
      resolutions[k] = { choice, ...(typeof obj.content === "string" ? { content: obj.content } : {}) };
    }
    return c.json(await resolveStayConflicts(bookId, lineId, resolutions, stringField(body, "opId"), stringField(body, "previewDigest")));
  });

  app.get("/api/books/:id/framework", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const fullFramework = await readFramework(bookId, lineId);
    const lite = c.req.query("lite") === "1" || c.req.query("lite") === "true";
    const framework = lite
      ? {
          ...fullFramework,
          parts: fullFramework.parts.map((part) => ({
            ...part,
            chapters: part.chapters.map((chapter) => ({
              ...chapter,
              outline: "",
              emotion: "",
              characters: [],
              hook: "",
              fields: undefined,
            })),
          })),
        }
      : fullFramework;
    const tpl = await getBookTemplate(bookId, lineId);
    return c.json({
      framework,
      version: frameworkVersion(fullFramework),
      template: {
        ...tpl.framework,
        ...(tpl.partLabel ? { partLabel: tpl.partLabel } : {}),
        ...(tpl.chapterLabel ? { chapterLabel: tpl.chapterLabel } : {}),
        foreshadowingEnabled: tpl.foreshadowingEnabled,
        foreshadowingLabel: tpl.foreshadowingLabel,
        sourceTrackingEnabled: tpl.sourceTrackingEnabled,
      },
      draftParts: listProposalsOfKind(bookId, "framework_part", lineId),
    });
  });

  app.post("/api/books/:id/framework/paste-outline", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    try {
      const result = await parseAndProposePasteOutline(bookId, typeof body.outlineText === "string" ? body.outlineText : "", lineId);
      return c.json({
        ok: true,
        ...result,
        summary: proposalsSummary(bookId, lineId),
      });
    } catch (error) {
      if (error instanceof AppError) {
        return c.json(serializeAiFailure(error));
      }
      throw error;
    }
  });

  app.post("/api/books/:id/framework/draft", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const techniqueIds = stringList(body.techniqueIds);
    try {
      const { parts, diagnostics } = await generateFrameworkDraftResult(
        bookId,
        lineId,
        techniqueIds?.length ? { techniqueIds } : undefined,
      );
      const response: FrameworkDraftResponse = {
        ok: true,
        parts,
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
        summary: proposalsSummary(bookId, lineId),
      };
      return c.json(response);
    } catch (error) {
      if (error instanceof AppError) {

        return c.json(serializeAiFailure(error));
      }
      throw error;
    }
  });

  app.put("/api/books/:id/framework/part", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const partId = optionalTextField(body, "partId", "部编号") || null;
    const part = await withLineLock(bookId, lineId, () => saveFrameworkPart(bookId, partId, {
      title: stringField(body, "title"),
      summary: optionalTextField(body, "summary", "部梗概"),
      climax: optionalTextField(body, "climax", "高潮"),
      chapterIds: stringList(body.chapterIds),
      moveUnlistedToPartId: optionalTextField(body, "moveUnlistedToPartId", "章节去向"),
      version: optionalTextField(body, "version", "版本"),
    }, lineId));
    return c.json({ part });
  });

  app.post("/api/books/:id/framework/chapters", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const chapter = await withLineLock(bookId, lineId, () => insertChapter(bookId, {
      ...outlineInput(body),
      partId: optionalTextField(body, "partId", "部编号"),
      beforeChapterId: optionalId(body.beforeChapterId, assertChapterId),
    }, lineId));
    return c.json({ chapter }, 201);
  });

  app.put("/api/books/:id/chapters/:chapterId/order", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const chapter = await withLineLock(bookId, lineId, () => moveChapter(bookId, chapterId, {
      partId: stringField(body, "partId"),
      beforeChapterId: optionalId(body.beforeChapterId, assertChapterId),
      version: optionalTextField(body, "version", "版本"),
    }, lineId));
    return c.json({ chapter });
  });

  app.delete("/api/books/:id/chapters/:chapterId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const trashItem = await trashChapter(bookId, chapterId, {
      confirmed: body.confirmed === true,
      lineId,
      version: optionalTextField(body, "version", "版本"),
    });
    invalidateArchiveCache(bookId, lineId);
    return c.json({ chapter: { id: chapterId, title: trashItem.title }, trashItem });
  });

  app.get("/api/books/:id/settings", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    return c.json({ settings: await getBookSettings(bookId, lineId) });
  });

  const handleSaveBookSettings = async (c: Context) => {
    const bookId = assertBookId(c.req.param("id") ?? "");
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readJsonBody(c);
    const settings = await withLineLock(bookId, lineId, () => saveBookSettings(bookId, body as Partial<BookSettings>, lineId));
    return c.json({ settings });
  };
  app.put("/api/books/:id/settings", handleSaveBookSettings);
  app.patch("/api/books/:id/settings", handleSaveBookSettings);

  app.get("/api/books/:id/workflow", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    return c.json(await getBookWorkflowSummary(bookId, lineId));
  });

  app.patch("/api/books/:id/framework/chapters/:chapterId/freedom", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readJsonBody(c);
    const freedom = body.freedom;
    if (freedom !== "tight" && freedom !== "medium" && freedom !== "loose") {
      throw new AppError("invalid_freedom", "写作自由度只能选择紧、中或松", 400);
    }
    const chapter = await setChapterFreedom(bookId, lineId, chapterId, freedom as ChapterFreedom);
    return c.json({ chapter });
  });

  app.get("/api/books/:id/chapters/:chapterId/improv-notes", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const draftId = optionalId(c.req.query("draftId"), assertRequestId);
    return c.json({ notes: listChapterImprovNotes(bookId, lineId, chapterId, draftId) });
  });

  app.post("/api/books/:id/improv-notes/:noteId/resolve", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const noteId = assertImprovNoteId(c.req.param("noteId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readJsonBody(c);
    const action = body.action;
    if (action !== "promote_lore" && action !== "promote_outline" && action !== "dismiss") {
      throw new AppError("invalid_improv_action", "不支持的即兴条目处理方式", 400);
    }
    const result = await resolveImprovNote(bookId, lineId, noteId, action);
    return c.json(result);
  });

  app.post("/api/books/:id/chapters/:chapterId/prewrite/touch", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const prewrite = await touchPrewrite(bookId, lineId, chapterId);
    return c.json({ prewrite });
  });

  app.get("/api/books/:id/prewrite/status", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const anchorChapterId = optionalId(c.req.query("anchorChapterId"), assertChapterId);
    return c.json({ prewrite: getPrewriteStatus(bookId, lineId, anchorChapterId) });
  });

  app.post("/api/books/:id/prewrite/:targetChapterId/cancel", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const targetChapterId = assertChapterId(c.req.param("targetChapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    return c.json({ prewrite: cancelPrewrite(bookId, lineId, targetChapterId) });
  });

  app.post("/api/books/:id/batch-write", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readJsonBody(c);
    const startChapterId = assertChapterId(stringField(body, "startChapterId"));
    const endChapterId = assertChapterId(stringField(body, "endChapterId"));
    const skipDone = optionalBooleanField(body, "skipDone", "跳过已完成章节");
    const skipWithBody = optionalBooleanField(body, "skipWithBody", "跳过已有正文章节");
    const job = await startBatchWriteJob(bookId, lineId, {
      startChapterId,
      endChapterId,
      skipDone,
      skipWithBody,
    });
    return c.json({ job }, 201);
  });

  app.get("/api/books/:id/batch-write/active", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    return c.json(getActiveBatchWriteJob(bookId, lineId));
  });

  app.post("/api/books/:id/batch-write/:jobId/pause", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const jobId = assertBatchJobId(c.req.param("jobId"));
    return c.json({ job: pauseBatchWriteJob(bookId, lineId, jobId) });
  });

  app.post("/api/books/:id/batch-write/:jobId/resume", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const jobId = assertBatchJobId(c.req.param("jobId"));
    return c.json({ job: await resumeBatchWriteJob(bookId, lineId, jobId) });
  });

  app.post("/api/books/:id/batch-write/:jobId/cancel", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const jobId = assertBatchJobId(c.req.param("jobId"));
    return c.json({ job: cancelBatchWriteJob(bookId, lineId, jobId) });
  });

  app.put("/api/books/:id/chapters/:chapterId/outline", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const body = await readJsonBody(c);
    const lineId = await requestLineId(c, bookId);
    return withLineLock(bookId, lineId, async () => {
      const chapter = await saveChapterOutline(
        bookId,
        chapterId,
        outlineInput(body),
        lineId,
      );
      return c.json({ chapter });
    });
  });

  app.post("/api/books/:id/writing-room", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await readOptionalJsonBody(c);
    const requestedChapterId =
      typeof body.chapterId === "string" && body.chapterId ? assertChapterId(body.chapterId) : null;
    const lineId = await requestLineId(c, bookId);
    let framework;
    let chapter: ChapterContent;
    if (requestedChapterId) {
      [framework, chapter] = await Promise.all([
        readFramework(bookId, lineId),
        readChapterContent(bookId, requestedChapterId, lineId),
      ]);
    } else {
      const existing = await readFramework(bookId, lineId);
      const first = allChapters(existing)[0];
      if (first) {
        framework = existing;
        chapter = await readChapterContent(bookId, first.id, lineId);
      } else {
        const opened = await withLineLock(bookId, lineId, () => ensureWritingChapter(bookId, lineId));
        framework = opened.framework;
        chapter = opened.content;
      }
    }
    const book = await getBookSummary(bookId, true, lineId);
    const tpl = await getBookTemplate(bookId, lineId);
    const response: WritingRoomData & { lineId: string; sourceTrackingEnabled?: boolean } = {
      book,
      lineId,
      sourceTrackingEnabled: tpl.sourceTrackingEnabled,
      framework,
      chapter,
      draft: getChapterDraftView(bookId, chapter.chapterId, lineId),
      archives: body.includeArchives === false ? [] : await archivesOf(bookId, lineId),
    };
    return c.json(response);
  });

  app.get("/api/books/:id/search", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const q = c.req.query("q") ?? "";
    const partId = c.req.query("partId") || undefined;
    const caseSensitive = c.req.query("caseSensitive") === "1" || c.req.query("caseSensitive") === "true";
    const wholeWord = c.req.query("wholeWord") === "1" || c.req.query("wholeWord") === "true";
    return c.json(await searchManuscript(bookId, q, { partId, caseSensitive, wholeWord }, lineId));
  });

  app.post("/api/books/:id/search/replace-preview", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    return c.json(await previewBatchReplace(bookId, {
      query: typeof body.query === "string" ? body.query : "",
      replacement: typeof body.replacement === "string" ? body.replacement : "",
      caseSensitive: body.caseSensitive === true,
      wholeWord: body.wholeWord === true,
      partId: optionalTextField(body, "partId", "分部") || undefined,
      chapterIds: stringList(body.chapterIds),
    }, lineId));
  });

  app.post("/api/books/:id/search/replace-propose", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const checklist = await createBatchReplaceProposal(bookId, {
      query: typeof body.query === "string" ? body.query : "",
      replacement: typeof body.replacement === "string" ? body.replacement : "",
      caseSensitive: body.caseSensitive === true,
      wholeWord: body.wholeWord === true,
      partId: optionalTextField(body, "partId", "分部") || undefined,
      chapterIds: stringList(body.chapterIds),
    }, lineId, "writing");
    return c.json({ ok: true, checklist }, 201);
  });

  app.get("/api/books/:id/chapters/:chapterId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const includeArchives = c.req.query("includeArchives") !== "0";
    const chapter: ChapterContent = await readChapterContent(bookId, chapterId, lineId);
    return c.json({
      chapter,
      draft: getChapterDraftView(bookId, chapterId, lineId),
      archives: includeArchives ? await archivesOf(bookId, lineId) : [],
    });
  });

  app.post("/api/books/:id/chapters", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    return withLineLock(bookId, lineId, async () => {
      const chapter = await appendChapter(
        bookId,
        {
          title: stringField(body, "title"),
          outline: stringField(body, "outline"),
          emotion: stringField(body, "emotion"),
          characters: Array.isArray(body.characters)
            ? body.characters.filter((item): item is string => typeof item === "string")
            : [],
        },
        lineId,
      );
      publish(bookId, "framework", { chapterId: chapter.id, created: true });
      return c.json({ chapter }, 201);
    });
  });

  app.put("/api/books/:id/chapters/:chapterId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const body = await readJsonBody(c);
    const text = typeof body.text === "string" ? body.text : null;
    if (text === null) throw new AppError("invalid_text", "正文内容格式不对", 400);
    const baseVersion = stringField(body, "baseVersion");
    if (!baseVersion) throw new AppError("missing_version", "缺少正文版本号，请刷新页面", 400);
    const deviceId = requestDeviceId(c);
    const activeLine = effectiveBookLine(bookId, deviceId) ?? await defaultLineOf(bookId, deviceId);
    const lineId = optionalId(body.targetLineId, assertLineId) ?? activeLine;
    if (!isLineActive(bookId, lineId)) {
      throw new AppError("target_line_deleted", "原来的剧情线已不可用，暂存正文仍留在本机", 409);
    }
    return withLineLock(bookId, lineId, async () => {
      const chapter: ChapterContent = await saveChapterText(
        bookId,
        chapterId,
        text,
        baseVersion,
        lineId,
        {
          clientMutationId: optionalId(body.clientMutationId, assertRequestId),
          editSessionId: optionalId(body.editSessionId, assertRequestId),
          clear: body.clear === true,
          deviceId,
        },
      );
      return c.json({ chapter });
    });
  });

  app.get("/api/books/:id/chapter-conflicts/:conflictId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    return c.json({ copy: getChapterConflictCopy(bookId, lineId, c.req.param("conflictId")) });
  });

  app.get("/api/books/:id/chapters/:chapterId/drafts", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    return c.json({ versions: listChapterDrafts(bookId, chapterId, lineId) });
  });

  app.post("/api/books/:id/chapters/:chapterId/depart", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const body = await readOptionalJsonBody(c);
    const deviceId = requestDeviceId(c) ?? optionalId(body.deviceId, assertRequestId);
    const targetLineId = assertLineId(stringField(body, "targetLineId"));
    const editSessionId = assertRequestId(stringField(body, "editSessionId"));
    const clientMutationId = assertRequestId(stringField(body, "clientMutationId"));
    const version = stringField(body, "version");
    if (!version) throw new AppError("missing_version", "缺少离开时的正文版本", 400);
    return c.json(await departChapter(bookId, {
      chapterId, targetLineId, editSessionId, clientMutationId, version,
    }, deviceId));
  });

  app.post("/api/books/:id/chapters/:chapterId/finish", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const deviceId = requestDeviceId(c);
    const lineId = await defaultLineOf(bookId, deviceId);
    const result = await finishChapterOnLine(bookId, lineId, chapterId, deviceId);
    publish(bookId, "framework", { lineId: result.lineId, chapterId, status: "done" });
    if (result.archive && !result.openedLine) {
      publish(bookId, "archive", {
        lineId: result.lineId,
        archive: result.archive,
        reason: `本章写完：第 ${result.number} 章 ${result.chapter.title}`,
      });
    }
    return c.json({
      chapter: await readChapterContent(bookId, chapterId, result.lineId),
      archive: result.archive,
      number: result.number,
      lineId: result.lineId,
      openedLine: result.openedLine,
      message: result.openedLine
        ? `已把第 ${result.number} 章标为写完并开新剧情线「${result.openedLine.name}」`
        : `已把第 ${result.number} 章标为写完，存档已生成，正在后台记入记忆本`,
    });
  });

  app.post("/api/books/:id/chapters/:chapterId/write", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const body = await readOptionalJsonBody(c);
    const deviceId = requestDeviceId(c);
    const lineId = await defaultLineOf(bookId, deviceId);
    await getBookFile(bookId, lineId);
    const result: StartWritingResponse = await startChapterWrite(
      bookId,
      chapterId,
      {
        confirm: body.confirm === true,
        finishPrevious: stringField(body, "finishPrevious"),
        fresh: body.fresh === true,
        replaceTaskId: optionalId(body.replaceTaskId, assertTaskId),
        continueFrom: typeof body.continueFrom === "string" ? body.continueFrom : "",
        deviceId,
      },
      lineId,
    );
    return c.json(result);
  });

  app.get("/api/books/:id/chapters/:chapterId/review", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const proposalId = optionalId(c.req.query("proposal"), assertProposalId) ?? null;
    const lineId = await requestLineId(c, bookId);
    return c.json({ review: await getChapterReview(bookId, lineId, chapterId, proposalId) });
  });

  app.post("/api/books/:id/chapters/:chapterId/review", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const body = await readOptionalJsonBody(c);
    const proposalId = optionalId(body.proposalId, assertProposalId) ?? null;
    const lineId = await requestLineId(c, bookId);
    return c.json({ review: await startChapterReview(bookId, lineId, chapterId, proposalId) }, 202);
  });

  app.post("/api/books/:id/chapters/:chapterId/review/:reviewId/annotations/:annotationId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const reviewId = assertReviewId(c.req.param("reviewId"));
    const annotationId = assertAnnotationId(c.req.param("annotationId"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const review = await setReviewAnnotationIgnored(
      bookId, lineId, chapterId, reviewId, annotationId, body.ignored as boolean,
    );
    return c.json({ review });
  });

  app.post("/api/books/:id/chapters/:chapterId/review/:reviewId/retry", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const reviewId = assertReviewId(c.req.param("reviewId"));
    const lineId = await requestLineId(c, bookId);
    return c.json({ review: await retryChapterReview(bookId, lineId, chapterId, reviewId) });
  });

  app.post("/api/books/:id/chapters/:chapterId/review/:reviewId/revise", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const reviewId = assertReviewId(c.req.param("reviewId"));
    const lineId = await requestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const proposalId = optionalId(body.proposalId, assertProposalId) ?? null;
    const task = await startReviewRevision(bookId, lineId, chapterId, reviewId, proposalId);
    return c.json({ task }, 202);
  });

  app.post("/api/books/:id/tasks/:taskId/stop", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const taskId = assertTaskId(c.req.param("taskId"));
    const lineId = await requestLineId(c, bookId);
    const task: WriteTask | null = stopChapterWrite(taskId, bookId, lineId);
    if (!task || task.bookId !== bookId) {
      throw new AppError("task_not_found", "这次写作任务不存在", 404);
    }
    return c.json({ task, draft: getChapterDraftView(bookId, task.chapterId, lineId) });
  });

  app.get("/api/books/:id/tasks/:taskId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const taskId = assertTaskId(c.req.param("taskId"));
    const lineId = await requestLineId(c, bookId);
    const task = getTask(taskId);
    if (!task || task.bookId !== bookId || getTaskRow(taskId)?.line_id !== lineId) {
      throw new AppError("task_not_found", "这次写作任务不存在", 404);
    }
    return c.json({ task, draft: getChapterDraftView(bookId, task.chapterId, lineId) });
  });

  app.post("/api/books/:id/drafts/:proposalId/adopt", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const body = await readOptionalJsonBody(c);
    const lineId = await requestLineId(c, bookId);
    let result;
    try {
      result = await adoptChapterDraft(bookId, proposalId, lineId, {
        force: body.force === true, deviceId: optionalId(c.req.header("X-Device-Id"), assertRequestId),
      });
    } catch (error) {
      if (error instanceof DraftConflictError) {
        return c.json(
          {
            conflict: true,
            message: error.message,
            currentWords: error.currentWords,
            error: { code: error.code, message: error.message },
          },
          409,
        );
      }
      throw error;
    }
    const targetLineId = result.lineId ?? lineId;
    return c.json({
      lineId: targetLineId,
      chapter: await readChapterContent(bookId, result.chapter.id, targetLineId),
      archive: result.archive,
      handEditArchive: result.handEditArchive,
      number: result.number,
      wordCount: result.wordCount,
      message: result.handEditArchive
        ? `已采纳第 ${result.number} 章，标为写完并存档；你之前的正文也存了一份`
        : `已采纳第 ${result.number} 章，标为写完并存档`,
      draft: getChapterDraftView(bookId, result.chapter.id, targetLineId),
      archives: await archivesOf(bookId, targetLineId),
    });
  });

  app.post("/api/books/:id/drafts/:proposalId/discard", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const lineId = await requestLineId(c, bookId);
    const proposal = discardChapterDraft(bookId, proposalId, lineId);
    return c.json({ proposal });
  });

  app.get("/api/books/:id/archives", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    assertLineGitReady(lineDir(bookId, lineId));
    await getBookFile(bookId, lineId);
    return c.json({ archives: await archivesOf(bookId, lineId) });
  });

  async function archiveTarget(c: Context, bookId: string, body: JsonObject, restoring: boolean) {
    const current = await requestLineId(c, bookId);
    const lineId = optionalId(body.targetLineId, assertLineId) ?? current;
    if (lineId !== current) throw new AppError("archive_stale", "剧情线已切换，请核对后重试", 409);
    assertLineGitReady(lineDir(bookId, lineId));
    return prepareArchiveTarget(bookId, lineId, {
      chapterId: optionalId(body.chapterId, assertChapterId),
      version: stringField(body, "version"),
      editSessionId: optionalId(body.editSessionId, assertRequestId),
      clientMutationId: optionalId(body.clientMutationId, assertRequestId),
    }, requestDeviceId(c), restoring);
  }

  app.post("/api/books/:id/archives", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await readJsonBody(c);
    const name = stringField(body, "name").trim();
    if (!name) throw new AppError("invalid_archive_name", "请填写存档点名称", 400);
    return withBookLock(bookId, async () => {
      const lineId = await archiveTarget(c, bookId, body, false);
      const result = await createManualArchive(bookId, name, lineId);
      invalidateArchiveCache(bookId, lineId);
      return c.json({
        ok: true, lineId, ...result,
        archives: await archivesOf(bookId, lineId),
      }, result.created ? 201 : 200);
    });
  });

  app.post("/api/books/:id/archives/:hash/restore", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await readOptionalJsonBody(c);
    return withBookLock(bookId, async () => {
      const lineId = await archiveTarget(c, bookId, body, true);
      const result = await restoreBookArchive(bookId, c.req.param("hash"), lineId);
      invalidateArchiveCache(bookId, lineId);
      return c.json({
        ok: true, lineId, ...result,
        archives: await archivesOf(bookId, lineId),
      });
    });
  });

  app.post("/api/books/:id/chapters/:chapterId/selection-rewrite", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const mode = body.mode === "expand" ? "expand" : "rewrite";
    const result = await proposeSelectionRewrite(bookId, lineId, {
      chapterId,
      mode,
      quote: typeof body.quote === "string" ? body.quote : "",
      before: typeof body.before === "string" ? body.before : "",
      after: typeof body.after === "string" ? body.after : "",
      instruction: typeof body.instruction === "string" ? body.instruction : "",
      baseVersion: typeof body.baseVersion === "string" ? body.baseVersion : undefined,
    });
    return c.json({ ok: true, ...result }, 201);
  });

  app.get("/api/books/:id/export", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const explicitLine = optionalId(c.req.query("line"), assertLineId);
    const officialId = getOfficialLine(bookId);
    const lineId = explicitLine ?? officialId ?? await requestLineId(c, bookId);
    const rawFormat = c.req.query("format");
    if (rawFormat !== "epub" && rawFormat !== "docx" && rawFormat !== "txt" && rawFormat !== "backup") {
      throw new AppError("invalid_export_format", "请选择有效的导出格式（epub、docx、txt 或 backup）", 400);
    }
    const result = await exportBook(bookId, rawFormat as BookExportFormat, lineId);
    return new Response(new Uint8Array(result.data), {
      status: 200,
      headers: {
        "Content-Type": result.contentType,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
        "Cache-Control": "no-store",
      },
    });
  });

  app.get("/api/books/:id/events", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const deviceId = requestDeviceId(c);
    const defaultLine = await defaultLineOf(bookId, deviceId);
    const activeLine = effectiveBookLine(bookId, deviceId) ?? defaultLine;
    const requestedLine = optionalId(c.req.query("line"), assertLineId);
    const lineId = requestedLine ?? activeLine;
    if (!isLineActive(bookId, lineId)) throw new AppError("line_not_found", "这条剧情线不在当前书中", 404);
    await getBookFile(bookId, lineId);
    if (deviceId) onChapterDeviceConnected(bookId, lineId, deviceId);
    const tenantId = currentTenantId();
    const subscription = { lineId, deviceId };
    const rawSince = c.req.query("since"), since = rawSince === undefined ? undefined : Number(rawSince);
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) {
      throw new AppError("invalid_since", "推送序号不对", 400);
    }
    const epoch = c.req.query("epoch");

    setSseHeaders(c);
    return streamSSE(c, async (stream) => {
      const write = (payload: unknown) => stream.writeSSE({ event: "update", data: JSON.stringify(payload) });
      const pending: AppEvent[] = [];
      let buffering = true;
      let queue = Promise.resolve();
      let disconnected = false;
      const enqueue = (event: AppEvent) => {
        queue = queue
          .then(() => {
            if (disconnected || stream.aborted) return;
            return write({ type: "event", event });
          })
          .catch(() => { stream.abort(); });
      };
      const unsubscribe = subscribe(bookId, (event) => {
        if (buffering) pending.push(event);
        else enqueue(event);
      }, subscription);
      let stop: () => void = () => undefined;
      let timer: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (disconnected) return;
        disconnected = true;
        activeSseCleanups.delete(cleanup);
        unsubscribe();
        clearInterval(timer);
        if (deviceId) runWithTenant(tenantId, () => onChapterDeviceDisconnected(bookId, lineId, deviceId));
        stop();
      };
      activeSseCleanups.add(cleanup);
      stream.onAbort(cleanup);
      try {
        const latest = currentSeq();
        const missed = since === undefined
          ? []
          : epoch && epoch !== eventEpoch
            ? null
            : eventsSince(bookId, since, subscription);
        if (missed === null) {
          await write({ type: "resync", seq: latest, epoch: eventEpoch });
        } else {
          for (const event of missed) {
            await write({ type: "event", event });
          }
          await write({ type: "ready", seq: latest, epoch: eventEpoch });
        }
        buffering = false;
        const buffered = pending.splice(0, pending.length);
        if (missed !== null) {
          for (const event of buffered) {
            if (event.seq > latest) enqueue(event);
          }
        }
        if (stream.aborted) return;
        await new Promise<void>((resolve) => {
          stop = resolve;
          timer = setInterval(() => {
            queue = queue
              .then(() => {
                if (disconnected || stream.aborted) return;
                return stream.writeSSE({ event: "ping", data: String(currentSeq()) });
              })
              .catch(() => stream.abort());
          }, 20_000);
          timer.unref();
        });
      } finally {
        cleanup();
      }
    });
  });

  app.get("/api/books/:id/lore", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const { categories, cards, corruptCards } = await listCardsWithCorrupt(bookId, lineId);
    const template = await getBookTemplate(bookId, lineId);
    const sharedCards = getProjectedSeriesCards(bookId, cards);
    const series = getBookSeries(bookId);
    return c.json({ categories, cards, corruptCards, template, sharedCards, series });
  });

  app.post("/api/books/:id/lore", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await readJsonBody(c);
    const rawRequestId = stringField(body, "requestId");
    const requestId = rawRequestId ? assertRequestId(rawRequestId) : "";
    const lineId = await requestLineId(c, bookId);

    const run = async () => {
      if (requestId) {
        const existing = getCreatedRecord(scopedRequestId(bookId, requestId));
        if (
          existing &&
          existing.book_id === bookId &&
          existing.kind === "lore_card" &&
          existing.line_id === lineId
        ) {
          return getCard(bookId, JSON.parse(existing.result_json).cardId as string, lineId);
        }
      }
      return withLineLock(bookId, lineId, async () => {
        if (requestId) {
          const existing = getCreatedRecord(scopedRequestId(bookId, requestId));
          if (
            existing &&
            existing.book_id === bookId &&
            existing.kind === "lore_card" &&
            existing.line_id === lineId
          ) {
            return getCard(bookId, JSON.parse(existing.result_json).cardId as string, lineId);
          }
        }
        const cardId = newCardId();
        const card = await createCard(bookId, loreInput(body), lineId, { id: cardId });
        if (requestId) {
          insertCreatedRecord({
            request_id: scopedRequestId(bookId, requestId),
            book_id: bookId,
            line_id: lineId,
            kind: "lore_card",
            result_json: JSON.stringify({ cardId: card.id }),
            created_at: new Date().toISOString(),
          });
        }
        return card;
      });
    };

    const card = requestId
      ? await dedupe(`lore:${scopedRequestId(bookId, requestId)}`, run)
      : await run();
    return c.json({ card }, 201);
  });

  app.post("/api/books/:id/lore/draft", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const [{ title, synopsis }, template] = await Promise.all([
      getBookFile(bookId, lineId),
      getBookTemplate(bookId, lineId),
    ]);
    try {
      const draft = await generateLoreDraft({
        title,
        synopsis,
        categories: template.loreCategories,
        characterCategory: template.characterCategory,
      });
      const proposals = await withLineLock(bookId, lineId, () => createLoreDraftProposals(bookId, draft.cards, lineId));
      return c.json({
        ok: true,
        proposals,
        ...(draft.diagnostics.length > 0 ? { diagnostics: draft.diagnostics } : {}),
      });
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      return c.json(serializeAiFailure(error));
    }
  });

  app.get("/api/books/:id/lore/:cardId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const cardId = assertCardId(c.req.param("cardId"));
    const lineId = await requestLineId(c, bookId);
    return c.json({ card: await getCard(bookId, cardId, lineId) });
  });

  app.put("/api/books/:id/lore/:cardId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const cardId = assertCardId(c.req.param("cardId"));
    const body = await readJsonBody(c);
    const lineId = await requestLineId(c, bookId);
    return withLineLock(bookId, lineId, async () => {
      const card = await repairCard(bookId, cardId, loreInput(body), lineId);
      return c.json({ card });
    });
  });

  app.delete("/api/books/:id/lore/:cardId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const cardId = assertCardId(c.req.param("cardId"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    if (typeof body.version === "number") {
      const version = body.version;
      const card = await withLineLock(bookId, lineId, () =>
        deleteCard(bookId, cardId, { version, confirmed: body.confirmed === true }, lineId),
      );
      return c.json({ card });
    }
    const entry = await getCardEntry(bookId, cardId, lineId);
    if (!("corrupt" in entry && entry.corrupt === true)) {
      throw new AppError("missing_version", "缺少资料卡版本，请刷新后再试", 400);
    }
    const card = await withLineLock(bookId, lineId, () =>
      deleteCorruptCard(bookId, cardId, { confirmed: body.confirmed === true }, lineId),
    );
    return c.json({ card });
  });

  app.get("/api/books/:id/memory", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const framework = await readFramework(bookId, lineId);
    const memory = await loadMemory(bookId, framework, lineId);
    const runs = allMemoryRuns(bookId, lineId);
    const statusRows = chapterStatusRows(framework, runs).map((row) => ({
      chapterId: row.chapterId,
      chapterNumber: row.chapterNumber,
      chapterTitle: row.chapterTitle,
      activeCount: row.recordCount,
      pendingCount: row.pendingCount,
      status: row.status,
      error: row.error,
      updatedAt: row.updatedAt,
    }));
    const chapters = new Map(statusRows.map((row) => [row.chapterId, row]));
    const physicalRecords = memory.all.filter((record) => !isKnowledgeStateRecord(record));
    const template = await getBookTemplate(bookId, lineId);
    const rawLimit = c.req.query("limit");
    if (rawLimit !== undefined && rawLimit !== "") {
      const parsedLimit = Number(rawLimit);
      const rawOffset = c.req.query("offset");
      const parsedOffset = rawOffset !== undefined && rawOffset !== "" ? Number(rawOffset) : 0;
      if (!Number.isFinite(parsedLimit) || !Number.isFinite(parsedOffset)) {
        throw new AppError("invalid_pagination", "分页参数 limit/offset 格式不对", 400);
      }
      const rawStatus = c.req.query("status");
      const status =
        rawStatus === "active" || rawStatus === "revoked" || rawStatus === "pending_review" || rawStatus === "superseded" || rawStatus === "all"
          ? rawStatus
          : undefined;
      const page = await queryMemoryPage(bookId, framework, lineId, {
        limit: parsedLimit,
        offset: parsedOffset,
        category: c.req.query("category") || undefined,
        subject: c.req.query("subject") || undefined,
        status,
        q: c.req.query("q") || undefined,
        asOfChapterId: c.req.query("asOfChapterId") || undefined,
      }, memory);
      const pageRecords = page.records.map((view) => ({
        ...view,
        recordCount: chapters.get(view.fromChapterId)?.activeCount ?? 0,
      }));
      return c.json({
        records: await annotateDeletedLoreReferences(bookId, pageRecords, lineId),
        total: page.total,
        limit: page.limit,
        offset: page.offset,
        hasMore: page.hasMore,
        categories: template.memoryRecords.map(({ category }) => category),
        aspects: MEMORY_ASPECTS,
        subjects: subjectList(physicalRecords),
        chapters: statusRows,
        ...(memory.corruptLines.length > 0 ? { corruptLines: memory.corruptLines } : {}),
      });
    }
    const chapterOrder = allChapters(framework);
    const records = physicalRecords.map((record) => {
      const view = recordView(record, framework, chapterOrder);
      const run = chapters.get(record.fromChapterId);
      return {
        ...view,

        recordCount: run?.activeCount ?? 0,
      };
    });
    const response: Omit<MemoryListResponse, "categories"> & {
      categories: string[];
      aspects: readonly string[];
      corruptLines?: typeof memory.corruptLines;
    } = {
      categories: template.memoryRecords.map(({ category }) => category),
      aspects: MEMORY_ASPECTS,
      records: await annotateDeletedLoreReferences(bookId, records, lineId),
      subjects: subjectList(physicalRecords),
      chapters: statusRows,
      ...(memory.corruptLines.length > 0 ? { corruptLines: memory.corruptLines } : {}),
    };
    return c.json(response);
  });

  app.get("/api/books/:id/memory/chapters/:chapterId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    const framework = await readFramework(bookId, lineId);
    const numbers = new Map(allChapters(framework).map((chapter, index) => [chapter.id, index + 1]));
    if (!numbers.has(chapterId)) {
      throw new AppError("chapter_not_found", "这一章不在框架里", 404);
    }
    const memory = await loadMemory(bookId, framework, lineId);
    const records = chapterMemoryRecords(memory.all, chapterId).map((record) =>
      recordView(record, framework),
    );
    const status = memoryStatusOf(bookId, lineId, chapterId);
    const chapter = allChapters(framework).find((item) => item.id === chapterId)!;
    const response: MemoryChapterView = {
      chapterId,
      chapterNumber: numbers.get(chapterId) ?? 0,
      chapterTitle: chapter.title,
      status: {
        chapterId,
        chapterNumber: numbers.get(chapterId) ?? 0,
        chapterTitle: chapter.title,
        activeCount: records.filter((record) => record.status === "active").length,
        pendingCount: records.filter((record) => record.status === "pending_review").length,
        status: status.status,
        error: status.error,
        updatedAt: status.updatedAt,
      },
      records: await annotateDeletedLoreReferences(bookId, records, lineId),
    };
    return c.json(response);
  });

  app.post("/api/books/:id/memory/records", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    await validateMemoryCategory(bookId, lineId, body);
    const record = await addMemoryRecord(bookId, lineId, body);
    return c.json({ record }, 201);
  });

  app.put("/api/books/:id/memory/records/:recordId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    await validateMemoryCategory(bookId, lineId, body);
    const record = await editMemoryRecord(bookId, lineId, recordId(c.req.param("recordId")), body);
    return c.json({ record });
  });

  app.post("/api/books/:id/memory/chapters/:chapterId/redo", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    const framework = await readFramework(bookId, lineId);
    const chapter = allChapters(framework).find((item) => item.id === chapterId);
    if (!chapter) throw new AppError("chapter_not_found", "这一章不在框架里", 404);
    if (chapter.status !== "done") {
      throw new AppError(
        "chapter_not_done",
        "这一章还没有标为写完，写完才会记入记忆本",
        409,
      );
    }
    redoChapterMemory(bookId, lineId, chapterId);
    return c.json({ ok: true, status: memoryStatusOf(bookId, lineId, chapterId) });
  });

  app.post("/api/books/:id/memory/records/:recordId/revoke", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const id = recordId(c.req.param("recordId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await revokeMemoryRecord(bookId, id, lineId);
    return c.json({ ok: true });
  });

  app.post("/api/books/:id/memory/records/:recordId/restore", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const id = recordId(c.req.param("recordId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await restoreMemoryRecord(bookId, id, lineId);
    return c.json({ ok: true });
  });

  app.post("/api/books/:id/memory/records/:recordId/confirm", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const id = recordId(c.req.param("recordId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await confirmMemoryRecord(bookId, id, lineId);
    return c.json({ ok: true });
  });

  app.post("/api/books/:id/memory/pending/confirm", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const chapterId = optionalId(body.chapterId, assertChapterId);
    const confirmedIds = await confirmPendingMemoryRecords(bookId, lineId, chapterId);
    return c.json({ ok: true, count: confirmedIds.length, recordIds: confirmedIds });
  });

  app.get("/api/books/:id/memory/as-of", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const framework = await readFramework(bookId, lineId);
    const chapters = allChapters(framework);
    const raw = c.req.query("chapter");
    const subject = c.req.query("subject");
    let number = Number(raw);
    if (raw && /^ch_[a-z0-9]{8,32}$/.test(raw)) {
      const index = chapters.findIndex((chapter) => chapter.id === raw);
      if (index < 0) throw new AppError("chapter_not_found", "这一章不在框架里", 404);
      number = index + 1;
    }
    if (!Number.isInteger(number) || number < 1) {
      throw new AppError(
        "invalid_chapter_number",
        raw && !/^\d+$/.test(raw) ? "要看第几章？请填一个章号" : "要看第几章？请填一个大于 0 的章号",
        400,
      );
    }
    if (number > chapters.length && chapters.length > 0) {
      throw new AppError(
        "chapter_number_too_large",
        `这本书现在只有 ${chapters.length} 章，看不到第 ${number} 章时的状态`,
        400,
      );
    }
    const memory = await loadMemory(bookId, framework, lineId);
    const response: AsOfResponse = {
      chapterNumber: number,
      entries: asOf(framework, memory.all, number, {
        subject: typeof subject === "string" && subject ? subject : undefined,
      }),
    };
    return c.json(response);
  });

  app.get("/api/books/:id/knowledge", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const template = await getBookTemplate(bookId, lineId);
    if (!template.knowledgeTrackingEnabled) {
      return c.json({ enabled: false, records: [] });
    }
    const framework = await readFramework(bookId, lineId);
    const chapters = allChapters(framework);
    const memory = await loadMemory(bookId, framework, lineId);
    const rawChapter = c.req.query("chapter")?.trim();
    const rawSubject = c.req.query("subject")?.trim();
    const subject = rawSubject || undefined;

    if (rawChapter) {
      let chapterNo = Number(rawChapter);
      if (/^ch_[a-z0-9]{8,32}$/.test(rawChapter)) {
        const index = chapters.findIndex((chapter) => chapter.id === rawChapter);
        if (index < 0) throw new AppError("chapter_not_found", "这一章不在框架里", 404);
        chapterNo = index + 1;
      }
      if (!Number.isInteger(chapterNo) || chapterNo < 1) {
        throw new AppError(
          "invalid_chapter_number",
          !/^\d+$/.test(rawChapter) ? "要看第几章？请填一个章号" : "要看第几章？请填一个大于 0 的章号",
          400,
        );
      }
      if (chapterNo > chapters.length && chapters.length > 0) {
        throw new AppError(
          "chapter_number_too_large",
          `这本书现在只有 ${chapters.length} 章，看不到第 ${chapterNo} 章时的状态`,
          400,
        );
      }
      const rawRecords = knowledgeAsOf(framework, memory.all, chapterNo, { subject });
      const records = await annotateDeletedLoreReferences(bookId, rawRecords, lineId);
      const asOfByChapter: AsOfEntry[] = asOf(framework, memory.all, chapterNo, {
        subject,
        includeKnowledge: true,
      }).filter((entry) => entry.category === "知情记录" || entry.aspect === "知情");
      return c.json({ enabled: true, records, asOfByChapter });
    }

    const rawRecords = memory.all
      .filter((record) => record.category === "知情记录" || record.aspect === "知情")
      .filter((record) => !subject || record.subject === subject)
      .map((record) => recordView(record, framework))
      .sort(
        (a, b) =>
          a.chapterNumber - b.chapterNumber ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      );
    const records = await annotateDeletedLoreReferences(bookId, rawRecords, lineId);
    return c.json({ enabled: true, records });
  });

  app.post("/api/books/:id/knowledge", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const template = await getBookTemplate(bookId, lineId);
    if (!template.knowledgeTrackingEnabled) {
      throw new AppError("knowledge_tracking_disabled", "当前文体模板未启用人物知情记录", 400);
    }
    const body = await readJsonBody(c);
    const record = await addMemoryRecord(bookId, lineId, {
      category: "知情记录",
      aspect: "知情",
      subject: body.subject,
      fromChapterId: body.fromChapterId,
      content: body.content,
      quote: body.quote ?? "",
      knowledgeTopic: body.knowledgeTopic,
    });
    return c.json({ record }, 201);
  });

  app.get("/api/books/:id/context/:chapterId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const proposalId = c.req.query("proposal");
    if (proposalId && !/^prop_[a-z0-9]{8,32}$/.test(proposalId)) {
      throw new AppError("invalid_proposal_id", "这版草稿的编号不对", 400);
    }
    return c.json(
      await getContextView(bookId, chapterId, lineId, proposalId ?? null),
    );
  });

  app.put("/api/books/:id/context/:chapterId/cards/:cardId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const cardId = assertCardId(c.req.param("cardId"));
    const lineId = await requestLineId(c, bookId);
    const { decision } = await readJsonBody(c);
    await setContextCardOverride(bookId, lineId, chapterId, cardId, decision);
    return c.json({ ok: true });
  });

  app.get("/api/books/:id/reading", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const officialId = getOfficialLine(bookId);
    const activeLine = await requestLineId(c, bookId);
    const defaultReadingLine = officialId ?? activeLine;
    const explicitLine = optionalId(c.req.query("line"), assertLineId);
    const targetLine = explicitLine ?? defaultReadingLine;
    if (!isLineActive(bookId, targetLine)) {
      throw new AppError("line_not_found", "这条剧情线不在当前书中", 404);
    }
    const commitHash = c.req.query("commit")?.trim() || null;
    const rawChapter = c.req.query("chapter");
    if (rawChapter && !/^ch_[a-z0-9]{8,32}$/.test(rawChapter)) {
      throw new AppError("invalid_chapter_id", "这一章的编号不对", 400);
    }
    const isSwitchedLine = Boolean(explicitLine && explicitLine !== defaultReadingLine);
    const readOnly = Boolean(commitHash) || isSwitchedLine;
    const viewSource = commitHash
      ? "commit"
      : isSwitchedLine
        ? "line"
        : officialId === targetLine
          ? "official"
          : "active";
    return c.json({
      ...(await readReadingView(bookId, targetLine, rawChapter ?? null, {
        commitHash,
        readOnly,
        viewSource,
        includeMetadata: c.req.query("meta") !== "0",
      })),
      deviceLineId: activeLine,
    });
  });

  app.post("/api/books/:id/reading/annotations", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const officialId = getOfficialLine(bookId);
    const activeLine = await requestLineId(c, bookId);
    const targetLine = optionalId(c.req.query("line"), assertLineId) ?? officialId ?? activeLine;
    if (targetLine !== (officialId ?? activeLine)) {
      throw new AppError("reading_readonly", "只读预览其他剧情线或历史快照时不能添加批注", 409);
    }
    const body = await readJsonBody(c);
    const chapterId = assertChapterId(stringField(body, "chapterId"));
    const review = await addReaderAnnotation(bookId, targetLine, {
      chapterId,
      quote: typeof body.quote === "string" ? body.quote : "",
      before: typeof body.before === "string" ? body.before : "",
      after: typeof body.after === "string" ? body.after : "",
      message: typeof body.message === "string" ? body.message : "",
    });
    return c.json({ review }, 201);
  });

  app.delete("/api/books/:id/reading/annotations/:reviewId/:annotationId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const officialId = getOfficialLine(bookId);
    const activeLine = await requestLineId(c, bookId);
    const targetLine = optionalId(c.req.query("line"), assertLineId) ?? officialId ?? activeLine;
    const chapterId = assertChapterId(c.req.query("chapterId") ?? "");
    const reviewId = assertReviewId(c.req.param("reviewId"));
    const annotationId = assertAnnotationId(c.req.param("annotationId"));
    const review = await deleteReaderAnnotation(bookId, targetLine, chapterId, reviewId, annotationId);
    return c.json({ review });
  });

  app.post("/api/books/:id/reading/rewrite", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const officialId = getOfficialLine(bookId);
    const activeLine = await requestLineId(c, bookId);
    const targetLine = optionalId(c.req.query("line"), assertLineId) ?? officialId ?? activeLine;
    if (targetLine !== (officialId ?? activeLine)) {
      throw new AppError("reading_readonly", "只读预览其他剧情线或历史快照时不能改写正文", 409);
    }
    const body = await readJsonBody(c);
    const chapterId = assertChapterId(stringField(body, "chapterId"));
    const result = await proposeSelectionRewrite(bookId, targetLine, {
      chapterId,
      mode: body.mode === "expand" ? "expand" : "rewrite",
      quote: typeof body.quote === "string" ? body.quote : "",
      before: typeof body.before === "string" ? body.before : "",
      after: typeof body.after === "string" ? body.after : "",
      instruction: typeof body.instruction === "string" ? body.instruction : "",
    });
    return c.json({ ok: true, ...result }, 201);
  });

  app.get("/api/books/:id/sources", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    return c.json(await listSources(bookId, lineId));
  });

  app.post("/api/books/:id/sources", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const kind = body.kind === "doc" || body.kind === "note" || body.kind === "archive" ? body.kind : "interview";
    const reliability = body.reliability === "secondary" || body.reliability === "unverified" ? body.reliability : "verified";
    const source = await createSource(bookId, {
      title: stringField(body, "title"),
      kind,
      origin: optionalTextField(body, "origin", "出处渠道"),
      occurredAt: optionalTextField(body, "occurredAt", "发生时间"),
      summary: optionalTextField(body, "summary", "摘要"),
      content: optionalTextField(body, "content", "正文材料"),
      reliability,
      tags: stringList(body.tags),
    }, lineId);
    return c.json({ source }, 201);
  });

  app.put("/api/books/:id/sources/:sourceId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const source = await updateSource(bookId, c.req.param("sourceId"), {
      title: body.title !== undefined ? stringField(body, "title") : undefined,
      kind: body.kind === "interview" || body.kind === "doc" || body.kind === "note" || body.kind === "archive" ? body.kind : undefined,
      origin: optionalTextField(body, "origin", "出处渠道"),
      occurredAt: optionalTextField(body, "occurredAt", "发生时间"),
      summary: optionalTextField(body, "summary", "摘要"),
      content: optionalTextField(body, "content", "正文材料"),
      reliability: body.reliability === "verified" || body.reliability === "secondary" || body.reliability === "unverified" ? body.reliability : undefined,
      tags: stringList(body.tags),
      version: typeof body.version === "number" ? body.version : undefined,
    }, lineId);
    return c.json({ source });
  });

  app.delete("/api/books/:id/sources/:sourceId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    await deleteSource(bookId, c.req.param("sourceId"), lineId);
    return c.json({ ok: true });
  });

  app.post("/api/books/:id/sources/annotations", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const annotation = await createSourceAnnotation(bookId, {
      chapterId: assertChapterId(stringField(body, "chapterId")),
      kind: body.kind === "speculation" ? "speculation" : "citation",
      sourceId: typeof body.sourceId === "string" && body.sourceId ? body.sourceId : null,
      sourceTitle: typeof body.sourceTitle === "string" ? body.sourceTitle : null,
      quote: typeof body.quote === "string" ? body.quote : "",
      before: typeof body.before === "string" ? body.before : "",
      after: typeof body.after === "string" ? body.after : "",
      note: typeof body.note === "string" ? body.note : "",
      confirmed: body.confirmed === true,
    }, lineId);
    return c.json({ annotation }, 201);
  });

  app.put("/api/books/:id/sources/annotations/:annotationId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const annotation = await updateSourceAnnotation(bookId, c.req.param("annotationId"), {
      kind: body.kind === "citation" || body.kind === "speculation" ? body.kind : undefined,
      sourceId: body.sourceId !== undefined ? (typeof body.sourceId === "string" && body.sourceId ? body.sourceId : null) : undefined,
      sourceTitle: body.sourceTitle !== undefined ? (typeof body.sourceTitle === "string" ? body.sourceTitle : null) : undefined,
      note: body.note !== undefined ? String(body.note) : undefined,
      confirmed: typeof body.confirmed === "boolean" ? body.confirmed : undefined,
    }, lineId);
    return c.json({ annotation });
  });

  app.delete("/api/books/:id/sources/annotations/:annotationId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    await deleteSourceAnnotation(bookId, c.req.param("annotationId"), lineId);
    return c.json({ ok: true });
  });

  app.put("/api/books/:id/reading/progress", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const explicitLine = optionalId(c.req.query("line"), assertLineId);
    const lineId = explicitLine ?? getOfficialLine(bookId) ?? await requestLineId(c, bookId);
    if (!isLineActive(bookId, lineId)) {
      throw new AppError("line_not_found", "这条剧情线不在当前书中", 404);
    }
    const anchor = await readJsonBody(c);
    return c.json({ progress: await setReadingProgress(bookId, lineId, anchor) });
  });

  app.get("/api/reading/settings", (c) => c.json({ settings: getReadingSettings() }));
  app.put("/api/reading/settings", async (c) => c.json({ settings: setReadingSettings(await readJsonBody(c)) }));

  app.get("/api/books/:id/chat", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const scope = await conversationScope(c, bookId);
    const rawBefore = c.req.query("before");
    return c.json(await conversationHistory(scope, { before: rawBefore === undefined ? undefined : Number(rawBefore) }));
  });

  app.post("/api/books/:id/chat", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await readJsonBody(c);
    const scope = await conversationScope(c, bookId, body);
    return c.json(await sendConversationMessage(scope, {
      text: stringField(body, "text"),
      requestId: optionalId(body.requestId, assertRequestId),
    }, conversationDependencies), 202);
  });

  app.post("/api/books/:id/chat/new", async (c) => {
    const scope = await conversationScope(c, assertBookId(c.req.param("id")));
    return c.json(await newConversation(scope));
  });

  app.post("/api/books/:id/chat/:taskId/stop", async (c) => {
    const scope = await conversationScope(c, assertBookId(c.req.param("id")));
    return c.json(stopConversationReply(scope, c.req.param("taskId")));
  });

  app.post("/api/books/:id/chat/:taskId/retry", async (c) => {
    const scope = await conversationScope(c, assertBookId(c.req.param("id")));
    return c.json(await retryConversationReply(scope, c.req.param("taskId"), conversationDependencies));
  });

  app.post("/api/books/:id/chat/plans/:planId/confirm", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const planId = assertPlanId(c.req.param("planId"));
    return c.json(await confirmPendingPlan(bookId, lineId, planId, conversationDependencies));
  });

  app.post("/api/books/:id/chat/plans/:planId/reject", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const planId = assertPlanId(c.req.param("planId"));
    const body = await readOptionalJsonBody(c);
    const reason = optionalTextField(body, "reason", "拒绝原因");
    return c.json(await rejectPendingPlan(bookId, lineId, planId, reason));
  });

  app.get("/api/books/:id/checklists", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    return c.json({ checklists: listProposalChecklists(bookId, lineId) });
  });

  app.get("/api/books/:id/checklists/:proposalId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    return c.json({ checklist: getProposalChecklist(bookId, lineId, assertProposalId(c.req.param("proposalId"))) });
  });

  app.post("/api/books/:id/checklists/:proposalId/accept", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const baseScope = await conversationScope(c, bookId);
    const explicitLine = optionalId(c.req.query("line"), assertLineId);
    if (explicitLine && !isLineActive(bookId, explicitLine)) {
      throw new AppError("line_not_found", "这条剧情线不在当前书中", 404);
    }
    const scope = explicitLine ? { ...baseScope, lineId: explicitLine } : baseScope;
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const input = await readJsonBody(c) as AcceptProposalOptions;
    const result = await acceptProposalItems(scope.bookId, scope.lineId, proposalId, {
      itemIds: input.itemIds,
      decisions: input.decisions,
      confirmDelete: input.confirmDelete === true,
      deviceId: scope.deviceId,
    });
    let writing = null;
    try {
      writing = await resumeConversationWriteAfterChecklist(scope, proposalId);
    } catch (error) {
      writing = { ok: false, error: serializeApiError(error).body.error };
    }
    return c.json({ ...result, writing });
  });

  app.post("/api/books/:id/checklists/:proposalId/reject", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const body = await readOptionalJsonBody(c);
    const itemIds = stringList(body.itemIds);
    const reason = optionalTextField(body, "reason", "拒绝原因");
    const { preferenceSaved, ...checklist } = await rejectProposalItems(
      bookId,
      lineId,
      proposalId,
      itemIds,
      { reason },
    );
    return c.json({ checklist, proposal: checklist, preferenceSaved });
  });

  app.get("/api/books/:id/proposals", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const template = await getBookTemplate(bookId, lineId);
    const response: ProposalsResponse = {
      ...proposalsSummary(bookId, lineId),
      categories: template.loreCategories,
    };
    return c.json(response);
  });

  app.post("/api/books/:id/proposals/approve-all", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    await getBookFile(bookId, lineId);
    const template = await getBookTemplate(bookId, lineId);
    const result = await approveAllPendingLore(bookId, lineId);
    invalidateArchiveCache(bookId, lineId);
    return c.json({
      ...result,
      summary: {
        ...proposalsSummary(bookId, lineId),
        categories: template.loreCategories,
      },
    });
  });

  app.put("/api/books/:id/proposals/:proposalId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const row = getProposalRow(proposalId);
    if (!row || row.book_id !== bookId || row.line_id !== lineId) {
      throw new AppError("proposal_not_found", "这条待审批内容不存在", 404);
    }
    const revision = typeof body.revision === "number" && Number.isFinite(body.revision) ? body.revision : undefined;
    let proposal: Proposal;
    if (row.kind === "lore") {
      const fields = Array.isArray(body.fields)
        ? body.fields.filter(
            (item): item is { label: string; value: string } =>
              Boolean(item) &&
              typeof item === "object" &&
              typeof (item as { label?: unknown }).label === "string" &&
              typeof (item as { value?: unknown }).value === "string",
          )
        : undefined;
      proposal = await updatePendingLoreProposal(
        bookId,
        proposalId,
        {
          category: stringField(body, "category"),
          name: stringField(body, "name"),
          summary: typeof body.summary === "string" ? body.summary.trim() : "",
          detail: typeof body.detail === "string" ? body.detail.trim() : "",
          aliases: stringList(body.aliases),
          fields,
          bring: optionalTextField(body, "bring", "带入方式") as BringMode | undefined,
          revision,
        },
        lineId,
      );
    } else if (row.kind === "framework_part") {
      const partObj = jsonObject(body.part);
      proposal = await updatePendingFrameworkProposal(
        bookId,
        proposalId,
        partObj
          ? { part: partObj as unknown as DraftPart, revision }
          : {
              title: typeof body.title === "string" ? body.title : undefined,
              summary: typeof body.summary === "string" ? body.summary : undefined,
              climax: typeof body.climax === "string" ? body.climax : undefined,
              chapters: Array.isArray(body.chapters) ? (body.chapters as DraftPart["chapters"]) : undefined,
              revision,
            },
        lineId,
      );
    } else {
      throw new AppError("invalid_proposal_kind", "这类待审批内容暂不支持直接修改", 400);
    }
    return c.json({ proposal, summary: proposalsSummary(bookId, lineId) });
  });

  app.post("/api/books/:id/proposals/:proposalId/approve", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const lineId = await requestLineId(c, bookId);
    const proposal = await approveProposal(bookId, proposalId, lineId);
    return c.json({ proposal, summary: proposalsSummary(bookId, lineId) });
  });

  app.post("/api/books/:id/proposals/:proposalId/reject", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const reason = optionalTextField(body, "reason", "拒绝原因");
    const { preferenceSaved, ...proposal } = await rejectProposal(bookId, proposalId, lineId, { reason });
    return c.json({ proposal, summary: proposalsSummary(bookId, lineId), preferenceSaved });
  });

  app.post("/api/books/:id/proposals/:proposalId/rollback", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const confirmOverwrite = optionalBooleanField(body, "confirmOverwrite", "确认覆盖后续改动");
    const result = await rollbackAutoAcceptedProposal(bookId, lineId, proposalId, {
      confirmOverwrite: confirmOverwrite === true,
    });
    invalidateArchiveCache(bookId, lineId);
    return c.json(result);
  });

  app.post("/api/books/:id/proposals/:proposalId/rewrite", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const proposalId = assertProposalId(c.req.param("proposalId"));
    const lineId = await requestLineId(c, bookId);
    const result = await rewriteProposal(bookId, proposalId, lineId);
    if (!result.ok) {

      return c.json({
        ok: false as const,
        error: result.error,
        ...(result.diagnostics !== undefined ? { diagnostics: result.diagnostics } : {}),
        ...(result.rawOutputPreview !== undefined ? { rawOutputPreview: result.rawOutputPreview } : {}),
      });
    }
    return c.json({
      ok: true as const,
      proposal: result.proposal,
      summary: proposalsSummary(bookId, lineId),
    });
  });

  app.get("/api/ai/settings", (c) => c.json({ settings: publicSettings() }));

  app.put("/api/ai/settings", async (c) => {
    const body = await readJsonBody(c);
    const settings = saveSettings({
      baseUrl: optionalTextField(body, "baseUrl", "中转站地址"),
      apiKey: optionalTextField(body, "apiKey", "密钥"),
      model: optionalTextField(body, "model", "模型名"),
      protocol: optionalTextField(body, "protocol", "协议"),
      taskModels: body.taskModels,
    });
    return c.json({ settings });
  });

  app.post("/api/ai/test", async (c) => {
    const body = await readOptionalJsonBody(c);
    const result: AiTestResult = await testConnection({
      baseUrl: optionalTextField(body, "baseUrl", "中转站地址"),
      apiKey: optionalTextField(body, "apiKey", "密钥"),
      model: optionalTextField(body, "model", "模型名"),
      protocol: optionalTextField(body, "protocol", "协议"),
    });
    return c.json(result);
  });

  app.post("/api/ai/models", async (c) => {
    const body = await readJsonBody(c);
    return c.json(await listModels({
      baseUrl: optionalTextField(body, "baseUrl", "中转站地址"),
      apiKey: optionalTextField(body, "apiKey", "密钥"),
      protocol: optionalTextField(body, "protocol", "协议"),
    }));
  });

  app.get("/api/books/:id/foreshadowing", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const asOfChapterId = c.req.query("asOfChapterId");
    return c.json(await listForeshadowing(bookId, lineId, {
      asOfChapterId: asOfChapterId ? assertChapterId(asOfChapterId) : undefined,
    }));
  });

  app.post("/api/books/:id/foreshadowing", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readJsonBody(c);
    const item = await createForeshadowing(bookId, {
      title: stringField(body, "title"),
      content: optionalTextField(body, "content", "伏笔内容") ?? "",
      plantedChapterId: assertChapterId(stringField(body, "plantedChapterId")),
      plannedPayoffChapterId: optionalId(body.plannedPayoffChapterId, assertChapterId) ?? null,
      remindAfterChapters: typeof body.remindAfterChapters === "number" ? body.remindAfterChapters : undefined,
      note: optionalTextField(body, "note", "备注") ?? "",
    }, lineId);
    return c.json({ item }, 201);
  });

  app.put("/api/books/:id/foreshadowing/:fshId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const fshId = c.req.param("fshId");
    const body = await readJsonBody(c);
    const item = await updateForeshadowing(bookId, fshId, {
      ...(body.title !== undefined ? { title: stringField(body, "title") } : {}),
      ...(body.content !== undefined ? { content: optionalTextField(body, "content", "伏笔内容") ?? "" } : {}),
      ...(body.plantedChapterId !== undefined ? { plantedChapterId: assertChapterId(stringField(body, "plantedChapterId")) } : {}),
      ...(body.plannedPayoffChapterId !== undefined
        ? { plannedPayoffChapterId: body.plannedPayoffChapterId ? assertChapterId(String(body.plannedPayoffChapterId)) : null }
        : {}),
      ...(typeof body.remindAfterChapters === "number" ? { remindAfterChapters: body.remindAfterChapters } : {}),
      ...(body.resolvedChapterId !== undefined
        ? { resolvedChapterId: body.resolvedChapterId ? assertChapterId(String(body.resolvedChapterId)) : null }
        : {}),
      ...(body.status === "open" || body.status === "resolved" || body.status === "abandoned"
        ? { status: body.status }
        : {}),
      ...(body.note !== undefined ? { note: optionalTextField(body, "note", "备注") ?? "" } : {}),
    }, lineId);
    return c.json({ item });
  });

  app.delete("/api/books/:id/foreshadowing/:fshId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const fshId = c.req.param("fshId");
    return c.json(await deleteForeshadowing(bookId, fshId, lineId));
  });

  app.get("/api/books/:id/sync-states", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const states = await syncBookChapterStates(bookId, lineId);
    return c.json({ states });
  });

  app.get("/api/books/:id/chapters/:chapterId/drift", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    return c.json(await getChapterDriftDetail(bookId, chapterId, lineId));
  });

  app.post("/api/books/:id/chapters/:chapterId/drift/dismiss", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    const state = await dismissChapterDrift(bookId, chapterId, lineId);
    return c.json({ state });
  });

  app.post("/api/books/:id/chapters/:chapterId/drift/sync-outline", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await requestLineId(c, bookId);
    return c.json(await proposeOutlineFromBody(bookId, chapterId, lineId));
  });

  app.get("/api/books/:id/diagnostics/reports", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const kind = c.req.query("kind");
    const validKind = kind === "consistency" || kind === "framework_audit" || kind === "part_audit" || kind === "book_audit"
      ? kind
      : undefined;
    const reports = listReportViews(bookId, lineId, validKind);
    return c.json({
      reports,
      latest: validKind ? getLatestReportView(bookId, lineId, validKind, c.req.query("targetId") ?? "") : null,
    });
  });

  app.post("/api/books/:id/diagnostics/consistency", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const report = await runConsistencyCheck(bookId, lineId);
    return c.json({ report });
  });

  app.put("/api/books/:id/diagnostics/reports/:reportId/issues/:issueId/ignore", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const report = setConsistencyIssueIgnored(
      bookId,
      lineId,
      c.req.param("reportId"),
      c.req.param("issueId"),
      body.ignored !== false,
    );
    return c.json({ report });
  });

  app.post("/api/books/:id/diagnostics/reports/:reportId/issues/:issueId/propose-fix", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const result = await proposeConsistencyFix(
      bookId,
      lineId,
      c.req.param("reportId"),
      c.req.param("issueId"),
    );
    return c.json(result);
  });

  app.post("/api/books/:id/diagnostics/framework-audit", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const techniqueIds = stringList(body.techniqueIds);
    const report = await runFrameworkAudit(
      bookId,
      lineId,
      techniqueIds?.length ? { techniqueIds } : undefined,
    );
    return c.json({ report });
  });

  app.post("/api/books/:id/diagnostics/parts/:partId/audit", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const report = await runPartAudit(bookId, c.req.param("partId"), lineId);
    return c.json({ report });
  });

  app.post("/api/books/:id/diagnostics/book-audit", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const report = await runBookAudit(bookId, lineId);
    return c.json({ report });
  });

  app.post("/api/books/:id/lore/infer", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await requestLineId(c, bookId);
    const result = await inferLoreFromManuscript(bookId, lineId);
    return c.json(result);
  });

  app.get("/api/books/:id/chapters/:chapterId/branch-session", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const session = getLatestBranchSessionView(bookId, chapterId, lineId);
    return c.json({ session });
  });

  app.post("/api/books/:id/chapters/:chapterId/write-branch", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const deviceId = optionalTextField(body, "deviceId", "设备编号");
    const result = await startChapterBranchWrite(
      bookId,
      chapterId,
      { confirm: body.confirm === true, finishPrevious: stringField(body, "finishPrevious"), fresh: body.fresh === true, deviceId },
      lineId,
    );
    return c.json(result);
  });

  app.post("/api/books/:id/branch-sessions/:sessionId/continue", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const sessionId = c.req.param("sessionId");
    const body = await readJsonBody(c);
    const result = await continueChapterBranchWrite(bookId, lineId, sessionId, {
      choiceId: optionalTextField(body, "choiceId", "选项编号"),
      customDirection: optionalTextField(body, "customDirection", "自定义方向"),
      skip: body.skip === true,
    });
    return c.json(result);
  });

  app.post("/api/books/:id/branch-sessions/:sessionId/stop", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const sessionId = c.req.param("sessionId");
    return c.json(stopBranchChapterWrite(bookId, lineId, sessionId));
  });

  app.post("/api/books/:id/branch-sessions/:sessionId/adopt-partial", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const sessionId = c.req.param("sessionId");
    return c.json(await adoptPartialBranchDraft(bookId, lineId, sessionId));
  });

  app.get("/api/books/:id/branch-sessions/:sessionId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const session = getBranchSessionView(c.req.param("sessionId"));
    if (!session || session.bookId !== bookId || session.lineId !== lineId) {
      throw new AppError("branch_session_not_found", "这段分段写作记录不存在", 404);
    }
    return c.json({ session });
  });

  app.post("/api/books/:id/chapters/:chapterId/originality-check", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const draftText = typeof body.draftText === "string" ? body.draftText : undefined;
    const workIds = stringList(body.workIds);
    const result = await runChapterOriginalityCheck(bookId, chapterId, lineId, {
      ...(draftText !== undefined ? { draftText } : {}),
      ...(workIds?.length ? { workIds } : {}),
    });
    return c.json(result);
  });

  app.post("/api/books/:id/diagnostics/originality-check", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await explicitOrRequestLineId(c, bookId);
    const body = await readOptionalJsonBody(c);
    const workIds = stringList(body.workIds);
    const result = await runOriginalityCheck(bookId, lineId, {
      ...(workIds?.length ? { workIds } : {}),
    });
    return c.json(result);
  });

  const truncateDeconstructStyleText = (value: string, maxChars: number): { text: string; truncated: boolean } => {
    const trimmed = value.trim();
    if (trimmed.length <= maxChars) return { text: trimmed, truncated: false };
    const paras = trimmed.split(/\n+/);
    const kept: string[] = [];
    let len = 0;
    for (const para of paras) {
      const extra = kept.length > 0 ? para.length + 2 : para.length;
      if (len + extra > maxChars) break;
      kept.push(para);
      len += extra;
    }
    if (kept.length > 0) return { text: kept.join("\n\n"), truncated: true };
    return { text: trimmed.slice(0, maxChars), truncated: true };
  };

  app.get("/api/deconstruct/events", (c) => {
    const rawSince = c.req.query("since");
    const since = rawSince === undefined ? undefined : Number(rawSince);
    if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) {
      throw new AppError("invalid_since", "推送序号不对", 400);
    }
    const epoch = c.req.query("epoch");

    setSseHeaders(c);
    return streamSSE(c, async (stream) => {
      const write = (payload: unknown) => stream.writeSSE({ event: "update", data: JSON.stringify(payload) });
      const pending: AppEvent[] = [];
      let buffering = true;
      let queue = Promise.resolve();
      let disconnected = false;
      const enqueue = (event: AppEvent) => {
        queue = queue
          .then(() => {
            if (disconnected || stream.aborted) return;
            return write({ type: "event", event });
          })
          .catch(() => { stream.abort(); });
      };
      const unsubscribe = subscribe(DECONSTRUCT_CHANNEL, (event) => {
        if (buffering) pending.push(event);
        else enqueue(event);
      });
      let stop: () => void = () => undefined;
      let timer: ReturnType<typeof setInterval> | undefined;
      const cleanup = () => {
        if (disconnected) return;
        disconnected = true;
        activeSseCleanups.delete(cleanup);
        unsubscribe();
        clearInterval(timer);
        stop();
      };
      activeSseCleanups.add(cleanup);
      stream.onAbort(cleanup);
      try {
        const latest = currentSeq();
        const missed = since === undefined
          ? []
          : epoch && epoch !== eventEpoch
            ? null
            : eventsSince(DECONSTRUCT_CHANNEL, since);
        if (missed === null) {
          await write({ type: "resync", seq: latest, epoch: eventEpoch });
        } else {
          for (const event of missed) {
            await write({ type: "event", event });
          }
          await write({ type: "ready", seq: latest, epoch: eventEpoch });
        }
        buffering = false;
        const buffered = pending.splice(0, pending.length);
        if (missed !== null) {
          for (const event of buffered) {
            if (event.seq > latest) enqueue(event);
          }
        }
        if (stream.aborted) return;
        await new Promise<void>((resolve) => {
          stop = resolve;
          timer = setInterval(() => {
            queue = queue
              .then(() => {
                if (disconnected || stream.aborted) return;
                return stream.writeSSE({ event: "ping", data: String(currentSeq()) });
              })
              .catch(() => stream.abort());
          }, 20_000);
          timer.unref();
        });
      } finally {
        cleanup();
      }
    });
  });

  app.get("/api/deconstruct/techniques", (c) => {
    const genreId = c.req.query("genreId")?.trim() || undefined;
    return c.json({ groups: listAllActiveTechniques(genreId) });
  });

  app.get("/api/deconstruct/works", async (c) => {
    const works = await listDeconstructWorks();
    const diagnostics = works
      .filter((w) => w.corrupt && w.errorMessage)
      .map((w) => `${w.title}：${w.errorMessage}`);
    return c.json({ works, ...(diagnostics.length > 0 ? { diagnostics } : {}) });
  });

  app.post("/api/deconstruct/works/import", async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    let filename = "";
    let buffer: Buffer;
    let format: DeconstructSourceFormat | undefined;
    let title: string | undefined;
    let author: string | undefined;
    let genreId: string | undefined;
    let encoding: string | undefined;

    if (contentType.includes("multipart/form-data")) {
      let formData: FormData;
      try {
        formData = await c.req.formData();
      } catch {
        throw new AppError("invalid_form_data", "上传表单格式不对", 400);
      }
      const fileEntry = formData.get("file");
      if (!fileEntry || typeof fileEntry === "string") {
        throw new AppError("missing_file", "请选择要导入的 TXT 或 EPUB 文件", 400);
      }
      if (fileEntry.size > DECONSTRUCT_LIMITS.maxUploadBytes) {
        throw new AppError("file_too_large", "上传文件不能超过 50 MB", 400);
      }
      filename = fileEntry.name || "untitled.txt";
      buffer = Buffer.from(await fileEntry.arrayBuffer());
      const formStr = (key: string): string | undefined => {
        const v = formData.get(key);
        return typeof v === "string" && v.trim() ? v.trim() : undefined;
      };
      const rawFmt = formStr("format");
      if (rawFmt !== undefined) {
        if (rawFmt !== "txt" && rawFmt !== "epub") {
          throw new AppError("unsupported_format", "目前仅支持导入 TXT 或 EPUB 文件", 400);
        }
        format = rawFmt;
      }
      title = formStr("title");
      author = formStr("author");
      genreId = formStr("genreId");
      encoding = formStr("encoding");
    } else {
      const body = await readJsonBody(c);
      filename = stringField(body, "filename") || "untitled.txt";
      if (typeof body.contentBase64 === "string" && body.contentBase64.length > 0) {
        buffer = Buffer.from(body.contentBase64, "base64");
      } else if (typeof body.text === "string") {
        buffer = Buffer.from(body.text, "utf8");
      } else {
        throw new AppError("missing_file_content", "请上传文件或提供文本内容", 400);
      }
      if (buffer.length > DECONSTRUCT_LIMITS.maxUploadBytes) {
        throw new AppError("file_too_large", "上传文件不能超过 50 MB", 400);
      }
      const rawFmt = optionalTextField(body, "format", "文件格式")?.trim();
      if (rawFmt) {
        if (rawFmt !== "txt" && rawFmt !== "epub") {
          throw new AppError("unsupported_format", "目前仅支持导入 TXT 或 EPUB 文件", 400);
        }
        format = rawFmt;
      }
      title = optionalTextField(body, "title", "作品标题")?.trim() || undefined;
      author = optionalTextField(body, "author", "作者")?.trim() || undefined;
      genreId = optionalTextField(body, "genreId", "文体模板")?.trim() || undefined;
      encoding = optionalTextField(body, "encoding", "文件编码")?.trim() || undefined;
    }

    const result = await importDeconstructWork({
      filename,
      buffer,
      format,
      title,
      author,
      genreId,
      encoding,
    });
    return c.json(result, 201);
  });

  app.get("/api/deconstruct/works/:workId", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    return c.json(getDeconstructWorkDetail(workId));
  });

  app.patch("/api/deconstruct/works/:workId", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const body = await readJsonBody(c);
    const work = await updateDeconstructWorkMeta(workId, {
      title: optionalTextField(body, "title", "作品标题"),
      author: optionalTextField(body, "author", "作者"),
      genreId: optionalTextField(body, "genreId", "文体模板"),
    });
    return c.json({ work });
  });

  app.delete("/api/deconstruct/works/:workId", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const body = await readOptionalJsonBody(c);
    const trashItem = await trashDeconstructWork(workId, body.confirmed === true);
    return c.json({ ok: true, trashItem });
  });

  app.get("/api/deconstruct/works/:workId/chapters/:dchId/text", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const dchId = assertDeconstructChapterId(c.req.param("dchId"));
    return c.json(await getDeconstructChapterText(workId, dchId));
  });

  app.patch("/api/deconstruct/works/:workId/chapters/:dchId", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const dchId = assertDeconstructChapterId(c.req.param("dchId"));
    const body = await readJsonBody(c);
    const chapter = await updateDeconstructChapterMeta(workId, dchId, {
      title: optionalTextField(body, "title", "章节标题"),
      volumeTitle: optionalTextField(body, "volumeTitle", "卷名"),
    });
    return c.json({ chapter });
  });

  app.post("/api/deconstruct/works/:workId/chapters/:dchId/split", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const dchId = assertDeconstructChapterId(c.req.param("dchId"));
    const body = await readJsonBody(c);
    const result = await splitDeconstructChapter(workId, dchId, {
      splitAtCharOffset: typeof body.splitAtCharOffset === "number" ? body.splitAtCharOffset : undefined,
      afterParagraphIndex: typeof body.afterParagraphIndex === "number" ? body.afterParagraphIndex : undefined,
      newTitle: optionalTextField(body, "newTitle", "新章节标题"),
    });
    return c.json(result);
  });

  app.post("/api/deconstruct/works/:workId/chapters/:dchId/merge-next", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const dchId = assertDeconstructChapterId(c.req.param("dchId"));
    return c.json(await mergeDeconstructChapters(workId, dchId));
  });

  app.get("/api/deconstruct/works/:workId/estimate", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const rawMode = c.req.query("mode");
    if (rawMode !== "fast" && rawMode !== "full") {
      throw new AppError("invalid_mode", "拆书模式只能选择 fast（快速档）或 full（完整档）", 400);
    }
    return c.json({ estimate: estimateDeconstructCost(workId, rawMode) });
  });

  app.post("/api/deconstruct/works/:workId/jobs", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const body = await readJsonBody(c);
    const rawMode = body.mode;
    if (rawMode !== "fast" && rawMode !== "full") {
      throw new AppError("invalid_mode", "拆书模式只能选择 fast（快速档）或 full（完整档）", 400);
    }
    const job = startDeconstructJob(workId, rawMode, {
      retryFailedOnly: optionalBooleanField(body, "retryFailedOnly", "仅重试失败章"),
      overwriteUserEdited: optionalBooleanField(body, "overwriteUserEdited", "覆盖手工编辑"),
    });
    return c.json({ job }, 202);
  });

  app.post("/api/deconstruct/works/:workId/jobs/:jobId/pause", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const jobId = assertDeconstructJobId(c.req.param("jobId"));
    return c.json({ job: pauseDeconstructJob(workId, jobId) });
  });

  app.post("/api/deconstruct/works/:workId/jobs/:jobId/resume", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const jobId = assertDeconstructJobId(c.req.param("jobId"));
    return c.json({ job: resumeDeconstructJob(workId, jobId) }, 202);
  });

  app.post("/api/deconstruct/works/:workId/jobs/:jobId/stop", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const jobId = assertDeconstructJobId(c.req.param("jobId"));
    return c.json({ job: stopDeconstructJob(workId, jobId) });
  });

  app.post("/api/deconstruct/works/:workId/jobs/:jobId/cancel", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const jobId = assertDeconstructJobId(c.req.param("jobId"));
    return c.json({ job: cancelDeconstructJob(workId, jobId) });
  });

  app.post("/api/deconstruct/works/:workId/jobs/:jobId/retry", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const jobId = assertDeconstructJobId(c.req.param("jobId"));
    return c.json({ job: retryDeconstructJob(workId, jobId) }, 202);
  });

  app.get("/api/deconstruct/works/:workId/cards", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const detail = getDeconstructWorkDetail(workId);
    const cards = getDeconstructChapterCards(workId);
    const templateMeta = getDeconstructTemplateMeta(detail.work.genreId);
    return c.json({ cards, templateMeta });
  });

  app.put("/api/deconstruct/works/:workId/chapters/:dchId/card", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const dchId = assertDeconstructChapterId(c.req.param("dchId"));
    const body = await readJsonBody(c);
    const card = await updateChapterCardByUser(workId, dchId, body as UserChapterCardPatch);
    return c.json({ card });
  });

  app.post("/api/deconstruct/works/:workId/chapters/:dchId/analyze", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const dchId = assertDeconstructChapterId(c.req.param("dchId"));
    const body = await readOptionalJsonBody(c);
    const { card } = await analyzeDeconstructChapter(workId, dchId, {
      overwriteUserEdited: body.overwriteUserEdited !== false,
    });
    return c.json({ card });
  });

  app.get("/api/deconstruct/works/:workId/map", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const detail = getDeconstructWorkDetail(workId);
    const map = getDeconstructBookMap(workId);
    const templateMeta = getDeconstructTemplateMeta(detail.work.genreId);
    return c.json({ map, templateMeta });
  });

  app.post("/api/deconstruct/works/:workId/map/rebuild", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const { map } = await rebuildAndReconcileDeconstructMap(workId);
    return c.json({ map });
  });

  app.get("/api/deconstruct/works/:workId/style", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    return c.json({ style: getDeconstructStyleProfile(workId) });
  });

  app.post("/api/deconstruct/works/:workId/apply-style", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const body = await readJsonBody(c);
    const bookId = assertBookId(stringField(body, "bookId"));
    const explicitLine = optionalId(body.lineId, assertLineId);
    if (explicitLine && !isLineActive(bookId, explicitLine)) {
      throw new AppError("line_not_found", "这条剧情线不在当前书中", 404);
    }
    const lineId = explicitLine ?? await requestLineId(c, bookId);
    const rawMode = body.mode === undefined ? "replace" : body.mode;
    if (rawMode !== "replace" && rawMode !== "merge_notes") {
      throw new AppError("invalid_mode", "应用方式只能选择 replace 或 merge_notes", 400);
    }

    getDeconstructWorkDetail(workId);
    const profile = getDeconstructStyleProfile(workId);
    const draftNotes = (profile?.styleNotesDraft || profile?.aiSummary || "").trim();
    const rawSample = (profile?.anonymizedExcerpts ?? [])
      .map((ex) => ex.text.trim())
      .filter(Boolean)
      .join("\n\n");
    if (!profile || (!draftNotes && !rawSample)) {
      throw new AppError("deconstruct_style_not_ready", "这本书尚未完成 AI 文风分析，请先运行快速或完整拆书后再应用文风", 400);
    }

    const { settings, warnings } = await withLineLock(bookId, lineId, async () => {
      const current = await getBookSettings(bookId, lineId);
      const localWarnings: string[] = [];
      const notesSource = rawMode === "merge_notes" && current.styleNotes.trim() && draftNotes
        ? `${current.styleNotes.trim()}\n\n---\n\n${draftNotes}`
        : (draftNotes || current.styleNotes);
      const nextNotes = truncateDeconstructStyleText(notesSource, DECONSTRUCT_LIMITS.maxStyleNotesChars);
      if (nextNotes.truncated) localWarnings.push("style_notes_truncated");
      const sampleSource = rawSample || current.styleSample;
      const nextSample = truncateDeconstructStyleText(sampleSource, DECONSTRUCT_LIMITS.maxStyleSampleChars);
      if (nextSample.truncated) localWarnings.push("style_sample_truncated");

      const saved = await saveBookSettings(
        bookId,
        {
          styleNotes: nextNotes.text,
          styleSample: nextSample.text,
          version: current.version,
        },
        lineId,
      );
      return { settings: saved, warnings: localWarnings };
    });

    return c.json({
      ok: true as const,
      settings,
      bookId,
      lineId,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
  });

  app.get("/api/deconstruct/works/:workId/techniques", (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    return c.json({ techniques: getDeconstructTechniques(workId) });
  });

  app.post("/api/deconstruct/works/:workId/ask", async (c) => {
    const workId = assertDeconstructWorkId(c.req.param("workId"));
    const body = await readJsonBody(c);
    const question = stringField(body, "question");
    return c.json(await askDeconstructedBook(workId, question, { forWritingChat: false, signal: c.req.raw.signal }));
  });

  registerInsightsRoutes(app, {
    resolveLineId: explicitOrRequestLineId,
    readJsonBody,
    readOptionalJsonBody,
  });

  app.notFound((c) =>
    c.json({ error: { code: "not_found", message: "没有这个接口" } }, 404),
  );

  app.onError((error, c) => {
    const serialized = serializeApiError(error);
    const details = error instanceof ChapterVersionConflict
      ? { copy: error.copy }
      : error instanceof ProposalConflictError
        ? { items: error.items }
        : error instanceof RollbackConflictError
          ? { modifiedPaths: error.modifiedPaths }
          : {};
    return c.json({ ...serialized.body, ...details }, serialized.status as ContentfulStatusCode);
  });

  return app;
}

const archiveCache = new Map<string, { head: string; entries: ArchiveEntry[] }>();

function invalidateArchiveCache(bookId: string, lineId?: string) {
  const prefix = tenantScopeKey(`${bookId}::`);
  if (lineId) {
    archiveCache.delete(prefix + lineId);
    return;
  }
  for (const key of archiveCache.keys()) {
    if (key.startsWith(prefix)) archiveCache.delete(key);
  }
}

async function quickGitDir(cwd: string): Promise<string | null> {
  const dotGit = path.join(cwd, ".git");
  try {
    const raw = await fs.readFile(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/im.exec(raw);
    if (!match?.[1]) return null;
    return path.resolve(cwd, match[1].trim());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EISDIR") return dotGit;
    if (code === "ENOENT") return null;
    throw error;
  }
}

async function quickGitHead(cwd: string): Promise<string | null | undefined> {
  const gitDir = await quickGitDir(cwd);
  if (!gitDir) return null;
  const head = await readFileIfExists(path.join(gitDir, "HEAD"));
  if (!head) return null;
  const trimmed = head.trim();
  if (/^[0-9a-f]{40,}$/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("ref:")) {
    const ref = trimmed.slice(4).trim().replaceAll("\\", "/");
    if (!ref || ref.includes("..")) return undefined;
    const commondirRaw = await readFileIfExists(path.join(gitDir, "commondir"));
    const commonDir = commondirRaw ? path.resolve(gitDir, commondirRaw.trim()) : gitDir;
    const refFile = await readFileIfExists(path.join(commonDir, ...ref.split("/")));
    if (refFile) return refFile.trim();
    return undefined;
  }
  return undefined;
}

function formatArchiveMessage(raw: string): string {
  const withoutOp = raw.replace(/\s*\[accept-op:[^\]]*\]?\s*/gi, " ").trim();
  const withoutPropId = withoutOp
    .replace(/\bprop_[a-z0-9]{6,32}\b/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  return withoutPropId || raw;
}

async function archivesOf(bookId: string, lineId: string): Promise<ArchiveEntry[]> {
  const cwd = lineDir(bookId, lineId);
  assertLineGitReady(cwd);
  const quick = await quickGitHead(cwd);
  const head = quick === undefined ? await currentHead(cwd) : quick;
  if (!head && lineId !== "main") throw lineWorktreeError(cwd);
  if (!head) return [];
  const cacheKey = tenantScopeKey(`${bookId}::${lineId}`);
  const cached = archiveCache.get(cacheKey);
  if (cached?.head === head) {
    archiveCache.delete(cacheKey);
    archiveCache.set(cacheKey, cached);
    return cached.entries;
  }
  const entries = (await listArchives(bookId, lineId, 80)).map((entry) => ({
    hash: entry.hash,
    message: formatArchiveMessage(entry.message),
    at: entry.at,
    isManual: entry.message.startsWith(MANUAL_ARCHIVE_PREFIX),
  }));
  archiveCache.delete(cacheKey);
  if (archiveCache.size >= 64) {
    const oldest = archiveCache.keys().next().value;
    if (oldest) archiveCache.delete(oldest);
  }
  archiveCache.set(cacheKey, { head, entries });
  return entries;
}
