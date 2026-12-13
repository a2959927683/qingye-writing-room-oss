import { stat } from "node:fs/promises";
import {
  PRESENCE_VIEWS,
  type DevicePosition,
  type DevicePositionInput,
  type PresenceView,
  type ReadingProgress,
  type ReadingSettings,
  type TextAnchor,
} from "../../../shared/types.js";
import { getDb, type DevicePresenceRow, type ReadingProgressRow, type ReadingSettingsRow } from "../db.js";
import { AppError } from "../errors.js";
import { publish } from "./events.js";
import { chapterNumber, findChapter, readFramework } from "./framework.js";
import { getCard } from "./lore.js";
import { readChapterBody } from "./manuscript.js";
import {
  MAIN_LINE, assertBookId, assertCardId, assertChapterId, assertLineId, assertRequestId,
  bookFile,
} from "./storage.js";
import { tenantScopeKey } from "../tenant.js";

const DEFAULT_SETTINGS: ReadingSettings = { background: "white", fontSize: 18, lineHeight: 2.05 };
const MAX_CHAT_DRAFT_LENGTH = 8000;
const recentReportSequences = new Map<string, number>();

export type DeviceRestoreTarget =
  | { kind: "position"; position: DevicePosition; chapterNumber: number | null; anchorMissing: boolean }
  | { kind: "directory"; bookId: string; lineId: string; deviceId: string; updatedAt: string }
  | { kind: "shelf"; deviceId: string | null; updatedAt: string | null };

function deviceRow(bookId: string, deviceId: string): DevicePresenceRow | undefined {
  return getDb().prepare("SELECT * FROM device_presence WHERE device_id = ? AND book_id = ?")
    .get(deviceId, bookId) as DevicePresenceRow | undefined;
}

function latestRow(): DevicePresenceRow | undefined {
  return getDb().prepare("SELECT * FROM device_presence ORDER BY updated_at DESC, device_id, book_id LIMIT 1")
    .get() as DevicePresenceRow | undefined;
}

function parseStoredPosition(row: DevicePresenceRow): { position: DevicePosition; anchorCorrupt: boolean } {
  let view = row.view;
  if (!PRESENCE_VIEWS.includes(view as PresenceView)) {
    console.warn("[presence] 设备位置视图异常，已重置", { bookId: row.book_id, deviceId: row.device_id });
    view = "framework";
    getDb().prepare("UPDATE device_presence SET view = ?, anchor_json = NULL WHERE device_id = ? AND book_id = ?")
      .run(view, row.device_id, row.book_id);
  }
  let updatedAt = row.updated_at;
  if (!Number.isFinite(Date.parse(updatedAt))) {
    console.warn("[presence] 设备位置时间戳损坏，已自动重置", { bookId: row.book_id, deviceId: row.device_id });
    updatedAt = new Date(0).toISOString();
    getDb().prepare("UPDATE device_presence SET updated_at = ? WHERE device_id = ? AND book_id = ?")
      .run(updatedAt, row.device_id, row.book_id);
  }
  let anchor: TextAnchor | null = null;
  let anchorCorrupt = false;
  if (row.anchor_json !== null) {
    try {
      anchor = readAnchor(JSON.parse(row.anchor_json));
      if (anchor.chapterId !== row.chapter_id) throw new Error("位置引文与章节不符");
    } catch {
      console.warn("[presence] 设备位置锚点损坏，已重置锚点", { bookId: row.book_id, deviceId: row.device_id });
      getDb().prepare("UPDATE device_presence SET anchor_json = NULL WHERE device_id = ? AND book_id = ?")
        .run(row.device_id, row.book_id);
      anchor = null;
      anchorCorrupt = true;
    }
  }
  return {
    anchorCorrupt,
    position: {
      deviceId: row.device_id,
      bookId: row.book_id,
      lineId: row.line_id,
      view,
      chapterId: row.chapter_id,
      anchor,
      selectedCardId: row.selected_card_id,
      unsentChatText: row.unsent_chat_text,
      updatedAt,
    },
  };
}

