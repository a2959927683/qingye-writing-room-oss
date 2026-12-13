import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { BOOK_LIMITS, type BookConfirmMode, type BookSettings, type BookSummary } from "../../../shared/types.js";
import { countPendingProposals, getSetting, setSetting } from "../db.js";
import { AppError, isAppError } from "../errors.js";
import { bookTemplateFile, getBookTemplate, readBookRecordGenre, readStoredBookMetadata, resolveTemplateForBook } from "./book-template.js";
import { PREFERENCES_MAX_LENGTH, appendPreferenceLine, normalizePreferenceText } from "./book-style.js";
import { initializeStoryLine } from "./lines.js";
import { allChapters, readFramework, writeFramework } from "./framework.js";
import { GENRE_TEMPLATE_PATH, NOVEL_TEMPLATE, getTemplate, type GenreTemplate } from "./genres.js";
import { countCards, initializeLore } from "./lore.js";
import { MAIN_LINE, assertBookId, assertLineId, assertLineWritable, bookDir, bookExists, defaultLineOf, effectiveBookLine, bookFile, commitBook, ensureBookRepo, getStoredOfficialLineId, isLineActive, lineDir, listBookIds, readJsonFileResult, withBookLock, withLineLock, writeJsonFile, type BookFile, type JsonFileReadResult } from "./storage.js";
import { createFileSignatureCache } from "./file-cache.js";
import { publish } from "./events.js";

export { getBookTemplate, readBookTemplateSnapshot } from "./book-template.js";
export type { BookConfirmMode, BookSettings } from "../../../shared/types.js";

type SetupValue = string | number;
export type BookRecord = Omit<BookFile, "genre"> & {
  genre: string;
  templateVersion: number;
  setup: Record<string, SetupValue>;
  corrupt?: boolean;
  repairNotice?: string;
  corruptRaw?: string;
};

export interface CreateBookInput {
  title?: string;
  synopsis?: string;
  genre?: string;
  setup?: Record<string, unknown>;
  id?: string;
  template?: GenreTemplate;
}

const bookSettingsCache = createFileSignatureCache<JsonFileReadResult<unknown>>();

export interface BookSummaryDetails extends BookSummary {
  genreId: string;
  genreName: string;
  templateVersion: number;
  pendingLoreCount: number;
  corrupt?: boolean;
  repairNotice?: string;
}

export function newBookId(): string {
  return `book_${randomBytes(8).toString("hex")}`;
}

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "";
}

function boundedText(value: unknown, max: number, label: string, code: string): string {
  const text = cleanText(value);
  if (text.length > max) {
    throw new AppError(code, `${label}最多 ${max} 字，这次有 ${text.length} 字，删短一点再保存`, 400);
  }
  return text;
}

export function normalizeBookSetup(input: CreateBookInput): {
  title: string;
  synopsis: string;
  setup: Record<string, SetupValue>;
  template: GenreTemplate;
} {
  const template = input.template ?? getTemplate(input.genre || undefined);
  const title = boundedText(
    cleanText(input.title).replace(/[《》]/g, "").replace(/\s+/g, " "),
    BOOK_LIMITS.title,
    "书名",
    "title_too_long",
  );
  const synopsis = boundedText(input.synopsis, BOOK_LIMITS.synopsis, "一句梗概", "synopsis_too_long");
  const setup: Record<string, SetupValue> = {};
  for (const field of template.setupFields) {
    const raw = input.setup?.[field.id];
    if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) continue;
    if (field.type === "number") {
      const number = typeof raw === "string" ? Number(raw) : raw;
      if (typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 10000) {
        throw new AppError("invalid_setup_number", `${field.label}请填 1 到 10000 之间的整数`, 400);
      }
      setup[field.id] = number;
      continue;
    }
    if (typeof raw !== "string") {
      throw new AppError("invalid_setup_text", `${field.label}请填写文字`, 400);
    }
    setup[field.id] = boundedText(raw, 100, field.label, "setup_field_too_long");
  }
  return { title, synopsis, setup, template };
}

