import { createHash, randomBytes } from "node:crypto";
import type {
  BookOriginalityCheckChapterResult,
  BookOriginalityCheckResult,
  Chapter,
  ChapterDriftKind,
  ChapterSyncStateView,
  DiagnosticIssue,
  DiagnosticReportKind,
  DiagnosticReportView,
  DiagnosticSection,
  DiagnosticSeverity,
  Framework,
  FrameworkPart,
  GenreTemplate,
  OriginalityCheckResult,
} from "../../../shared/types.js";
import {
  getChapterSyncStateRow,
  getChapterWordCountUpdatedAt,
  getDb,
  getDiagnosticReport,
  getLatestDiagnosticReport,
  insertDiagnosticReport,
  listChapterSyncStateRows,
  listDiagnosticReports,
  updateDiagnosticReport,
  upsertChapterSyncStateRow,
  type ChapterSyncStateRow,
  type DiagnosticReportRow,
} from "../db.js";
import { AppError } from "../errors.js";
import { SCALE_BUDGETS, type CoverageInfo } from "../../../shared/scale.js";
import { complete } from "./ai.js";
import { getChapterSummaries } from "./archivist.js";
import { getCachedChapterTexts } from "./book-index.js";
import { getBookSettings, getBookTemplate } from "./books.js";
import { getAbstractTechniquesByIds } from "./deconstruct.js";
import { publish, subscribePersistent } from "./events.js";
import { preparePartAuditInputs, readWrittenPart, type WrittenChapterEntry } from "./diagnostic-part-snapshot.js";
import { readForeshadowingSnapshot } from "./foreshadowing.js";
import { allChapters, chapterByIdOrThrow, chapterNumber, findChapter, readFramework } from "./framework.js";
import { listCards } from "./lore.js";
import { isLargeChapterEdit, locateQuote, readChapterBody } from "./manuscript.js";
import { asOf, loadMemory } from "./memory.js";
import { createProposalChecklist, type ProposalChecklist } from "./proposals.js";
import { assertBookId, assertChapterId, assertLineId, MAIN_LINE } from "./storage.js";
import { scanDeconstructOverlap } from "./scan.js";
import { getProjectedSeriesCards } from "./series.js";
import { listSources } from "./sources.js";
import { collectJsonCandidates, formatTechniquesForPrompt, rawPreviewOf, stripReasoningBlocks } from "./writing.js";

const BODY_DRIFT_THRESHOLD = 0.15;

const recentDraftSynced = new Map<string, number>();
const recentOutlineSynced = new Map<string, number>();
const trackedOutlineSyncProposals = new Map<string, { bookId: string; lineId: string; chapterId: string }>();
const lineSyncQueues = new Map<string, Promise<unknown>>();
let listenerRegistered = false;

function now(): string {
  return new Date().toISOString();
}

function syncKey(bookId: string, lineId: string, chapterId: string): string {
  return `${bookId}\0${lineId}\0${chapterId}`;
}

function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function computeOutlineHash(chapter: Chapter): string {
  const rawFields = (chapter as { fields?: Record<string, unknown> }).fields;
  const fields = rawFields
    ? Object.keys(rawFields)
        .filter((k) => k !== "freedom")
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = rawFields[k];
          return acc;
        }, {})
    : {};
  return sha256(
    JSON.stringify({
      title: chapter.title.trim(),
      outline: chapter.outline.trim(),
      emotion: chapter.emotion.trim(),
      characters: chapter.characters.map((c) => c.trim()),
      hook: ((chapter as { hook?: string }).hook ?? "").trim(),
      fields,
    }),
  );
}

export function computeBodyHash(text: string): string {
  return sha256(text.replace(/\r\n/g, "\n").trim());
}

export function computePairHash(outlineHash: string, bodyHash: string): string {
  return sha256(`${outlineHash}\0${bodyHash}`);
}

function enqueueLineSync<T>(bookId: string, lineId: string, fn: () => Promise<T>): Promise<T> {
  const scopeKey = `${bookId}\0${lineId}`;
  const prev = lineSyncQueues.get(scopeKey) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.then(() => undefined, () => undefined);
  lineSyncQueues.set(scopeKey, tracked);
  void tracked.finally(() => {
    if (lineSyncQueues.get(scopeKey) === tracked) {
      lineSyncQueues.delete(scopeKey);
    }
  });
  return next;
}

function copyLatestConsistencyReportOnFork(bookId: string, sourceLineId: string, targetLineId: string): void {
  try {
    assertBookId(bookId);
    assertLineId(sourceLineId);
    assertLineId(targetLineId);
    if (sourceLineId === targetLineId) return;
    if (getLatestDiagnosticReport(bookId, targetLineId, "consistency", "")) return;
    const source = getLatestDiagnosticReport(bookId, sourceLineId, "consistency", "");
    if (!source || source.status !== "ready") return;
    const ts = now();
    const newId = newReportId();
    insertDiagnosticReport({
      id: newId,
      book_id: bookId,
      line_id: targetLineId,
      kind: "consistency",
      target_id: "",
      status: source.status,
      summary: source.summary,
      sections_json: source.sections_json,
      issues_json: source.issues_json,
      raw_output_preview: source.raw_output_preview,
      error_message: source.error_message,
      created_at: ts,
      updated_at: ts,
    });
    const sourceCoverage = (source as DiagnosticReportRow & { coverage_json?: string | null }).coverage_json;
    if (sourceCoverage) {
      getDb().prepare("UPDATE diagnostic_reports SET coverage_json = ? WHERE id = ?").run(sourceCoverage, newId);
    }
  } catch {

  }
}

function recordSyncBaselineNow(
  bookId: string,
  lineId: string,
  chapterId: string,
  outlineHash: string,
  body: string,
): ChapterSyncStateRow {
  const row: ChapterSyncStateRow = {
    book_id: bookId,
    line_id: lineId,
    chapter_id: chapterId,
    outline_hash: outlineHash,
    body_hash: computeBodyHash(body),
    baseline_body: body,
    drifted: 0,
    drift_kind: null,
    dismissed_pair_hash: null,
    updated_at: now(),
  };
  upsertChapterSyncStateRow(row);
  return row;
}

export function initDiagnosticsSubscriptions(): void {
  if (listenerRegistered) return;
  listenerRegistered = true;
  subscribePersistent((event) => {
    const data = event.data ?? {};
    const lineId = typeof data.targetLineId === "string"
      ? data.targetLineId
      : typeof data.lineId === "string"
        ? data.lineId
        : MAIN_LINE;

    if (
      event.kind === "line" &&
      data.action === "opened" &&
      typeof data.lineId === "string" &&
      typeof data.sourceLineId === "string"
    ) {
      copyLatestConsistencyReportOnFork(event.bookId, data.sourceLineId, data.lineId);
      return;
    }

    if (event.kind === "manuscript" && data.restored === true) {

      getDb()
        .prepare("DELETE FROM chapter_sync_state WHERE book_id = ? AND line_id = ?")
        .run(event.bookId, lineId);
      return;
    }

    if (
      event.kind === "manuscript" &&
      data.targetKind === "chapter_draft" &&
      data.anchored === false &&
      typeof data.chapterId === "string"
    ) {
      const chId = data.chapterId;
      recentDraftSynced.set(syncKey(event.bookId, lineId, chId), Date.now());
      void enqueueLineSync(event.bookId, lineId, () => syncSingleChapterBaseline(event.bookId, lineId, chId));
      return;
    }

    if (event.kind === "proposal" && data.status === "approved" && typeof data.id === "string") {
      const tracked = trackedOutlineSyncProposals.get(data.id);
      if (tracked) {
        trackedOutlineSyncProposals.delete(data.id);
        recentOutlineSynced.set(syncKey(tracked.bookId, lineId, tracked.chapterId), Date.now());
        void enqueueLineSync(tracked.bookId, lineId, () =>
          syncSingleChapterBaseline(tracked.bookId, lineId, tracked.chapterId),
        );
        return;
      }
      const appliedTargets = Array.isArray(data.appliedTargets) ? data.appliedTargets : [];
      for (const target of appliedTargets) {
        if (!target || typeof target !== "object") continue;
        const item = target as { targetKind?: unknown; targetId?: unknown; anchored?: unknown };
        if (item.targetKind === "chapter_draft" && item.anchored === false && typeof item.targetId === "string") {
          const chId = item.targetId;
          recentDraftSynced.set(syncKey(event.bookId, lineId, chId), Date.now());
          void enqueueLineSync(event.bookId, lineId, () => syncSingleChapterBaseline(event.bookId, lineId, chId));
        }
      }
      return;
    }

    if (event.kind === "manuscript" && typeof data.chapterId === "string") {
      const chId = data.chapterId;
      void enqueueLineSync(event.bookId, lineId, () =>
        runSyncSingleChapterState(event.bookId, lineId, chId)
          .then(() => undefined)
          .catch(() => undefined),
      );
      return;
    }

    if (event.kind === "framework" || event.kind === "manuscript") {
      void enqueueLineSync(event.bookId, lineId, () =>
        runSyncBookChapterStates(event.bookId, lineId)
          .then(() => undefined)
          .catch(() => undefined),
      );
    }
  });
}

initDiagnosticsSubscriptions();

async function syncSingleChapterBaseline(bookId: string, lineId: string, chapterId: string): Promise<void> {
  try {
    const framework = await readFramework(bookId, lineId);
    const chapter = findChapter(framework, chapterId);
    if (!chapter) return;
    const body = (await readChapterBody(bookId, chapterId, lineId)).text;
    if (!body.trim()) return;
    recordSyncBaselineNow(bookId, lineId, chapterId, computeOutlineHash(chapter), body);
    const key = syncKey(bookId, lineId, chapterId);
    recentDraftSynced.delete(key);
    recentOutlineSynced.delete(key);
    publish(bookId, "diagnostics", { lineId, chapterId, kind: "sync_baseline_updated" });
  } catch {

  }
}