function positionOf(row: DevicePresenceRow): DevicePosition {
  return parseStoredPosition(row).position;
}

export function getDevicePosition(bookId: string, deviceId: string): DevicePosition | null {
  const row = deviceRow(assertBookId(bookId), assertRequestId(deviceId));
  return row ? positionOf(row) : null;
}

function hasRegisteredLines(bookId: string): boolean {
  return Boolean(getDb().prepare("SELECT 1 FROM lines WHERE book_id = ? LIMIT 1").get(bookId));
}

function lineIsActive(bookId: string, lineId: string): boolean {
  const row = getDb().prepare("SELECT deleted_at FROM lines WHERE book_id = ? AND id = ?").get(bookId, lineId);
  if (row) return row.deleted_at === null;

  return lineId === MAIN_LINE && !hasRegisteredLines(bookId);
}

function latestActiveLine(bookId: string, deviceId?: string): string | null {
  const own = deviceId === undefined ? undefined : deviceRow(bookId, deviceId);
  if (own && lineIsActive(bookId, own.line_id)) return own.line_id;
  const recent = getDb().prepare(`
    SELECT p.line_id FROM device_presence p
    JOIN lines l ON l.book_id = p.book_id AND l.id = p.line_id
    WHERE p.book_id = ? AND l.deleted_at IS NULL
    ORDER BY p.updated_at DESC, p.device_id LIMIT 1
  `).get(bookId);
  if (recent) return recent.line_id as string;
  const active = getDb().prepare(`
    SELECT id FROM lines WHERE book_id = ? AND deleted_at IS NULL
    ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT 1
  `).get(bookId);
  if (active) return active.id as string;
  return hasRegisteredLines(bookId) ? null : MAIN_LINE;
}

export function resolveBookshelfLine(bookId: string, deviceId?: string): string {
  assertBookId(bookId);
  if (deviceId !== undefined) assertRequestId(deviceId);
  const lineId = latestActiveLine(bookId, deviceId);
  if (!lineId) throw new AppError("line_not_found", "这本书已经没有可打开的剧情线", 404);
  return lineId;
}

async function bookAvailable(bookId: string, lineId: string): Promise<boolean> {
  try {
    return (await stat(bookFile(bookId, lineId))).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new AppError("presence_book_unavailable", "现在读不了这本书的位置，请稍后再试", 500);
  }
}

function readPosition(input: unknown): DevicePositionInput {
  const value = input as Partial<DevicePositionInput> | null;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      typeof value.bookId !== "string" || typeof value.lineId !== "string" ||
      !PRESENCE_VIEWS.includes(value.view as PresenceView) ||
      !(value.chapterId === null || typeof value.chapterId === "string") ||
      !(value.selectedCardId === null || typeof value.selectedCardId === "string") ||
      typeof value.unsentChatText !== "string" || value.unsentChatText.length > MAX_CHAT_DRAFT_LENGTH) {
    throw new AppError("invalid_presence", "位置需要有效的书、剧情线、界面和未发送的对话文字", 400);
  }
  const chapterId = value.chapterId === null ? null : assertChapterId(value.chapterId);
  const anchor = value.anchor === null ? null : readAnchor(value.anchor, "invalid_presence_anchor", "保存位置需要章、原文引文和前后文");
  if (anchor && anchor.chapterId !== chapterId) {
    throw new AppError("invalid_presence_anchor", "位置引文和要记录的章节不一致", 400);
  }
  return {
    bookId: assertBookId(value.bookId),
    lineId: assertLineId(value.lineId),
    view: value.view!,
    chapterId,
    anchor,
    selectedCardId: value.selectedCardId === null ? null : assertCardId(value.selectedCardId),
    unsentChatText: value.unsentChatText,
  };
}