export function synopsisForDraft(seed: ReturnType<typeof normalizeBookSetup>): string {
  return [
    seed.synopsis,
    ...seed.template.setupFields.flatMap((field) => {
      const value = seed.setup[field.id];
      return value === undefined ? [] : [`${field.label}：${value}`];
    }),
  ].filter(Boolean).join("\n");
}

export async function createBookRecord(input: CreateBookInput): Promise<BookRecord> {
  const seed = normalizeBookSetup(input);
  const hint = seed.synopsis || String(seed.setup.subject ?? Object.values(seed.setup)[0] ?? "");
  const short = hint.replace(/\s+/g, " ").trim();
  const fallbackTitle = short.length > 12 ? `${short.slice(0, 12)}…` : short || "未命名作品";
  const now = new Date().toISOString();
  const book: BookRecord = {
    id: input.id ?? newBookId(),
    title: seed.title || fallbackTitle,
    genre: seed.template.id,
    templateVersion: seed.template.version,
    synopsis: seed.synopsis || synopsisForDraft(seed),
    setup: seed.setup,
    createdAt: now,
    lastOpenedAt: now,
    defaultLineId: MAIN_LINE,
  };
  return withLineLock(book.id, MAIN_LINE, async () => {
    if (await bookDirectoryExists(book.id)) {
      throw new AppError("book_already_exists", "这本书已经建好了", 409);
    }
    await ensureBookRepo(book.id);
    await writeFramework(book.id, { parts: [] }, MAIN_LINE);
    await initializeLore(book.id, MAIN_LINE);
    await writeJsonFile(bookSettingsFile(book.id, MAIN_LINE), defaultSettings(seed.template));
    await writeJsonFile(bookTemplateFile(book.id, MAIN_LINE), seed.template);
    await writeJsonFile(bookFile(book.id, MAIN_LINE), book);
    await commitBook(
      book.id,
      ["book.json", "framework.json", "lore/cards/.gitkeep", BOOK_SETTINGS_PATH, GENRE_TEMPLATE_PATH],
      "新建书",
      MAIN_LINE,
    );
    initializeStoryLine(book.id, book.createdAt);
    return book;
  });
}

function validSetupMap(raw: unknown): { setup: Record<string, SetupValue>; valid: boolean } {
  if (raw === undefined) return { setup: {}, valid: true };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { setup: {}, valid: false };
  const setup: Record<string, SetupValue> = {};
  let valid = true;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || (typeof value === "number" && Number.isFinite(value))) {
      setup[key] = value;
    } else {
      valid = false;
    }
  }
  return { setup, valid };
}

function degradedBookRecord(
  bookId: string,
  lineId: string,
  raw: string,
  repairNotice: string,
): BookRecord {
  const fallbackAt = new Date(0).toISOString();
  return {
    id: bookId,
    title: "信息损坏的书",
    genre: NOVEL_TEMPLATE.id,
    templateVersion: NOVEL_TEMPLATE.version,
    synopsis: "",
    setup: {},
    createdAt: fallbackAt,
    lastOpenedAt: fallbackAt,
    defaultLineId: lineId,
    corrupt: true,
    repairNotice,
    corruptRaw: raw,
  };
}

export async function getBookFile(
  bookId: string,
  lineId?: string,
): Promise<BookRecord> {
  const resolvedLine = lineId ?? await defaultLineOf(bookId);
  const read = await readStoredBookMetadata(bookId, resolvedLine);
  if (!read.ok) {
    if (read.reason === "missing") throw new AppError("content_missing", "这本书的信息不存在，可能被移动或删除了", 404);
    return degradedBookRecord(bookId, resolvedLine, read.raw, "这本书的信息文件格式损坏，已暂按安全默认值显示；原文件仍保留在磁盘上。");
  }
  return parseBookRecordFromValue(bookId, resolvedLine, read);
}

