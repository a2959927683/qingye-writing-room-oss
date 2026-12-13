import { randomBytes } from "node:crypto";
import path from "node:path";
import type {
  CorruptForeshadowingRecord,
  ForeshadowingItem,
  ForeshadowingListResponse,
  ForeshadowingStatus,
  Framework,
} from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { readFileIfExists, writeFileAtomic } from "../git.js";
import { allChapters, chapterNumber, findChapter, readFramework } from "./framework.js";
import { NOVEL_TEMPLATE, getTemplate, normalizeGenreSnapshot, type GenreTemplate } from "./genres.js";
import { publish } from "./events.js";
import { MAIN_LINE, commitBook, lineDir, withLineLock } from "./storage.js";

async function readLineFile(bookId: string, relPath: string, lineId: string): Promise<string | null> {
  return readFileIfExists(path.join(lineDir(bookId, lineId), relPath));
}

async function writeLineFile(bookId: string, relPath: string, content: string, lineId: string): Promise<void> {
  await writeFileAtomic(path.join(lineDir(bookId, lineId), relPath), content);
}

export const FORESHADOWING_FILE = "foreshadowing.json";
const GENRE_TEMPLATE_PATH = "genre-template.json";
const DEFAULT_REMIND_AFTER = 5;
const FORESHADOWING_ID_RE = /^fsh_[a-zA-Z0-9_-]{4,64}$/;

export interface StoredForeshadowingRecord {
  id: string;
  title: string;
  content: string;
  plantedChapterId: string;
  plannedPayoffChapterId: string | null;
  remindAfterChapters: number;
  resolvedChapterId: string | null;
  status: ForeshadowingStatus;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateForeshadowingInput {
  id?: string;
  title: string;
  content?: string;
  plantedChapterId: string;
  plannedPayoffChapterId?: string | null;
  remindAfterChapters?: number;
  note?: string;
}

export interface UpdateForeshadowingInput {
  title?: string;
  content?: string;
  plantedChapterId?: string;
  plannedPayoffChapterId?: string | null;
  remindAfterChapters?: number;
  resolvedChapterId?: string | null;
  status?: ForeshadowingStatus;
  note?: string;
}

export type ForeshadowingProposalAction =
  | {
      action: "add";
      id?: string;
      title: string;
      content?: string;
      plantedChapterId: string;
      plannedPayoffChapterId?: string | null;
      remindAfterChapters?: number;
      note?: string;
    }
  | {
      action: "update" | "resolve";
      id: string;
      title?: string;
      content?: string;
      plantedChapterId?: string;
      plannedPayoffChapterId?: string | null;
      remindAfterChapters?: number;
      resolvedChapterId?: string | null;
      status?: ForeshadowingStatus;
      note?: string;
    }
  | {
      action: "delete";
      id: string;
    };

interface RawSlot {
  recordIndex?: number;
  raw: unknown;
}

interface ReadRawResult {
  records: StoredForeshadowingRecord[];
  slots: RawSlot[] | null;
  corrupt: CorruptForeshadowingRecord[];
  corruptFileError?: string;
}

function now(): string {
  return new Date().toISOString();
}

export function newForeshadowingId(): string {
  return `fsh_${randomBytes(8).toString("hex")}`;
}

export function assertForeshadowingId(id: string): string {
  const clean = typeof id === "string" ? id.trim() : "";
  if (!FORESHADOWING_ID_RE.test(clean)) {
    throw new AppError("invalid_foreshadowing_id", "伏笔记录编号格式无效", 400);
  }
  return clean;
}

function cleanText(raw: unknown, maxLen: number): string {
  return typeof raw === "string" ? raw.trim().slice(0, maxLen) : "";
}

function cleanOptionalId(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 80) : null;
}

function normalizeRemindAfter(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === "") return DEFAULT_REMIND_AFTER;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  if (rounded < 1 || rounded > 100) return null;
  return rounded;
}

function isValidStatus(value: unknown): value is ForeshadowingStatus {
  return value === "open" || value === "resolved" || value === "abandoned";
}

function safeJsonPreview(entry: unknown): string {
  try {
    return JSON.stringify(entry);
  } catch {
    return String(entry);
  }
}