function savePosition(deviceId: string, input: DevicePositionInput, previous: DevicePresenceRow | undefined): DevicePosition {
  const anchorJson = input.anchor ? JSON.stringify(input.anchor) : null;
  if (previous) {
    const existing = positionOf(previous);
    if (existing.lineId === input.lineId && existing.view === input.view && existing.chapterId === input.chapterId &&
        existing.selectedCardId === input.selectedCardId && existing.unsentChatText === input.unsentChatText &&
        (existing.anchor ? JSON.stringify(existing.anchor) : null) === anchorJson) return existing;
  }
  const last = latestRow();
  const parsedLatest = last ? Date.parse(last.updated_at) : 0;
  if (last && !Number.isFinite(parsedLatest)) {
    console.warn("[presence] 全局最近位置时间损坏，已重置", { bookId: last.book_id, deviceId: last.device_id });
    getDb().prepare("UPDATE device_presence SET updated_at = ? WHERE device_id = ? AND book_id = ?")
      .run(new Date(0).toISOString(), last.device_id, last.book_id);
  }
  const latestTime = Number.isFinite(parsedLatest) ? parsedLatest : 0;
  const updatedAt = new Date(Math.max(Date.now(), latestTime + 1)).toISOString();
  const position = { ...input, deviceId, updatedAt };
  getDb().prepare(`
    INSERT INTO device_presence (
      device_id, book_id, line_id, view, chapter_id, anchor_json, selected_card_id, unsent_chat_text, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, book_id) DO UPDATE SET
      line_id = excluded.line_id, view = excluded.view, chapter_id = excluded.chapter_id,
      anchor_json = excluded.anchor_json, selected_card_id = excluded.selected_card_id,
      unsent_chat_text = excluded.unsent_chat_text, updated_at = excluded.updated_at
  `).run(deviceId, input.bookId, input.lineId, input.view, input.chapterId,
    anchorJson, input.selectedCardId, input.unsentChatText, updatedAt);
  return position;
}

function registerReport(deviceId: string, raw: unknown): { key: string; sequence: number } | null {
  const { reporterId, reportSequence } = raw as { reporterId?: unknown; reportSequence?: unknown };
  if (reporterId === undefined && reportSequence === undefined) return null;
  if (typeof reporterId !== "string" || typeof reportSequence !== "number" ||
      !Number.isSafeInteger(reportSequence) || reportSequence < 1) {
    throw new AppError("invalid_presence_report", "位置上报次序不对，请刷新页面再试", 400);
  }
  const key = tenantScopeKey(`${deviceId}:${assertRequestId(reporterId)}`);
  if (reportSequence > (recentReportSequences.get(key) ?? 0)) {
    recentReportSequences.delete(key);
    recentReportSequences.set(key, reportSequence);
  }
  if (recentReportSequences.size > 1024) {
    const oldest = recentReportSequences.keys().next().value;
    if (oldest !== undefined) recentReportSequences.delete(oldest);
  }
  return { key, sequence: reportSequence };
}

export async function setDevicePosition(deviceId: string, raw: unknown): Promise<DevicePosition> {
  assertRequestId(deviceId);
  const input = readPosition(raw);
  const report = registerReport(deviceId, raw);
  const { bookId, lineId } = input;
  const available = await bookAvailable(bookId, lineId);
  const previous = deviceRow(bookId, deviceId);

  if (report && report.sequence < (recentReportSequences.get(report.key) ?? 0)) {
    throw new AppError("presence_report_superseded", "这份位置已有更新的记录", 409);
  }
  if (!lineIsActive(bookId, lineId) ||
      (previous && previous.line_id !== lineId && lineIsActive(bookId, previous.line_id))) {
    throw new AppError("presence_line_changed", "当前设备的剧情线已变化，刚才的位置没有盖过去", 409);
  }
  if (!available) throw new AppError("book_not_found", "这本书已不在书架上，无法记录位置", 404);
  const saved = savePosition(deviceId, input, previous);
  if (saved.updatedAt !== previous?.updated_at) {
    publish(bookId, "presence", { action: "position_changed", lineId }, { type: "device", deviceId });
  }
  return saved;
}