async function parseBookRecordFromValue(
  bookId: string,
  resolvedLine: string,
  read: { ok: true; value: unknown; raw: string },
): Promise<BookRecord> {
  if (!read.value || typeof read.value !== "object" || Array.isArray(read.value)) {
    return degradedBookRecord(
      bookId,
      resolvedLine,
      read.raw,
      "这本书的信息格式不对，已暂按安全默认值显示；原文件仍保留在磁盘上。",
    );
  }
  const book = read.value as Record<string, unknown>;
  const badFields: string[] = [];
  if (book.id !== bookId) badFields.push("书编号");
  const title = typeof book.title === "string" && book.title.trim()
    ? book.title
    : (badFields.push("书名"), "信息损坏的书");

  const template = await readBookRecordGenre(bookId, resolvedLine, book);
  if (!template) badFields.push("文体");
  const genre = template?.id ?? NOVEL_TEMPLATE.id;
  const templateVersion = template?.version ?? NOVEL_TEMPLATE.version;

  const synopsis = typeof book.synopsis === "string"
    ? book.synopsis
    : (book.synopsis === undefined ? "" : (badFields.push("梗概"), ""));
  const setupParsed = validSetupMap(book.setup);
  if (!setupParsed.valid) badFields.push("文体设定");
  const fallbackAt = new Date(0).toISOString();
  const createdAt = typeof book.createdAt === "string" && book.createdAt
    ? book.createdAt
    : (badFields.push("创建时间"), fallbackAt);
  const lastOpenedAt = typeof book.lastOpenedAt === "string" && book.lastOpenedAt
    ? book.lastOpenedAt
    : (book.lastOpenedAt === undefined ? createdAt : (badFields.push("最近打开时间"), createdAt));
  const defaultLineId = typeof book.defaultLineId === "string" && book.defaultLineId
    ? book.defaultLineId
    : MAIN_LINE;

  const record: BookRecord = {
    id: bookId,
    title,
    genre,
    templateVersion,
    synopsis,
    setup: setupParsed.setup,
    createdAt,
    lastOpenedAt,
    defaultLineId,
  };
  if (badFields.length > 0) {
    return {
      ...record,
      corrupt: true,
      repairNotice: `这本书的信息中有字段损坏（${badFields.join("、")}），已暂按安全默认值显示；原文件仍保留在磁盘上。`,
      corruptRaw: read.raw,
    };
  }
  return record;
}

function lastOpenedKey(bookId: string, lineId: string): string {
  return `book.opened:${bookId}:${lineId}`;
}

export async function touchBook(bookId: string, lineId: string = MAIN_LINE): Promise<BookRecord> {
  const book = await getBookFile(bookId, lineId);
  const key = lastOpenedKey(bookId, lineId);
  const lastOpenedAt = getSetting(key) ?? book.lastOpenedAt;
  const last = Date.parse(lastOpenedAt);
  if (Number.isFinite(last) && Date.now() - last < 60_000) return { ...book, lastOpenedAt };
  const now = new Date().toISOString();
  setSetting(key, now);
  return { ...book, lastOpenedAt: now };
}

export async function summaryOf(
  book: BookRecord | BookFile,
  lineId?: string,
  deviceId?: string,
): Promise<BookSummaryDetails> {
  lineId ??= resolveBookshelfLine(book.id, deviceId);
  const framework = await readFramework(book.id, lineId);
  const chapters = allChapters(framework);
  const template = await resolveTemplateForBook(book, lineId);
  const corrupt = "corrupt" in book && book.corrupt ? true : undefined;
  const repairNotice = "repairNotice" in book ? book.repairNotice : undefined;
  return {
    id: book.id,
    title: book.title,
    genre: template.id,
    genreId: template.id,
    genreName: template.name,
    templateVersion: template.version,
    synopsis: book.synopsis,
    activeLineId: lineId,
    officialLineId: getStoredOfficialLineId(book.id),
    createdAt: book.createdAt,
    lastOpenedAt: getSetting(lastOpenedKey(book.id, lineId)) ?? book.lastOpenedAt,
    approvedLoreCount: await countCards(book.id, lineId),
    pendingLoreCount: countPendingProposals(book.id, lineId, "lore"),
    pendingDraftCount: countPendingProposals(book.id, lineId),
    pendingFrameworkCount: countPendingProposals(book.id, lineId, "framework_part"),
    chapterCount: chapters.length,
    doneChapterCount: chapters.filter((chapter) => chapter.status === "done").length,
    ...(corrupt ? { corrupt, repairNotice } : {}),
  };
}

