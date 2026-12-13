import { hash } from "node:crypto";
import type { BookSettings } from "../../../shared/writing-review.js";
import { countWords } from "../../../shared/text.js";
import type { BetaPersona } from "../../../shared/beta-reader.js";
import type {
  ChapterQualityMetrics,
  QualityPoint,
  QualityRankingItem,
  QualityTrend,
} from "../../../shared/quality.js";
import { getDb } from "../db.js";
import { getLatestAiTraceScoresMap } from "./ai-trace.js";
import { getLatestBetaScoresMap } from "./beta-reader.js";
import { readIndexedChapterTexts, readIndexedChapterVersions, syncLineTextIndex } from "./book-index.js";
import { getBookSettings } from "./books.js";
import { subscribePersistent, type AppEvent } from "./events.js";
import { allChapters, chapterByIdOrThrow, readFrameworkCached } from "./framework.js";
import { contentVersion, readChapterBody } from "./manuscript.js";
import { type CompactScanText, countScanLetters, scanChapterText } from "./scan.js";
import { MAIN_LINE, assertBookId, assertChapterId, assertLineId } from "./storage.js";

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["“", "”"],
  ["「", "」"],
  ["『", "』"],
];

const TOP_RANK_LIMIT = 5;

interface ChapterQualityRow {
  book_id: string;
  line_id: string;
  chapter_id: string;
  source_version: string;
  input_signature: string;
  word_count: number;
  repetition_ratio: number;
  repeat_hits: number;
  similar_open: number;
  similar_end: number;
  short_para_ratio: number;
  banned_hits: number;
  avg_sentence_len: number;
  sentence_len_cv: number;
  dialogue_ratio: number;
  computed_at: string;
}

export interface QualityTrendOptions {
  partId?: string;
  fromIndex?: number;
  toIndex?: number;
  from?: number;
  to?: number;
  persona?: BetaPersona;
}

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function countDialogueCharsInParagraph(paragraph: string): number {
  let total = 0;
  for (const [open, close] of QUOTE_PAIRS) {
    let cursor = 0;
    while (cursor < paragraph.length) {
      const start = paragraph.indexOf(open, cursor);
      if (start === -1) break;
      const end = paragraph.indexOf(close, start + 1);
      if (end === -1) break;
      const inner = paragraph.slice(start + 1, end);
      total += countWords(inner);
      cursor = end + 1;
    }
  }
  return total;
}

function rowToMetrics(row: ChapterQualityRow): ChapterQualityMetrics {
  return {
    bookId: row.book_id,
    lineId: row.line_id,
    chapterId: row.chapter_id,
    sourceVersion: row.source_version,
    wordCount: row.word_count,
    repetitionRatio: row.repetition_ratio,
    repeatHits: row.repeat_hits,
    similarOpen: row.similar_open,
    similarEnd: row.similar_end,
    shortParaRatio: row.short_para_ratio,
    bannedHits: row.banned_hits,
    avgSentenceLen: row.avg_sentence_len,
    sentenceLenCv: row.sentence_len_cv,
    dialogueRatio: row.dialogue_ratio,
    computedAt: row.computed_at,
  };
}