interface DeviceLineOptions {
  fromLineId?: string;
  chapterId?: string;
  view?: PresenceView;
}

export function setDeviceLine(
  bookId: string,
  deviceId: string,
  lineId: string,
  options: DeviceLineOptions = {},
): DevicePosition | null {
  assertBookId(bookId);
  assertRequestId(deviceId);
  assertLineId(lineId);
  if (!lineIsActive(bookId, lineId)) throw new AppError("line_not_found", "这条剧情线已不可用", 404);
  const previous = deviceRow(bookId, deviceId);
  if (options.fromLineId && previous && previous.line_id !== options.fromLineId) return null;
  if (previous?.line_id === lineId && options.chapterId === undefined && options.view === undefined) {
    return positionOf(previous);
  }
  const chapterId = options.chapterId === undefined ? null : assertChapterId(options.chapterId);
  return savePosition(deviceId, {
    bookId, lineId, view: options.view ?? "write", chapterId, anchor: null, selectedCardId: null,
    unsentChatText: previous?.line_id === lineId ? previous.unsent_chat_text : "",
  }, previous);
}

export function migrateLinePositions(bookId: string, fromLineId: string, toLineId: string): DevicePosition[] {
  if (fromLineId === toLineId || !lineIsActive(assertBookId(bookId), assertLineId(toLineId))) {
    throw new AppError("line_not_found", "没有可迁回的剧情线", 409);
  }
  const db = getDb();
  const affected = db.prepare("SELECT * FROM device_presence WHERE book_id = ? AND line_id = ?")
    .all(bookId, assertLineId(fromLineId)) as unknown as DevicePresenceRow[];
  const positions = affected.map((row): DevicePosition => ({
    ...positionOf(row), lineId: toLineId, view: "framework", chapterId: null, anchor: null, selectedCardId: null,
  }));
  db.prepare(`
    UPDATE device_presence SET line_id = ?, view = 'framework', chapter_id = NULL, anchor_json = NULL, selected_card_id = NULL
    WHERE book_id = ? AND line_id = ?
  `).run(toLineId, bookId, fromLineId);
  return positions;
}

export function publishDeviceLineChanged(position: DevicePosition, fromLineId: string): void {
  if (position.lineId === fromLineId) return;
  const { bookId, chapterId, deviceId, lineId, view } = position;
  publish(bookId, "presence", { action: "line_changed", lineId, fromLineId, chapterId, view }, { type: "device", deviceId });
}

export async function resolveDeviceRestore(deviceId: string): Promise<DeviceRestoreTarget> {
  assertRequestId(deviceId);

  const row = latestRow();
  if (!row) return { kind: "shelf", deviceId: null, updatedAt: null };
  const { book_id: bookId, line_id: lineId, device_id: owner, updated_at: updatedAt } = row;
  const shelf: DeviceRestoreTarget = { kind: "shelf", deviceId: owner, updatedAt };
  const activeLine = lineIsActive(bookId, lineId);
  const effectiveLineId = activeLine ? lineId : latestActiveLine(bookId, deviceId);
  if (!effectiveLineId || !(await bookAvailable(bookId, effectiveLineId))) return shelf;
  const directory: DeviceRestoreTarget = { kind: "directory", bookId, lineId: effectiveLineId, deviceId: owner, updatedAt };
  if (!activeLine) return directory;

  const { position, anchorCorrupt } = parseStoredPosition(row);
  let number: number | null = null;
  let anchorMissing = anchorCorrupt;
  if (position.chapterId) {
    const framework = await readFramework(bookId, lineId);
    const chapter = findChapter(framework, position.chapterId);
    if (!chapter || (position.view === "read" && chapter.status !== "done")) return directory;
    number = chapterNumber(framework, position.chapterId);
    if (position.anchor) {
      const body = await readChapterBody(bookId, position.chapterId, lineId);
      anchorMissing = findReadingAnchorOffset(body.text, position.anchor, position.anchor.paragraphIndex) === null;
    }
  }
  if (position.selectedCardId) {
    try {
      await getCard(bookId, position.selectedCardId, lineId);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "card_not_found") throw error;
      return { kind: "position", position: { ...position, selectedCardId: null }, chapterNumber: number, anchorMissing };
    }
  }
  return { kind: "position", position, chapterNumber: number, anchorMissing };
}