export async function getBookSummary(
  bookId: string,
  touch = false,
  lineId?: string,
  deviceId?: string,
): Promise<BookSummaryDetails> {
  lineId ??= resolveBookshelfLine(bookId, deviceId);
  const book = touch ? await touchBook(bookId, lineId) : await getBookFile(bookId, lineId);
  return summaryOf(book, lineId);
}

export async function listBooks(deviceId?: string): Promise<BookSummaryDetails[]> {
  const ids = await listBookIds();
  const summaries = await Promise.all(ids.map(async (id) => {
    if (!(await bookDirectoryExists(id))) return null;
    try {
      return await getBookSummary(id, false, undefined, deviceId);
    } catch (error) {
      if (isAppError(error) && (error.code === "framework_corrupt" || error.code === "book_corrupt" || error.code === "content_corrupt")) {
        const lineId = resolveBookshelfLine(id, deviceId);
        const book = await getBookFile(id, lineId);
        const template = await resolveTemplateForBook(book, lineId);
        return {
          id: book.id,
          title: book.title,
          genre: template.id,
          genreId: template.id,
          genreName: template.name,
          templateVersion: template.version,
          synopsis: book.synopsis,
          activeLineId: lineId,
          officialLineId: getStoredOfficialLineId(book.id),
          createdAt: book.createdAt,
          lastOpenedAt: getSetting(lastOpenedKey(book.id, lineId)) ?? book.lastOpenedAt,
          approvedLoreCount: await countCards(book.id, lineId),
          pendingLoreCount: countPendingProposals(book.id, lineId, "lore"),
          pendingDraftCount: countPendingProposals(book.id, lineId),
          pendingFrameworkCount: countPendingProposals(book.id, lineId, "framework_part"),
          chapterCount: 0,
          doneChapterCount: 0,
          corrupt: true,
          repairNotice: book.repairNotice ?? error.message,
        };
      }
      throw error;
    }
  }));
  return summaries
    .filter((book): book is BookSummaryDetails => book !== null)
    .sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
}

export function resolveBookshelfLine(bookId: string, deviceId?: string): string {
  const lineId = effectiveBookLine(bookId, deviceId);
  if (!lineId) throw new AppError("book_line_missing", "这本书没有可用的剧情线", 404);
  return lineId;
}

export function getOfficialLine(bookId: string): string | null {
  return getStoredOfficialLineId(bookId);
}

export function writeOfficialLineSetting(bookId: string, lineId: string | null): void {
  const cleanBook = assertBookId(bookId);
  setSetting(`book.official_line:${cleanBook}`, lineId ? assertLineId(lineId) : "");
}

export async function setOfficialLine(bookId: string, lineId: string): Promise<BookSummaryDetails> {
  const cleanLine = assertLineId(lineId);
  return withBookLock(bookId, async () => {
    if (!isLineActive(bookId, cleanLine)) {
      throw new AppError("target_line_deleted", "这条剧情线不存在或已删除，不能设为正式版", 404);
    }
    writeOfficialLineSetting(bookId, cleanLine);
    publish(bookId, "line", { action: "official_changed", officialLineId: cleanLine }, { type: "book" });
    return getBookSummary(bookId, false, cleanLine);
  });
}

export function bookDirectoryExists(bookId: string): Promise<boolean> {
  return bookExists(bookId);
}