export function computeChapterQualityMetrics(input: {
  bookId: string;
  lineId: string;
  chapterId: string;
  text: string;
  sourceVersion?: string;
  previous: ReadonlyArray<{ chapterId: string; text: string }>;
  bannedWords: readonly string[];
  computedAt?: string;
  compactCache?: Map<string, CompactScanText>;
}): ChapterQualityMetrics {
  const normalizedText = input.text.includes("\r") ? input.text.replace(/\r\n?/g, "\n") : input.text;
  const issues = normalizedText.trim()
    ? scanChapterText(
        { chapterId: input.chapterId, text: normalizedText },
        input.previous,
        input.bannedWords,
        input.compactCache,
        { skipShortParagraphs: true },
      )
    : [];
  const totalLetters =
    input.compactCache?.get(input.chapterId)?.letters.length ??
    countScanLetters(normalizedText);

  let repeatHits = 0;
  let repeatedLetters = 0;
  let similarOpen = 0;
  let similarEnd = 0;
  let bannedHits = 0;

  for (const issue of issues) {
    if (issue.kind === "repetition") {
      repeatHits += 1;
      repeatedLetters += countScanLetters(issue.anchor.quote);
    } else if (issue.kind === "similar_opening") {
      similarOpen += 1;
    } else if (issue.kind === "similar_ending") {
      similarEnd += 1;
    } else if (issue.kind === "banned_word") {
      bannedHits += 1;
    }
  }

  const repetitionRatio =
    totalLetters > 0 ? roundTo(Math.min(1, repeatedLetters / totalLetters), 4) : 0;

  let wordCount = 0;
  let paragraphCount = 0;
  let shortParagraphCount = 0;
  let dialogueChars = 0;
  const sentenceLengths: number[] = [];

  {
    const nLen = normalizedText.length;
    let pWords = 0;
    let pHasQuote = false;
    let pStart = 0;
    let sWords = 0;
    let sHasAlnum = false;

    const flushParagraph = (endIdx: number) => {
      if (pWords > 0) {
        paragraphCount += 1;
        if (pWords <= 40) shortParagraphCount += 1;
        if (pHasQuote) {
          dialogueChars += Math.min(pWords, countDialogueCharsInParagraph(normalizedText.slice(pStart, endIdx)));
        }
      }
      pWords = 0;
      pHasQuote = false;
      pStart = endIdx + 1;
    };

    for (let i = 0; i < nLen; i += 1) {
      const code = normalizedText.charCodeAt(i);
      if (code === 0x0a) {
        flushParagraph(i);
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) continue;
      if (code <= 0x20 || code === 0x3000 || code === 0x00a0 || code === 0xfeff) continue;
      if (code >= 0x2000 && code <= 0x200a) continue;

      wordCount += 1;
      pWords += 1;
      if (!pHasQuote && (code === 0x201c || code === 0x300c || code === 0x300e)) {
        pHasQuote = true;
      }

      if (
        code === 0x3002 ||
        code === 0xff01 ||
        code === 0xff1f ||
        code === 0x0021 ||
        code === 0x003f ||
        code === 0x2026
      ) {
        if (sHasAlnum && sWords > 0) sentenceLengths.push(sWords);
        sWords = 0;
        sHasAlnum = false;
        continue;
      }

      sWords += 1;
      if (
        !sHasAlnum &&
        ((code >= 0x4e00 && code <= 0x9fff) ||
          (code >= 0x30 && code <= 0x39) ||
          (code >= 0x41 && code <= 0x5a) ||
          (code >= 0x61 && code <= 0x7a) ||
          /[\p{L}\p{N}]/u.test(normalizedText[i]!))
      ) {
        sHasAlnum = true;
      }
    }
    flushParagraph(nLen);
    if (sHasAlnum && sWords > 0) sentenceLengths.push(sWords);
  }

  const shortParaRatio =
    paragraphCount > 0 ? roundTo(shortParagraphCount / paragraphCount, 4) : 0;
  const dialogueRatio =
    wordCount > 0 ? roundTo(Math.min(1, dialogueChars / wordCount), 4) : 0;

  let avgSentenceLen = 0;
  let sentenceLenCv = 0;
  if (sentenceLengths.length > 0) {
    const mean = sentenceLengths.reduce((acc, v) => acc + v, 0) / sentenceLengths.length;
    avgSentenceLen = roundTo(mean, 1);
    if (sentenceLengths.length >= 2 && mean > 0) {
      const variance =
        sentenceLengths.reduce((acc, v) => acc + (v - mean) ** 2, 0) / sentenceLengths.length;
      sentenceLenCv = roundTo(Math.sqrt(variance) / mean, 4);
    }
  }

  return {
    bookId: input.bookId,
    lineId: input.lineId,
    chapterId: input.chapterId,
    sourceVersion: input.sourceVersion ?? contentVersion(input.text),
    wordCount,
    repetitionRatio,
    repeatHits,
    similarOpen,
    similarEnd,
    shortParaRatio,
    bannedHits,
    avgSentenceLen,
    sentenceLenCv,
    dialogueRatio,
    computedAt: input.computedAt ?? new Date().toISOString(),
  };
}

interface SignedMetrics {
  metrics: ChapterQualityMetrics;
  inputSignature: string;
}