export function getReadingProgress(bookId: string, lineId = MAIN_LINE): ReadingProgress | null {
  const row = getDb().prepare(
    "SELECT * FROM reading_progress WHERE book_id = ? AND line_id = ?",
  ).get(bookId, lineId) as ReadingProgressRow | undefined;
  if (!row) return null;
  try {
    const anchor = readAnchor({
      chapterId: row.chapter_id,
      quote: row.quote,
      before: row.before_text,
      after: row.after_text,
    });
    if (!Number.isFinite(Date.parse(row.updated_at))) throw new Error("invalid updated_at");
    return { bookId, lineId, anchor, updatedAt: row.updated_at };
  } catch {
    console.warn("[presence] 阅读进度记录损坏，已自动清理", { bookId, lineId });
    getDb().prepare("DELETE FROM reading_progress WHERE book_id = ? AND line_id = ?").run(bookId, lineId);
    return null;
  }
}

function paragraphOffsets(text: string): Array<{ offset: number; text: string }> {
  let offset = 0;
  const out: Array<{ offset: number; text: string }> = [];
  for (const line of text.split("\n")) {
    if (line.trim()) out.push({ offset, text: line });
    offset += line.length + 1;
  }
  return out;
}

function paragraphIndexForOffset(paragraphs: Array<{ offset: number; text: string }>, offset: number): number {
  let idx = 0;
  for (let i = 0; i < paragraphs.length; i += 1) {
    if (paragraphs[i]!.offset <= offset) idx = i;
    else break;
  }
  return idx;
}

function commonSuffixLength(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n += 1;
  return n;
}

function commonPrefixLength(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

interface ResolvedReadingMatch {
  offset: number;
  exact: boolean;
}

function resolveReadingMatch(
  text: string,
  anchor: TextAnchor,
  preferredParagraphIndex?: number,
): ResolvedReadingMatch | null {
  if (!anchor.quote) return null;
  const occurrences: number[] = [];
  let from = 0;
  while (from < text.length) {
    const offset = text.indexOf(anchor.quote, from);
    if (offset < 0) break;
    occurrences.push(offset);
    from = offset + 1;
  }
  if (occurrences.length === 0) return null;

  const paragraphs = preferredParagraphIndex !== undefined ? paragraphOffsets(text) : null;
  const distancePenalty = (offset: number) =>
    paragraphs ? Math.abs(paragraphIndexForOffset(paragraphs, offset) - preferredParagraphIndex!) : 0;

  const exactMatches: number[] = [];
  for (const offset of occurrences) {
    const right = offset + anchor.quote.length;
    const beforeOk = anchor.before
      ? text.slice(Math.max(0, offset - anchor.before.length), offset) === anchor.before
      : offset === 0;
    const afterOk = anchor.after
      ? text.startsWith(anchor.after, right)
      : right === text.length;
    if (beforeOk && afterOk) exactMatches.push(offset);
  }
  if (exactMatches.length > 0) {
    if (preferredParagraphIndex === undefined || exactMatches.length === 1) {
      return { offset: exactMatches[0]!, exact: true };
    }
    let best = exactMatches[0]!;
    let bestDist = distancePenalty(best);
    for (const offset of exactMatches.slice(1)) {
      const dist = distancePenalty(offset);
      if (dist < bestDist) {
        best = offset;
        bestDist = dist;
      }
    }
    return { offset: best, exact: true };
  }

  let bestOffset = occurrences[0]!;
  let bestScore = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const offset of occurrences) {
    const right = offset + anchor.quote.length;
    const actualBefore = text.slice(Math.max(0, offset - anchor.before.length), offset);
    const actualAfter = text.slice(right, right + anchor.after.length);
    const beforeScore = anchor.before ? commonSuffixLength(actualBefore, anchor.before) : (offset === 0 ? 40 : 0);
    const afterScore = anchor.after ? commonPrefixLength(actualAfter, anchor.after) : (right === text.length ? 40 : 0);
    const score = beforeScore + afterScore;
    const dist = distancePenalty(offset);
    if (score > bestScore || (score === bestScore && dist < bestDist)) {
      bestOffset = offset;
      bestScore = score;
      bestDist = dist;
    }
  }
  return { offset: bestOffset, exact: false };
}

