import { findLiteralMatches, findRegexMatches, paragraphForOffset, snippetAround, splitParagraphSpans, type TextHit } from "./text-search.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { SearchManuscriptResult, SearchMatchItem } from "../../../shared/types.js";
import { SCALE_BUDGETS, type ChapterIndexRow, type ScaleStats } from "../../../shared/scale.js";
import { getDb } from "../db.js";
import { AppError } from "../errors.js";
import { subscribePersistent, type AppEvent } from "./events.js";
import { allChapters, readFrameworkCached } from "./framework.js";
import { getMemoryCacheInfo } from "./memory.js";
import { contentVersion } from "./manuscript.js";
import {
  MAIN_LINE,
  assertBookId,
  assertChapterId,
  assertLineId,
  lineDir,
  manuscriptFile,
} from "./storage.js";

const CHAPTER_TXT_RE = /^(ch_[a-z0-9]{8,32})\.txt$/;
const ANCHOR_CONTEXT = 40;
const DEFAULT_MAX_MATCHES = 500;
const SQL_IN_CHUNK_SIZE = 200;

export interface SyncLineTextIndexResult {
  bookId: string;
  lineId: string;
  total: number;
  updated: number;
  deleted: number;
  unchanged: number;
}

export interface SearchLineTextOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
  partId?: string;
  chapterIds?: readonly string[];
  maxMatches?: number;
  skipSync?: boolean;
  batchSize?: number;
}

export interface SearchLineTextResult extends SearchManuscriptResult {
  matchedChapterIds: string[];
}

interface DiskChapterStat {
  chapterId: string;
  file: string;
  sig: string;
}

interface ChapterMeta {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  partId: string;
  partTitle: string;
}

