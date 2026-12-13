import { promises as fs } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import type { ChapterEditDeparture } from "../../../shared/story-lines.js";
import type { Chapter, ChapterContent, Framework } from "../../../shared/types.js";
import { countWords, paragraphsToText, textToParagraphs } from "../../../shared/text.js";
import { AppError } from "../errors.js";
import { getCreatedRecord, getDb, insertCreatedRecord, saveChapterWordCount } from "../db.js";
import { readFileIfExists, writeFileAtomic } from "../git.js";
import { registerShutdownDrainer } from "../shutdown.js";
import { currentTenantId, runWithTenant, tenantScopeKey } from "../tenant.js";
import { MAIN_LINE, assertChapterId, assertRequestId, changedBookPaths, commitBook, manuscriptFile, readBookFile, outsideBookLock, withBookLock } from "./storage.js";
import { allChapters, chapterByIdOrThrow, chapterNumber, createFirstChapter, readFramework, readFrameworkCached } from "./framework.js";
import { publish } from "./events.js";
import { afterChapterSave, completeRedirectedSave, departChapter, resolveChapterSaveTarget } from "./lines.js";

const MAX_CHAPTER_LENGTH = 300_000;

export function contentVersion(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export interface ChapterBody {
  text: string;
  version: string;
}

export async function readChapterBody(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
): Promise<ChapterBody> {
  assertChapterId(chapterId);
  const file = manuscriptFile(bookId, chapterId, lineId);
  let raw: string | null;
  try {
    raw = await readFileIfExists(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EISDIR" || code === "EACCES" || code === "EPERM") {
      throw new AppError("content_corrupt", "这一章的正文文件读不了，已保留原文件，请检查数据目录", 422);
    }
    throw error;
  }
  if (raw !== null && raw.includes("\0")) {
    throw new AppError("content_corrupt", "这一章的正文文件已损坏，已保留原文件，请检查数据目录", 422);
  }
  const text = raw ?? "";
  return { text, version: contentVersion(text) };
}

export async function writeChapterBody(
  bookId: string,
  chapterId: string,
  text: string,
  lineId: string = MAIN_LINE,
  precomputedWordCount?: number,
): Promise<ChapterBody> {
  assertChapterId(chapterId);
  if (typeof text !== "string") throw new AppError("invalid_text", "正文内容格式不对", 400);
  if (text.length > MAX_CHAPTER_LENGTH) {
    throw new AppError("text_too_long", "这一章太长了，无法保存", 400);
  }
  await writeFileAtomic(manuscriptFile(bookId, chapterId, lineId), text);
  const body: ChapterBody = { text, version: contentVersion(text) };

  saveChapterWordCount(bookId, lineId, chapterId, body.version, precomputedWordCount ?? countWords(text));
  return body;
}

export async function refreshChapterWordCount(bookId: string, chapterId: string, lineId = MAIN_LINE): Promise<void> {
  const body = await readChapterBody(bookId, chapterId, lineId);
  saveChapterWordCount(bookId, lineId, chapterId, body.version, countWords(body.text));
}

export function copyChapterWordCounts(bookId: string, source: string, target: string, dirtyChapterIds: string[]): void {
  const db = getDb();
  const sourceCounts = db.prepare(`
    SELECT chapter_id,version,word_count,updated_at FROM chapter_word_counts WHERE book_id = ? AND line_id = ?
  `).all(bookId, source);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO chapter_word_counts(book_id,line_id,chapter_id,version,word_count,updated_at) VALUES (?,?,?,?,?,?)
  `);
  const excluded = new Set(dirtyChapterIds);
  for (const row of sourceCounts) {
    const chapterId = String(row.chapter_id);
    if (!excluded.has(chapterId)) insert.run(bookId, target, chapterId, row.version!, row.word_count!, row.updated_at!);
  }
}

export async function deleteChapterBody(bookId: string, chapterId: string, lineId = MAIN_LINE): Promise<void> {
  await fs.rm(manuscriptFile(bookId, chapterId, lineId), { force: true });
  await refreshChapterWordCount(bookId, chapterId, lineId);
}

export async function archiveChapterBody(
  bookId: string,
  chapterId: string,
  message: string,
  lineId: string = MAIN_LINE,
): Promise<string | null> {
  return commitBook(bookId, [`manuscript/${assertChapterId(chapterId)}.txt`], message, lineId);
}

export async function readChapterContent(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
): Promise<ChapterContent> {
  const framework = await readFramework(bookId, lineId);
  const chapter = chapterByIdOrThrow(framework, chapterId);
  const body = await readChapterBody(bookId, chapterId, lineId);
  return { ...contentOf(chapter, body), chapterId: chapter.id };
}

function contentOf(chapter: Chapter, body: ChapterBody, precomputedWordCount?: number): ChapterContent {
  return {
    chapterId: chapter.id,
    title: chapter.title,
    status: chapter.status,
    text: body.text,
    version: body.version,
    wordCount: precomputedWordCount ?? countWords(body.text),
    outline: chapter.outline,
    emotion: chapter.emotion,
    characters: chapter.characters,
    outlineAvailable: chapter.outline.trim().length > 0,
  };
}

export interface ChapterSaveOptions {
  clientMutationId?: string;
  editSessionId?: string;
  clear?: boolean;
  deviceId?: string;
}

export interface ChapterConflictCopy {
  id: string;
  chapterId: string;
  lineId: string;
  text: string;
  baseVersion: string;
  current: ChapterBody;
}

export class ChapterVersionConflict extends AppError {
  constructor(readonly copy: ChapterConflictCopy) {
    super("version_conflict", "这一章在别处改过了。服务器上的版本和你刚写的版本都已保留，请先比较再决定用哪一份。", 409);
    this.name = "ChapterVersionConflict";
  }
}

function requestIdOf(id: string, kind: "save" | "conflict"): string {
  const digest = createHash("sha256").update(id).digest("hex").slice(0, 32);
  return "chapter_" + kind + "_" + digest;
}

export function getChapterConflictCopy(bookId: string, lineId: string, id: string): ChapterConflictCopy {
  const copy = getCreatedRecord(requestIdOf(assertRequestId(id), "conflict"));
  if (!copy || copy.book_id !== bookId || copy.line_id !== lineId || copy.kind !== "chapter_conflict") {
    throw new AppError("chapter_conflict_missing", "找不到这份冲突副本", 404);
  }
  return JSON.parse(copy.result_json) as ChapterConflictCopy;
}

function saveConflictCopy(
  bookId: string, lineId: string, chapterId: string, text: string, baseVersion: string,
  current: ChapterBody, clientMutationId?: string,
): ChapterConflictCopy {
  const id = clientMutationId ?? ("copy_" + randomBytes(12).toString("hex"));
  const requestId = requestIdOf(id, "conflict");
  const previous = getCreatedRecord(requestId);
  if (previous) {
    const copy = getChapterConflictCopy(bookId, lineId, id);
    if (copy.chapterId !== chapterId || copy.text !== text || copy.baseVersion !== baseVersion) {
      throw new AppError("chapter_mutation_reused", "这次保存编号已用于另一份正文，请重新保存", 409);
    }
    return copy;
  }
  const copy = { id, chapterId, lineId, text, baseVersion, current };
  insertCreatedRecord({
    request_id: requestId, book_id: bookId, line_id: lineId, kind: "chapter_conflict",
    result_json: JSON.stringify(copy), created_at: new Date().toISOString(),
  });
  publish(bookId, "manuscript", { chapterId, lineId, conflictId: id });
  return copy;
}

interface SaveReceipt { chapter: Omit<ChapterSaveResult, "text"> & { text?: string }; textSha256?: string; sourceLineId?: string; baseVersion: string; editSessionId?: string; }
function textDigest(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }

export function isLargeChapterEdit(before: string, after: string, threshold: number): boolean {
  if (before === after || !before.trim() || !(threshold > 0) || !Number.isFinite(threshold)) return false;
  if (!after.trim()) return true;
  const compactBefore = before.replace(/\s+/g, "");
  const compactAfter = after.replace(/\s+/g, "");
  if (!compactBefore) return false;
  if (!compactAfter) return true;
  if (compactBefore === compactAfter) return false;
  const left = [...compactBefore];
  const right = [...compactAfter];
  const limit = Math.max(1, Math.ceil(left.length * threshold));
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start += 1;
  let a = left.length;
  let b = right.length;
  while (a > start && b > start && left[a - 1] === right[b - 1]) { a -= 1; b -= 1; }
  if (Math.abs(a - b) >= limit) return true;
  if (a === b) {
    let replacements = 0;
    for (let index = start; index < a && replacements < limit; index += 1) {
      if (left[index] !== right[index]) replacements += 1;
    }
    if (replacements < limit) return false;
  }

  let previous = new Map<number, number>();
  for (let j = 0; j <= Math.min(b - start, limit - 1); j += 1) previous.set(j, j);
  for (let i = 1; i <= a - start; i += 1) {
    const next = new Map<number, number>();
    if (i < limit) next.set(0, i);
    for (let j = Math.max(1, i - limit + 1); j <= Math.min(b - start, i + limit - 1); j += 1) {
      const change = (previous.get(j - 1) ?? limit) + Number(left[start + i - 1] !== right[start + j - 1]);
      const distance = Math.min(change, (previous.get(j) ?? limit) + 1, (next.get(j - 1) ?? limit) + 1);
      if (distance < limit) next.set(j, distance);
    }
    if (!next.size) return true;
    previous = next;
  }
  return !previous.has(b - start);
}

interface Activity extends ChapterEditDeparture {
  bookId: string; deviceId: string; tenantId: string; timer?: ReturnType<typeof setTimeout>;
}

const activity = new Map<string, Activity>();
function deviceKey(bookId: string, deviceId: string, tenantId: string = currentTenantId()): string {
  return tenantScopeKey(`${bookId}/${deviceId}`, tenantId);
}

export function latestDeviceEdit(bookId: string, lineId: string, deviceId?: string, chapterId?: string): Activity | undefined {
  const item = deviceId ? activity.get(deviceKey(bookId, deviceId)) : undefined;
  return item?.targetLineId === lineId && (!chapterId || item.chapterId === chapterId) ? item : undefined;
}

function setActivityTimer(item: Activity, delay: number): void {
  clearTimeout(item.timer);
  item.timer = outsideBookLock(() => setTimeout(() => {
    if (activity.get(deviceKey(item.bookId, item.deviceId, item.tenantId)) !== item) return;
    void runWithTenant(item.tenantId, () => departChapter(item.bookId, item, item.deviceId)).catch((error: unknown) => {
      console.warn("[lines] 离开章节时未能存档", error instanceof AppError ? error.code : "line_departure_failed");
    });
  }, delay));
  item.timer.unref();
}

export function onChapterDeviceDisconnected(bookId: string, lineId: string, deviceId: string): void {
  const item = latestDeviceEdit(bookId, lineId, deviceId);
  if (item) setActivityTimer(item, 60_000);
}

export function onChapterDeviceConnected(bookId: string, lineId: string, deviceId: string): void {
  const item = latestDeviceEdit(bookId, lineId, deviceId);
  if (item) setActivityTimer(item, 10 * 60_000);
}

export function cancelChapterActivity(item: Activity): void {
  clearTimeout(item.timer);
  activity.delete(deviceKey(item.bookId, item.deviceId, item.tenantId));
}

export function trackChapterActivity(bookId: string, departure: ChapterEditDeparture, deviceId: string): void {
  const tenantId = currentTenantId();
  const key = deviceKey(bookId, deviceId, tenantId);
  clearTimeout(activity.get(key)?.timer);
  const item: Activity = { ...departure, bookId, deviceId, tenantId };
  activity.set(key, item);
  setActivityTimer(item, 10 * 60_000);
}

export async function flushChapterActivityOnShutdown(): Promise<void> {
  const items = [...activity.values()];
  for (const item of items) clearTimeout(item.timer);
  activity.clear();
  const results = await Promise.allSettled(items.map((item) =>
    runWithTenant(item.tenantId, () => departChapter(item.bookId, item, item.deviceId))));
  const failures = results.filter(result => result.status === "rejected");
  if (failures.length) throw new AggregateError(failures.map(result => result.reason), "离开章节时存档失败");
}
registerShutdownDrainer("manuscript-activity", flushChapterActivityOnShutdown);

export type ChapterSaveResult = ChapterContent & { lineId?: string };

export function chapterSaveReceipt(clientMutationId: string) {
  const record = getCreatedRecord(requestIdOf(clientMutationId, "save"));
  if (record?.kind !== "chapter_save") return null;
  return { ...JSON.parse(record.result_json) as SaveReceipt, bookId: record.book_id, lineId: record.line_id };
}

export async function saveChapterText(
  bookId: string,
  chapterId: string,
  text: string,
  baseVersion: string,
  sourceLineId: string = MAIN_LINE,
  options: ChapterSaveOptions = {},
): Promise<ChapterSaveResult> {
  assertChapterId(chapterId);
  if (typeof text !== "string") throw new AppError("invalid_text", "正文内容格式不对", 400);
  if (text.length > MAX_CHAPTER_LENGTH) {
    throw new AppError("text_too_long", "这一章太长了，无法保存", 400);
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  const clientId = options.clientMutationId ? assertRequestId(options.clientMutationId) : undefined;
  const session = options.editSessionId ? assertRequestId(options.editSessionId) : undefined;

  return withBookLock(bookId, async () => {

    const { target: lineId, redirect } = resolveChapterSaveTarget(bookId, sourceLineId, chapterId, session);
    try {
      await readBookFile(bookId, lineId);
    } catch (error) {
      if (clientId && error instanceof AppError && error.code === "content_missing") {
        throw new AppError("target_line_deleted", "原来的剧情线已不可用，暂存正文仍留在本机", 409);
      }
      throw error;
    }
    const receipt = clientId ? chapterSaveReceipt(clientId) : null;
    if (receipt) {
      const sameText = receipt.textSha256 !== undefined ? receipt.textSha256 === textDigest(normalized) : receipt.chapter.text === normalized;
      if (receipt.bookId !== bookId || (receipt.sourceLineId ?? receipt.lineId) !== sourceLineId ||
          receipt.chapter.chapterId !== chapterId || !sameText ||
          receipt.baseVersion !== baseVersion || receipt.editSessionId !== session) {
        throw new AppError("chapter_mutation_reused", "这次保存编号已用于另一份正文，请重新保存", 409);
      }
      const fullChapter: ChapterSaveResult = { ...receipt.chapter, text: receipt.chapter.text ?? normalized, lineId };
      if (clientId && session && !redirect) {
        const resumed = await afterChapterSave(bookId, {
          chapterId, targetLineId: sourceLineId, editSessionId: session, clientMutationId: clientId,
          version: receipt.chapter.version,
        }, options.deviceId);
        return { ...fullChapter, lineId: resumed };
      }
      return fullChapter;
    }

    const chapter = chapterByIdOrThrow(await readFrameworkCached(bookId, lineId), chapterId);
    const current = await readChapterBody(bookId, chapterId, lineId);
    const expected = redirect?.target_base_version ?? baseVersion;
    if (expected !== current.version && current.text !== normalized) {
      throw new ChapterVersionConflict(saveConflictCopy(bookId, lineId, chapterId, normalized, baseVersion, current, clientId));
    }
    let clearedArchive: string | null = null;
    if (normalized.trim().length === 0 && current.text.trim().length > 0 && current.text !== normalized) {
      const dirty = await changedBookPaths(bookId, lineId, [`manuscript/${assertChapterId(chapterId)}.txt`]);
      if (dirty.length > 0) {
        clearedArchive = await archiveChapterBody(bookId, chapterId, "清前存档", lineId);
      }
    }
    const wordCount = countWords(normalized);
    const saved = current.text === normalized ? current : await writeChapterBody(bookId, chapterId, normalized, lineId, wordCount);
    const content: ChapterSaveResult = { ...contentOf(chapter, saved, wordCount), lineId };
    if (redirect) await completeRedirectedSave(redirect, saved.version);
    if (clientId) {
      const { text: _omittedText, ...chapterMeta } = content;
      const receipt: SaveReceipt = { chapter: chapterMeta, textSha256: textDigest(normalized), sourceLineId, baseVersion, editSessionId: session };
      insertCreatedRecord({
        request_id: requestIdOf(clientId, "save"), book_id: bookId, line_id: lineId, kind: "chapter_save",
        result_json: JSON.stringify(receipt), created_at: new Date().toISOString(),
      });
    }
    if (clearedArchive) publish(bookId, "archive", { archive: clearedArchive, reason: "清前存档", chapterId, lineId });
    if (saved !== current) publish(bookId, "manuscript", { chapterId, lineId, version: saved.version });
    if (clientId && session && !redirect) {
      content.lineId = await afterChapterSave(bookId, {
        chapterId, targetLineId: sourceLineId, editSessionId: session, clientMutationId: clientId, version: saved.version,
      }, options.deviceId);
    }
    return content;
  });
}

export async function ensureWritingChapter(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<{ framework: Framework; chapter: Chapter; content: ChapterContent }> {
  await readBookFile(bookId, lineId);
  const { framework, chapter } = await createFirstChapter(bookId, lineId);
  const content = await readChapterContent(bookId, chapter.id, lineId);
  return { framework, chapter, content };
}

export function normalizeChapterText(text: string): string {
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*```[a-z]*\s*/i, "")
    .replace(/```\s*$/i, "")
    .replace(/^\s*(第[一二三四五六七八九十百零〇\d]+章[^\n]*)\n+/, "");
  return paragraphsToText(textToParagraphs(cleaned));
}

export { locateProposalAnchor, locateQuote, matchQuote, matchQuoteLoose, quoteSegments, type TextAnchor, type TextMatch } from "./quote-matcher.js";

export function chapterPosition(framework: Framework, chapterId: string): number {
  return chapterNumber(framework, chapterId);
}

export function chapterCount(framework: Framework): number {
  return allChapters(framework).length;
}