function hasApplyingDraftOrOutlineOp(bookId: string, lineId: string, chapterId: string): boolean {
  try {
    const found = getDb()
      .prepare(
        `SELECT 1 FROM proposal_accept_ops op
         JOIN proposal_items pi ON pi.proposal_id = op.proposal_id
         WHERE op.book_id = ? AND (op.target_line_id = ? OR op.line_id = ?) AND op.status = 'applying'
           AND pi.target_id = ?
           AND (
             (pi.target_kind = 'chapter_draft' AND (pi.anchor_json IS NULL OR pi.anchor_json = 'null'))
             OR pi.target_kind = 'chapter_outline'
           )
         LIMIT 1`,
      )
      .get(bookId, lineId, lineId, chapterId);
    return Boolean(found);
  } catch {
    return false;
  }
}

function hasRecentDbDraftSync(bookId: string, lineId: string, chapterId: string, rowUpdatedAt: string): boolean {
  try {
    const found = getDb()
      .prepare(
        `SELECT 1 FROM proposal_accept_ops op
         JOIN proposal_items pi ON pi.proposal_id = op.proposal_id
         WHERE op.book_id = ? AND op.target_line_id = ? AND op.status = 'committed'
           AND pi.target_kind = 'chapter_draft' AND pi.target_id = ?
           AND (pi.anchor_json IS NULL OR pi.anchor_json = 'null')
           AND pi.status = 'approved'
           AND op.updated_at > ?
         LIMIT 1`,
      )
      .get(bookId, lineId, chapterId, rowUpdatedAt);
    return Boolean(found);
  } catch {
    return false;
  }
}

function hasRecentDbOutlineSync(_bookId: string, _lineId: string, _chapterId: string, _rowUpdatedAt: string): boolean {
  return false;
}

export interface SyncBookChapterStatesOptions {
  chapterId?: string;
}

function rowToChapterSyncStateView(
  chapter: Chapter,
  index: number,
  existing: ChapterSyncStateRow | null,
): ChapterSyncStateView {
  return {
    chapterId: chapter.id,
    chapterNumber: index + 1,
    chapterTitle: chapter.title,
    outlineHash: existing?.outline_hash ?? computeOutlineHash(chapter),
    bodyHash: existing?.body_hash ?? "",
    drifted: existing ? existing.drifted !== 0 : false,
    driftKind: (existing?.drift_kind as ChapterDriftKind | null) ?? null,
    dismissedPairHash: existing?.dismissed_pair_hash ?? null,
    updatedAt: existing?.updated_at ?? now(),
  };
}

function syncOneChapterState(
  bookId: string,
  lineId: string,
  chapter: Chapter,
  index: number,
  body: string,
  existing: ChapterSyncStateRow | null,
): ChapterSyncStateView {
  const currO = computeOutlineHash(chapter);
  const currB = computeBodyHash(body);
  const key = syncKey(bookId, lineId, chapter.id);

  if (hasApplyingDraftOrOutlineOp(bookId, lineId, chapter.id)) {
    return {
      chapterId: chapter.id,
      chapterNumber: index + 1,
      chapterTitle: chapter.title,
      outlineHash: existing?.outline_hash ?? currO,
      bodyHash: existing?.body_hash ?? currB,
      drifted: existing ? existing.drifted !== 0 : false,
      driftKind: (existing?.drift_kind as ChapterDriftKind | null) ?? null,
      dismissedPairHash: existing?.dismissed_pair_hash ?? null,
      updatedAt: existing?.updated_at ?? now(),
    };
  }

  if (!body.trim()) {
    if (existing && (existing.drifted !== 0 || existing.body_hash !== currB)) {
      upsertChapterSyncStateRow({
        ...existing,
        outline_hash: currO,
        body_hash: currB,
        baseline_body: "",
        drifted: 0,
        drift_kind: null,
        dismissed_pair_hash: null,
        updated_at: now(),
      });
    }
    return {
      chapterId: chapter.id,
      chapterNumber: index + 1,
      chapterTitle: chapter.title,
      outlineHash: currO,
      bodyHash: currB,
      drifted: false,
      driftKind: null,
      dismissedPairHash: null,
      updatedAt: existing?.updated_at ?? now(),
    };
  }

  const forceSynced =
    recentDraftSynced.delete(key) ||
    recentOutlineSynced.delete(key) ||
    (existing !== null &&
      (hasRecentDbDraftSync(bookId, lineId, chapter.id, existing.updated_at) ||
        hasRecentDbOutlineSync(bookId, lineId, chapter.id, existing.updated_at)));

  if (!existing || forceSynced) {
    const row = recordSyncBaselineNow(bookId, lineId, chapter.id, currO, body);
    return {
      chapterId: chapter.id,
      chapterNumber: index + 1,
      chapterTitle: chapter.title,
      outlineHash: currO,
      bodyHash: currB,
      drifted: false,
      driftKind: null,
      dismissedPairHash: null,
      updatedAt: row.updated_at,
    };
  }

  const outlineChanged = currO !== existing.outline_hash;
  const bodySubstantiallyChanged =
    chapter.status === "done" &&
    currB !== existing.body_hash &&
    isLargeChapterEdit(existing.baseline_body, body, BODY_DRIFT_THRESHOLD);

  if (chapter.status !== "done" && !outlineChanged && existing.drifted === 0) {
    if (currB !== existing.body_hash) {
      const updated = recordSyncBaselineNow(bookId, lineId, chapter.id, currO, body);
      return {
        chapterId: chapter.id,
        chapterNumber: index + 1,
        chapterTitle: chapter.title,
        outlineHash: currO,
        bodyHash: currB,
        drifted: false,
        driftKind: null,
        dismissedPairHash: existing.dismissed_pair_hash,
        updatedAt: updated.updated_at,
      };
    }
  }

  const pair = computePairHash(currO, currB);
  let driftKind: ChapterDriftKind | null = null;
  if (outlineChanged && bodySubstantiallyChanged) driftKind = "both";
  else if (outlineChanged) driftKind = "outline_changed";
  else if (bodySubstantiallyChanged) driftKind = "body_changed";

  const dismissed = existing.dismissed_pair_hash === pair;
  const drifted = driftKind !== null && !dismissed;
  const driftedInt = drifted ? 1 : 0;

  if (existing.drifted !== driftedInt || existing.drift_kind !== driftKind) {
    upsertChapterSyncStateRow({
      ...existing,
      drifted: driftedInt,
      drift_kind: driftKind,
      updated_at: now(),
    });
  }

  return {
    chapterId: chapter.id,
    chapterNumber: index + 1,
    chapterTitle: chapter.title,
    outlineHash: currO,
    bodyHash: currB,
    drifted,
    driftKind,
    dismissedPairHash: existing.dismissed_pair_hash,
    updatedAt: existing.updated_at,
  };
}

export async function syncSingleChapterState(
  bookId: string,
  chapterId: string,
  lineId = MAIN_LINE,
): Promise<ChapterSyncStateView | null> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);
  return enqueueLineSync(bookId, lineId, () => runSyncSingleChapterState(bookId, lineId, chapterId));
}

async function runSyncSingleChapterState(
  bookId: string,
  lineId: string,
  chapterId: string,
): Promise<ChapterSyncStateView | null> {
  const framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework);
  const index = chapters.findIndex((item) => item.id === chapterId);
  if (index < 0) return null;
  const chapter = chapters[index]!;
  const body = (await readChapterBody(bookId, chapterId, lineId)).text;
  const existing = getChapterSyncStateRow(bookId, lineId, chapterId);
  return syncOneChapterState(bookId, lineId, chapter, index, body, existing);
}

export async function syncBookChapterStates(
  bookId: string,
  lineId = MAIN_LINE,
  options?: SyncBookChapterStatesOptions,
): Promise<ChapterSyncStateView[]> {
  assertBookId(bookId);
  assertLineId(lineId);
  if (options?.chapterId) {
    assertChapterId(options.chapterId);
  }
  return enqueueLineSync(bookId, lineId, () => runSyncBookChapterStates(bookId, lineId, options));
}

async function runSyncBookChapterStates(
  bookId: string,
  lineId: string,
  options?: SyncBookChapterStatesOptions,
): Promise<ChapterSyncStateView[]> {
  const framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework);
  const existingRows = new Map(
    listChapterSyncStateRows(bookId, lineId).map((row) => [row.chapter_id, row] as const),
  );

  if (options?.chapterId) {
    const targetId = options.chapterId;
    const results: ChapterSyncStateView[] = [];
    for (const [index, chapter] of chapters.entries()) {
      const existing = existingRows.get(chapter.id) ?? null;
      if (chapter.id === targetId) {
        const body = (await readChapterBody(bookId, chapter.id, lineId)).text;
        results.push(syncOneChapterState(bookId, lineId, chapter, index, body, existing));
      } else {
        results.push(rowToChapterSyncStateView(chapter, index, existing));
      }
    }
    return results;
  }

  let cachedTexts: Map<string, { text: string }> | null = null;
  try {
    cachedTexts = await getCachedChapterTexts(bookId, lineId);
  } catch {
    cachedTexts = null;
  }

  const results: ChapterSyncStateView[] = [];
  for (const [index, chapter] of chapters.entries()) {
    const cached = cachedTexts?.get(chapter.id);
    const body = cached !== undefined ? cached.text : (await readChapterBody(bookId, chapter.id, lineId)).text;
    const existing = existingRows.get(chapter.id) ?? null;
    results.push(syncOneChapterState(bookId, lineId, chapter, index, body, existing));
  }

  return results;
}

export interface ChapterDriftDetailView {
  state: ChapterSyncStateView;
  chapter: Chapter;
  bodyWordCount: number;
  bodyPreview: string;
}

