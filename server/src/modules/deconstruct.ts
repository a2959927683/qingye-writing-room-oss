import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  DECONSTRUCT_CARD_ID_RE,
  DECONSTRUCT_CHAPTER_ID_RE,
  DECONSTRUCT_TECH_ID_RE,
  DECONSTRUCT_WORK_ID_RE,
  type AbstractTechniqueForPrompt,
  type DeconstructAnalysisMode,
  type DeconstructAnonymizedExcerpt,
  type DeconstructBookMap,
  type DeconstructChapter,
  type DeconstructChapterCard,
  type DeconstructCostEstimate,
  type DeconstructJob,
  type DeconstructJobPhase,
  type DeconstructJobStatus,
  type DeconstructQuoteRef,
  type DeconstructSourceFormat,
  type DeconstructStyleProfile,
  type DeconstructStyleStats,
  type DeconstructTechnique,
  type DeconstructTechniqueGroup,
  type DeconstructWorkDetail,
  type DeconstructWorkStatus,
  type DeconstructWorkSummary,
  type OriginalityCheckResult,
} from "../../../shared/deconstruct.js";
import { countWords, textToParagraphs } from "../../../shared/text.js";
import { tenantDeconstructWorksDir, tenantScopeKey } from "../tenant.js";
import {
  deleteDeconstructChapterRow,
  deleteDeconstructTechniquesByWork,
  deleteDeconstructWorkRow,
  getDeconstructBookMapRow,
  getDeconstructChapterCardRow,
  getDeconstructChapterRow,
  getDeconstructJobRow,
  getDeconstructStyleProfileRow,
  getDeconstructWorkRow,
  getLatestDeconstructJobRow,
  insertDeconstructChapterRow,
  insertDeconstructChapterRows,
  insertDeconstructJobRow,
  insertDeconstructTechniqueRows,
  insertDeconstructWorkRow,
  listActiveDeconstructJobRows,
  listActiveDeconstructTechniqueRows,
  listDeconstructChapterCardRows,
  listDeconstructChapterRows,
  listDeconstructTechniqueRows,
  listDeconstructTechniqueRowsByIds,
  listDeconstructWorkRows,
  updateDeconstructChapterRow,
  updateDeconstructJobRow,
  updateDeconstructWorkRow,
  upsertDeconstructBookMapRow,
  upsertDeconstructChapterCardRow,
  upsertDeconstructStyleProfileRow,
  type DeconstructBookMapRow,
  type DeconstructChapterCardRow,
  type DeconstructChapterRow,
  type DeconstructJobRow,
  type DeconstructStyleProfileRow,
  type DeconstructTechniqueRow,
  type DeconstructWorkRow,
} from "../db.js";
import { AppError } from "../errors.js";
import { readFileIfExists, writeFileAtomic } from "../git.js";
import {
  compactWithOffsets,
  scanOverlapAgainstAsyncSources,
  toAbstractTechniqueForPrompt,
  type OriginalityOverlapOptions,
  type OverlapSourceChapter,
} from "./deconstruct-guard.js";
import { safeJsonParse, toChapterCardView } from "./deconstruct-card-view.js";
import { parseDeconstructSource, type ParseDeconstructInput } from "./deconstruct-parser.js";
import {
  computeDeconstructCostEstimate,
  computeTextStyleStats,
} from "./deconstruct-stats.js";
import { DECONSTRUCT_CHANNEL, publish } from "./events.js";
import { getTemplate, NOVEL_TEMPLATE } from "./genres.js";
import { assertDeconstructJobId, newJobId, type DeconstructFinalPhase } from "./deconstruct-job-state.js";
export { assertDeconstructJobId } from "./deconstruct-job-state.js";

export { computeTextStyleStats } from "./deconstruct-stats.js";

const workLocks = new Map<string, Promise<unknown>>();

export async function withDeconstructLock<T>(workId: string, fn: () => Promise<T> | T): Promise<T> {
  const key = tenantScopeKey(assertDeconstructWorkId(workId));
  const previous = workLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  workLocks.set(key, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (workLocks.get(key) === chained) {
      workLocks.delete(key);
    }
  }
}

export function assertDeconstructWorkId(id: string): string {
  if (!DECONSTRUCT_WORK_ID_RE.test(id)) {
    throw new AppError("invalid_deconstruct_work_id", "拆书作品编号格式不对", 400);
  }
  return id;
}

export function assertDeconstructChapterId(id: string): string {
  if (!DECONSTRUCT_CHAPTER_ID_RE.test(id)) {
    throw new AppError("invalid_deconstruct_chapter_id", "拆书章节编号格式不对", 400);
  }
  return id;
}

function newWorkId(): string {
  return `dec_${randomBytes(8).toString("hex")}`;
}

function newChapterId(): string {
  return `dch_${randomBytes(8).toString("hex")}`;
}

function newCardId(): string {
  return `dcc_${randomBytes(8).toString("hex")}`;
}

function newTechId(): string {
  return `dtech_${randomBytes(8).toString("hex")}`;
}

function contentHashOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function deconstructWorkDir(workId: string): string {
  return path.join(tenantDeconstructWorksDir(), assertDeconstructWorkId(workId));
}

function deconstructMetaFile(workId: string): string {
  return path.join(deconstructWorkDir(workId), "meta.json");
}

function deconstructRawFile(workId: string, format: DeconstructSourceFormat): string {
  return path.join(deconstructWorkDir(workId), "raw", `source.${format}`);
}

function deconstructNormalizedFile(workId: string): string {
  return path.join(deconstructWorkDir(workId), "normalized.txt");
}

function deconstructChapterFile(workId: string, dchId: string): string {
  return path.join(deconstructWorkDir(workId), "chapters", `${assertDeconstructChapterId(dchId)}.txt`);
}