export function findReadingAnchorOffset(
  text: string,
  anchor: TextAnchor,
  preferredParagraphIndex?: number,
): number | null {
  return resolveReadingMatch(text, anchor, preferredParagraphIndex)?.offset ?? null;
}

function readAnchor(
  input: unknown,
  code = "invalid_reading_anchor",
  message = "阅读位置需要章、原文引文和前后文",
): TextAnchor {
  const value = input as Partial<TextAnchor> | null;
  if (!value || typeof value !== "object" ||
      typeof value.chapterId !== "string" || typeof value.quote !== "string" ||
      typeof value.before !== "string" || typeof value.after !== "string" ||
      !value.quote.trim() || value.quote.length > 500 || value.before.length > 40 || value.after.length > 40) {
    throw new AppError(code, message, 400);
  }
  const paragraphIndex = typeof value.paragraphIndex === "number" &&
      Number.isInteger(value.paragraphIndex) && value.paragraphIndex >= 0
    ? value.paragraphIndex
    : undefined;
  return {
    chapterId: assertChapterId(value.chapterId),
    quote: value.quote,
    before: value.before,
    after: value.after,
    ...(paragraphIndex !== undefined ? { paragraphIndex } : {}),
  };
}

function anchorAtOffset(chapterId: string, text: string, start: number, quoteLength: number): TextAnchor {
  const end = start + Math.min(quoteLength, 500);
  return {
    chapterId,
    quote: text.slice(start, end),
    before: text.slice(Math.max(0, start - 40), start),
    after: text.slice(end, end + 40),
  };
}

export async function setReadingProgress(bookId: string, lineId: string, input: unknown): Promise<ReadingProgress> {
  const rawParagraphIndex = (input as { paragraphIndex?: unknown } | null)?.paragraphIndex;
  const preferredParagraphIndex = typeof rawParagraphIndex === "number" &&
      Number.isInteger(rawParagraphIndex) && rawParagraphIndex >= 0
    ? rawParagraphIndex
    : undefined;
  const rawQuote = (input as { quote?: unknown } | null)?.quote;
  const anchor = (preferredParagraphIndex !== undefined && (typeof rawQuote !== "string" || !rawQuote.trim()))
    ? null
    : readAnchor(input);
  const chapterId = anchor ? anchor.chapterId : assertChapterId((input as { chapterId?: unknown })?.chapterId as string);

  const framework = await readFramework(bookId, lineId);
  if (findChapter(framework, chapterId)?.status !== "done") {
    throw new AppError("chapter_not_readable", "这一章还不能阅读，无法记录位置", 404);
  }
  const body = await readChapterBody(bookId, chapterId, lineId);
  let savedAnchor: TextAnchor | null = null;
  if (anchor) {
    const match = resolveReadingMatch(body.text, anchor, preferredParagraphIndex);
    if (match) {
      savedAnchor = match.exact && preferredParagraphIndex === undefined
        ? anchor
        : anchorAtOffset(chapterId, body.text, match.offset, anchor.quote.length);
    }
  }
  if (!savedAnchor) {
    const paragraphs = paragraphOffsets(body.text);
    if (paragraphs.length === 0) {
      throw new AppError("reading_anchor_missing", "这一章还没有可用正文，无法记录位置", 409);
    }
    const targetIdx = Math.min(preferredParagraphIndex ?? 0, paragraphs.length - 1);
    const chosen = paragraphs[targetIdx]!;
    savedAnchor = anchorAtOffset(chapterId, body.text, chosen.offset, chosen.text.length);
  }
  const updatedAt = new Date().toISOString();
  getDb().prepare(`
    INSERT INTO reading_progress (book_id, line_id, chapter_id, quote, before_text, after_text, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(book_id, line_id) DO UPDATE SET chapter_id = excluded.chapter_id, quote = excluded.quote,
      before_text = excluded.before_text, after_text = excluded.after_text, updated_at = excluded.updated_at
  `).run(bookId, lineId, savedAnchor.chapterId, savedAnchor.quote, savedAnchor.before, savedAnchor.after, updatedAt);
  return { bookId, lineId, anchor: savedAnchor, updatedAt };
}