export async function getChapterDriftDetail(
  bookId: string,
  chapterId: string,
  lineId = MAIN_LINE,
): Promise<ChapterDriftDetailView> {
  assertChapterId(chapterId);
  const state = await syncSingleChapterState(bookId, chapterId, lineId);
  const framework = await readFramework(bookId, lineId);
  const chapter = chapterByIdOrThrow(framework, chapterId);
  const body = (await readChapterBody(bookId, chapterId, lineId)).text;
  const trimmed = body.trim();
  const bodyPreview = trimmed.length <= 800 ? trimmed : `${trimmed.slice(0, 800)}…`;
  return {
    state: state ?? {
      chapterId,
      chapterNumber: chapterNumber(framework, chapterId) ?? 0,
      chapterTitle: chapter.title,
      outlineHash: computeOutlineHash(chapter),
      bodyHash: computeBodyHash(body),
      drifted: false,
      driftKind: null,
      dismissedPairHash: null,
      updatedAt: now(),
    },
    chapter,
    bodyWordCount: trimmed.replace(/\s+/g, "").length,
    bodyPreview,
  };
}

export async function dismissChapterDrift(
  bookId: string,
  chapterId: string,
  lineId = MAIN_LINE,
): Promise<ChapterSyncStateView> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);
  return enqueueLineSync(bookId, lineId, async () => {
    const framework = await readFramework(bookId, lineId);
  const chapter = chapterByIdOrThrow(framework, chapterId);
  const body = (await readChapterBody(bookId, chapterId, lineId)).text;
  const currO = computeOutlineHash(chapter);
  const currB = computeBodyHash(body);
  const pair = computePairHash(currO, currB);
  const existing = getChapterSyncStateRow(bookId, lineId, chapterId);

  upsertChapterSyncStateRow({
    book_id: bookId,
    line_id: lineId,
    chapter_id: chapterId,
    outline_hash: existing?.outline_hash ?? currO,
    body_hash: existing?.body_hash ?? currB,
    baseline_body: existing?.baseline_body ?? body,
    drifted: 0,
    drift_kind: null,
    dismissed_pair_hash: pair,
    updated_at: now(),
  });

  publish(bookId, "diagnostics", { lineId, chapterId, kind: "drift_dismissed" });

  return {
    chapterId,
    chapterNumber: chapterNumber(framework, chapterId) ?? 0,
    chapterTitle: chapter.title,
    outlineHash: currO,
    bodyHash: currB,
    drifted: false,
    driftKind: null,
    dismissedPairHash: pair,
    updatedAt: now(),
  };
  });
}

function cleanString(raw: unknown, max = 400): string {
  return typeof raw === "string" ? raw.trim().slice(0, max) : "";
}

function cleanStringArray(raw: unknown, maxItems = 20, maxLen = 40): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

export async function proposeOutlineFromBody(
  bookId: string,
  chapterId: string,
  lineId = MAIN_LINE,
): Promise<{ proposal: ProposalChecklist; proposedOutline: Chapter }> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);

  const framework = await readFramework(bookId, lineId);
  const chapter = chapterByIdOrThrow(framework, chapterId);
  const num = chapterNumber(framework, chapterId) ?? 1;
  const body = (await readChapterBody(bookId, chapterId, lineId)).text;
  if (!body.trim()) {
    throw new AppError("empty_chapter_body", "这一章还没有正文内容，写完或填好正文后再从正文反推章纲", 400);
  }
  const template = await getBookTemplate(bookId, lineId);

  const systemPrompt = [
    "你是长篇写作编辑，需要根据一章已写正文准确归纳并同步这一章的章纲。",
    "严格基于正文已写出的情节归纳，不编造正文没有发生过的情节。",
    `当前文体：${template.name}（${template.chapterLabel ?? "章"}字段包括 title / outline / emotion / characters / hook）。`,
    "只返回 JSON 对象：{\"title\":\"...\",\"outline\":\"...\",\"emotion\":\"...\",\"characters\":[\"...\"],\"hook\":\"...\"}。",
  ].join("\n");

  const chHook = ((chapter as { hook?: string }).hook ?? "").trim();
  const userPrompt = [
    `当前章节：第 ${num} ${template.chapterLabel ?? "章"}「${chapter.title}」`,
    `原章纲参考：\n- 必须发生的事：${chapter.outline || "（空）"}\n- 情绪走向：${chapter.emotion || "（空）"}\n- 出场人物：${chapter.characters.join("、") || "（空）"}\n- 章末钩子：${chHook || "（空）"}`,
    `最新正文内容：\n${body.slice(0, 12000)}`,
  ].join("\n\n");

  const result = await complete({
    taskType: "review",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  });

  const parsed = extractFirstJsonObject(result.text);
  let afterTitle = chapter.title;
  let afterOutline = chapter.outline;
  let afterEmotion = chapter.emotion;
  let afterCharacters = chapter.characters;
  let afterHook = chHook;

  if (parsed) {
    const title = cleanString(parsed.title, 80);
    const outline = cleanString(parsed.outline ?? parsed.summary, 2000);
    const emotion = cleanString(parsed.emotion, 160);
    const characters = cleanStringArray(parsed.characters, 30, 32);
    const hook = cleanString(parsed.hook, 500);
    if (title) afterTitle = title;
    if (outline) afterOutline = outline;
    if (emotion) afterEmotion = emotion;
    if (characters.length > 0) afterCharacters = characters;
    if (hook) afterHook = hook;
  } else {
    const plain = stripReasoningBlocks(result.text).primary.trim();
    if (!plain) {
      throw new AppError("outline_sync_ai_invalid", "AI 没能从正文归纳出可用的章纲要点，请重试", 502);
    }
    afterOutline = plain.slice(0, 2000);
  }

  const proposedOutline: Chapter & { hook?: string } = {
    ...chapter,
    title: afterTitle,
    outline: afterOutline,
    emotion: afterEmotion,
    characters: afterCharacters,
    hook: afterHook,
    updatedAt: now(),
  };

  const checklist = createProposalChecklist(
    bookId,
    lineId,
    [
      {
        targetKind: "chapter_outline",
        targetId: chapterId,
        operation: "update",
        before: chapter,
        after: proposedOutline,
        baseVersion: chapter.updatedAt,
      },
    ],
    { source: "writing" },
  );

  trackedOutlineSyncProposals.set(checklist.id, { bookId, lineId, chapterId });

  return { proposal: checklist, proposedOutline };
}

function extractFirstJsonObject(text: string): Record<string, unknown> | null {
  const { primary, fallback } = stripReasoningBlocks(text);
  for (const segment of primary === fallback ? [primary] : [primary, fallback]) {
    for (const candidate of collectJsonCandidates(segment)) {
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        return candidate as Record<string, unknown>;
      }
    }
  }
  return null;
}

function extractJsonPayload(text: string): unknown | null {
  const { primary, fallback } = stripReasoningBlocks(text);
  for (const segment of primary === fallback ? [primary] : [primary, fallback]) {
    const candidates = collectJsonCandidates(segment);
    if (candidates.length > 0) return candidates[0]!;
  }
  return null;
}

function newReportId(): string {
  return `diag_${randomBytes(8).toString("hex")}`;
}

function newIssueId(): string {
  return `iss_${randomBytes(6).toString("hex")}`;
}

function normalizeSeverity(raw: unknown): DiagnosticSeverity {
  if (raw === "high" || raw === "高" || raw === "严重") return "high";
  if (raw === "low" || raw === "低" || raw === "轻微") return "low";
  return "medium";
}

function resolveFrameworkRefs(
  framework: Framework,
  rawChapterId: unknown,
  rawChapterNumber: unknown,
  rawPartId: unknown,
): { partId: string | null; chapterId: string | null } {
  let chapterId: string | null = null;
  let partId: string | null = null;
  const chapters = allChapters(framework);

  if (typeof rawChapterId === "string" && findChapter(framework, rawChapterId.trim())) {
    chapterId = rawChapterId.trim();
  } else if (typeof rawChapterNumber === "number" && Number.isInteger(rawChapterNumber)) {
    const match = chapters[rawChapterNumber - 1];
    if (match) chapterId = match.id;
  } else if (typeof rawChapterId === "string") {
    const m = /第?\s*(\d+)\s*[章篇节目]/.exec(rawChapterId);
    if (m) {
      const idx = Number(m[1]) - 1;
      if (chapters[idx]) chapterId = chapters[idx]!.id;
    }
  }

  if (chapterId) {
    const owner = framework.parts.find((part) => part.chapters.some((c) => c.id === chapterId));
    partId = owner?.id ?? null;
  } else if (typeof rawPartId === "string" && framework.parts.some((p) => p.id === rawPartId.trim())) {
    partId = rawPartId.trim();
  }

  return { partId, chapterId };
}

function rescueIssues(raw: unknown, framework: Framework): DiagnosticIssue[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? Array.isArray((raw as { issues?: unknown }).issues)
        ? (raw as { issues: unknown[] }).issues
        : Array.isArray((raw as { items?: unknown }).items)
          ? (raw as { items: unknown[] }).items
          : Array.isArray((raw as { problems?: unknown }).problems)
            ? (raw as { problems: unknown[] }).problems
            : []
      : [];

  const issues: DiagnosticIssue[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const title = cleanString(obj.title ?? obj.subject ?? obj.issue ?? obj.summary, 140);
    const detail = cleanString(obj.detail ?? obj.description ?? obj.reason ?? obj.explanation ?? obj.message, 1500);
    if (!title && !detail) continue;
    const refs = resolveFrameworkRefs(framework, obj.chapterId, obj.chapterNumber, obj.partId);
    const quote = cleanString(obj.quote ?? obj.evidence ?? obj.excerpt, 400) || null;
    const suggestion = cleanString(obj.suggestion ?? obj.fix ?? obj.advice, 800) || null;
    const fixAfter = cleanString(obj.fixAfter ?? obj.replacement ?? obj.after, 1500) || null;
    const dimension = cleanString(obj.dimension ?? obj.category ?? obj.type, 40) || undefined;
    issues.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : newIssueId(),
      title: title || detail.slice(0, 40),
      severity: normalizeSeverity(obj.severity ?? obj.level),
      detail: detail || title,
      ...(dimension ? { dimension } : {}),
      partId: refs.partId,
      chapterId: refs.chapterId,
      quote,
      suggestion,
      fixAfter,
      ignored: Boolean(obj.ignored),
      fixProposalId: typeof obj.fixProposalId === "string" ? obj.fixProposalId : null,
    });
  }
  return issues;
}