function upsertMetricsRows(rows: readonly SignedMetrics[]): void {
  if (rows.length === 0) return;
  const db = getDb();
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO chapter_quality_metrics (
      book_id, line_id, chapter_id, source_version,
      word_count, repetition_ratio, repeat_hits,
      similar_open, similar_end, short_para_ratio,
      banned_hits, avg_sentence_len, sentence_len_cv,
      dialogue_ratio, computed_at, input_signature
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const { metrics: m, inputSignature } of rows) {
      stmt.run(
        m.bookId,
        m.lineId,
        m.chapterId,
        m.sourceVersion,
        m.wordCount,
        m.repetitionRatio,
        m.repeatHits,
        m.similarOpen,
        m.similarEnd,
        m.shortParaRatio,
        m.bannedHits,
        m.avgSentenceLen,
        m.sentenceLenCv,
        m.dialogueRatio,
        m.computedAt,
        inputSignature,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }
}

export async function recomputeChapterQualityMetrics(
  bookId: string,
  lineId: string = MAIN_LINE,
  chapterId: string,
): Promise<ChapterQualityMetrics> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);

  const [framework, settings, body] = await Promise.all([
    readFrameworkCached(bookId, lineId),
    getBookSettings(bookId, lineId),
    readChapterBody(bookId, chapterId, lineId),
  ]);
  chapterByIdOrThrow(framework, chapterId);

  const ids = allChapters(framework).map((chapter) => chapter.id);
  const metrics = await ensureQualityMetrics(bookId, lineId, ids, [ids.indexOf(chapterId)], settings, {
    chapterId, ...body,
  });
  return metrics.get(chapterId)!;
}

function selectQualityRows(
  bookId: string, lineId: string, ids?: readonly string[],
): ChapterQualityRow[] {
  const db = getDb();
  const sql = "SELECT * FROM chapter_quality_metrics WHERE book_id = ? AND line_id = ?";
  if (ids === undefined) return db.prepare(sql).all(bookId, lineId) as unknown as ChapterQualityRow[];
  const result: ChapterQualityRow[] = [];
  for (let offset = 0; offset < ids.length; offset += 200) {
    const chunk = ids.slice(offset, offset + 200);
    const placeholders = chunk.map(() => "?").join(", ");
    result.push(...db.prepare(`${sql} AND chapter_id IN (${placeholders})`).all(bookId, lineId, ...chunk) as unknown as ChapterQualityRow[]);
  }
  return result;
}

export function getChapterQualityMetrics(
  bookId: string,
  lineId: string = MAIN_LINE,
  chapterIds?: readonly string[],
): Map<string, ChapterQualityMetrics> {
  assertBookId(bookId);
  assertLineId(lineId);
  const ids = chapterIds === undefined ? undefined : [...new Set(chapterIds.map((id) => assertChapterId(id)))];
  return new Map(selectQualityRows(bookId, lineId, ids).map((row) => [row.chapter_id, rowToMetrics(row)]));
}

const EMPTY_BODY_VERSION = contentVersion("");

async function ensureQualityMetrics(
  bookId: string,
  lineId: string,
  ordered: readonly string[],
  indices: readonly number[],
  settings: Pick<BookSettings, "repeatWindow" | "bannedWords">,

  saved?: { chapterId: string; text: string; version: string },
): Promise<Map<string, ChapterQualityMetrics>> {
  const result = new Map<string, ChapterQualityMetrics>();
  if (!indices.length) return result;
  const window = Math.max(0, settings.repeatWindow ?? 5);
  const dependencies = (i: number) => ordered.slice(Math.max(0, i - window), i + 1);

  const wholeLine = !saved && indices.length === ordered.length;
  const inputs = wholeLine ? ordered : [...new Set(indices.flatMap(dependencies))].filter((id) => id !== saved?.chapterId);
  await syncLineTextIndex(bookId, lineId, wholeLine ? undefined : inputs);

  const versions = readIndexedChapterVersions(bookId, lineId, inputs);
  if (saved) versions.set(saved.chapterId, saved.version);
  const stored = new Map(selectQualityRows(bookId, lineId, indices.map((i) => ordered[i]!)).map((row) => [row.chapter_id, row]));
  const rules = JSON.stringify(["quality-v2", settings.bannedWords]);
  const stale: Array<{ index: number; ids: string[]; signature: string }> = [];
  for (const index of indices) {
    const id = ordered[index]!;
    const ids = dependencies(index);

    const signature = hash("sha256", rules + JSON.stringify(
      ids.map((chapterId) => [chapterId, versions.get(chapterId) ?? EMPTY_BODY_VERSION]),
    ));
    const row = stored.get(id);
    if (!saved && row?.input_signature === signature) result.set(id, rowToMetrics(row));
    else stale.push({ index, ids, signature });
  }
  if (!stale.length) return result;

  const bodyIds = [...new Set(stale.flatMap((item) => item.ids))].filter((id) => id !== saved?.chapterId);
  const texts = readIndexedChapterTexts(bookId, lineId, bodyIds);
  const textOf = (id: string) => saved?.chapterId === id ? saved.text : (texts.get(id)?.text ?? "");
  const compactCache = new Map<string, CompactScanText>();
  const writes: SignedMetrics[] = [];
  const now = new Date().toISOString();
  let evictBefore = 0;
  for (const { index, ids, signature } of stale) {
    while (evictBefore < index - window) {
      const expired = ordered[evictBefore++]!;
      compactCache.delete(expired);
      texts.delete(expired);
    }
    const chapterId = ordered[index]!;
    const previous = ids.slice(0, -1).map((id) => ({ chapterId: id, text: textOf(id) })).filter((p) => p.text);
    const metrics = computeChapterQualityMetrics({
      bookId, lineId, chapterId, previous, text: textOf(chapterId),
      sourceVersion: versions.get(chapterId) ?? EMPTY_BODY_VERSION,
      bannedWords: settings.bannedWords, computedAt: now, compactCache,
    });
    result.set(chapterId, metrics);
    writes.push({ metrics, inputSignature: signature });
  }
  upsertMetricsRows(writes);
  return result;
}