function statSignature(st: { size: number; mtimeMs: number; ctimeMs: number; ino: number }): string {

  return `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
}

function uniqueChapterIds(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => assertChapterId(id)))];
}

function selectIndexRows<T>(
  bookId: string,
  lineId: string,
  columns: "*" | "chapter_id, sig, content_version" | "chapter_id, content_version",
  ids?: readonly string[],
): T[] {
  const db = getDb();
  const sql = `SELECT ${columns} FROM chapter_text_cache WHERE book_id = ? AND line_id = ?`;
  if (ids === undefined) return db.prepare(sql).all(bookId, lineId) as unknown as T[];
  const result: T[] = [];
  for (let offset = 0; offset < ids.length; offset += SQL_IN_CHUNK_SIZE) {
    const chunk = ids.slice(offset, offset + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(`${sql} AND chapter_id IN (${placeholders})`).all(bookId, lineId, ...chunk);
    result.push(...rows as unknown as T[]);
  }
  return result;
}

function manuscriptDir(bookId: string, lineId: string): string {
  return path.join(lineDir(bookId, lineId), "manuscript");
}

async function scanDiskChapterStats(
  bookId: string, lineId: string, ids?: readonly string[],
): Promise<Map<string, DiskChapterStat>> {
  const candidates: Array<{ chapterId: string; file: string }> = [];
  if (ids !== undefined) {
    for (const id of ids) candidates.push({ chapterId: id, file: manuscriptFile(bookId, id, lineId) });
  } else {
    const dir = manuscriptDir(bookId, lineId);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
      throw error;
    }

    const prefix = dir + path.sep;
    for (const name of names) {
      const match = CHAPTER_TXT_RE.exec(name);
      if (match) candidates.push({ chapterId: match[1]!, file: prefix + name });
    }
  }

  const stats = await Promise.all(
    candidates.map(async (item): Promise<DiskChapterStat | null> => {
      try {
        const st = await fs.stat(item.file);
        if (!st.isFile()) return null;
        return {
          chapterId: item.chapterId,
          file: item.file,
          sig: statSignature(st),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    }),
  );

  const map = new Map<string, DiskChapterStat>();
  for (const item of stats) {
    if (item) map.set(item.chapterId, item);
  }
  return map;
}

export async function syncLineTextIndex(
  bookId: string,
  lineId: string = MAIN_LINE,
  chapterIds?: readonly string[],
): Promise<SyncLineTextIndexResult> {
  assertBookId(bookId);
  assertLineId(lineId);

  const ids = chapterIds === undefined ? undefined : uniqueChapterIds(chapterIds);
  const diskMap = await scanDiskChapterStats(bookId, lineId, ids);
  const db = getDb();
  const cachedRows = selectIndexRows<{ chapter_id: string; sig: string; content_version: string }>(
    bookId, lineId, "chapter_id, sig, content_version", ids,
  );
  const cachedSigMap = new Map(cachedRows.map((row) => [row.chapter_id, row.content_version ? row.sig : ""]));

  const toDelete: string[] = [];
  for (const chapterId of cachedSigMap.keys()) {
    if (!diskMap.has(chapterId)) toDelete.push(chapterId);
  }

  const toUpdate: DiskChapterStat[] = [];
  let unchanged = 0;
  for (const entry of diskMap.values()) {
    if (cachedSigMap.get(entry.chapterId) === entry.sig) {
      unchanged += 1;
    } else {
      toUpdate.push(entry);
    }
  }

  const loaded = await Promise.all(
    toUpdate.map(async (entry) => {
      try {
        const text = await fs.readFile(entry.file, "utf8");
        if (text.includes("\0")) return null;
        return { chapterId: entry.chapterId, sig: entry.sig, text };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "EISDIR" || code === "EACCES" || code === "EPERM") {
          return null;
        }
        throw error;
      }
    }),
  );

  for (let i = 0; i < loaded.length; i += 1) {
    const chapterId = toUpdate[i]!.chapterId;
    if (loaded[i] === null && cachedSigMap.has(chapterId)) toDelete.push(chapterId);
  }
  const validUpdates = loaded.filter((item): item is { chapterId: string; sig: string; text: string } => item !== null);
  if (validUpdates.length > 0 || toDelete.length > 0) {
    const now = new Date().toISOString();
    const upsertStmt = db.prepare(`
      INSERT OR REPLACE INTO chapter_text_cache (
        book_id, line_id, chapter_id, sig, char_count, text, updated_at, content_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deleteStmt = db.prepare(
      "DELETE FROM chapter_text_cache WHERE book_id = ? AND line_id = ? AND chapter_id = ?",
    );

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const item of validUpdates) {
        upsertStmt.run(bookId, lineId, item.chapterId, item.sig, item.text.length, item.text, now, contentVersion(item.text));
      }
      for (const chapterId of toDelete) {
        deleteStmt.run(bookId, lineId, chapterId);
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

  return {
    bookId,
    lineId,
    total: diskMap.size,
    updated: validUpdates.length,
    deleted: toDelete.length,
    unchanged,
  };
}

export async function refreshChapterTextCache(
  bookId: string,
  lineId: string,
  chapterId: string,
): Promise<ChapterIndexRow | null> {
  const texts = await getCachedChapterTexts(bookId, lineId, [chapterId]);
  return texts.get(chapterId) ?? null;
}

let unsubscribeBookIndex: (() => void) | null = null;

export function initBookIndexListeners(): () => void {
  if (unsubscribeBookIndex) return unsubscribeBookIndex;
  const off = subscribePersistent((event: AppEvent) => {
    if (event.kind !== "manuscript" || event.scope.type !== "line") return;
    const lineId = event.scope.lineId;
    const chapterId = typeof event.data.chapterId === "string" ? event.data.chapterId : null;
    if (!chapterId) return;
    void refreshChapterTextCache(event.bookId, lineId, chapterId).catch((error) => {
      console.warn("[book-index] 单章缓存刷新失败", {
        bookId: event.bookId,
        lineId,
        chapterId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });
  unsubscribeBookIndex = () => {
    off();
    unsubscribeBookIndex = null;
  };
  return unsubscribeBookIndex;
}

function hasNonAsciiCaseVariant(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code > 0x7f && ch.toLowerCase() !== ch.toUpperCase()) return true;
  }
  return false;
}

export async function visitLineMatches(
  bookId: string,
  lineId: string = MAIN_LINE,
  rawQuery: string,
  options: SearchLineTextOptions,
  visit: (meta: ChapterMeta, text: string, hits: Iterable<TextHit>) => void,
): Promise<void> {
  assertBookId(bookId);
  assertLineId(lineId);
  const query = typeof rawQuery === "string" ? rawQuery : "";
  if (!query.trim()) {
    throw new AppError("invalid_search_query", "请输入要查找的关键词", 400);
  }

  const caseSensitive = Boolean(options.caseSensitive);
  const wholeWord = Boolean(options.wholeWord);
  const isRegex = Boolean(options.regex);
  const batchSize = Math.max(
    1,
    Math.min(200, Math.floor(options.batchSize ?? SCALE_BUDGETS.regexSearchBatchChapters)),
  );

  if (isRegex) {
    try {

      new RegExp(query, caseSensitive ? "g" : "gi");
    } catch {
      throw new AppError("invalid_search_regex", "正则表达式格式不对", 400);
    }
  }

  const framework = await readFrameworkCached(bookId, lineId);
  const chapterFilter = options.chapterIds?.length ? new Set(options.chapterIds) : null;
  const chapters: ChapterMeta[] = [];

  let order = 0;
  for (const part of framework.parts) {
    for (const ch of part.chapters) {
      order += 1;
      if (options.partId && part.id !== options.partId) continue;
      if (chapterFilter && !chapterFilter.has(ch.id)) continue;
      chapters.push({
        chapterId: ch.id,
        chapterNumber: order,
        chapterTitle: ch.title,
        partId: part.id,
        partTitle: part.title,
      });
    }
  }

  if (!options.skipSync) {
    const scoped = options.partId || chapterFilter;
    await syncLineTextIndex(bookId, lineId, scoped ? chapters.map((ch) => ch.chapterId) : undefined);
  }
  const db = getDb();
  const prefilter = !isRegex && (caseSensitive || !hasNonAsciiCaseVariant(query));

  const foldCase = !caseSensitive && /[a-z]/i.test(query);
  let column = foldCase ? "lower(text)" : "text";

  if (prefilter && !caseSensitive && /k/i.test(query)) column = `replace(${column}, 'K', 'k')`;
  if (prefilter && !caseSensitive && (/i/i.test(query) || query.includes("\u0307"))) column = `replace(${column}, 'İ', 'i\u0307')`;
  const condition = prefilter ? ` AND instr(${column}, ?) > 0` : "";
  const params = prefilter ? [foldCase ? query.toLowerCase() : query] : [];
  for (let offset = 0; offset < chapters.length; offset += batchSize) {
    const batch = chapters.slice(offset, offset + batchSize);
    const ids = batch.map(ch => ch.chapterId);
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db.prepare(`
      SELECT chapter_id, text FROM chapter_text_cache
      WHERE book_id = ? AND line_id = ? AND chapter_id IN (${placeholders})${condition}
    `).all(bookId, lineId, ...ids, ...params) as Array<{ chapter_id: string; text: string }>;
    const texts = new Map(rows.map(row => [row.chapter_id, row.text]));
    for (const chapter of batch) {
      const text = texts.get(chapter.chapterId);
      if (!text) continue;
      const hits = isRegex ? findRegexMatches(text, query, caseSensitive) : findLiteralMatches(text, query, { caseSensitive, wholeWord });
      visit(chapter, text, hits);
    }
  }
}

export async function searchLineText(
  bookId: string,
  lineId: string = MAIN_LINE,
  rawQuery: string,
  options: SearchLineTextOptions = {},
): Promise<SearchLineTextResult> {
  const query = typeof rawQuery === "string" ? rawQuery : "";
  const maxMatches = Math.max(1, Math.min(2000, options.maxMatches ?? DEFAULT_MAX_MATCHES));
  const matches: SearchMatchItem[] = [];
  const matchedChapterIds: string[] = [];
  let totalMatches = 0;
  await visitLineMatches(bookId, lineId, query, options, (meta, text, hits) => {
    let count = 0;
    let spans: ReturnType<typeof splitParagraphSpans> | undefined;
    for (const hit of hits) {
      count += 1;
      if (matches.length >= maxMatches) continue;
      spans ??= splitParagraphSpans(text);
      const para = paragraphForOffset(spans, hit.start);
      const paragraphIndex = para?.index ?? 0;
      const snippet = para
        ? snippetAround(para.text, hit.start - para.start, hit.end - para.start)
        : snippetAround(text, hit.start, hit.end);
      matches.push({
        chapterId: meta.chapterId,
        chapterNumber: meta.chapterNumber,
        chapterTitle: meta.chapterTitle,
        partId: meta.partId,
        partTitle: meta.partTitle,
        paragraphIndex,
        offset: hit.start,
        matchText: hit.matchText,
        snippet,
        anchor: {
          chapterId: meta.chapterId,
          quote: hit.matchText,
          before: text.slice(Math.max(0, hit.start - ANCHOR_CONTEXT), hit.start),
          after: text.slice(hit.end, hit.end + ANCHOR_CONTEXT),
          paragraphIndex,
        },
      });
    }
    if (count) matchedChapterIds.push(meta.chapterId);
    totalMatches += count;
  });

  return { query, totalMatches, matchedChapters: matchedChapterIds.length, matches, truncated: totalMatches > matches.length, matchedChapterIds };
}

export function readIndexedChapterVersions(
  bookId: string, lineId: string, chapterIds: readonly string[],
): Map<string, string> {
  const rows = selectIndexRows<{ chapter_id: string; content_version: string }>(
    bookId, lineId, "chapter_id, content_version", chapterIds,
  );
  return new Map(rows.map((row) => [row.chapter_id, row.content_version]));
}

export function readIndexedChapterTexts(
  bookId: string, lineId: string, chapterIds?: readonly string[],
): Map<string, ChapterIndexRow> {
  const rows = selectIndexRows<{
    book_id: string; line_id: string; chapter_id: string; sig: string;
    char_count: number; text: string; updated_at: string;
  }>(bookId, lineId, "*", chapterIds);
  return new Map(rows.map((row) => [row.chapter_id, {
    bookId: row.book_id, lineId: row.line_id, chapterId: row.chapter_id, sig: row.sig,
    charCount: row.char_count, text: row.text, updatedAt: row.updated_at,
  }]));
}

export async function getCachedChapterTexts(
  bookId: string,
  lineId: string = MAIN_LINE,
  chapterIds?: readonly string[],
): Promise<Map<string, ChapterIndexRow>> {
  const ids = chapterIds === undefined ? undefined : uniqueChapterIds(chapterIds);
  await syncLineTextIndex(bookId, lineId, ids);
  return readIndexedChapterTexts(bookId, lineId, ids);
}

export async function getScaleStats(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<ScaleStats> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [framework, diskMap] = await Promise.all([
    readFrameworkCached(bookId, lineId),
    scanDiskChapterStats(bookId, lineId),
  ]);

  const chapters = allChapters(framework);
  const doneChapterCount = chapters.filter((ch) => ch.status === "done").length;

  const db = getDb();
  const cachedRows = db
    .prepare(
      "SELECT chapter_id, sig, char_count FROM chapter_text_cache WHERE book_id = ? AND line_id = ?",
    )
    .all(bookId, lineId) as Array<{ chapter_id: string; sig: string; char_count: number }>;

  const cachedSigMap = new Map<string, string>();
  let totalChars = 0;
  for (const row of cachedRows) {
    cachedSigMap.set(row.chapter_id, row.sig);
    totalChars += Number(row.char_count) || 0;
  }

  let staleIndexedChapters = 0;
  for (const [chapterId, disk] of diskMap) {
    if (cachedSigMap.get(chapterId) !== disk.sig) staleIndexedChapters += 1;
  }
  for (const chapterId of cachedSigMap.keys()) {
    if (!diskMap.has(chapterId)) staleIndexedChapters += 1;
  }

  const memInfo = getMemoryCacheInfo(bookId, lineId);

  return {
    bookId,
    lineId,
    partCount: framework.parts.length,
    chapterCount: chapters.length,
    doneChapterCount,
    totalChars,
    indexedChapters: cachedRows.length,
    staleIndexedChapters,
    memoryRecordCount: memInfo.recordCount,
    memoryCacheHit: memInfo.cached,
    rssBytes: process.memoryUsage().rss,
    updatedAt: new Date().toISOString(),
  };
}