export async function bookDirectory(bookId: string): Promise<string> {
  return bookDir(bookId);
}

export const BOOK_SETTINGS_PATH = "book-settings.json";

function bookSettingsFile(bookId: string, lineId: string): string {
  return path.join(lineDir(bookId, lineId), BOOK_SETTINGS_PATH);
}

type NormalizedBookSettings = BookSettings & {
  confirmMode: BookConfirmMode;
  prewriteEnabled: boolean;
};

function defaultSettings(template: GenreTemplate): NormalizedBookSettings {
  return {
    styleSample: "",
    styleNotes: "",
    bannedWords: [...template.defaultBannedWords],
    preferences: "",
    targetWords: template.defaultChapterWords,
    lookahead: 3,
    reviewStrictness: "medium",
    repeatWindow: 5,
    contextLimit: 30000,
    largeEditThreshold: 0.02,
    confirmMode: "checklist",
    prewriteEnabled: true,
  };
}

function boundedNumber(
  value: unknown,
  label: string,
  min: number,
  max: number,
  integer = true,
): number {
  if (
    typeof value !== "number" || !Number.isFinite(value) ||
    (integer && !Number.isInteger(value)) || value < min || value > max
  ) {
    throw new AppError("invalid_book_setting", `${label}请填 ${min} 到 ${max} 之间的${integer ? "整数" : "数字"}`, 400);
  }
  return value;
}

function settingText(value: unknown, max: number, label: string): string {
  if (typeof value !== "string") throw new AppError("invalid_book_setting", `${label}请填写文字`, 400);
  return boundedText(value, max, label, "book_setting_too_long");
}

const BOOK_SETTING_KEYS = [
  "styleSample",
  "styleNotes",
  "bannedWords",
  "preferences",
  "targetWords",
  "lookahead",
  "reviewStrictness",
  "repeatWindow",
  "contextLimit",
  "largeEditThreshold",
  "confirmMode",
  "prewriteEnabled",
] as const;

export type BookSettingsView = NormalizedBookSettings & {
  version: string;
  corrupt?: boolean;
  repairNotice?: string;
  corruptRaw?: string;
};

function validateBookSettingField<K extends keyof NormalizedBookSettings>(
  key: K,
  value: unknown,
): NormalizedBookSettings[K] {
  switch (key) {
    case "styleSample":
      return settingText(value, 12000, "范文片段") as NormalizedBookSettings[K];
    case "styleNotes":
      return settingText(value, 4000, "风格说明") as NormalizedBookSettings[K];
    case "preferences":
      return settingText(value, PREFERENCES_MAX_LENGTH, "写作偏好") as NormalizedBookSettings[K];
    case "bannedWords":
      if (!Array.isArray(value) || value.length > 200) {
        throw new AppError("invalid_book_setting", "禁用词请逐条填写，最多 200 条", 400);
      }
      return [...new Set(value.map((word) => settingText(word, 100, "每条禁用词")).filter(Boolean))] as NormalizedBookSettings[K];
    case "reviewStrictness":
      if (value !== "low" && value !== "medium" && value !== "high") {
        throw new AppError("invalid_book_setting", "审稿严格度请选择低、中或高", 400);
      }
      return value as NormalizedBookSettings[K];
    case "targetWords":
      return boundedNumber(value, "每章目标字数", 100, 20000) as NormalizedBookSettings[K];
    case "lookahead":
      return boundedNumber(value, "后续章纲数", 0, 20) as NormalizedBookSettings[K];
    case "repeatWindow":
      return boundedNumber(value, "重复检测窗口", 1, 30) as NormalizedBookSettings[K];
    case "contextLimit":
      return boundedNumber(value, "资料包上限", 1000, 200000) as NormalizedBookSettings[K];
    case "largeEditThreshold":
      return boundedNumber(value, "大改阈值", 0, 1, false) as NormalizedBookSettings[K];
    case "confirmMode":
      if (value === undefined) return "checklist" as NormalizedBookSettings[K];
      if (value !== "checklist" && value !== "auto_with_checkpoint") {
        throw new AppError("invalid_book_setting", "确认档位请选择先看再采纳或自动采纳并留存档点", 400);
      }
      return value as NormalizedBookSettings[K];
    case "prewriteEnabled":
      if (value === undefined) return true as NormalizedBookSettings[K];
      if (typeof value !== "boolean") {
        throw new AppError("invalid_book_setting", "提前写下一章开关请填写布尔值", 400);
      }
      return value as NormalizedBookSettings[K];
  }
}