export async function readBookForeshadowingTemplate(
  bookId: string,
  lineId = MAIN_LINE,
): Promise<GenreTemplate> {
  const snapshotRaw = await readLineFile(bookId, GENRE_TEMPLATE_PATH, lineId);
  if (snapshotRaw !== null) {
    try {
      const normalized = normalizeGenreSnapshot(JSON.parse(snapshotRaw));
      if (normalized) return normalized;
    } catch {

    }
  }
  const bookRaw = await readLineFile(bookId, "book.json", lineId);
  if (bookRaw !== null) {
    try {
      const parsed = JSON.parse(bookRaw) as { genre?: unknown };
      if (typeof parsed.genre === "string" && parsed.genre.trim()) {
        return getTemplate(parsed.genre);
      }
    } catch {

    }
  }
  return NOVEL_TEMPLATE;
}

function parseEntry(entry: unknown, index: number):
  | { ok: true; record: StoredForeshadowingRecord }
  | { ok: false; corrupt: CorruptForeshadowingRecord } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return {
      ok: false,
      corrupt: {
        corrupt: true,
        index,
        raw: safeJsonPreview(entry),
        reason: "伏笔记录不是有效对象",
      },
    };
  }
  const obj = entry as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const title = cleanText(obj.title, 120);
  const plantedChapterId = cleanText(obj.plantedChapterId, 80);
  const status = obj.status;
  const remindAfter = normalizeRemindAfter(obj.remindAfterChapters);
  if (!FORESHADOWING_ID_RE.test(id)) {
    return {
      ok: false,
      corrupt: {
        corrupt: true,
        index,
        ...(id ? { id } : {}),
        raw: safeJsonPreview(entry),
        reason: "伏笔编号无效或缺失",
      },
    };
  }
  if (!title) {
    return {
      ok: false,
      corrupt: {
        corrupt: true,
        index,
        id,
        raw: safeJsonPreview(entry),
        reason: "伏笔标题为空或格式无效",
      },
    };
  }
  if (!plantedChapterId) {
    return {
      ok: false,
      corrupt: {
        corrupt: true,
        index,
        id,
        raw: safeJsonPreview(entry),
        reason: "缺少埋设章 ID",
      },
    };
  }
  if (!isValidStatus(status)) {
    return {
      ok: false,
      corrupt: {
        corrupt: true,
        index,
        id,
        raw: safeJsonPreview(entry),
        reason: "伏笔状态值无效",
      },
    };
  }
  if (remindAfter === null) {
    return {
      ok: false,
      corrupt: {
        corrupt: true,
        index,
        id,
        raw: safeJsonPreview(entry),
        reason: "提醒间隔章数须为 1–100 的数字",
      },
    };
  }
  const createdAt = cleanText(obj.createdAt, 64) || now();
  const updatedAt = cleanText(obj.updatedAt, 64) || createdAt;
  return {
    ok: true,
    record: {
      id,
      title,
      content: cleanText(obj.content, 2000),
      plantedChapterId,
      plannedPayoffChapterId: cleanOptionalId(obj.plannedPayoffChapterId),
      remindAfterChapters: remindAfter,
      resolvedChapterId: status === "resolved" ? cleanOptionalId(obj.resolvedChapterId) : cleanOptionalId(obj.resolvedChapterId),
      status,
      note: cleanText(obj.note, 2000),
      createdAt,
      updatedAt,
    },
  };
}

async function readRawForeshadowing(bookId: string, lineId: string): Promise<ReadRawResult> {
  const raw = await readLineFile(bookId, FORESHADOWING_FILE, lineId);
  if (raw === null) {
    return { records: [], slots: [], corrupt: [] };
  }
  if (!raw.trim()) {
    return { records: [], slots: [], corrupt: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      records: [],
      slots: null,
      corrupt: [],
      corruptFileError: "foreshadowing.json 格式损坏，已隔离并保留原文件不覆盖",
    };
  }
  let list: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as { items?: unknown; records?: unknown };
    if (Array.isArray(obj.items)) list = obj.items;
    else if (Array.isArray(obj.records)) list = obj.records;
  }
  if (!list) {
    return {
      records: [],
      slots: null,
      corrupt: [],
      corruptFileError: "foreshadowing.json 根结构不是数组，已隔离并保留原文件不覆盖",
    };
  }
  const records: StoredForeshadowingRecord[] = [];
  const slots: RawSlot[] = [];
  const corrupt: CorruptForeshadowingRecord[] = [];
  const seenIds = new Set<string>();
  for (const [index, entry] of list.entries()) {
    const parsedEntry = parseEntry(entry, index);
    if (!parsedEntry.ok) {
      corrupt.push(parsedEntry.corrupt);
      slots.push({ raw: entry });
      continue;
    }
    if (seenIds.has(parsedEntry.record.id)) {
      corrupt.push({
        corrupt: true,
        index,
        id: parsedEntry.record.id,
        raw: safeJsonPreview(entry),
        reason: `存在重复的伏笔编号 ${parsedEntry.record.id}`,
      });
      slots.push({ raw: entry });
      continue;
    }
    seenIds.add(parsedEntry.record.id);
    const recordIndex = records.length;
    records.push(parsedEntry.record);
    slots.push({ recordIndex, raw: entry });
  }
  return { records, slots, corrupt };
}