function rescueSections(raw: unknown): DiagnosticSection[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const obj = raw as { sections?: unknown; dimensions?: unknown };
  const arr = Array.isArray(obj.sections)
    ? obj.sections
    : Array.isArray(obj.dimensions)
      ? obj.dimensions
      : [];
  const sections: DiagnosticSection[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const title = cleanString(rec.title ?? rec.dimension ?? rec.name, 80);
    const summary = cleanString(rec.summary ?? rec.comment ?? rec.detail ?? rec.assessment, 1200);
    if (title || summary) {
      sections.push({ title: title || "专项评估", summary: summary || title });
    }
  }
  return sections;
}

export type DiagnosticReportWithCoverage = DiagnosticReportView & {
  coverage?: CoverageInfo | null;
};

function parseCoverageJson(raw?: string | null): CoverageInfo | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    if (typeof parsed.totalChapters !== "number" || typeof parsed.consideredChapters !== "number") return undefined;
    return {
      totalChapters: parsed.totalChapters,
      consideredChapters: parsed.consideredChapters,
      ...(typeof parsed.shards === "number" ? { shards: parsed.shards } : {}),
      ...(typeof parsed.failedShards === "number" ? { failedShards: parsed.failedShards } : {}),
      ...(Array.isArray(parsed.failedChapterIds)
        ? { failedChapterIds: parsed.failedChapterIds.filter((id): id is string => typeof id === "string") }
        : {}),
      ...(typeof parsed.omitted === "number" ? { omitted: parsed.omitted } : {}),
      ...(typeof parsed.truncated === "boolean" ? { truncated: parsed.truncated } : {}),
      ...(parsed.stage === "parts" || parsed.stage === "chapters" ? { stage: parsed.stage } : {}),
    };
  } catch {
    return undefined;
  }
}