const SETTING_LABELS: Record<keyof NormalizedBookSettings, string> = {
  styleSample: "范文片段",
  styleNotes: "风格说明",
  bannedWords: "禁用词",
  preferences: "写作偏好",
  targetWords: "每章目标字数",
  lookahead: "后续章纲数",
  reviewStrictness: "审稿严格度",
  repeatWindow: "重复检测窗口",
  contextLimit: "资料包上限",
  largeEditThreshold: "大改阈值",
  confirmMode: "确认档位",
  prewriteEnabled: "后台预写下一章",
};

function normalizeSettings(settings: BookSettings): NormalizedBookSettings {
  return {
    styleSample: validateBookSettingField("styleSample", settings.styleSample),
    styleNotes: validateBookSettingField("styleNotes", settings.styleNotes),
    bannedWords: validateBookSettingField("bannedWords", settings.bannedWords),
    preferences: validateBookSettingField("preferences", settings.preferences),
    targetWords: validateBookSettingField("targetWords", settings.targetWords),
    lookahead: validateBookSettingField("lookahead", settings.lookahead),
    reviewStrictness: validateBookSettingField("reviewStrictness", settings.reviewStrictness),
    repeatWindow: validateBookSettingField("repeatWindow", settings.repeatWindow),
    contextLimit: validateBookSettingField("contextLimit", settings.contextLimit),
    largeEditThreshold: validateBookSettingField("largeEditThreshold", settings.largeEditThreshold),
    confirmMode: validateBookSettingField("confirmMode", settings.confirmMode),
    prewriteEnabled: validateBookSettingField("prewriteEnabled", settings.prewriteEnabled),
  };
}

function settingsVersion(settings: NormalizedBookSettings): BookSettingsView {
  return {
    ...settings,
    version: createHash("sha256").update(JSON.stringify(settings)).digest("hex").slice(0, 16),
  };
}

function assignBookSetting<K extends keyof NormalizedBookSettings>(
  target: NormalizedBookSettings,
  key: K,
  value: NormalizedBookSettings[K],
): void {
  target[key] = value;
}

function setValidatedSetting<K extends keyof NormalizedBookSettings>(
  target: NormalizedBookSettings,
  key: K,
  raw: unknown,
): void {
  assignBookSetting(target, key, validateBookSettingField(key, raw));
}