async function writeForeshadowingRecords(
  bookId: string,
  lineId: string,
  records: StoredForeshadowingRecord[],
  slots: RawSlot[] | null,
): Promise<void> {
  if (slots === null) {
    throw new AppError(
      "foreshadowing_corrupt",
      "foreshadowing.json 格式损坏，已保留原文件；请先修复或导出备份后再改动",
      409,
    );
  }
  const out: unknown[] = [];
  const usedRecordIndices = new Set<number>();
  const byId = new Map(records.map((item) => [item.id, item] as const));
  const emittedIds = new Set<string>();

  for (const slot of slots) {
    if (slot.recordIndex === undefined) {

      out.push(slot.raw);
      continue;
    }
    const rawId = slot.raw && typeof slot.raw === "object" ? (slot.raw as { id?: unknown }).id : undefined;
    const match = typeof rawId === "string" ? byId.get(rawId) : undefined;
    if (match) {
      out.push(match);
      emittedIds.add(match.id);
      usedRecordIndices.add(slot.recordIndex);
    }
  }
  for (const record of records) {
    if (!emittedIds.has(record.id)) {
      out.push(record);
    }
  }
  await writeLineFile(bookId, FORESHADOWING_FILE, JSON.stringify(out, null, 2) + "\n", lineId);
}

interface ChapterOrderInfo {
  order: number;
  id: string;
  title: string;
  status: string;
}

function buildOrderIndex(framework: Framework): Map<string, ChapterOrderInfo> {
  const map = new Map<string, ChapterOrderInfo>();
  const chapters = allChapters(framework);
  for (const [index, ch] of chapters.entries()) {
    map.set(ch.id, {
      order: index + 1,
      id: ch.id,
      title: ch.title,
      status: ch.status,
    });
  }
  return map;
}

async function computeCurrentProgressOrder(
  bookId: string,
  lineId: string,
  framework: Framework,
): Promise<number> {
  const chapters = allChapters(framework);
  for (let i = chapters.length - 1; i >= 0; i--) {
    const chapter = chapters[i]!;
    if (chapter.status === "done") return i + 1;
    const body = await readLineFile(bookId, `manuscript/${chapter.id}.txt`, lineId);
    if (body?.trim()) return i + 1;
  }
  return 0;
}