function rowToReportView(row: DiagnosticReportRow): DiagnosticReportWithCoverage {
  let sections: DiagnosticSection[] = [];
  let issues: DiagnosticIssue[] = [];
  const coverage = parseCoverageJson((row as DiagnosticReportRow & { coverage_json?: string | null }).coverage_json);
  try {
    const parsedSections = JSON.parse(row.sections_json);
    const parsedIssues = JSON.parse(row.issues_json);
    if (!Array.isArray(parsedSections) || !Array.isArray(parsedIssues)) {
      throw new Error("invalid arrays");
    }
    sections = parsedSections as DiagnosticSection[];
    issues = parsedIssues as DiagnosticIssue[];
  } catch {
    return {
      id: row.id,
      kind: row.kind,
      targetId: row.target_id,
      status: "corrupt",
      summary: "这份检查报告的本地记录格式已损坏，已隔离并保留原记录，请重新运行检查。",
      sections: [],
      issues: [],
      rawOutputPreview: row.raw_output_preview ?? row.issues_json.slice(0, 800),
      errorMessage: "报告 JSON 结构损坏",
      ...(coverage ? { coverage } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  return {
    id: row.id,
    kind: row.kind,
    targetId: row.target_id,
    status: (row.status === "empty" || row.status === "failed" || row.status === "corrupt" ? row.status : "ready"),
    summary: row.summary,
    sections,
    issues,
    rawOutputPreview: row.raw_output_preview,
    errorMessage: row.error_message,
    ...(coverage ? { coverage } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function persistReport(input: {
  bookId: string;
  lineId: string;
  kind: DiagnosticReportKind;
  targetId?: string;
  status: DiagnosticReportView["status"];
  summary: string;
  sections?: DiagnosticSection[];
  issues?: DiagnosticIssue[];
  rawOutputPreview?: string | null;
  errorMessage?: string | null;
  sourceHash?: string | null;
  coverage?: CoverageInfo | null;
}): DiagnosticReportWithCoverage {
  const ts = now();
  const coverageJson = input.coverage ? JSON.stringify(input.coverage) : null;
  const row: DiagnosticReportRow & { coverage_json?: string | null } = {
    id: newReportId(),
    book_id: input.bookId,
    line_id: input.lineId,
    kind: input.kind,
    target_id: input.targetId ?? "",
    status: input.status,
    summary: input.summary,
    sections_json: JSON.stringify(input.sections ?? []),
    issues_json: JSON.stringify(input.issues ?? []),
    raw_output_preview: input.rawOutputPreview ?? null,
    error_message: input.errorMessage ?? null,
    source_hash: input.sourceHash ?? null,
    coverage_json: coverageJson,
    created_at: ts,
    updated_at: ts,
  };
  insertDiagnosticReport(row);
  if (coverageJson !== null) {
    getDb().prepare("UPDATE diagnostic_reports SET coverage_json = ? WHERE id = ?").run(coverageJson, row.id);
  }
  publish(input.bookId, "diagnostics", {
    lineId: input.lineId,
    kind: input.kind,
    reportId: row.id,
    targetId: row.target_id,
  });
  return rowToReportView(row);
}

export function getLatestReportView(
  bookId: string,
  lineId: string,
  kind: DiagnosticReportKind,
  targetId = "",
): DiagnosticReportWithCoverage | null {
  assertBookId(bookId);
  assertLineId(lineId);
  const row = getLatestDiagnosticReport(bookId, lineId, kind, targetId);
  return row ? rowToReportView(row) : null;
}

export function listReportViews(
  bookId: string,
  lineId: string,
  kind?: DiagnosticReportKind,
): DiagnosticReportWithCoverage[] {
  assertBookId(bookId);
  assertLineId(lineId);
  return listDiagnosticReports(bookId, lineId, kind).map(rowToReportView);
}

export interface RunConsistencyCheckOptions {
  focusChapterIds?: readonly string[];
}

function buildConsistencyShards(
  written: readonly WrittenChapterEntry[],
  targetChars: number,
  focusSet: ReadonlySet<string>,
): Array<{ index: number; chapters: WrittenChapterEntry[]; hasFocus: boolean }> {
  const shards: Array<{ index: number; chapters: WrittenChapterEntry[]; hasFocus: boolean }> = [];
  let start = 0;
  while (start < written.length) {
    const chunk: WrittenChapterEntry[] = [];
    let chars = 0;
    let end = start;
    while (end < written.length) {
      const entry = written[end]!;
      const len = Math.min(entry.body.length, 6000);
      if (chunk.length > 0 && chars + len > targetChars) break;
      chunk.push(entry);
      chars += len;
      end += 1;
      if (chunk.length >= 10) break;
    }
    shards.push({
      index: shards.length,
      chapters: chunk,
      hasFocus: chunk.some((item) => focusSet.has(item.chapter.id)),
    });
    if (end >= written.length) break;

    start = chunk.length > 1 ? end - 1 : end;
  }
  if (focusSet.size > 0) {
    shards.sort((a, b) => Number(b.hasFocus) - Number(a.hasFocus) || a.index - b.index);
  }
  return shards;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const current = cursor;
        cursor += 1;
        results[current] = await worker(items[current]!, current);
      }
    }),
  );
  return results;
}

function dedupeDiagnosticIssues(
  issues: readonly DiagnosticIssue[],
  framework: Framework,
): DiagnosticIssue[] {
  const seen = new Set<string>();
  const out: DiagnosticIssue[] = [];
  for (const issue of issues) {
    const key = [
      issue.chapterId ?? "",
      (issue.quote ?? "").replace(/\s+/g, "").slice(0, 40),
      issue.title.replace(/\s+/g, "").slice(0, 40),
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  const chapters = allChapters(framework);
  const orderById = new Map(chapters.map((ch, idx) => [ch.id, idx] as const));
  out.sort((a, b) => {
    const oa = a.chapterId ? (orderById.get(a.chapterId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    const ob = b.chapterId ? (orderById.get(b.chapterId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
    return oa - ob;
  });
  return out;
}

function dedupeDiagnosticSections(sections: readonly DiagnosticSection[]): DiagnosticSection[] {
  const map = new Map<string, string[]>();
  for (const section of sections) {
    const key = section.title.trim() || "专项评估";
    const list = map.get(key) ?? [];
    if (section.summary.trim() && !list.includes(section.summary.trim())) {
      list.push(section.summary.trim());
    }
    map.set(key, list);
  }
  return [...map.entries()].map(([title, summaries]) => ({
    title,
    summary: summaries.join("；").slice(0, 1200),
  }));
}

function buildCompactBaselineLedger(input: {
  cardsText: string;
  memoryText: string;
  fshText: string;
  chapterDigests: string[];
  sourcesBlock: string;
  maxChars: number;
}): string {
  const sections = [
    `【资料卡设定（含系列共享）】\n${input.cardsText}`,
    `【记忆本最新状态】\n${input.memoryText}`,
    `【未回收伏笔】\n${input.fshText}`,
    `【全书章节提要（每章约 80 字）】\n${input.chapterDigests.join("\n")}`,
    ...(input.sourcesBlock ? [input.sourcesBlock.trim()] : []),
  ];
  const joined = sections.join("\n\n");
  if (joined.length <= input.maxChars) return joined;
  return `${joined.slice(0, input.maxChars - 1)}…`;
}

export async function runConsistencyCheck(
  bookId: string,
  lineId = MAIN_LINE,
  options?: RunConsistencyCheckOptions,
): Promise<DiagnosticReportWithCoverage> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [template, framework, cards] = await Promise.all([
    getBookTemplate(bookId, lineId),
    readFramework(bookId, lineId),
    listCards(bookId, lineId),
  ]);
  const foreshadowingAt = await readForeshadowingSnapshot(bookId, lineId, framework);
  const sharedCards = getProjectedSeriesCards(bookId, cards).filter(
    (card) => !card.overriddenByLocalCardId,
  );

  let cachedTexts: Map<string, { text: string }> | null = null;
  try {
    cachedTexts = await getCachedChapterTexts(bookId, lineId);
  } catch {
    cachedTexts = null;
  }

  const chapters = allChapters(framework);
  const written: WrittenChapterEntry[] = [];
  let progress = 0;
  for (const [index, ch] of chapters.entries()) {
    const cached = cachedTexts?.get(ch.id);
    const body = cached !== undefined ? cached.text : (await readChapterBody(bookId, ch.id, lineId)).text;
    if (body.trim()) {
      written.push({ number: index + 1, chapter: ch, body });
      progress = index + 1;
    } else if (ch.status === "done") {
      progress = index + 1;
    }
  }
  const fsh = foreshadowingAt(progress);

  if (written.length === 0) {
    return persistReport({
      bookId,
      lineId,
      kind: "consistency",
      status: "empty",
      summary: "全书还没有已写正文，写出至少一章正文后再运行全书一致性检查。",
      coverage: {
        totalChapters: 0,
        consideredChapters: 0,
        shards: 0,
        failedShards: 0,
        failedChapterIds: [],
        omitted: 0,
        truncated: false,
        stage: "chapters",
      },
    });
  }

  const loadedMemory = await loadMemory(bookId, framework, lineId);
  const sourcesState = template.sourceTrackingEnabled ? await listSources(bookId, lineId) : null;
  const lastWritten = written[written.length - 1]!;
  const memorySnapshot = asOf(framework, loadedMemory.active, lastWritten.number);

  const systemPrompt = [
    `你是专业的${template.name}全书一致性校验编辑。请对照已写正文、设定资料（含系列共享设定）、记忆状态和未回收${template.foreshadowingLabel}，核查是否存在有据可查的矛盾。`,
    `重点核查维度：${template.consistencyChecks.join("；")}。`,
    "如果没有明显矛盾，请返回空 issues 数组并给出总结；若发现问题，每条尽量给出精确 quote（正文原句）和 fixAfter（可直接替换该原句的修正文本）。",
    "请只返回 JSON：{\"summary\":\"...\",\"sections\":[{\"title\":\"...\",\"summary\":\"...\"}],\"issues\":[{\"title\":\"...\",\"severity\":\"high|medium|low\",\"dimension\":\"...\",\"chapterId\":\"ch_...\",\"chapterNumber\":1,\"detail\":\"...\",\"quote\":\"正文原句\",\"suggestion\":\"修改建议\",\"fixAfter\":\"修正后的正文片段\"}]}。",
  ].join("\n");

  const localCardLines = cards.map((c) => `- [${c.category}] ${c.name}：${c.summary}`);
  const sharedCardLines = sharedCards.map(
    (c) => `- [系列共享/${c.category}] ${c.name}：${c.summary}`,
  );
  const allCardLines = [...localCardLines, ...sharedCardLines];
  const cardText = allCardLines.length ? allCardLines.join("\n") : "（暂无资料卡）";
  const memoryText = memorySnapshot.length
    ? memorySnapshot.map((m) => `- [${m.category}] ${m.subject}：${m.content}`).join("\n")
    : "（暂无记忆记录）";
  const fshText = fsh.enabled && fsh.items.length
    ? fsh.items
        .filter((i) => i.status === "open")
        .map((i) => `- ${i.title}（埋设于第 ${i.plantedChapterNumber ?? "?"} 章${i.overdue ? `，已超期 ${i.overdueChapters} 章` : ""}）：${i.content}`)
        .join("\n")
    : "（无）";
  const sourcesBlock = sourcesState
    ? `\n\n【纪实信源与待核推测】\n信源：${sourcesState.sources.map((s) => `${s.title}（${s.summary || s.origin}）`).join("；") || "无"}\n待核实推测：${sourcesState.annotations.filter((a) => a.kind === "speculation" && !a.confirmed).map((a) => `「${a.quote.slice(0, 30)}」:${a.note}`).join("；") || "无"}`
    : "";

  const focusSet = new Set((options?.focusChapterIds ?? []).filter((id) => typeof id === "string" && id.trim()));
  const focusHint = focusSet.size > 0
    ? `\n\n【本次重点核查章节】\n${written
        .filter((w) => focusSet.has(w.chapter.id))
        .map((w) => `- 第 ${w.number} 章（${w.chapter.id}）《${w.chapter.title}》`)
        .join("\n")}`
    : "";

  const totalWrittenChars = written.reduce((sum, item) => sum + item.body.length, 0);

  if (totalWrittenChars <= SCALE_BUDGETS.consistencyShardThresholdChars) {
    const chaptersText = written
      .map((item) => `=== 第 ${item.number} ${template.chapterLabel ?? "章"}（ID: ${item.chapter.id}）《${item.chapter.title}》 ===\n${item.body.slice(0, 6000)}`)
      .join("\n\n");

    const userPrompt = [
      `【核心检查项】\n${template.consistencyChecks.map((c) => `- ${c}`).join("\n")}`,
      `【资料卡设定】\n${cardText}`,
      `【记忆本状态】\n${memoryText}`,
      `【未回收${template.foreshadowingLabel}】\n${fshText}`,
      `【已写正文（共 ${written.length} 章）】\n${chaptersText}${sourcesBlock}${focusHint}`,
    ].join("\n\n");

    const aiResult = await complete({
      taskType: "memory",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    const parsed = extractJsonPayload(aiResult.text);
    const singleCoverage: CoverageInfo = {
      totalChapters: written.length,
      consideredChapters: parsed === null ? 0 : written.length,
      shards: 1,
      failedShards: parsed === null ? 1 : 0,
      failedChapterIds: parsed === null ? written.map((w) => w.chapter.id) : [],
      omitted: parsed === null ? written.length : 0,
      truncated: false,
      stage: "chapters",
    };

    if (parsed === null) {
      return persistReport({
        bookId,
        lineId,
        kind: "consistency",
        status: "failed",
        summary: "全书一致性检查返回的内容不是有效 JSON，已保留原始输出供核对。",
        rawOutputPreview: rawPreviewOf(aiResult.text),
        errorMessage: "无法从模型输出解析检查结果，请查看原始输出或重试",
        coverage: singleCoverage,
      });
    }

    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
    const issues = rescueIssues(parsed, framework);
    const sections = rescueSections(parsed);
    const summary =
      cleanString(obj.summary, 1000) ||
      (issues.length === 0 ? "已核查所有已写章节，未发现明显矛盾。" : `共发现 ${issues.length} 处可能的一致性问题。`);

    return persistReport({
      bookId,
      lineId,
      kind: "consistency",
      status: "ready",
      summary,
      sections,
      issues,
      coverage: singleCoverage,
    });
  }

  const cachedSummaries = new Map(
    getChapterSummaries(bookId, lineId, written.map((w) => w.chapter)).map((s) => [s.chapterId, s.summary] as const),
  );
  const chapterDigests = written.map((w) => {
    const rawDigest = cachedSummaries.get(w.chapter.id) || w.chapter.outline || w.body.replace(/\s+/g, " ");
    return `- 第${w.number}章（${w.chapter.id}）《${w.chapter.title}》：${rawDigest.slice(0, 80)}`;
  });
  const compactBaseline = buildCompactBaselineLedger({
    cardsText: cardText,
    memoryText,
    fshText,
    chapterDigests,
    sourcesBlock,
    maxChars: SCALE_BUDGETS.consistencyBaselineMaxChars,
  });

  const shards = buildConsistencyShards(written, SCALE_BUDGETS.consistencyShardTargetChars, focusSet);
  const totalShards = shards.length;
  let doneShards = 0;
  let failedShards = 0;
  const coveredChapterIds = new Set<string>();
  const rawIssues: DiagnosticIssue[] = [];
  const rawSections: DiagnosticSection[] = [];
  const shardSummaries: string[] = [];
  let lastErrorPreview: string | null = null;
  let lastErrorMessage: string | null = null;

  await runWithConcurrency(shards, SCALE_BUDGETS.consistencyShardConcurrency, async (shard, shardOrder) => {
    const shardBody = shard.chapters
      .map((item) => `=== 第 ${item.number} ${template.chapterLabel ?? "章"}（ID: ${item.chapter.id}）《${item.chapter.title}》 ===\n${item.body.slice(0, 6000)}`)
      .join("\n\n");
    const shardPrompt = [
      `【分片一致性核查（第 ${shardOrder + 1}/${totalShards} 片）】`,
      `【核心检查项】\n${template.consistencyChecks.map((c) => `- ${c}`).join("\n")}`,
      compactBaseline,
      `【本片待核查正文（共 ${shard.chapters.length} 章）】\n${shardBody}${focusHint}`,
    ].join("\n\n");

    try {
      const aiResult = await complete({
        taskType: "memory",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: shardPrompt },
        ],
      });
      const parsed = extractJsonPayload(aiResult.text);
      if (parsed === null) {
        failedShards += 1;
        lastErrorPreview = rawPreviewOf(aiResult.text);
        lastErrorMessage = "部分分片返回的内容不是有效 JSON";
      } else {
        const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
        for (const ch of shard.chapters) coveredChapterIds.add(ch.chapter.id);
        rawIssues.push(...rescueIssues(parsed, framework));
        rawSections.push(...rescueSections(parsed));
        const s = cleanString(obj.summary, 300);
        if (s) shardSummaries.push(s);
      }
    } catch (error) {
      failedShards += 1;
      lastErrorMessage = error instanceof AppError ? error.message : error instanceof Error ? error.message : "分片检查失败";
    } finally {
      doneShards += 1;
      publish(bookId, "diagnostics", {
        lineId,
        kind: "consistency_progress",
        doneShards,
        totalShards,
      });
    }
  });

  const failedChapterIds = written
    .map((w) => w.chapter.id)
    .filter((id) => !coveredChapterIds.has(id));
  const coverage: CoverageInfo = {
    totalChapters: written.length,
    consideredChapters: coveredChapterIds.size,
    shards: totalShards,
    failedShards,
    failedChapterIds,
    omitted: failedChapterIds.length,
    truncated: false,
    stage: "chapters",
  };

  if (coveredChapterIds.size === 0) {
    return persistReport({
      bookId,
      lineId,
      kind: "consistency",
      status: "failed",
      summary: `全书一致性检查分片（共 ${totalShards} 片）全部未能完成，请稍后重试。`,
      rawOutputPreview: lastErrorPreview,
      errorMessage: lastErrorMessage ?? "全部分片检查失败",
      coverage,
    });
  }

  const issues = dedupeDiagnosticIssues(rawIssues, framework);
  const sections = dedupeDiagnosticSections(rawSections);
  const partialNote = failedShards > 0
    ? `（共 ${totalShards} 个分片，其中 ${failedShards} 片失败，${failedChapterIds.length} 章未覆盖）`
    : `（共 ${totalShards} 个分片，覆盖全部 ${written.length} 章）`;
  const summary =
    issues.length === 0
      ? `已完成分片一致性检查${partialNote}，未发现明显矛盾。`
      : `已完成分片一致性检查${partialNote}，共发现 ${issues.length} 处可能的一致性问题。${shardSummaries[0] ? ` ${shardSummaries[0]}` : ""}`.slice(0, 1000);

  return persistReport({
    bookId,
    lineId,
    kind: "consistency",
    status: "ready",
    summary,
    sections,
    issues,
    coverage,
  });
}

export function setConsistencyIssueIgnored(
  bookId: string,
  lineId: string,
  reportId: string,
  issueId: string,
  ignored: boolean,
): DiagnosticReportView {
  assertBookId(bookId);
  assertLineId(lineId);
  const row = getDiagnosticReport(reportId);
  if (!row || row.book_id !== bookId || row.line_id !== lineId) {
    throw new AppError("report_not_found", "这份一致性检查报告不存在", 404);
  }
  const view = rowToReportView(row);
  if (view.status === "corrupt") {
    throw new AppError("report_corrupt", "这份报告记录已损坏，无法修改条目状态，请重新运行检查", 409);
  }
  let found = false;
  const nextIssues = view.issues.map((issue) => {
    if (issue.id !== issueId) return issue;
    found = true;
    return { ...issue, ignored: Boolean(ignored) };
  });
  if (!found) {
    throw new AppError("issue_not_found", "这条检查问题不存在", 404);
  }
  const updatedAt = now();
  updateDiagnosticReport(reportId, {
    issues_json: JSON.stringify(nextIssues),
    updated_at: updatedAt,
  });
  publish(bookId, "diagnostics", { lineId, kind: row.kind, reportId });
  return {
    ...view,
    issues: nextIssues,
    updatedAt,
  };
}

export async function proposeConsistencyFix(
  bookId: string,
  lineId: string,
  reportId: string,
  issueId: string,
): Promise<{ proposal: ProposalChecklist; report: DiagnosticReportView }> {
  assertBookId(bookId);
  assertLineId(lineId);
  const row = getDiagnosticReport(reportId);
  if (!row || row.book_id !== bookId || row.line_id !== lineId) {
    throw new AppError("report_not_found", "这份一致性检查报告不存在", 404);
  }
  const view = rowToReportView(row);
  if (view.status === "corrupt") {
    throw new AppError("report_corrupt", "这份报告已损坏，请重新运行检查后再生成修正建议", 409);
  }
  const issue = view.issues.find((item) => item.id === issueId);
  if (!issue) {
    throw new AppError("issue_not_found", "找不到这条一致性问题", 404);
  }
  if (!issue.chapterId) {
    throw new AppError("issue_missing_chapter", "这条问题未关联具体章节，请前往相关章节手工确认", 400);
  }

  const framework = await readFramework(bookId, lineId);
  const chapter = chapterByIdOrThrow(framework, issue.chapterId);
  const body = (await readChapterBody(bookId, issue.chapterId, lineId)).text;
  if (!body.trim()) {
    throw new AppError("empty_chapter_body", "目标章节没有正文内容，无法生成修正提案", 409);
  }
  const anchor = issue.quote ? locateQuote(body, issue.quote) : null;
  if (!anchor) {
    throw new AppError(
      "consistency_fix_anchor_missing",
      "在当前正文里找不到这处引文，章节可能已被修改；请打开该章人工修改或重新检查",
      409,
    );
  }

  let replacement = issue.fixAfter?.trim() ?? "";
  if (!replacement) {
    const aiRes = await complete({
      taskType: "review",
      messages: [
        { role: "system", content: "你是中文长篇润色与一致性修正助手。只输出修正后的片段文本本身，不要解释、不要引号包裹。" },
        {
          role: "user",
          content: [
            `章节：${chapter.title}`,
            `问题描述：${issue.detail}`,
            `修改建议：${issue.suggestion ?? "保持前后一致"}`,
            `原文片段（需替换）：${anchor.quote}`,
            `前文语境：${anchor.before}`,
            `后文语境：${anchor.after}`,
          ].join("\n"),
        },
      ],
    });
    replacement = stripReasoningBlocks(aiRes.text).primary.trim();
  }
  if (!replacement) {
    throw new AppError("consistency_fix_empty", "没能生成有效的修正文本，请重试或手工修改", 502);
  }

  const fullAnchor = { ...anchor, chapterId: issue.chapterId };
  const checklist = createProposalChecklist(
    bookId,
    lineId,
    [
      {
        targetKind: "chapter_body",
        targetId: issue.chapterId,
        operation: "update",
        before: anchor.quote,
        after: replacement,
        baseVersion: (await readChapterBody(bookId, issue.chapterId, lineId)).version,
        anchor: fullAnchor,
      },
    ],
    { source: "writing" },
  );

  const nextIssues = view.issues.map((item) =>
    item.id === issueId ? { ...item, fixProposalId: checklist.id } : item,
  );
  const updatedAt = now();
  updateDiagnosticReport(reportId, {
    issues_json: JSON.stringify(nextIssues),
    updated_at: updatedAt,
  });

  return {
    proposal: checklist,
    report: {
      ...view,
      issues: nextIssues,
      updatedAt,
    },
  };
}

export async function runFrameworkAudit(
  bookId: string,
  lineId = MAIN_LINE,
  options?: { techniqueIds?: readonly string[] },
): Promise<DiagnosticReportView> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [template, framework, cards] = await Promise.all([
    getBookTemplate(bookId, lineId),
    readFramework(bookId, lineId),
    listCards(bookId, lineId),
  ]);
  const chapters = allChapters(framework);

  if (framework.parts.length === 0 || chapters.length === 0) {
    return persistReport({
      bookId,
      lineId,
      kind: "framework_audit",
      status: "empty",
      summary: "当前书还没有搭建起分部和章节大纲，请先添加章节与大纲要点后再来做框架体检。",
    });
  }

  const fsh = (await readForeshadowingSnapshot(bookId, lineId, framework))(0);
  const fwText = framework.parts
    .map((part, pIdx) => {
      const partHeader = `【${template.partLabel ?? "部"} ${pIdx + 1}（ID: ${part.id}）${part.title}】\n主旨：${part.summary || "（空）"}\n高潮与收尾：${part.climax || "（空）"}`;
      const chLines = part.chapters.map((ch) => {
        const num = chapterNumber(framework, ch.id) ?? 0;
        const hook = (ch as { hook?: string }).hook;
        return `  - 第 ${num} ${template.chapterLabel ?? "章"}（ID: ${ch.id}）《${ch.title}》：${ch.outline || "（未填要点）"} | 情绪：${ch.emotion || "未填"} | 人物：${ch.characters.join("、") || "未填"} | 钩子：${hook || "未填"}`;
      });
      return [partHeader, ...chLines].join("\n");
    })
    .join("\n\n");

  const techniques = options?.techniqueIds?.length
    ? getAbstractTechniquesByIds(options.techniqueIds)
    : [];

  const systemPrompt = [
    `你是${template.name}结构总编，请按当前文体体检维度全面审视整本书的框架结构，只依据已有大纲与设定指出真正影响可读性与连贯性的结构问题。`,
    `体检维度：${template.auditDimensions.join("、")}。`,
    ...(techniques.length > 0
      ? ["用户附带了参考写作技法，请将它们作为结构评估对照基准，检查框架在对应抽象技法原则上的落地情况，严禁引入外部作品情节或专名。"]
      : []),
    "请只返回 JSON：{\"summary\":\"整体评价\",\"sections\":[{\"title\":\"维度名\",\"summary\":\"评估结论\"}],\"issues\":[{\"title\":\"...\",\"severity\":\"high|medium|low\",\"dimension\":\"...\",\"partId\":\"part_...\",\"chapterId\":\"ch_...\",\"detail\":\"...\",\"suggestion\":\"...\"}]}。",
  ].join("\n");

  const userPromptParts = [
    `【体检维度】\n${template.auditDimensions.join("；")}`,
    `【资料卡概览】\n${cards.length ? cards.map((c) => `- ${c.name}（${c.category}）：${c.summary}`).join("\n") : "（无）"}`,
    `【${template.foreshadowingLabel}计划】\n${fsh.enabled && fsh.items.length ? fsh.items.map((i) => `- ${i.title}：第 ${i.plantedChapterNumber ?? "?"} 章埋设 -> 第 ${i.plannedPayoffChapterNumber ?? "?"} 章回收`).join("\n") : "（无）"}`,
    `【完整框架大纲】\n${fwText}`,
  ];
  if (techniques.length > 0) {
    userPromptParts.push(formatTechniquesForPrompt(techniques));
  }
  const userPrompt = userPromptParts.join("\n\n");

  const aiResult = await complete({
    taskType: "review",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  });

  const parsed = extractJsonPayload(aiResult.text);
  if (parsed === null) {
    return persistReport({
      bookId,
      lineId,
      kind: "framework_audit",
      status: "failed",
      summary: "框架体检返回的内容无法解析，已保留原始输出供核对。",
      rawOutputPreview: rawPreviewOf(aiResult.text),
      errorMessage: "无法从模型输出解析框架体检报告，请重试",
    });
  }

  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
  const issues = rescueIssues(parsed, framework);
  const parsedSections = rescueSections(parsed);
  const sections: DiagnosticSection[] = techniques.length > 0
    ? [
        {
          title: "已对照的参考技法",
          summary: techniques
            .map((t, index) => `${index + 1}. [${t.category}] ${t.title}：${t.abstractPrinciple}`)
            .join("\n"),
        },
        ...parsedSections,
      ]
    : parsedSections;
  const summary = cleanString(obj.summary, 1200) || `框架体检完成，共检出 ${issues.length} 条改进建议。`;

  return persistReport({
    bookId,
    lineId,
    kind: "framework_audit",
    status: "ready",
    summary,
    sections,
    issues,
  });
}

export async function runPartAudit(
  bookId: string,
  partId: string,
  lineId = MAIN_LINE,
): Promise<DiagnosticReportView> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [template, framework] = await Promise.all([
    getBookTemplate(bookId, lineId),
    readFramework(bookId, lineId),
  ]);
  const part = framework.parts.find((item) => item.id === partId);
  if (!part) {
    throw new AppError("part_not_found", "找不到这个分部", 404);
  }

  const firstNumber = part.chapters.length ? chapterNumber(framework, part.chapters[0]!.id) : 1;
  const [written, foreshadowingAt] = await Promise.all([
    readWrittenPart(bookId, lineId, part, firstNumber),
    readForeshadowingSnapshot(bookId, lineId, framework),
  ]);

  const inputs = preparePartAuditInputs(part, written, template, foreshadowingAt(0));
  return auditWrittenPart({ bookId, lineId, framework, template, part, written, ...inputs });
}

async function auditWrittenPart(input: {
  bookId: string; lineId: string; framework: Framework; template: GenreTemplate;
  part: FrameworkPart; written: WrittenChapterEntry[]; sourceHash: string; planPrompt: string;
}): Promise<DiagnosticReportView> {
  const { bookId, lineId, framework, template, part, written, sourceHash, planPrompt } = input;
  const partId = part.id;
  if (written.length === 0) {
    return persistReport({
      bookId,
      lineId,
      kind: "part_audit",
      targetId: partId,
      status: "empty",
      summary: `「${part.title}」还没有已写正文，写出至少一章后再进行本${template.partLabel ?? "部"}体检。`,
      sourceHash,
    });
  }

  const systemPrompt = [
    `你是长篇审读编辑，请对该${template.partLabel ?? "部"}已写成的正文和对应大纲做阶段性体检。`,
    `考核维度：${template.auditDimensions.join("、")}。`,
    "请只返回 JSON：{\"summary\":\"本分部综合评价\",\"sections\":[{\"title\":\"...\",\"summary\":\"...\"}],\"issues\":[{\"title\":\"...\",\"severity\":\"high|medium|low\",\"dimension\":\"...\",\"chapterId\":\"ch_...\",\"detail\":\"...\",\"suggestion\":\"...\"}]}。",
  ].join("\n");

  const totalPartChars = written.reduce((sum, item) => sum + item.body.length, 0);

  if (totalPartChars <= SCALE_BUDGETS.consistencyShardThresholdChars) {
    const userPrompt = [
      `【${template.partLabel ?? "部"}信息】${part.title}（ID: ${part.id}）\n主旨：${part.summary || "（空）"}\n目标高潮：${part.climax || "（空）"}`,
      planPrompt,
      `【已写章节正文（${written.length}/${part.chapters.length} 章）】\n${written.map((w) => `=== 第 ${w.number} 章（${w.chapter.id}）《${w.chapter.title}》 ===\n章纲：${w.chapter.outline}\n正文：\n${w.body.slice(0, 5000)}`).join("\n\n")}`,
    ].join("\n\n");

    const aiResult = await complete({
      taskType: "review",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    });

    const parsed = extractJsonPayload(aiResult.text);
    const singleCoverage: CoverageInfo = {
      totalChapters: written.length,
      consideredChapters: parsed === null ? 0 : written.length,
      shards: 1,
      failedShards: parsed === null ? 1 : 0,
      failedChapterIds: parsed === null ? written.map((w) => w.chapter.id) : [],
      omitted: parsed === null ? written.length : 0,
      truncated: false,
      stage: "chapters",
    };

    if (parsed === null) {
      return persistReport({
        bookId,
        lineId,
        kind: "part_audit",
        targetId: partId,
        status: "failed",
        summary: `「${part.title}」体检返回内容无法解析，已保留原始输出。`,
        rawOutputPreview: rawPreviewOf(aiResult.text),
        errorMessage: "无法从模型输出解析分部体检报告",
        coverage: singleCoverage,
      });
    }

    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
    const issues = rescueIssues(parsed, framework).map((issue) => ({
      ...issue,
      partId: issue.partId ?? part.id,
    }));
    const sections = rescueSections(parsed);
    const summary = cleanString(obj.summary, 1200) || `「${part.title}」体检完成。`;

    return persistReport({
      bookId,
      lineId,
      kind: "part_audit",
      targetId: partId,
      status: "ready",
      summary,
      sections,
      issues,
      sourceHash,
      coverage: singleCoverage,
    });
  }

  const blockSize = SCALE_BUDGETS.blockSummarySize;
  const subBlocks: Array<typeof written> = [];
  for (let offset = 0; offset < written.length; offset += blockSize) {
    subBlocks.push(written.slice(offset, offset + blockSize));
  }

  let failedShards = 0;
  const coveredChapterIds = new Set<string>();
  const blockReports: Array<{ range: string; summary: string; sections: DiagnosticSection[]; issues: DiagnosticIssue[] }> = [];
  let lastErrorPreview: string | null = null;

  await runWithConcurrency(subBlocks, SCALE_BUDGETS.consistencyShardConcurrency, async (block, idx) => {
    const firstNum = block[0]!.number;
    const lastNum = block[block.length - 1]!.number;
    const range = `第 ${firstNum}-${lastNum} 章（第 ${idx + 1}/${subBlocks.length} 块）`;
    const blockPrompt = [
      `【${template.partLabel ?? "部"}信息】${part.title}（ID: ${part.id}）— ${range}\n主旨：${part.summary || "（空）"}\n目标高潮：${part.climax || "（空）"}`,
      `【本块已写章节（${block.length} 章）】\n${block.map((w) => `=== 第 ${w.number} 章（${w.chapter.id}）《${w.chapter.title}》 ===\n章纲：${w.chapter.outline}\n正文：\n${w.body.slice(0, 1200)}`).join("\n\n")}`,
    ].join("\n\n");
    try {
      const aiRes = await complete({
        taskType: "review",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: blockPrompt },
        ],
      });
      const parsed = extractJsonPayload(aiRes.text);
      if (parsed === null) {
        failedShards += 1;
        lastErrorPreview = rawPreviewOf(aiRes.text);
        return;
      }
      const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
      for (const w of block) coveredChapterIds.add(w.chapter.id);
      blockReports.push({
        range,
        summary: cleanString(obj.summary, 400) || `${range}体检完成`,
        sections: rescueSections(parsed),
        issues: rescueIssues(parsed, framework).map((issue) => ({ ...issue, partId: issue.partId ?? part.id })),
      });
    } catch {
      failedShards += 1;
    }
  });

  const failedChapterIds = written.map((w) => w.chapter.id).filter((id) => !coveredChapterIds.has(id));
  const coverage: CoverageInfo = {
    totalChapters: written.length,
    consideredChapters: coveredChapterIds.size,
    shards: subBlocks.length,
    failedShards,
    failedChapterIds,
    omitted: failedChapterIds.length,
    truncated: false,
    stage: "parts",
  };

  if (blockReports.length === 0) {
    return persistReport({
      bookId,
      lineId,
      kind: "part_audit",
      targetId: partId,
      status: "failed",
      summary: `「${part.title}」分块体检（共 ${subBlocks.length} 块）全部失败，请重试。`,
      rawOutputPreview: lastErrorPreview,
      errorMessage: "无法从模型输出解析分块体检报告",
      coverage,
    });
  }

  const mergedBlockIssues = dedupeDiagnosticIssues(
    blockReports.flatMap((b) => b.issues),
    framework,
  );
  const mergedBlockSections = dedupeDiagnosticSections(blockReports.flatMap((b) => b.sections));

  let summary = `「${part.title}」分块体检完成（共 ${subBlocks.length} 块）：${blockReports.map((b) => `${b.range}：${b.summary}`).join("；")}`.slice(0, 1200);
  let finalSections = mergedBlockSections;
  let finalIssues = mergedBlockIssues;

  try {
    const reducePrompt = [
      `【${template.partLabel ?? "部"}信息】${part.title}（ID: ${part.id}）\n主旨：${part.summary || "（空）"}\n目标高潮：${part.climax || "（空）"}`,
      planPrompt,
      `【各 20 章子块体检汇总（共 ${blockReports.length}/${subBlocks.length} 块）】\n${blockReports.map((b) => `【${b.range}】\n总结：${b.summary}\n问题：${b.issues.map((i) => `[${i.severity}] ${i.title}：${i.detail}`).join("；") || "无"}`).join("\n\n")}`,
    ].join("\n\n");
    const reduceRes = await complete({
      taskType: "review",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: reducePrompt },
      ],
    });
    const reduceParsed = extractJsonPayload(reduceRes.text);
    if (reduceParsed && typeof reduceParsed === "object" && !Array.isArray(reduceParsed)) {
      const obj = reduceParsed as Record<string, unknown>;
      const reducedSummary = cleanString(obj.summary, 1200);
      if (reducedSummary) summary = reducedSummary;
      const reducedSections = rescueSections(reduceParsed);
      if (reducedSections.length > 0) finalSections = reducedSections;
      const reducedIssues = rescueIssues(reduceParsed, framework).map((issue) => ({
        ...issue,
        partId: issue.partId ?? part.id,
      }));
      if (reducedIssues.length > 0) {
        finalIssues = dedupeDiagnosticIssues([...reducedIssues, ...mergedBlockIssues], framework);
      }
    }
  } catch {

  }

  return persistReport({
    bookId,
    lineId,
    kind: "part_audit",
    targetId: partId,
    status: "ready",
    summary,
    sections: finalSections,
    issues: finalIssues,
    sourceHash,
    coverage,
  });
}

export async function runBookAudit(
  bookId: string,
  lineId = MAIN_LINE,
): Promise<DiagnosticReportView> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [template, framework, settings] = await Promise.all([
    getBookTemplate(bookId, lineId),
    readFramework(bookId, lineId),
    getBookSettings(bookId, lineId),
  ]);
  const foreshadowingAt = await readForeshadowingSnapshot(bookId, lineId, framework);
  const partPlan = foreshadowingAt(0);
  let progress = 0;

  const partResults: Array<{ partId: string; title: string; report: DiagnosticReportView }> = [];
  let totalWrittenChapters = 0;
  let firstNumber = 1;

  for (const part of framework.parts) {
    const writtenInPart = await readWrittenPart(bookId, lineId, part, firstNumber);

    progress = Math.max(progress, writtenInPart.at(-1)?.number ?? 0);
    for (let i = part.chapters.length - 1; i >= 0; --i) {
      if (part.chapters[i]!.status === "done") {
        progress = Math.max(progress, firstNumber + i);
        break;
      }
    }
    firstNumber += part.chapters.length;
    totalWrittenChapters += writtenInPart.length;
    let latestChapterUpdatedAt = "";
    for (const { chapter: ch } of writtenInPart) {
      if (ch.updatedAt > latestChapterUpdatedAt) latestChapterUpdatedAt = ch.updatedAt;
      const countTime = getChapterWordCountUpdatedAt(bookId, lineId, ch.id);
      if (countTime && countTime > latestChapterUpdatedAt) latestChapterUpdatedAt = countTime;
      const syncRow = getChapterSyncStateRow(bookId, lineId, ch.id);
      if (syncRow && syncRow.updated_at > latestChapterUpdatedAt) latestChapterUpdatedAt = syncRow.updated_at;
    }
    if (writtenInPart.length === 0) continue;

    const latestRow = getLatestDiagnosticReport(bookId, lineId, "part_audit", part.id);
    const inputs = preparePartAuditInputs(part, writtenInPart, template, partPlan);
    let report = latestRow ? rowToReportView(latestRow) : null;
    const hashMismatch = latestRow?.source_hash !== inputs.sourceHash;
    if (
      !report ||
      report.status !== "ready" ||
      hashMismatch ||
      (latestChapterUpdatedAt && report.updatedAt < latestChapterUpdatedAt)
    ) {
      report = await auditWrittenPart({ bookId, lineId, framework, template, part, written: writtenInPart, ...inputs });
    }
    partResults.push({ partId: part.id, title: part.title, report });
  }

  if (totalWrittenChapters === 0) {
    return persistReport({
      bookId,
      lineId,
      kind: "book_audit",
      status: "empty",
      summary: "全书还没有已写正文，请先写出章节后再运行全书体检。",
    });
  }

  const fsh = foreshadowingAt(progress);
  const latestConsistency = getLatestReportView(bookId, lineId, "consistency");
  const systemPrompt = [
    `你是长篇主编，请基于各已写${template.partLabel ?? "部"}的最新部体检报告，汇总结论并做出全书级结构与节奏体检。`,
    `核心维度：${template.auditDimensions.join("、")}。`,
    "请只返回 JSON：{\"summary\":\"全书总评\",\"sections\":[{\"title\":\"...\",\"summary\":\"...\"}],\"issues\":[{\"title\":\"...\",\"severity\":\"high|medium|low\",\"dimension\":\"...\",\"partId\":\"part_...\",\"chapterId\":\"ch_...\",\"detail\":\"...\",\"suggestion\":\"...\"}]}。",
  ].join("\n");

  const partDigest = partResults
    .map(
      (entry) =>
        `【${entry.title}（${entry.partId}）报告】\n状态：${entry.report.status}\n总结：${entry.report.summary}\n问题：\n${entry.report.issues.map((i) => `- [${i.severity}] ${i.title}：${i.detail}`).join("\n") || "（无显著问题）"}`,
    )
    .join("\n\n");

  const userPrompt = [
    `【全书信息】题材文体：${template.name}；目标字数/章：${settings.targetWords}；已写章节数：${totalWrittenChapters}`,
    `【全书${template.foreshadowingLabel}概览】\n${fsh.enabled && fsh.items.length ? fsh.items.map((i) => `- ${i.title}（${i.status}${i.overdue ? `，超期 ${i.overdueChapters} 章` : ""}）`).join("\n") : "（无）"}`,
    `【最新一致性参考】\n${latestConsistency?.status === "ready" ? latestConsistency.summary : "（暂无）"}`,
    `【各${template.partLabel ?? "部"}分部体检汇总（共 ${partResults.length} 部）】\n${partDigest}`,
  ].join("\n\n");

  const aiResult = await complete({
    taskType: "review",
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
  });

  const parsed = extractJsonPayload(aiResult.text);
  if (parsed === null) {
    return persistReport({
      bookId,
      lineId,
      kind: "book_audit",
      status: "failed",
      summary: "全书体检返回的内容无法解析，已保留原始输出。",
      rawOutputPreview: rawPreviewOf(aiResult.text),
      errorMessage: "无法从模型输出解析全书体检报告",
    });
  }

  const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
  const issues = rescueIssues(parsed, framework);
  const sections = rescueSections(parsed);
  const summary = cleanString(obj.summary, 1500) || `全书体检完成（已汇总 ${partResults.length} 个分部结论）。`;

  return persistReport({
    bookId,
    lineId,
    kind: "book_audit",
    status: "ready",
    summary,
    sections,
    issues,
  });
}