export function getReadingSettings(): ReadingSettings {
  const row = getDb().prepare("SELECT * FROM reading_settings WHERE id = 1").get() as ReadingSettingsRow | undefined;
  if (!row) return { ...DEFAULT_SETTINGS };
  const validBackground = row.background === "white" || row.background === "yellow" || row.background === "dark";
  const validFontSize = typeof row.font_size === "number" && Number.isFinite(row.font_size) && row.font_size >= 14 && row.font_size <= 36;
  const validLineHeight = typeof row.line_height === "number" && Number.isFinite(row.line_height) && row.line_height >= 1.2 && row.line_height <= 3;
  if (validBackground && validFontSize && validLineHeight) {
    return { background: row.background, fontSize: row.font_size, lineHeight: row.line_height };
  }
  console.warn("[presence] 阅读设置损坏，已恢复默认值");
  getDb().prepare(`
    INSERT INTO reading_settings (id, background, font_size, line_height) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET background = excluded.background, font_size = excluded.font_size, line_height = excluded.line_height
  `).run(DEFAULT_SETTINGS.background, DEFAULT_SETTINGS.fontSize, DEFAULT_SETTINGS.lineHeight);
  return { ...DEFAULT_SETTINGS };
}

export function setReadingSettings(input: unknown): ReadingSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AppError("invalid_reading_settings", "请填写阅读设置", 400);
  }
  const value = input as Record<string, unknown>;
  const previous = getReadingSettings();
  const background = Object.hasOwn(value, "background") ? value.background : previous.background;
  const fontSize = Object.hasOwn(value, "fontSize") ? value.fontSize : previous.fontSize;
  const lineHeight = Object.hasOwn(value, "lineHeight") ? value.lineHeight : previous.lineHeight;
  if (background !== "white" && background !== "yellow" && background !== "dark") {
    throw new AppError("invalid_reading_settings", "背景只能选择白色、护眼黄或深色", 400);
  }
  if (typeof fontSize !== "number" || !Number.isFinite(fontSize) || fontSize < 14 || fontSize > 36) {
    throw new AppError("invalid_reading_settings", "字号须在 14 至 36 之间", 400);
  }
  if (typeof lineHeight !== "number" || !Number.isFinite(lineHeight) || lineHeight < 1.2 || lineHeight > 3) {
    throw new AppError("invalid_reading_settings", "行距须在 1.2 至 3 之间", 400);
  }
  getDb().prepare(`
    INSERT INTO reading_settings (id, background, font_size, line_height) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET background = excluded.background, font_size = excluded.font_size, line_height = excluded.line_height
  `).run(background, fontSize, lineHeight);
  return { background, fontSize, lineHeight };
}