export function hydrateForeshadowingItem(
  record: StoredForeshadowingRecord,
  orderById: Map<string, ChapterOrderInfo>,
  currentProgressOrder: number,
): ForeshadowingItem {
  const planted = orderById.get(record.plantedChapterId) ?? null;
  const payoff = record.plannedPayoffChapterId ? (orderById.get(record.plannedPayoffChapterId) ?? null) : null;
  const resolved = record.resolvedChapterId ? (orderById.get(record.resolvedChapterId) ?? null) : null;

  const plantedChapterDeleted = !planted;
  const plannedPayoffChapterDeleted = Boolean(record.plannedPayoffChapterId && !payoff);
  const resolvedChapterDeleted = Boolean(record.resolvedChapterId && !resolved);

  let overdue = false;
  let overdueChapters = 0;
  if (record.status === "open" && currentProgressOrder > 0) {
    if (payoff) {
      if (currentProgressOrder > payoff.order) {
        overdue = true;
        overdueChapters = currentProgressOrder - payoff.order;
      }
    } else {
      const baseOrder = planted ? planted.order : 0;
      const elapsed = currentProgressOrder - baseOrder;
      if (elapsed > record.remindAfterChapters) {
        overdue = true;
        overdueChapters = elapsed - record.remindAfterChapters;
      }
    }
  }

  return {
    id: record.id,
    title: record.title,
    content: record.content,
    plantedChapterId: record.plantedChapterId,
    plantedChapterNumber: planted?.order ?? null,
    plantedChapterTitle: planted?.title ?? null,
    plantedChapterDeleted,
    plannedPayoffChapterId: record.plannedPayoffChapterId,
    plannedPayoffChapterNumber: payoff?.order ?? null,
    plannedPayoffChapterTitle: payoff?.title ?? null,
    plannedPayoffChapterDeleted,
    remindAfterChapters: record.remindAfterChapters,
    resolvedChapterId: record.resolvedChapterId,
    resolvedChapterNumber: resolved?.order ?? null,
    resolvedChapterTitle: resolved?.title ?? null,
    resolvedChapterDeleted,
    status: record.status,
    note: record.note,
    overdue,
    overdueChapters,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export async function readForeshadowingSnapshot(bookId: string, lineId: string, framework: Framework) {
  const [template, rawState] = await Promise.all([
    readBookForeshadowingTemplate(bookId, lineId),
    readRawForeshadowing(bookId, lineId),
  ]);
  const orderById = buildOrderIndex(framework);
  return (currentProgressOrder: number): ForeshadowingListResponse => ({
    enabled: template.foreshadowingEnabled,
    label: template.foreshadowingLabel,
    chapterLabel: template.chapterLabel,
    currentProgressOrder,
    items: rawState.records.map((rec) => hydrateForeshadowingItem(rec, orderById, currentProgressOrder)),
    corrupt: rawState.corrupt,
    ...(rawState.corruptFileError ? { corruptFileError: rawState.corruptFileError } : {}),
  });
}

export async function listForeshadowing(
  bookId: string,
  lineId = MAIN_LINE,
  options?: { asOfChapterId?: string },
): Promise<ForeshadowingListResponse> {
  const framework = await readFramework(bookId, lineId);
  const asOf = options?.asOfChapterId ? chapterNumber(framework, options.asOfChapterId) : 0;
  const [snapshot, progress] = await Promise.all([
    readForeshadowingSnapshot(bookId, lineId, framework),
    asOf || computeCurrentProgressOrder(bookId, lineId, framework),
  ]);
  return snapshot(progress);
}

export async function getForeshadowingRecord(
  bookId: string,
  lineId: string,
  id: string,
): Promise<ForeshadowingItem> {
  const cleanId = assertForeshadowingId(id);
  const res = await listForeshadowing(bookId, lineId);
  const hit = res.items.find((item) => item.id === cleanId);
  if (!hit) {
    throw new AppError("foreshadowing_not_found", "这条伏笔记录不存在", 404);
  }
  return hit;
}

function validateChapterRef(framework: Framework, chapterId: string, label: string): void {
  if (!findChapter(framework, chapterId)) {
    throw new AppError("chapter_not_found", `${label}所引用的章节不存在`, 400);
  }
}

async function createInsideLock(
  bookId: string,
  lineId: string,
  input: CreateForeshadowingInput,
  options?: { commit?: boolean },
): Promise<ForeshadowingItem> {
  const title = cleanText(input.title, 120);
  if (!title) throw new AppError("invalid_foreshadowing", "请填写伏笔或呼应标题", 400);
  const plantedChapterId = cleanText(input.plantedChapterId, 80);
  if (!plantedChapterId) throw new AppError("invalid_foreshadowing", "请选择埋设章", 400);
  const remindAfter = normalizeRemindAfter(input.remindAfterChapters);
  if (remindAfter === null) {
    throw new AppError("invalid_foreshadowing", "提醒章数间隔须在 1 到 100 之间", 400);
  }
  const framework = await readFramework(bookId, lineId);
  validateChapterRef(framework, plantedChapterId, "埋设章");
  const plannedPayoffChapterId = cleanOptionalId(input.plannedPayoffChapterId);
  if (plannedPayoffChapterId) {
    validateChapterRef(framework, plannedPayoffChapterId, "计划回收章");
  }
  const rawState = await readRawForeshadowing(bookId, lineId);
  const id = input.id ? assertForeshadowingId(input.id) : newForeshadowingId();
  if (rawState.records.some((r) => r.id === id)) {
    throw new AppError("duplicate_foreshadowing_id", `伏笔记录 ${id} 已存在`, 409);
  }
  const ts = now();
  const record: StoredForeshadowingRecord = {
    id,
    title,
    content: cleanText(input.content, 2000),
    plantedChapterId,
    plannedPayoffChapterId,
    remindAfterChapters: remindAfter,
    resolvedChapterId: null,
    status: "open",
    note: cleanText(input.note, 2000),
    createdAt: ts,
    updatedAt: ts,
  };
  const next = [...rawState.records, record];
  await writeForeshadowingRecords(bookId, lineId, next, rawState.slots);
  if (options?.commit !== false) {
    await commitBook(bookId, [FORESHADOWING_FILE], `添加伏笔：${record.title}`, lineId);
    publish(bookId, "foreshadowing", { lineId, id: record.id });
  }
  const orderById = buildOrderIndex(framework);
  const progress = await computeCurrentProgressOrder(bookId, lineId, framework);
  return hydrateForeshadowingItem(record, orderById, progress);
}

async function updateInsideLock(
  bookId: string,
  lineId: string,
  id: string,
  patch: UpdateForeshadowingInput,
  options?: { commit?: boolean },
): Promise<ForeshadowingItem> {
  const cleanId = assertForeshadowingId(id);
  const rawState = await readRawForeshadowing(bookId, lineId);
  const index = rawState.records.findIndex((item) => item.id === cleanId);
  if (index < 0) {
    throw new AppError("foreshadowing_not_found", "这条伏笔记录不存在或已损坏隔离", 404);
  }
  const existing = rawState.records[index]!;
  const framework = await readFramework(bookId, lineId);

  let title = existing.title;
  if (patch.title !== undefined) {
    title = cleanText(patch.title, 120);
    if (!title) throw new AppError("invalid_foreshadowing", "标题不能为空", 400);
  }
  let plantedChapterId = existing.plantedChapterId;
  if (patch.plantedChapterId !== undefined) {
    plantedChapterId = cleanText(patch.plantedChapterId, 80);
    if (!plantedChapterId) throw new AppError("invalid_foreshadowing", "埋设章不能为空", 400);
    validateChapterRef(framework, plantedChapterId, "埋设章");
  }
  let plannedPayoffChapterId = existing.plannedPayoffChapterId;
  if (patch.plannedPayoffChapterId !== undefined) {
    plannedPayoffChapterId = cleanOptionalId(patch.plannedPayoffChapterId);
    if (plannedPayoffChapterId) {
      validateChapterRef(framework, plannedPayoffChapterId, "计划回收章");
    }
  }
  let remindAfterChapters = existing.remindAfterChapters;
  if (patch.remindAfterChapters !== undefined) {
    const valid = normalizeRemindAfter(patch.remindAfterChapters);
    if (valid === null) {
      throw new AppError("invalid_foreshadowing", "提醒章数间隔须在 1 到 100 之间", 400);
    }
    remindAfterChapters = valid;
  }
  let status = existing.status;
  if (patch.status !== undefined) {
    if (!isValidStatus(patch.status)) {
      throw new AppError("invalid_foreshadowing", "状态须为未回收、已回收或已放弃", 400);
    }
    status = patch.status;
  }
  let resolvedChapterId = existing.resolvedChapterId;
  if (patch.resolvedChapterId !== undefined) {
    resolvedChapterId = cleanOptionalId(patch.resolvedChapterId);
    if (resolvedChapterId) {
      validateChapterRef(framework, resolvedChapterId, "实际回收章");
    }
  }
  if (status === "open" && patch.status === "open" && patch.resolvedChapterId === undefined) {
    resolvedChapterId = null;
  }
  const updated: StoredForeshadowingRecord = {
    ...existing,
    title,
    content: patch.content !== undefined ? cleanText(patch.content, 2000) : existing.content,
    plantedChapterId,
    plannedPayoffChapterId,
    remindAfterChapters,
    resolvedChapterId,
    status,
    note: patch.note !== undefined ? cleanText(patch.note, 2000) : existing.note,
    updatedAt: now(),
  };
  const next = [...rawState.records];
  next[index] = updated;
  await writeForeshadowingRecords(bookId, lineId, next, rawState.slots);
  if (options?.commit !== false) {
    await commitBook(bookId, [FORESHADOWING_FILE], `更新伏笔：${updated.title}`, lineId);
    publish(bookId, "foreshadowing", { lineId, id: updated.id });
  }
  const orderById = buildOrderIndex(framework);
  const progress = await computeCurrentProgressOrder(bookId, lineId, framework);
  return hydrateForeshadowingItem(updated, orderById, progress);
}

async function deleteInsideLock(
  bookId: string,
  lineId: string,
  id: string,
  options?: { commit?: boolean },
): Promise<{ deleted: true; id: string }> {
  const cleanId = assertForeshadowingId(id);
  const rawState = await readRawForeshadowing(bookId, lineId);
  const target = rawState.records.find((item) => item.id === cleanId);
  if (!target) {
    throw new AppError("foreshadowing_not_found", "这条伏笔记录不存在", 404);
  }
  const next = rawState.records.filter((item) => item.id !== cleanId);
  await writeForeshadowingRecords(bookId, lineId, next, rawState.slots);
  if (options?.commit !== false) {
    await commitBook(bookId, [FORESHADOWING_FILE], `删除伏笔：${target.title}`, lineId);
    publish(bookId, "foreshadowing", { lineId, id: cleanId, deleted: true });
  }
  return { deleted: true, id: cleanId };
}

export async function createForeshadowing(
  bookId: string,
  input: CreateForeshadowingInput,
  lineId = MAIN_LINE,
): Promise<ForeshadowingItem> {
  return withLineLock(bookId, lineId, () => createInsideLock(bookId, lineId, input));
}

export async function updateForeshadowing(
  bookId: string,
  id: string,
  patch: UpdateForeshadowingInput,
  lineId = MAIN_LINE,
): Promise<ForeshadowingItem> {
  return withLineLock(bookId, lineId, () => updateInsideLock(bookId, lineId, id, patch));
}

export async function deleteForeshadowing(
  bookId: string,
  id: string,
  lineId = MAIN_LINE,
): Promise<{ deleted: true; id: string }> {
  return withLineLock(bookId, lineId, () => deleteInsideLock(bookId, lineId, id));
}

export async function applyForeshadowingProposal(
  bookId: string,
  lineId: string,
  payload: ForeshadowingProposalAction,
): Promise<ForeshadowingItem | { deleted: true; id: string }> {
  if (payload.action === "add") {
    return createInsideLock(bookId, lineId, payload, { commit: false });
  }
  if (payload.action === "delete") {
    return deleteInsideLock(bookId, lineId, payload.id, { commit: false });
  }
  const patch: UpdateForeshadowingInput = {
    ...(payload.title !== undefined ? { title: payload.title } : {}),
    ...(payload.content !== undefined ? { content: payload.content } : {}),
    ...(payload.plantedChapterId !== undefined ? { plantedChapterId: payload.plantedChapterId } : {}),
    ...(payload.plannedPayoffChapterId !== undefined ? { plannedPayoffChapterId: payload.plannedPayoffChapterId } : {}),
    ...(payload.remindAfterChapters !== undefined ? { remindAfterChapters: payload.remindAfterChapters } : {}),
    ...(payload.resolvedChapterId !== undefined ? { resolvedChapterId: payload.resolvedChapterId } : {}),
    ...(payload.note !== undefined ? { note: payload.note } : {}),
    status: payload.action === "resolve" ? "resolved" : payload.status,
  };
  return updateInsideLock(bookId, lineId, payload.id, patch, { commit: false });
}

export async function previewForeshadowingProposal(
  bookId: string,
  lineId: string,
  payload: ForeshadowingProposalAction,
): Promise<{ summary: string }> {
  const framework = await readFramework(bookId, lineId);
  if (payload.action === "add") {
    const title = cleanText(payload.title, 120);
    if (!title) throw new AppError("invalid_foreshadowing", "请填写伏笔标题", 400);
    if (!cleanText(payload.plantedChapterId, 80)) {
      throw new AppError("invalid_foreshadowing", "请指定埋设章", 400);
    }
    validateChapterRef(framework, payload.plantedChapterId, "埋设章");
    if (payload.plannedPayoffChapterId) {
      validateChapterRef(framework, payload.plannedPayoffChapterId, "计划回收章");
    }
    return { summary: `新增伏笔「${title}」` };
  }
  const rawState = await readRawForeshadowing(bookId, lineId);
  const existing = rawState.records.find((item) => item.id === payload.id);
  if (!existing) {
    throw new AppError("foreshadowing_not_found", "待改动的伏笔记录不存在", 404);
  }
  if (payload.action === "delete") {
    return { summary: `删除伏笔「${existing.title}」` };
  }
  if (payload.action === "resolve") {
    if (payload.resolvedChapterId) validateChapterRef(framework, payload.resolvedChapterId, "实际回收章");
    return { summary: `标记伏笔「${existing.title}」已回收` };
  }
  if (payload.plantedChapterId) validateChapterRef(framework, payload.plantedChapterId, "埋设章");
  if (payload.plannedPayoffChapterId) validateChapterRef(framework, payload.plannedPayoffChapterId, "计划回收章");
  if (payload.resolvedChapterId) validateChapterRef(framework, payload.resolvedChapterId, "实际回收章");
  return { summary: `更新伏笔「${payload.title || existing.title}」` };
}

export interface ContextForeshadowingEntry {
  id: string;
  label: string;
  title: string;
  content: string;
  plantedChapterNumber: number | null;
  plannedPayoffChapterNumber: number | null;
  overdue: boolean;
  overdueChapters: number;
  withinPayoffWindow: boolean;
}

export async function selectContextForeshadowing(
  bookId: string,
  lineId: string,
  framework: Framework,
  currentChapterId: string,
  lookaheadChapters = 2,
): Promise<{ enabled: boolean; label: string; items: ContextForeshadowingEntry[] }> {
  const template = await readBookForeshadowingTemplate(bookId, lineId);
  if (!template.foreshadowingEnabled) {
    return { enabled: false, label: template.foreshadowingLabel, items: [] };
  }
  const rawState = await readRawForeshadowing(bookId, lineId);
  if (rawState.corruptFileError || rawState.records.length === 0) {
    return { enabled: true, label: template.foreshadowingLabel, items: [] };
  }
  const orderById = buildOrderIndex(framework);
  const currentInfo = orderById.get(currentChapterId);
  if (!currentInfo) {
    return { enabled: true, label: template.foreshadowingLabel, items: [] };
  }
  const currentOrder = currentInfo.order;
  const maxAllowedOrder = currentOrder + Math.max(0, lookaheadChapters);
  const selected: ContextForeshadowingEntry[] = [];

  for (const record of rawState.records) {
    if (record.status !== "open") continue;
    const plantedInfo = orderById.get(record.plantedChapterId) ?? null;
    const payoffInfo = record.plannedPayoffChapterId
      ? (orderById.get(record.plannedPayoffChapterId) ?? null)
      : null;

    const plantedOrder = plantedInfo?.order ?? null;
    const payoffOrder = payoffInfo?.order ?? null;
    const alreadyPlanted = plantedOrder !== null && plantedOrder <= currentOrder;
    const plantedDeletedBefore = !plantedInfo;

    let allowed = false;
    if (alreadyPlanted) {

      allowed = true;
    } else if (plantedOrder !== null) {

      if (plantedOrder <= maxAllowedOrder) {
        if (payoffOrder !== null) {
          allowed = payoffOrder >= currentOrder && payoffOrder <= maxAllowedOrder;
        } else {
          allowed = true;
        }
      }
    } else if (plantedDeletedBefore) {

      if (payoffOrder !== null) {
        allowed = payoffOrder <= maxAllowedOrder;
      } else {
        allowed = true;
      }
    }

    if (!allowed) continue;

    const hydrated = hydrateForeshadowingItem(record, orderById, currentOrder);
    const hideDistantPayoff = payoffOrder !== null && payoffOrder > maxAllowedOrder;
    selected.push({
      id: record.id,
      label: template.foreshadowingLabel,
      title: record.title,
      content: record.content,
      plantedChapterNumber: hydrated.plantedChapterNumber,
      plannedPayoffChapterNumber: hideDistantPayoff ? null : hydrated.plannedPayoffChapterNumber,
      overdue: hydrated.overdue,
      overdueChapters: hydrated.overdueChapters,
      withinPayoffWindow: payoffOrder !== null && payoffOrder >= currentOrder && payoffOrder <= maxAllowedOrder,
    });
  }

  return {
    enabled: true,
    label: template.foreshadowingLabel,
    items: selected,
  };
}