export interface OriginalityCheckOptions {
  chapterId?: string;
  draftText?: string;
  workIds?: readonly string[];
  minOverlap?: number;
  maxHits?: number;
}

export async function runChapterOriginalityCheck(
  bookId: string,
  chapterId: string,
  lineId = MAIN_LINE,
  options?: Omit<OriginalityCheckOptions, "chapterId">,
): Promise<OriginalityCheckResult> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);

  const framework = await readFramework(bookId, lineId);
  chapterByIdOrThrow(framework, chapterId);
  const text = options?.draftText !== undefined
    ? options.draftText
    : (await readChapterBody(bookId, chapterId, lineId)).text;

  const { result } = await scanDeconstructOverlap(chapterId, text, {
    workIds: options?.workIds,
    minOverlap: options?.minOverlap,
    maxHits: options?.maxHits,
  });
  return result;
}

export async function runOriginalityCheck(
  bookId: string,
  lineId = MAIN_LINE,
  options?: OriginalityCheckOptions,
): Promise<BookOriginalityCheckResult> {
  assertBookId(bookId);
  assertLineId(lineId);
  const startedAt = Date.now();

  const framework = await readFramework(bookId, lineId);

  if (options?.chapterId) {
    assertChapterId(options.chapterId);
    const chapter = chapterByIdOrThrow(framework, options.chapterId);
    const num = chapterNumber(framework, chapter.id) ?? 1;
    const text = options.draftText !== undefined
      ? options.draftText
      : (await readChapterBody(bookId, chapter.id, lineId)).text;
    const { result } = await scanDeconstructOverlap(chapter.id, text, {
      workIds: options.workIds,
      minOverlap: options.minOverlap,
      maxHits: options.maxHits,
    });
    const chaptersWithHits: BookOriginalityCheckChapterResult[] = result.hits.length > 0
      ? [{ chapterId: chapter.id, chapterNumber: num, chapterTitle: chapter.title, hits: result.hits }]
      : [];
    return {
      chaptersWithHits,
      totalHits: result.hits.length,
      checkedWorks: result.checkedWorks,
      durationMs: Date.now() - startedAt,
    };
  }

  const chapters = allChapters(framework);
  const chaptersWithHits: BookOriginalityCheckChapterResult[] = [];
  let totalHits = 0;
  let checkedWorks = 0;
  let scannedAny = false;

  for (let i = 0; i < chapters.length; i += 1) {
    const ch = chapters[i]!;
    const body = (await readChapterBody(bookId, ch.id, lineId)).text;
    if (!body.trim()) continue;
    scannedAny = true;
    const { result } = await scanDeconstructOverlap(ch.id, body, {
      workIds: options?.workIds,
      minOverlap: options?.minOverlap,
      maxHits: options?.maxHits,
    });
    checkedWorks = Math.max(checkedWorks, result.checkedWorks);
    if (result.hits.length > 0) {
      chaptersWithHits.push({
        chapterId: ch.id,
        chapterNumber: i + 1,
        chapterTitle: ch.title,
        hits: result.hits,
      });
      totalHits += result.hits.length;
    }
  }

  if (!scannedAny) {
    const { result } = await scanDeconstructOverlap("", "", { workIds: options?.workIds });
    checkedWorks = result.checkedWorks;
  }

  return {
    chaptersWithHits,
    totalHits,
    checkedWorks,
    durationMs: Date.now() - startedAt,
  };
}