function getLatestReviewAnnotationCountsMap(
  bookId: string,
  lineId: string,
): Map<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT cr.chapter_id,
              (SELECT COUNT(*) FROM review_annotations ra WHERE ra.review_id = cr.id AND ra.ignored = 0) AS annotation_count
       FROM chapter_reviews cr
       WHERE cr.book_id = ? AND cr.line_id = ? AND cr.status != 'expired'
       ORDER BY cr.updated_at DESC, cr.id DESC`,
    )
    .all(bookId, lineId) as Array<{ chapter_id: string; annotation_count: number }>;

  const map = new Map<string, number>();
  for (const row of rows) {
    if (map.has(row.chapter_id)) continue;
    map.set(row.chapter_id, Number(row.annotation_count) || 0);
  }
  return map;
}

export async function getQualityTrend(
  bookId: string,
  lineId: string = MAIN_LINE,
  options: QualityTrendOptions = {},
): Promise<QualityTrend> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [framework, settings] = await Promise.all([
    readFrameworkCached(bookId, lineId),
    getBookSettings(bookId, lineId),
  ]);

  interface OrderedChapter {
    chapterId: string;
    chapterNumber: number;
    chapterTitle: string;
    partId: string;
    partTitle: string;
    status: "draft" | "done";
  }

  const ordered: OrderedChapter[] = [];
  let chapterNumber = 0;
  for (const part of framework.parts) {
    for (const ch of part.chapters) {
      chapterNumber += 1;
      ordered.push({
        chapterId: ch.id,
        chapterNumber,
        chapterTitle: ch.title,
        partId: part.id,
        partTitle: part.title,
        status: ch.status === "done" ? "done" : "draft",
      });
    }
  }

  const fromBound = options.fromIndex ?? options.from;
  const toBound = options.toIndex ?? options.to;
  const filteredIndices: number[] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i]!;
    if (options.partId && item.partId !== options.partId) continue;
    if (typeof fromBound === "number" && Number.isFinite(fromBound) && item.chapterNumber < fromBound) {
      continue;
    }
    if (typeof toBound === "number" && Number.isFinite(toBound) && item.chapterNumber > toBound) {
      continue;
    }
    filteredIndices.push(i);
  }

  const storedMap = await ensureQualityMetrics(
    bookId, lineId, ordered.map((ch) => ch.chapterId), filteredIndices, settings,
  );

  const betaMap = getLatestBetaScoresMap(
    bookId,
    lineId,
    options.persona ? { persona: options.persona } : {},
  );
  const aiTraceMap = getLatestAiTraceScoresMap(bookId, lineId);
  const reviewCountsMap = getLatestReviewAnnotationCountsMap(bookId, lineId);

  const points: QualityPoint[] = filteredIndices.map((idx) => {
    const ch = ordered[idx]!;
    const metrics = storedMap.get(ch.chapterId)!;
    const betaEntry = betaMap.get(ch.chapterId);
    const traceEntry = aiTraceMap.get(ch.chapterId);

    return {
      chapterId: ch.chapterId,
      chapterNumber: ch.chapterNumber,
      chapterTitle: ch.chapterTitle,
      partId: ch.partId,
      partTitle: ch.partTitle,
      status: ch.status,
      wordCount: metrics.wordCount,
      repetitionRatio: metrics.repetitionRatio,
      repeatHits: metrics.repeatHits,
      similarOpen: metrics.similarOpen,
      similarEnd: metrics.similarEnd,
      shortParaRatio: metrics.shortParaRatio,
      bannedHits: metrics.bannedHits,
      avgSentenceLen: metrics.avgSentenceLen,
      sentenceLenCv: metrics.sentenceLenCv,
      dialogueRatio: metrics.dialogueRatio,
      reviewAnnotationCount: reviewCountsMap.get(ch.chapterId) ?? 0,
      aiTraceScore: traceEntry ? traceEntry.score : null,
      aiTraceStale: traceEntry ? traceEntry.sourceVersion !== metrics.sourceVersion : false,
      betaScores: betaEntry ? betaEntry.scores : null,
      betaAvgScore: betaEntry ? betaEntry.avgScore : null,
      betaStale: betaEntry ? betaEntry.sourceVersion !== metrics.sourceVersion : false,
    };
  });

  const totalChapters = points.length;
  const avgWordCount =
    totalChapters > 0
      ? Math.round(points.reduce((sum, p) => sum + p.wordCount, 0) / totalChapters)
      : 0;
  const avgRepetitionRatio =
    totalChapters > 0
      ? roundTo(points.reduce((sum, p) => sum + p.repetitionRatio, 0) / totalChapters, 4)
      : 0;

  const aiTraceScored = points.filter((p): p is QualityPoint & { aiTraceScore: number } => p.aiTraceScore !== null);
  const avgAiTraceScore =
    aiTraceScored.length > 0
      ? roundTo(aiTraceScored.reduce((sum, p) => sum + p.aiTraceScore, 0) / aiTraceScored.length, 1)
      : null;

  const betaScored = points.filter((p): p is QualityPoint & { betaAvgScore: number } => p.betaAvgScore !== null);
  const avgBetaScore =
    betaScored.length > 0
      ? roundTo(betaScored.reduce((sum, p) => sum + p.betaAvgScore, 0) / betaScored.length, 2)
      : null;

  const highestRepetition: QualityRankingItem[] = points
    .filter((p) => p.repetitionRatio > 0)
    .sort((a, b) => b.repetitionRatio - a.repetitionRatio || b.repeatHits - a.repeatHits || a.chapterNumber - b.chapterNumber)
    .slice(0, TOP_RANK_LIMIT)
    .map((p) => ({
      chapterId: p.chapterId,
      chapterNumber: p.chapterNumber,
      chapterTitle: p.chapterTitle,
      value: p.repetitionRatio,
    }));

  const highestAiTrace: QualityRankingItem[] = [...aiTraceScored]
    .sort((a, b) => b.aiTraceScore - a.aiTraceScore || a.chapterNumber - b.chapterNumber)
    .slice(0, TOP_RANK_LIMIT)
    .map((p) => ({
      chapterId: p.chapterId,
      chapterNumber: p.chapterNumber,
      chapterTitle: p.chapterTitle,
      value: p.aiTraceScore,
    }));

  const lowestBetaScore: QualityRankingItem[] = [...betaScored]
    .sort((a, b) => a.betaAvgScore - b.betaAvgScore || a.chapterNumber - b.chapterNumber)
    .slice(0, TOP_RANK_LIMIT)
    .map((p) => ({
      chapterId: p.chapterId,
      chapterNumber: p.chapterNumber,
      chapterTitle: p.chapterTitle,
      value: p.betaAvgScore,
    }));

  return {
    bookId,
    lineId,
    partId: options.partId ?? null,
    points,
    summary: {
      totalChapters,
      avgWordCount,
      avgRepetitionRatio,
      avgAiTraceScore,
      avgBetaScore,
      highestRepetition,
      highestAiTrace,
      lowestBetaScore,
    },
    generatedAt: new Date().toISOString(),
  };
}

let unsubscribeQuality: (() => void) | null = null;

export function initQualityListeners(): () => void {
  if (unsubscribeQuality) return unsubscribeQuality;
  const off = subscribePersistent((event: AppEvent) => {
    if (event.kind !== "manuscript" || event.scope.type !== "line") return;
    const lineId = event.scope.lineId;
    const chapterId = typeof event.data.chapterId === "string" ? event.data.chapterId : null;
    if (!chapterId) return;
    void recomputeChapterQualityMetrics(event.bookId, lineId, chapterId).catch((error) => {
      console.warn("[quality] 单章质量指标重算失败", {
        bookId: event.bookId,
        lineId,
        chapterId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  unsubscribeQuality = () => {
    off();
    unsubscribeQuality = null;
  };
  return unsubscribeQuality;
}