export async function getBookSettings(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<BookSettingsView> {
  const file = bookSettingsFile(bookId, lineId);
  const tpl = await getBookTemplate(bookId, lineId);
  const defaults = defaultSettings(tpl);
  const read = await bookSettingsCache.getOrLoad(file, () => readJsonFileResult<unknown>(file, "本书设置"));
  if (!read.ok) {
    if (read.reason === "missing") return settingsVersion(defaults);
    return { ...settingsVersion(defaults), corrupt: true, repairNotice: "本书设置文件格式损坏，已暂按默认值使用；原文件仍保留在磁盘上，可在这里修改并保存以修复。", corruptRaw: read.raw };
  }
  if (!read.value || typeof read.value !== "object" || Array.isArray(read.value)) {
    return { ...settingsVersion(defaults), corrupt: true, repairNotice: "本书设置格式不对，已暂按默认值使用；原文件仍保留在磁盘上，可在这里修改并保存以修复。", corruptRaw: read.raw };
  }
  const saved = read.value as Record<string, unknown>;
  const repaired: NormalizedBookSettings = { ...defaults };
  const badFields: string[] = [];
  for (const key of BOOK_SETTING_KEYS) {
    if (!Object.hasOwn(saved, key) || saved[key] === undefined) continue;
    try { setValidatedSetting(repaired, key, saved[key]); } catch { badFields.push(SETTING_LABELS[key]); }
  }
  const versioned = settingsVersion(repaired);
  if (badFields.length === 0) return versioned;
  return { ...versioned, corrupt: true, repairNotice: `本书设置中有字段损坏或超出范围（${badFields.join("、")}），已暂按默认值使用；原文件仍保留在磁盘上，可在这里修改并保存以修复。`, corruptRaw: read.raw };
}

export async function saveBookSettings(
  bookId: string,
  patch: Partial<BookSettings> & { version?: string },
  lineId: string = MAIN_LINE,
  options: { commit?: boolean } = {},
): Promise<BookSettingsView> {
  const current = await getBookSettings(bookId, lineId);
  const { version, corrupt } = current;
  if (patch.version !== undefined && patch.version !== version) {
    throw new AppError("version_conflict", "本书设置在别处改过了，重新载入后再保存", 409);
  }
  const merged: NormalizedBookSettings = {
    styleSample: current.styleSample,
    styleNotes: current.styleNotes,
    bannedWords: current.bannedWords,
    preferences: current.preferences,
    targetWords: current.targetWords,
    lookahead: current.lookahead,
    reviewStrictness: current.reviewStrictness,
    repeatWindow: current.repeatWindow,
    contextLimit: current.contextLimit,
    largeEditThreshold: current.largeEditThreshold,
    confirmMode: current.confirmMode,
    prewriteEnabled: current.prewriteEnabled,
  };
  for (const key of BOOK_SETTING_KEYS) {
    const patchValue = patch[key];
    if (patchValue !== undefined) {
      assignBookSetting(merged, key, patchValue as NormalizedBookSettings[typeof key]);
    }
  }
  const updated = normalizeSettings(merged);
  const result = settingsVersion(updated);
  if (!corrupt && result.version === version) return result;
  await writeJsonFile(bookSettingsFile(bookId, lineId), updated);
  if (options.commit !== false) {
    await commitBook(bookId, [BOOK_SETTINGS_PATH], "修改本书设置", lineId);
    publish(bookId, "settings", { lineId });
  }
  return result;
}

export async function appendBookPreference(
  bookId: string,
  reason: string,
  lineId: string = MAIN_LINE,
): Promise<{ added: boolean; preferences: string }> {
  assertBookId(bookId);
  assertLineId(lineId);
  if (typeof reason !== "string" || !normalizePreferenceText(reason)) {
    const current = await getBookSettings(bookId, lineId);
    return { added: false, preferences: current.preferences };
  }
  return withLineLock(bookId, lineId, async () => {
    assertLineWritable(bookId, lineId);
    const current = await getBookSettings(bookId, lineId);
    if (current.corrupt) {
      throw new AppError(
        "book_settings_corrupt",
        current.repairNotice ?? "本书设置文件已损坏，请先到「本书设置」页面修复后再追加写作偏好",
        422,
      );
    }
    const merged = appendPreferenceLine(current.preferences, reason);
    if (!merged.added) {
      return { added: false, preferences: current.preferences };
    }
    if (merged.preferences.length > PREFERENCES_MAX_LENGTH) {
      throw new AppError(
        "book_setting_too_long",
        `写作偏好最多 ${PREFERENCES_MAX_LENGTH} 字，加上这一条将有 ${merged.preferences.length} 字，请先到「本书设置」精简后再保存`,
        400,
      );
    }
    const saved = await saveBookSettings(
      bookId,
      { version: current.version, preferences: merged.preferences },
      lineId,
    );
    return { added: true, preferences: saved.preferences };
  });
}