async function writeBinaryAtomic(file: string, content: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  await fs.writeFile(tmp, content);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        await fs.rm(tmp, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  await fs.rm(tmp, { force: true });
  throw new AppError("file_write_failed", `写入文件失败：${path.basename(file)} 正被占用，请稍后重试`, 500);
}

function resolveGenreName(genreId: string): string {
  try {
    return getTemplate(genreId).name;
  } catch {
    return genreId === "novel" ? NOVEL_TEMPLATE.name : genreId;
  }
}

function toWorkSummary(row: DeconstructWorkRow, corruptOverride?: string): DeconstructWorkSummary {
  const isCorrupt = Boolean(corruptOverride) || row.status === "corrupt";
  return {
    id: row.id,
    title: row.title,
    author: row.author,
    genreId: row.genre_id,
    genreName: resolveGenreName(row.genre_id),
    sourceFormat: row.source_format,
    totalChars: row.total_chars,
    chapterCount: row.chapter_count,
    analysisMode: row.analysis_mode,
    status: isCorrupt ? "corrupt" : row.status,
    analyzedChapters: row.analyzed_chapters,
    errorMessage: corruptOverride ?? row.error_message,
    ...(isCorrupt ? { corrupt: true as const } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toChapterView(
  row: DeconstructChapterRow,
  cardRow: DeconstructChapterCardRow | undefined,
): DeconstructChapter {
  let cardStatus: DeconstructChapter["cardStatus"] = "none";
  if (cardRow) {
    if (cardRow.status === "corrupt") {
      cardStatus = "corrupt";
    } else if (cardRow.status === "failed") {
      cardStatus = "failed";
    } else if (cardRow.source_content_hash !== row.content_hash) {
      cardStatus = "stale";
    } else {
      cardStatus = "ready";
    }
  }
  return {
    id: row.id,
    workId: row.work_id,
    chapterOrder: row.chapter_order,
    volumeTitle: row.volume_title,
    title: row.title,
    charCount: row.char_count,
    startOffset: row.start_offset,
    endOffset: row.end_offset,
    boundarySource: row.boundary_source,
    contentHash: row.content_hash,
    sampledForFast: row.sampled_for_fast === 1,
    cardStatus,
  };
}

function toBookMapView(row: DeconstructBookMapRow): DeconstructBookMap {
  const emotionCurve = safeJsonParse<DeconstructBookMap["emotionCurve"]>(row.emotion_curve_json, []);
  const payoffDensity = safeJsonParse<DeconstructBookMap["payoffDensity"]>(row.payoff_density_json, []);
  const twists = safeJsonParse<DeconstructBookMap["twists"]>(row.twists_json, []);
  const volumes = safeJsonParse<DeconstructBookMap["volumes"]>(row.volumes_json, []);
  const characters = safeJsonParse<DeconstructBookMap["characters"]>(row.characters_json, {
    nodes: [],
    edges: [],
  });
  const worldbuildingPacing = safeJsonParse<DeconstructBookMap["worldbuildingPacing"]>(
    row.worldbuilding_pacing_json,
    [],
  );
  const anyCorrupt =
    row.status === "corrupt" ||
    emotionCurve.corrupt ||
    payoffDensity.corrupt ||
    twists.corrupt ||
    volumes.corrupt ||
    characters.corrupt ||
    worldbuildingPacing.corrupt;

  return {
    workId: row.work_id,
    genreId: row.genre_id,
    analysisMode: row.analysis_mode,
    summary: row.summary,
    emotionCurve: Array.isArray(emotionCurve.value) ? emotionCurve.value : [],
    payoffDensity: Array.isArray(payoffDensity.value) ? payoffDensity.value : [],
    twists: Array.isArray(twists.value) ? twists.value : [],
    volumes: Array.isArray(volumes.value) ? volumes.value : [],
    characters: {
      nodes: Array.isArray(characters.value?.nodes) ? characters.value.nodes : [],
      edges: Array.isArray(characters.value?.edges) ? characters.value.edges : [],
    },
    worldbuildingPacing: Array.isArray(worldbuildingPacing.value) ? worldbuildingPacing.value : [],
    status: anyCorrupt ? "corrupt" : row.status,
    rawOutputPreview: row.raw_output_preview,
    updatedAt: row.updated_at,
  };
}

const EMPTY_STYLE_STATS: DeconstructStyleStats = {
  totalChars: 0,
  chapterCount: 0,
  avgChapterChars: 0,
  sentenceCount: 0,
  avgSentenceLength: 0,
  medianSentenceLength: 0,
  shortSentenceRatio: 0,
  longSentenceRatio: 0,
  dialogueRatio: 0,
  paragraphCount: 0,
  avgParagraphLength: 0,
  shortParagraphRatio: 0,
  vocabRichness: 0,
  topWords: [],
  topConnectors: [],
  punctuationPer1k: {
    comma: 0,
    period: 0,
    exclamation: 0,
    question: 0,
    ellipsis: 0,
    dash: 0,
  },
};

function toStyleProfileView(row: DeconstructStyleProfileRow): DeconstructStyleProfile {
  const stats = safeJsonParse<DeconstructStyleStats>(row.stats_json, EMPTY_STYLE_STATS);
  const excerpts = safeJsonParse<DeconstructAnonymizedExcerpt[]>(row.anonymized_excerpts_json, []);
  const anyCorrupt = row.status === "corrupt" || stats.corrupt || excerpts.corrupt;
  return {
    workId: row.work_id,
    stats: stats.value,
    aiSummary: row.ai_summary,
    styleNotesDraft: row.style_notes_draft,
    anonymizedExcerpts: Array.isArray(excerpts.value) ? excerpts.value : [],
    status: anyCorrupt ? "corrupt" : row.status,
    rawOutputPreview: row.raw_output_preview,
    updatedAt: row.updated_at,
  };
}

function toTechniqueView(row: DeconstructTechniqueRow): DeconstructTechnique {
  const steps = safeJsonParse<string[]>(row.execution_steps_json, []);
  const sourceIds = safeJsonParse<string[]>(row.source_chapter_ids_json, []);
  return {
    id: row.id,
    workId: row.work_id,
    genreId: row.genre_id,
    category: row.category,
    title: row.title,
    abstractPrinciple: row.abstract_principle,
    executionSteps: Array.isArray(steps.value) ? steps.value : [],
    pitfalls: row.pitfalls,
    applicableScenarios: row.applicable_scenarios,
    sourceChapterIds: Array.isArray(sourceIds.value) ? sourceIds.value : [],
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toJobView(row: DeconstructJobRow): DeconstructJob {
  const targetIds = safeJsonParse<string[]>(row.target_chapter_ids_json, []);
  const completedIds = safeJsonParse<string[]>(row.completed_chapter_ids_json, []);
  const failedIds = safeJsonParse<string[]>(row.failed_chapter_ids_json, []);
  return {
    id: row.id,
    workId: row.work_id,
    mode: row.mode,
    status: row.status,
    currentPhase: row.current_phase,
    totalSteps: row.total_steps,
    completedSteps: row.completed_steps,
    failedChapterIds: Array.isArray(failedIds.value) ? failedIds.value : [],
    targetChapterIds: Array.isArray(targetIds.value) ? targetIds.value : [],
    completedChapterIds: Array.isArray(completedIds.value) ? completedIds.value : [],
    estimatedTotalTokens: row.estimated_total_tokens,
    estimatedCostLabel: row.estimated_cost_label,
    actualInputTokens: row.actual_input_tokens,
    actualOutputTokens: row.actual_output_tokens,
    elapsedMs: row.elapsed_ms,
    etaSeconds: row.eta_seconds,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    pausedAt: row.paused_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
  };
}

function getActiveWorkRowOrThrow(workId: string): DeconstructWorkRow {
  const row = getDeconstructWorkRow(assertDeconstructWorkId(workId));
  if (!row || row.deleted_at !== null) {
    throw new AppError("deconstruct_work_not_found", "找不到这本拆书作品", 404);
  }
  return row;
}

function locateQuoteInChapter(
  chapterId: string,
  chapterText: string,
  quote: string,
): { chapterId: string; quote: string; before: string; after: string } | null {
  const trimmed = quote.trim();
  if (!trimmed) return null;

  const exactIdx = chapterText.indexOf(trimmed);
  if (exactIdx !== -1) {
    const end = exactIdx + trimmed.length;
    return {
      chapterId,
      quote: chapterText.slice(exactIdx, end),
      before: chapterText.slice(Math.max(0, exactIdx - 40), exactIdx),
      after: chapterText.slice(end, end + 40),
    };
  }

  const targetCompact = compactWithOffsets(trimmed).letters;
  if (targetCompact.length < 4) return null;
  const { letters, offsets } = compactWithOffsets(chapterText);
  const compactIdx = letters.indexOf(targetCompact);
  if (compactIdx === -1) return null;
  const startOffset = offsets[compactIdx]!;
  const endOffset = offsets[compactIdx + targetCompact.length - 1]! + 1;
  return {
    chapterId,
    quote: chapterText.slice(startOffset, endOffset),
    before: chapterText.slice(Math.max(0, startOffset - 40), startOffset),
    after: chapterText.slice(endOffset, endOffset + 40),
  };
}

function validateGenreId(genreId?: string): string {
  const candidate = genreId?.trim() || "novel";
  try {
    return getTemplate(candidate).id;
  } catch {
    throw new AppError("unknown_genre_template", "找不到这个文体模板", 400);
  }
}

async function writeWorkMetaFile(row: DeconstructWorkRow): Promise<void> {
  await writeFileAtomic(
    deconstructMetaFile(row.id),
    `${JSON.stringify(
      {
        id: row.id,
        title: row.title,
        author: row.author,
        genreId: row.genre_id,
        sourceFormat: row.source_format,
        sourceFilename: row.source_filename,
        detectedEncoding: row.detected_encoding,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
      null,
      2,
    )}\n`,
  );
}

export interface ImportDeconstructWorkInput extends ParseDeconstructInput {
  genreId?: string;
}

export async function importDeconstructWork(
  input: ImportDeconstructWorkInput,
): Promise<{ work: DeconstructWorkSummary; chapters: DeconstructChapter[] }> {
  const genreId = validateGenreId(input.genreId);
  const parsed = parseDeconstructSource(input);
  const workId = newWorkId();
  const now = new Date().toISOString();

  const chapterRows: DeconstructChapterRow[] = [];
  const chapterPayload: Array<{ id: string; text: string }> = [];

  for (let i = 0; i < parsed.chapters.length; i += 1) {
    const draft = parsed.chapters[i]!;
    const dchId = newChapterId();
    chapterPayload.push({ id: dchId, text: draft.text });
    chapterRows.push({
      id: dchId,
      work_id: workId,
      chapter_order: i + 1,
      volume_title: draft.volumeTitle,
      title: draft.title,
      char_count: draft.charCount,
      start_offset: draft.startOffset,
      end_offset: draft.endOffset,
      boundary_source: draft.boundarySource,
      content_hash: contentHashOf(draft.text),
      sampled_for_fast: 0,
      created_at: now,
      updated_at: now,
    });
  }

  const workRow: DeconstructWorkRow = {
    id: workId,
    title: parsed.title,
    author: parsed.author,
    genre_id: genreId,
    source_format: parsed.sourceFormat,
    source_filename: path.basename(input.filename || `source.${parsed.sourceFormat}`),
    detected_encoding: parsed.detectedEncoding,
    total_chars: parsed.totalChars,
    chapter_count: chapterRows.length,
    analysis_mode: "none",
    status: "imported",
    analyzed_chapters: 0,
    error_message: null,
    deleted_at: null,
    created_at: now,
    updated_at: now,
  };

  const initialStats = computeTextStyleStats(chapterPayload);

  await withDeconstructLock(workId, async () => {
    await fs.mkdir(path.join(deconstructWorkDir(workId), "chapters"), { recursive: true });
    await writeBinaryAtomic(deconstructRawFile(workId, parsed.sourceFormat), input.buffer);
    await writeFileAtomic(deconstructNormalizedFile(workId), parsed.normalizedText);
    for (const item of chapterPayload) {
      await writeFileAtomic(deconstructChapterFile(workId, item.id), item.text);
    }
    await writeWorkMetaFile(workRow);

    insertDeconstructWorkRow(workRow);
    insertDeconstructChapterRows(chapterRows);
    upsertDeconstructStyleProfileRow({
      work_id: workId,
      stats_json: JSON.stringify(initialStats),
      ai_summary: "",
      style_notes_draft: "",
      anonymized_excerpts_json: "[]",
      status: "stats_only",
      raw_output_preview: null,
      updated_at: now,
    });
  });

  publish(
    DECONSTRUCT_CHANNEL,
    "deconstruct",
    { action: "work_imported", workId, title: workRow.title, chapterCount: workRow.chapter_count },
    { type: "global" },
  );

  return {
    work: toWorkSummary(workRow),
    chapters: chapterRows.map((row) => toChapterView(row, undefined)),
  };
}

export async function listDeconstructWorks(): Promise<DeconstructWorkSummary[]> {
  const rows = listDeconstructWorkRows({ includeDeleted: false });
  const summaries: DeconstructWorkSummary[] = [];

  for (const row of rows) {
    let corruptReason: string | undefined;
    try {
      const metaRaw = await readFileIfExists(deconstructMetaFile(row.id));
      if (metaRaw !== null) {
        const parsed = JSON.parse(metaRaw) as unknown;
        if (!parsed || typeof parsed !== "object") {
          corruptReason = "拆书元数据文件格式损坏，已隔离保护，不影响其他作品";
        }
      }
    } catch {
      corruptReason = "拆书元数据文件损坏，已隔离保护，可删除或重新导入";
    }
    summaries.push(toWorkSummary(row, corruptReason));
  }

  return summaries;
}

export function getDeconstructWorkDetail(workId: string): DeconstructWorkDetail {
  const workRow = getActiveWorkRowOrThrow(workId);
  const chapterRows = listDeconstructChapterRows(workRow.id);
  const cardRows = listDeconstructChapterCardRows(workRow.id);
  const cardByChapter = new Map(cardRows.map((card) => [card.chapter_id, card]));
  const latestJobRow = getLatestDeconstructJobRow(workRow.id);
  const styleRow = getDeconstructStyleProfileRow(workRow.id);
  const mapRow = getDeconstructBookMapRow(workRow.id);
  const techniques = listDeconstructTechniqueRows(workRow.id);

  return {
    work: toWorkSummary(workRow),
    chapters: chapterRows.map((row) => toChapterView(row, cardByChapter.get(row.id))),
    latestJob: latestJobRow ? toJobView(latestJobRow) : null,
    hasStyle: Boolean(styleRow && (styleRow.status === "ready" || styleRow.status === "stats_only")),
    hasMap: Boolean(mapRow && mapRow.status === "ready"),
    techniqueCount: techniques.length,
  };
}

export async function updateDeconstructWorkMeta(
  workId: string,
  patch: { title?: string; author?: string; genreId?: string },
): Promise<DeconstructWorkSummary> {
  const id = assertDeconstructWorkId(workId);
  return withDeconstructLock(id, async () => {
    const existing = getActiveWorkRowOrThrow(id);
    const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 120) : existing.title;
    if (!nextTitle) {
      throw new AppError("invalid_title", "作品标题不能为空", 400);
    }
    const nextAuthor = patch.author !== undefined ? patch.author.trim().slice(0, 80) : existing.author;
    const nextGenreId = patch.genreId !== undefined ? validateGenreId(patch.genreId) : existing.genre_id;
    const now = new Date().toISOString();

    updateDeconstructWorkRow(id, {
      title: nextTitle,
      author: nextAuthor,
      genre_id: nextGenreId,
      updated_at: now,
    });
    const updated: DeconstructWorkRow = {
      ...existing,
      title: nextTitle,
      author: nextAuthor,
      genre_id: nextGenreId,
      updated_at: now,
    };
    await writeWorkMetaFile(updated);
    publish(
      DECONSTRUCT_CHANNEL,
      "deconstruct",
      { action: "work_updated", workId: id },
      { type: "global" },
    );
    return toWorkSummary(updated);
  });
}

async function readChapterInput(workId: string, dchId: string) {
  const workRow = getActiveWorkRowOrThrow(workId);
  const chapterId = assertDeconstructChapterId(dchId);
  const chapterRow = getDeconstructChapterRow(chapterId);
  if (!chapterRow || chapterRow.work_id !== workRow.id) {
    throw new AppError("deconstruct_chapter_not_found", "找不到这个拆书章节", 404);
  }
  const text = await readFileIfExists(deconstructChapterFile(workRow.id, chapterId));
  if (text === null) {
    throw new AppError("content_missing", "拆书章节正文文件缺失，可能已损坏或被移动", 404);
  }
  const cardRow = getDeconstructChapterCardRow(workRow.id, chapterId) ?? undefined;
  return { workTitle: workRow.title, genreId: workRow.genre_id, chapter: toChapterView(chapterRow, cardRow), cardRow, text };
}

export async function getDeconstructChapterText(workId: string, dchId: string):
  Promise<{ chapter: DeconstructChapter; text: string; paragraphs: string[] }> {
  const { chapter, text } = await readChapterInput(workId, dchId);
  return { chapter, text, paragraphs: textToParagraphs(text) };
}

export async function getDeconstructChapterAnalysisInput(workId: string, dchId: string) {
  const { cardRow, chapter, ...input } = await readChapterInput(workId, dchId);
  return { ...input, chapter, existingCard: cardRow ? toChapterCardView(cardRow, chapter.contentHash) : null };
}

function recheckCardQuotesAgainstText(workId: string, chapterId: string, chapterText: string): void {
  const cardRow = getDeconstructChapterCardRow(workId, chapterId);
  if (!cardRow) return;
  const parsed = safeJsonParse<DeconstructQuoteRef[]>(cardRow.quotes_json, []);
  if (parsed.corrupt || !Array.isArray(parsed.value) || parsed.value.length === 0) return;

  let changed = false;
  const nextQuotes = parsed.value.map((ref) => {
    const located = locateQuoteInChapter(chapterId, chapterText, ref.anchor?.quote ?? "");
    if (located) {
      if (ref.anchorMissing) changed = true;
      return { claim: ref.claim, anchor: located };
    }
    if (!ref.anchorMissing) changed = true;
    return { ...ref, anchorMissing: true };
  });

  if (changed) {
    upsertDeconstructChapterCardRow({
      ...cardRow,
      quotes_json: JSON.stringify(nextQuotes),
      updated_at: new Date().toISOString(),
    });
  }
}

export async function splitDeconstructChapter(
  workId: string,
  dchId: string,
  input: { splitAtCharOffset?: number; afterParagraphIndex?: number; newTitle?: string },
): Promise<{
  leftChapter: DeconstructChapter;
  rightChapter: DeconstructChapter;
  chapters: DeconstructChapter[];
}> {
  const id = assertDeconstructWorkId(workId);
  const chapterId = assertDeconstructChapterId(dchId);

  return withDeconstructLock(id, async () => {
    getActiveWorkRowOrThrow(id);
    const allRows = listDeconstructChapterRows(id);
    const targetIdx = allRows.findIndex((row) => row.id === chapterId);
    if (targetIdx === -1) {
      throw new AppError("deconstruct_chapter_not_found", "找不到要拆分的拆书章节", 404);
    }
    const targetRow = allRows[targetIdx]!;
    const currentText = await readFileIfExists(deconstructChapterFile(id, chapterId));
    if (currentText === null) {
      throw new AppError("content_missing", "拆书章节正文文件缺失，无法拆分", 404);
    }

    let leftText = "";
    let rightText = "";
    let splitDelta = 0;

    if (typeof input.afterParagraphIndex === "number") {
      const paragraphs = textToParagraphs(currentText);
      const pIdx = input.afterParagraphIndex;
      if (!Number.isInteger(pIdx) || pIdx < 0 || pIdx >= paragraphs.length - 1) {
        throw new AppError("invalid_split", "段落拆分位置超出范围", 400);
      }
      leftText = paragraphs.slice(0, pIdx + 1).join("\n\n");
      rightText = paragraphs.slice(pIdx + 1).join("\n\n");
      splitDelta = leftText.length;
    } else if (typeof input.splitAtCharOffset === "number") {
      const offset = input.splitAtCharOffset;
      if (!Number.isInteger(offset) || offset <= 0 || offset >= currentText.length) {
        throw new AppError("invalid_split", "字符拆分偏移超出范围", 400);
      }
      leftText = currentText.slice(0, offset).trim();
      rightText = currentText.slice(offset).trim();
      splitDelta = offset;
    } else {
      throw new AppError("invalid_split", "请指定拆分位置（splitAtCharOffset 或 afterParagraphIndex）", 400);
    }

    const leftChars = countWords(leftText);
    const rightChars = countWords(rightText);
    if (leftChars === 0 || rightChars === 0) {
      throw new AppError("invalid_split", "拆分后的前后两部分正文都不能为空", 400);
    }

    const now = new Date().toISOString();
    const rightId = newChapterId();
    const rightTitle = input.newTitle?.trim().slice(0, 120) || `${targetRow.title}（续）`;
    const leftHash = contentHashOf(leftText);
    const rightHash = contentHashOf(rightText);
    const splitOffsetAbs = Math.min(targetRow.end_offset, targetRow.start_offset + splitDelta);

    await writeFileAtomic(deconstructChapterFile(id, chapterId), leftText);
    await writeFileAtomic(deconstructChapterFile(id, rightId), rightText);

    updateDeconstructChapterRow(chapterId, {
      char_count: leftChars,
      end_offset: splitOffsetAbs,
      boundary_source: "manual",
      content_hash: leftHash,
      updated_at: now,
    });

    const rightRow: DeconstructChapterRow = {
      id: rightId,
      work_id: id,
      chapter_order: targetRow.chapter_order + 1,
      volume_title: targetRow.volume_title,
      title: rightTitle,
      char_count: rightChars,
      start_offset: splitOffsetAbs,
      end_offset: targetRow.end_offset,
      boundary_source: "manual",
      content_hash: rightHash,
      sampled_for_fast: 0,
      created_at: now,
      updated_at: now,
    };

    for (let i = allRows.length - 1; i > targetIdx; i -= 1) {
      const row = allRows[i]!;
      updateDeconstructChapterRow(row.id, { chapter_order: i + 2, updated_at: now });
    }
    insertDeconstructChapterRow(rightRow);
    updateDeconstructWorkRow(id, { chapter_count: allRows.length + 1, updated_at: now });

    recheckCardQuotesAgainstText(id, chapterId, leftText);

    const updatedRows = listDeconstructChapterRows(id);
    const cardMap = new Map(listDeconstructChapterCardRows(id).map((c) => [c.chapter_id, c]));
    const chapters = updatedRows.map((row) => toChapterView(row, cardMap.get(row.id)));
    const leftChapter = chapters.find((ch) => ch.id === chapterId)!;
    const rightChapter = chapters.find((ch) => ch.id === rightId)!;

    publish(
      DECONSTRUCT_CHANNEL,
      "deconstruct",
      { action: "chapters_updated", workId: id, chapterCount: chapters.length },
      { type: "global" },
    );

    return { leftChapter, rightChapter, chapters };
  });
}

export async function mergeDeconstructChapters(
  workId: string,
  dchId: string,
): Promise<{ mergedChapter: DeconstructChapter; chapters: DeconstructChapter[] }> {
  const id = assertDeconstructWorkId(workId);
  const chapterId = assertDeconstructChapterId(dchId);

  return withDeconstructLock(id, async () => {
    getActiveWorkRowOrThrow(id);
    const allRows = listDeconstructChapterRows(id);
    const targetIdx = allRows.findIndex((row) => row.id === chapterId);
    if (targetIdx === -1) {
      throw new AppError("deconstruct_chapter_not_found", "找不到要合并的拆书章节", 404);
    }
    if (targetIdx >= allRows.length - 1) {
      throw new AppError("no_next_chapter", "当前已是最后一章，无法与下一章合并", 400);
    }

    const leftRow = allRows[targetIdx]!;
    const nextRow = allRows[targetIdx + 1]!;
    const leftText = await readFileIfExists(deconstructChapterFile(id, leftRow.id));
    const nextText = await readFileIfExists(deconstructChapterFile(id, nextRow.id));
    if (leftText === null || nextText === null) {
      throw new AppError("content_missing", "章节正文文件缺失，无法合并", 404);
    }

    const mergedText = [leftText.trim(), nextText.trim()].filter(Boolean).join("\n\n");
    const mergedChars = countWords(mergedText);
    const mergedHash = contentHashOf(mergedText);
    const now = new Date().toISOString();

    await writeFileAtomic(deconstructChapterFile(id, leftRow.id), mergedText);
    updateDeconstructChapterRow(leftRow.id, {
      char_count: mergedChars,
      end_offset: Math.max(leftRow.end_offset, nextRow.end_offset),
      boundary_source: "manual",
      content_hash: mergedHash,
      updated_at: now,
    });

    deleteDeconstructChapterRow(nextRow.id);
    await fs.rm(deconstructChapterFile(id, nextRow.id), { force: true });

    const remaining = allRows.filter((row) => row.id !== nextRow.id);
    for (let i = 0; i < remaining.length; i += 1) {
      const row = remaining[i]!;
      if (row.chapter_order !== i + 1) {
        updateDeconstructChapterRow(row.id, { chapter_order: i + 1, updated_at: now });
      }
    }
    updateDeconstructWorkRow(id, { chapter_count: remaining.length, updated_at: now });

    recheckCardQuotesAgainstText(id, leftRow.id, mergedText);

    const updatedRows = listDeconstructChapterRows(id);
    const cardMap = new Map(listDeconstructChapterCardRows(id).map((c) => [c.chapter_id, c]));
    const chapters = updatedRows.map((row) => toChapterView(row, cardMap.get(row.id)));
    const mergedChapter = chapters.find((ch) => ch.id === leftRow.id)!;

    publish(
      DECONSTRUCT_CHANNEL,
      "deconstruct",
      { action: "chapters_updated", workId: id, chapterCount: chapters.length },
      { type: "global" },
    );

    return { mergedChapter, chapters };
  });
}

export async function updateDeconstructChapterMeta(
  workId: string,
  dchId: string,
  patch: { title?: string; volumeTitle?: string },
): Promise<DeconstructChapter> {
  const id = assertDeconstructWorkId(workId);
  const chapterId = assertDeconstructChapterId(dchId);

  return withDeconstructLock(id, async () => {
    getActiveWorkRowOrThrow(id);
    const existing = getDeconstructChapterRow(chapterId);
    if (!existing || existing.work_id !== id) {
      throw new AppError("deconstruct_chapter_not_found", "找不到这个拆书章节", 404);
    }
    const nextTitle = patch.title !== undefined ? patch.title.trim().slice(0, 120) : existing.title;
    if (!nextTitle) {
      throw new AppError("invalid_title", "章节标题不能为空", 400);
    }
    const nextVolume = patch.volumeTitle !== undefined ? patch.volumeTitle.trim().slice(0, 80) : existing.volume_title;
    const now = new Date().toISOString();

    updateDeconstructChapterRow(chapterId, {
      title: nextTitle,
      volume_title: nextVolume,
      updated_at: now,
    });
    updateDeconstructWorkRow(id, { updated_at: now });

    const updated = getDeconstructChapterRow(chapterId)!;
    const cardRow = getDeconstructChapterCardRow(id, chapterId) ?? undefined;
    publish(
      DECONSTRUCT_CHANNEL,
      "deconstruct",
      { action: "chapter_updated", workId: id, chapterId },
      { type: "global" },
    );
    return toChapterView(updated, cardRow);
  });
}

export interface UserChapterCardPatch {
  summary?: string;
  narrativeFunction?: string;
  dominantMood?: string;
  moodIntensity?: number;
  payoffType?: string;
  payoffScore?: number;
  cliffhangerHook?: string;
  foreshadowing?: { planted: string[]; paidOff: string[] };
  cast?: string[];
  genreFields?: Record<string, string>;
  quotes?: DeconstructQuoteRef[];
}

export async function updateChapterCardByUser(
  workId: string,
  dchId: string,
  patch: UserChapterCardPatch,
): Promise<DeconstructChapterCard> {
  const id = assertDeconstructWorkId(workId);
  const chapterId = assertDeconstructChapterId(dchId);

  return withDeconstructLock(id, async () => {
    const workRow = getActiveWorkRowOrThrow(id);
    const chapterRow = getDeconstructChapterRow(chapterId);
    if (!chapterRow || chapterRow.work_id !== id) {
      throw new AppError("deconstruct_chapter_not_found", "找不到这个拆书章节", 404);
    }

    const existingRow = getDeconstructChapterCardRow(id, chapterId);
    const existingView = existingRow ? toChapterCardView(existingRow, chapterRow.content_hash) : null;
    const chapterText = (await readFileIfExists(deconstructChapterFile(id, chapterId))) ?? "";
    const now = new Date().toISOString();

    const clampInt = (val: unknown, min: number, max: number, fallback: number): number => {
      if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
      return Math.max(min, Math.min(max, Math.round(val)));
    };

    const nextQuotes: DeconstructQuoteRef[] = patch.quotes !== undefined
      ? patch.quotes.slice(0, 12).map((item) => {
          const quoteText = String(item.anchor?.quote ?? "").trim().slice(0, 500);
          const located = quoteText ? locateQuoteInChapter(chapterId, chapterText, quoteText) : null;
          if (located) {
            return { claim: String(item.claim ?? "").trim().slice(0, 300), anchor: located };
          }
          return {
            claim: String(item.claim ?? "").trim().slice(0, 300),
            anchor: {
              chapterId,
              quote: quoteText,
              before: String(item.anchor?.before ?? "").slice(0, 80),
              after: String(item.anchor?.after ?? "").slice(0, 80),
            },
            anchorMissing: true,
          };
        })
      : (existingView?.quotes ?? []);

    const row: DeconstructChapterCardRow = {
      id: existingRow?.id ?? newCardId(),
      work_id: id,
      chapter_id: chapterId,
      genre_id: workRow.genre_id,
      source_content_hash: chapterRow.content_hash,
      summary: (patch.summary !== undefined ? patch.summary : existingView?.summary ?? "").trim().slice(0, 4000),
      narrative_function: (patch.narrativeFunction !== undefined ? patch.narrativeFunction : existingView?.narrativeFunction ?? "").trim().slice(0, 1000),
      dominant_mood: (patch.dominantMood !== undefined ? patch.dominantMood : existingView?.dominantMood ?? "").trim().slice(0, 100),
      mood_intensity: clampInt(patch.moodIntensity, 1, 10, existingView?.moodIntensity ?? 5),
      payoff_type: (patch.payoffType !== undefined ? patch.payoffType : existingView?.payoffType ?? "").trim().slice(0, 100),
      payoff_score: clampInt(patch.payoffScore, 0, 10, existingView?.payoffScore ?? 0),
      cliffhanger_hook: (patch.cliffhangerHook !== undefined ? patch.cliffhangerHook : existingView?.cliffhangerHook ?? "").trim().slice(0, 1000),
      foreshadowing_json: JSON.stringify(
        patch.foreshadowing ?? existingView?.foreshadowing ?? { planted: [], paidOff: [] },
      ),
      cast_json: JSON.stringify(
        (patch.cast ?? existingView?.cast ?? []).map((s) => String(s).trim()).filter(Boolean).slice(0, 50),
      ),
      genre_fields_json: JSON.stringify(patch.genreFields ?? existingView?.genreFields ?? {}),
      quotes_json: JSON.stringify(nextQuotes),
      user_edited: 1,
      status: "ready",
      raw_output_preview: existingRow?.raw_output_preview ?? null,
      error_message: null,
      created_at: existingRow?.created_at ?? now,
      updated_at: now,
    };

    upsertDeconstructChapterCardRow(row);
    updateDeconstructWorkRow(id, { updated_at: now });
    publish(
      DECONSTRUCT_CHANNEL,
      "deconstruct",
      { action: "card_updated", workId: id, chapterId },
      { type: "global" },
    );

    return toChapterCardView(row, chapterRow.content_hash);
  });
}

export function estimateDeconstructCost(
  workId: string,
  mode: "fast" | "full",
): DeconstructCostEstimate {
  const workRow = getActiveWorkRowOrThrow(workId);
  const chapters = listDeconstructChapterRows(workRow.id).map((ch) => ({
    id: ch.id,
    charCount: ch.char_count,
  }));
  return computeDeconstructCostEstimate(workRow.id, mode, chapters);
}

export function hasActiveDeconstructJob(workId: string): boolean {
  return listActiveDeconstructJobRows(assertDeconstructWorkId(workId)).length > 0;
}

export function markDeconstructWorkDeleted(workId: string, deletedAt: string): void {
  const id = assertDeconstructWorkId(workId);
  updateDeconstructWorkRow(id, { deleted_at: deletedAt, updated_at: deletedAt });
}

export function clearDeconstructWorkDeleted(workId: string): void {
  const id = assertDeconstructWorkId(workId);
  updateDeconstructWorkRow(id, { deleted_at: null, updated_at: new Date().toISOString() });
}

export function purgeDeconstructWorkRow(workId: string): void {
  deleteDeconstructWorkRow(assertDeconstructWorkId(workId));
}

export function getDeconstructChapterCards(workId: string): DeconstructChapterCard[] {
  const workRow = getActiveWorkRowOrThrow(workId);
  const chapterHashMap = new Map(
    listDeconstructChapterRows(workRow.id).map((ch) => [ch.id, ch.content_hash]),
  );
  return listDeconstructChapterCardRows(workRow.id).map((row) =>
    toChapterCardView(row, chapterHashMap.get(row.chapter_id)),
  );
}

export function getDeconstructBookMap(workId: string): DeconstructBookMap | null {
  const workRow = getActiveWorkRowOrThrow(workId);
  const row = getDeconstructBookMapRow(workRow.id);
  return row ? toBookMapView(row) : null;
}

export function getDeconstructStyleProfile(workId: string): DeconstructStyleProfile | null {
  const workRow = getActiveWorkRowOrThrow(workId);
  const row = getDeconstructStyleProfileRow(workRow.id);
  return row ? toStyleProfileView(row) : null;
}

export function getDeconstructTechniques(workId: string): DeconstructTechnique[] {
  const workRow = getActiveWorkRowOrThrow(workId);
  return listDeconstructTechniqueRows(workRow.id).map(toTechniqueView);
}

export function listAllActiveTechniques(genreId?: string): DeconstructTechniqueGroup[] {
  const workRows = listDeconstructWorkRows({ includeDeleted: false });
  const workMap = new Map(workRows.map((w) => [w.id, w]));
  const techRows = listActiveDeconstructTechniqueRows(genreId?.trim() || undefined);

  const grouped = new Map<string, DeconstructTechniqueGroup>();
  for (const row of techRows) {
    const work = workMap.get(row.work_id);
    if (!work) continue;
    let group = grouped.get(work.id);
    if (!group) {
      group = {
        workId: work.id,
        workTitle: work.title,
        genreId: work.genre_id,
        techniques: [],
      };
      grouped.set(work.id, group);
    }
    group.techniques.push(toTechniqueView(row));
  }

  return [...grouped.values()];
}

export function getAbstractTechniquesByIds(ids: readonly string[]): AbstractTechniqueForPrompt[] {
  const uniqueIds = [...new Set(ids.filter((id) => DECONSTRUCT_TECH_ID_RE.test(id)))].slice(0, 12);
  if (uniqueIds.length === 0) return [];
  const rows = listDeconstructTechniqueRowsByIds(uniqueIds);
  return rows.map((row) => toAbstractTechniqueForPrompt(toTechniqueView(row)));
}

export async function checkOriginalityOverlap(
  text: string,
  options?: OriginalityOverlapOptions,
): Promise<OriginalityCheckResult> {
  const activeWorks = listDeconstructWorkRows({ includeDeleted: false });
  const filterSet = options?.workIds && options.workIds.length > 0 ? new Set(options.workIds) : null;
  const targetWorks = filterSet ? activeWorks.filter((w) => filterSet.has(w.id)) : activeWorks;

  async function* streamChapters(): AsyncGenerator<OverlapSourceChapter> {
    for (const work of targetWorks) {
      const chapters = listDeconstructChapterRows(work.id);
      for (const ch of chapters) {
        const chapterText = await readFileIfExists(deconstructChapterFile(work.id, ch.id));
        if (!chapterText) continue;
        yield {
          workId: work.id,
          workTitle: work.title,
          chapterId: ch.id,
          chapterNumber: ch.chapter_order,
          chapterTitle: ch.title,
          text: chapterText,
        };
      }
    }
  }

  return scanOverlapAgainstAsyncSources(text, streamChapters(), options);
}

export type SaveChapterCardInput = Omit<
  DeconstructChapterCard,
  "id" | "workId" | "chapterId" | "createdAt" | "updatedAt" | "stale"
> & { stale?: boolean };

export function saveDeconstructChapterCard(
  workId: string,
  dchId: string,
  card: SaveChapterCardInput,
  options?: { overwriteUserEdited?: boolean },
): DeconstructChapterCard {
  const id = assertDeconstructWorkId(workId);
  const chapterId = assertDeconstructChapterId(dchId);
  const chapterRow = getDeconstructChapterRow(chapterId);
  if (!chapterRow || chapterRow.work_id !== id) {
    throw new AppError("deconstruct_chapter_not_found", "找不到这个拆书章节", 404);
  }

  const existing = getDeconstructChapterCardRow(id, chapterId);
  if (existing && existing.user_edited === 1 && !options?.overwriteUserEdited) {
    return toChapterCardView(existing, chapterRow.content_hash);
  }

  const now = new Date().toISOString();
  const row: DeconstructChapterCardRow = {
    id: existing?.id ?? newCardId(),
    work_id: id,
    chapter_id: chapterId,
    genre_id: card.genreId,
    source_content_hash: card.sourceContentHash || chapterRow.content_hash,
    summary: card.summary ?? "",
    narrative_function: card.narrativeFunction ?? "",
    dominant_mood: card.dominantMood ?? "",
    mood_intensity: Number.isFinite(card.moodIntensity) ? Math.max(1, Math.min(10, Math.round(card.moodIntensity))) : 5,
    payoff_type: card.payoffType ?? "",
    payoff_score: Number.isFinite(card.payoffScore) ? Math.max(0, Math.min(10, Math.round(card.payoffScore))) : 0,
    cliffhanger_hook: card.cliffhangerHook ?? "",
    foreshadowing_json: JSON.stringify(card.foreshadowing ?? { planted: [], paidOff: [] }),
    cast_json: JSON.stringify(card.cast ?? []),
    genre_fields_json: JSON.stringify(card.genreFields ?? {}),
    quotes_json: JSON.stringify(card.quotes ?? []),
    user_edited: card.userEdited ? 1 : 0,
    status: card.status ?? "ready",
    raw_output_preview: card.rawOutputPreview ?? null,
    error_message: card.errorMessage ?? null,
    created_at: existing?.created_at ?? now,
    updated_at: now,
  };

  if (!DECONSTRUCT_CARD_ID_RE.test(row.id)) {
    row.id = newCardId();
  }
  upsertDeconstructChapterCardRow(row);
  return toChapterCardView(row, chapterRow.content_hash);
}

export function saveDeconstructBookMap(
  workId: string,
  map: Omit<DeconstructBookMap, "workId" | "updatedAt">,
): DeconstructBookMap {
  const id = assertDeconstructWorkId(workId);
  const now = new Date().toISOString();
  const row: DeconstructBookMapRow = {
    work_id: id,
    genre_id: map.genreId,
    analysis_mode: map.analysisMode,
    emotion_curve_json: JSON.stringify(map.emotionCurve ?? []),
    payoff_density_json: JSON.stringify(map.payoffDensity ?? []),
    twists_json: JSON.stringify(map.twists ?? []),
    volumes_json: JSON.stringify(map.volumes ?? []),
    characters_json: JSON.stringify(map.characters ?? { nodes: [], edges: [] }),
    worldbuilding_pacing_json: JSON.stringify(map.worldbuildingPacing ?? []),
    summary: map.summary ?? "",
    raw_output_preview: map.rawOutputPreview ?? null,
    status: map.status ?? "ready",
    updated_at: now,
  };
  upsertDeconstructBookMapRow(row);
  return toBookMapView(row);
}

export function saveDeconstructStyleProfile(
  workId: string,
  profile: Omit<DeconstructStyleProfile, "workId" | "updatedAt">,
): DeconstructStyleProfile {
  const id = assertDeconstructWorkId(workId);
  const now = new Date().toISOString();
  const row: DeconstructStyleProfileRow = {
    work_id: id,
    stats_json: JSON.stringify(profile.stats),
    ai_summary: profile.aiSummary ?? "",
    style_notes_draft: profile.styleNotesDraft ?? "",
    anonymized_excerpts_json: JSON.stringify(profile.anonymizedExcerpts ?? []),
    status: profile.status ?? "ready",
    raw_output_preview: profile.rawOutputPreview ?? null,
    updated_at: now,
  };
  upsertDeconstructStyleProfileRow(row);
  return toStyleProfileView(row);
}

export function replaceDeconstructTechniques(
  workId: string,
  techniques: Array<Omit<DeconstructTechnique, "id" | "workId" | "createdAt" | "updatedAt">>,
): DeconstructTechnique[] {
  const id = assertDeconstructWorkId(workId);
  const now = new Date().toISOString();
  const rows: DeconstructTechniqueRow[] = techniques.map((item, idx) => ({
    id: newTechId(),
    work_id: id,
    genre_id: item.genreId,
    category: item.category,
    title: item.title,
    abstract_principle: item.abstractPrinciple,
    execution_steps_json: JSON.stringify(item.executionSteps ?? []),
    pitfalls: item.pitfalls ?? "",
    applicable_scenarios: item.applicableScenarios ?? "",
    source_chapter_ids_json: JSON.stringify(item.sourceChapterIds ?? []),
    sort_order: typeof item.sortOrder === "number" ? item.sortOrder : idx,
    created_at: now,
    updated_at: now,
  }));

  deleteDeconstructTechniquesByWork(id);
  if (rows.length > 0) {
    insertDeconstructTechniqueRows(rows);
  }
  return rows.map(toTechniqueView);
}

export interface CreateDeconstructJobInput {
  workId: string;
  mode: "fast" | "full";
  targetChapterIds: string[];
  estimateJson?: string;
  totalSteps?: number;
  estimatedTotalTokens?: number;
  estimatedCostLabel?: string;
}

export function createDeconstructJob(input: CreateDeconstructJobInput): DeconstructJob {
  const workId = assertDeconstructWorkId(input.workId);
  getActiveWorkRowOrThrow(workId);

  let estimatedTotalTokens = input.estimatedTotalTokens ?? 0;
  let estimatedCostLabel = input.estimatedCostLabel ?? "";
  if (input.estimateJson && (!estimatedTotalTokens || !estimatedCostLabel)) {
    try {
      const parsed = JSON.parse(input.estimateJson) as Partial<DeconstructCostEstimate>;
      if (!estimatedTotalTokens && typeof parsed.estimatedInputTokens === "number") {
        estimatedTotalTokens = parsed.estimatedInputTokens + (parsed.estimatedOutputTokens ?? 0);
      }
      if (!estimatedCostLabel && typeof parsed.costNote === "string") {
        estimatedCostLabel = parsed.costNote;
      }
    } catch {

    }
  }

  const now = new Date().toISOString();
  const row: DeconstructJobRow = {
    id: newJobId(),
    work_id: workId,
    mode: input.mode,
    status: "queued",
    target_chapter_ids_json: JSON.stringify(input.targetChapterIds),
    completed_chapter_ids_json: "[]",
    failed_chapter_ids_json: "[]",
    current_phase: "chapters",
    total_steps: input.totalSteps ?? input.targetChapterIds.length + 3,
    completed_steps: 0,
    estimated_total_tokens: estimatedTotalTokens,
    estimated_cost_label: estimatedCostLabel,
    actual_input_tokens: 0,
    actual_output_tokens: 0,
    elapsed_ms: 0,
    eta_seconds: null,
    error_code: null,
    error_message: null,
    created_at: now,
    started_at: null,
    paused_at: null,
    finished_at: null,
    updated_at: now,
  };

  insertDeconstructJobRow(row);
  return toJobView(row);
}

export interface UpdateDeconstructJobPatch {
  pendingFinalPhases?: DeconstructFinalPhase[];
  status?: DeconstructJobStatus;
  currentPhase?: DeconstructJobPhase;
  totalSteps?: number;
  completedSteps?: number;
  completedCount?: number;
  targetChapterIds?: string[];
  completedChapterIds?: string[];
  failedChapterIds?: string[];
  actualInputTokens?: number;
  actualOutputTokens?: number;
  elapsedMs?: number;
  etaSeconds?: number | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  lastError?: string | null;
  startedAt?: string | null;
  pausedAt?: string | null;
  finishedAt?: string | null;
}

export function updateDeconstructJob(
  jobId: string,
  patch: UpdateDeconstructJobPatch,
): DeconstructJob {
  const id = assertDeconstructJobId(jobId);
  const existing = getDeconstructJobRow(id);
  if (!existing) {
    throw new AppError("deconstruct_job_not_found", "找不到这个拆书任务", 404);
  }

  const now = new Date().toISOString();
  const dbPatch: Partial<Omit<DeconstructJobRow, "id">> = { updated_at: now };

  if (patch.status !== undefined) dbPatch.status = patch.status;
  if (patch.currentPhase !== undefined) dbPatch.current_phase = patch.currentPhase;
  if (patch.pendingFinalPhases !== undefined) {
    dbPatch.pending_final_phases_json = JSON.stringify(patch.pendingFinalPhases);
  }
  if (patch.totalSteps !== undefined) dbPatch.total_steps = patch.totalSteps;
  if (patch.completedSteps !== undefined) {
    dbPatch.completed_steps = patch.completedSteps;
  } else if (patch.completedCount !== undefined) {
    dbPatch.completed_steps = patch.completedCount;
  }
  if (patch.targetChapterIds !== undefined) {
    dbPatch.target_chapter_ids_json = JSON.stringify(patch.targetChapterIds);
  }
  if (patch.completedChapterIds !== undefined) {
    dbPatch.completed_chapter_ids_json = JSON.stringify(patch.completedChapterIds);
  }
  if (patch.failedChapterIds !== undefined) {
    dbPatch.failed_chapter_ids_json = JSON.stringify(patch.failedChapterIds);
  }
  if (patch.actualInputTokens !== undefined) dbPatch.actual_input_tokens = patch.actualInputTokens;
  if (patch.actualOutputTokens !== undefined) dbPatch.actual_output_tokens = patch.actualOutputTokens;
  if (patch.elapsedMs !== undefined) dbPatch.elapsed_ms = patch.elapsedMs;
  if (patch.etaSeconds !== undefined) dbPatch.eta_seconds = patch.etaSeconds;
  if (patch.errorCode !== undefined) dbPatch.error_code = patch.errorCode;
  if (patch.errorMessage !== undefined) {
    dbPatch.error_message = patch.errorMessage;
  } else if (patch.lastError !== undefined) {
    dbPatch.error_message = patch.lastError;
  }
  if (patch.startedAt !== undefined) dbPatch.started_at = patch.startedAt;
  if (patch.pausedAt !== undefined) dbPatch.paused_at = patch.pausedAt;
  if (patch.finishedAt !== undefined) dbPatch.finished_at = patch.finishedAt;

  updateDeconstructJobRow(id, dbPatch);
  return toJobView(getDeconstructJobRow(id)!);
}

export function getLatestDeconstructJob(workId: string): DeconstructJob | null {
  const row = getLatestDeconstructJobRow(assertDeconstructWorkId(workId));
  return row ? toJobView(row) : null;
}

export function interruptDeconstructJobs(
  reason = "服务器重启，拆书任务已暂停在断点，点击“继续拆书”即可接着跑",
): number {
  const activeJobs = listActiveDeconstructJobRows();
  if (activeJobs.length === 0) return 0;

  const now = new Date().toISOString();
  const touchedWorks = new Set<string>();
  for (const job of activeJobs) {
    updateDeconstructJobRow(job.id, {
      status: "interrupted",
      paused_at: now,
      error_message: reason,
      updated_at: now,
    });
    if (!touchedWorks.has(job.work_id)) {
      touchedWorks.add(job.work_id);
      updateDeconstructWorkRow(job.work_id, {
        status: "paused",
        updated_at: now,
      });
    }
  }
  return activeJobs.length;
}

export function updateDeconstructWorkStatus(
  workId: string,
  patch: {
    status?: DeconstructWorkStatus;
    analysisMode?: DeconstructAnalysisMode;
    analyzedChapters?: number;
    errorMessage?: string | null;
  },
): DeconstructWorkSummary {
  const id = assertDeconstructWorkId(workId);
  const existing = getDeconstructWorkRow(id);
  if (!existing) {
    throw new AppError("deconstruct_work_not_found", "找不到这本拆书作品", 404);
  }
  const now = new Date().toISOString();
  const dbPatch: Partial<Omit<DeconstructWorkRow, "id">> = { updated_at: now };
  if (patch.status !== undefined) dbPatch.status = patch.status;
  if (patch.analysisMode !== undefined) dbPatch.analysis_mode = patch.analysisMode;
  if (patch.analyzedChapters !== undefined) dbPatch.analyzed_chapters = patch.analyzedChapters;
  if (patch.errorMessage !== undefined) dbPatch.error_message = patch.errorMessage;

  updateDeconstructWorkRow(id, dbPatch);
  return toWorkSummary(getDeconstructWorkRow(id)!);
}

export function setChapterSampledFlags(workId: string, sampledChapterIds: string[]): void {
  const id = assertDeconstructWorkId(workId);
  const sampledSet = new Set(sampledChapterIds);
  const chapters = listDeconstructChapterRows(id);
  const now = new Date().toISOString();
  for (const ch of chapters) {
    const nextFlag: 0 | 1 = sampledSet.has(ch.id) ? 1 : 0;
    if (ch.sampled_for_fast !== nextFlag) {
      updateDeconstructChapterRow(ch.id, { sampled_for_fast: nextFlag, updated_at: now });
    }
  }
}
