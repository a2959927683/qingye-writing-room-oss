import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { SCALE_BUDGETS } from "../../../shared/scale.js";
import type { AsOfEntry, Framework, MemoryCategory, MemoryChapterStatus, MemoryRecord, MemoryRecordStatus, MemoryRecordView } from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { readFileIfExists, writeFileAtomic } from "../git.js";
import { MAIN_LINE, assertChapterId, commitBook, lineDir, readBookFile, withLineLock } from "./storage.js";
const ZH_COLLATOR = new Intl.Collator("zh-CN");
import { allChapters, chapterNumber, readFramework } from "./framework.js";
import { getBookTemplate } from "./books.js";
import { publish } from "./events.js";
import { locateQuote, readChapterBody } from "./manuscript.js";
import {
  canonicalPerson,
  canonicalStateSubject,
  isKnowledgeStateRecord,
  lifeKind,
  makeStateIndex,
  occupancyFromResidence,
  projectState,
  reversesTerminal,
  terminalKind,
  type StateProjection,
} from "./memory-state.js";

export const MEMORY_FILE = "memory/log.jsonl";

export interface StoredMemoryRecord extends MemoryRecord {
  anchorMissing?: boolean;
}

export interface CorruptMemoryLine {
  lineNumber: number;
  reason: string;
  rawPreview: string;
}

export interface MemoryEventsReadResult {
  events: MemoryEvent[];
  corruptLines: CorruptMemoryLine[];
}

export type MemoryEvent =
  | {
      type: "batch";
      at: string;
      chapterId: string;
      records: StoredMemoryRecord[];
      replaces: string[];
      note?: string;
      userEdit?: true;
    }
  | { type: "revoke"; at: string; recordId: string }
  | { type: "restore"; at: string; recordId: string; promote?: true };

export interface ResolvedMemoryRecord extends StoredMemoryRecord {
  revoked: boolean;
  superseded: boolean;

  chapterNumber: number;
}

export const MEMORY_ASPECTS = [
  "生死",
  "伤情",
  "住处",
  "占用",
  "归属",
  "身份",
  "职位",
  "关系",
  "别名",
  "设定",
  "状态",
  "事件",
  "知情",
] as const;

export type MemoryAspect = (typeof MEMORY_ASPECTS)[number];

export function defaultAspect(category: MemoryCategory): MemoryAspect {
  if (category === "人物关系") return "关系";
  if (category === "物品归属") return "归属";
  if (category === "重要事件") return "事件";
  if (category === "新人物与设定") return "设定";
  if (category === "知情记录") return "知情";
  return "状态";
}

export function normalizeAspect(value: unknown, category: MemoryCategory): MemoryAspect {
  const text = typeof value === "string" ? value.trim() : "";
  if (isAspect(text)) return text;
  return defaultAspect(category);
}

function isAspect(value: unknown): value is MemoryAspect {
  return typeof value === "string" && (MEMORY_ASPECTS as readonly string[]).includes(value);
}

export function newMemoryId(): string {
  return `mem_${randomBytes(8).toString("hex")}`;
}

export function memoryFile(bookId: string, lineId: string = MAIN_LINE): string {
  return path.join(lineDir(bookId, lineId), ...MEMORY_FILE.split("/"));
}

function isCategory(value: unknown): value is MemoryCategory {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= 40;
}

type ParsedLineResult =
  | { ok: true; event: MemoryEvent; partialErrors: CorruptMemoryLine[] }
  | { ok: false; error: CorruptMemoryLine };

function parseEventLine(raw: string, lineNumber: number): ParsedLineResult {
  const fail = (reason: string, previewSource = raw): ParsedLineResult => ({
    ok: false,
    error: {
      lineNumber,
      reason,
      rawPreview: previewSource.slice(0, 200),
    },
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail("JSON 解析失败");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail("事件不是对象");
  }
  const event = parsed as Partial<MemoryEvent>;
  if (event.type === "batch") {
    const batch = parsed as { records?: unknown; replaces?: unknown; userEdit?: unknown };
    if (!Array.isArray(batch.records)) return fail("批次缺少 records 数组");
    if (
      batch.replaces !== undefined &&
      (!Array.isArray(batch.replaces) || batch.replaces.some((id) => typeof id !== "string"))
    ) {
      return fail("批次 replaces 字段格式错误");
    }
    const records: unknown[] = batch.records;
    const clean: StoredMemoryRecord[] = [];
    const partialErrors: CorruptMemoryLine[] = [];
    for (const item of records) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        partialErrors.push({
          lineNumber,
          reason: "批次内记忆条目不是对象",
          rawPreview: JSON.stringify(item)?.slice(0, 200) ?? raw.slice(0, 200),
        });
        continue;
      }
      const record = item as Partial<StoredMemoryRecord>;
      if (
        typeof record.id === "string" &&
        isCategory(record.category) &&
        typeof record.subject === "string" &&
        typeof record.content === "string" &&
        typeof record.fromChapterId === "string"
      ) {
        clean.push({
          id: record.id,
          category: record.category,
          subject: record.subject,
          aspect: typeof record.aspect === "string" && record.aspect ? record.aspect : defaultAspect(record.category),
          content: record.content,
          fromChapterId: record.fromChapterId,
          quote: typeof record.quote === "string" ? record.quote : "",
          anchorBefore: typeof record.anchorBefore === "string" ? record.anchorBefore : "",
          anchorAfter: typeof record.anchorAfter === "string" ? record.anchorAfter : "",
          ...(record.anchorMissing === true ? { anchorMissing: true } : {}),
          status: (record.status as MemoryRecordStatus) ?? "active",
          source: record.source === "user" ? "user" : "auto",
          verified: record.verified !== false,
          checkNote: typeof record.checkNote === "string" ? record.checkNote : "",
          ...(typeof record.knowledgeTopic === "string" && record.knowledgeTopic.trim()
            ? { knowledgeTopic: record.knowledgeTopic.trim().slice(0, 32) }
            : {}),
          createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date(0).toISOString(),
        });
      } else {
        partialErrors.push({
          lineNumber,
          reason: "批次内记忆条目字段不完整",
          rawPreview: JSON.stringify(item).slice(0, 200),
        });
      }
    }
    if (records.length > 0 && clean.length === 0) {
      return fail(partialErrors[0]?.reason ?? "批次内所有条目都已损坏");
    }
    return {
      ok: true,
      partialErrors,
      event: {
        type: "batch",
        at: typeof event.at === "string" ? event.at : new Date(0).toISOString(),
        chapterId: typeof (parsed as { chapterId?: unknown }).chapterId === "string"
          ? ((parsed as { chapterId: string }).chapterId)
          : "",
        records: clean,
        replaces: (Array.isArray((parsed as { replaces?: unknown }).replaces)
          ? ((parsed as { replaces: string[] }).replaces)
          : []
        ).filter((item): item is string => typeof item === "string"),
        userEdit: batch.userEdit === true ? true : undefined,
        note: typeof (parsed as { note?: unknown }).note === "string"
          ? ((parsed as { note: string }).note)
          : undefined,
      },
    };
  }
  if (event.type === "revoke" || event.type === "restore") {
    if (typeof event.recordId !== "string") {
      return fail("缺少记录编号");
    }
    return {
      ok: true,
      partialErrors: [],
      event: {
        type: event.type,
        at: typeof event.at === "string" ? event.at : new Date(0).toISOString(),
        recordId: event.recordId,
        ...(event.type === "restore" && event.promote === true ? { promote: true as const } : {}),
      },
    };
  }
  return fail("不知道是什么操作");
}

interface MemoryParseCacheEntry {
  sig: string;
  events: MemoryEvent[];
  corruptLines: CorruptMemoryLine[];
  resolved: Map<string, ResolvedMemoryRecord>;
  snapshotSig?: string;
  snapshot?: Omit<MemorySnapshot, "events" | "corruptLines">;
}

const memoryParseCache = new Map<string, MemoryParseCacheEntry>();
let memoryCacheHits = 0;
let memoryCacheMisses = 0;

function memoryCacheKey(bookId: string, lineId: string): string {
  return `${bookId}\0${lineId}`;
}

async function memoryFileSig(file: string): Promise<string> {
  try {
    const st = await fs.stat(file);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
}

export function invalidateMemoryCache(bookId: string, lineId: string = MAIN_LINE): void {
  memoryParseCache.delete(memoryCacheKey(bookId, lineId));
}

export function getMemoryCacheInfo(
  bookId: string,
  lineId: string = MAIN_LINE,
): {
  cached: boolean;
  sig: string | null;
  recordCount: number;
  cacheSize: number;
  hits: number;
  misses: number;
} {
  const entry = memoryParseCache.get(memoryCacheKey(bookId, lineId));
  return {
    cached: Boolean(entry),
    sig: entry?.sig ?? null,
    recordCount: entry?.resolved.size ?? 0,
    cacheSize: memoryParseCache.size,
    hits: memoryCacheHits,
    misses: memoryCacheMisses,
  };
}

async function loadParsedMemory(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<MemoryParseCacheEntry> {
  await readBookFile(bookId, lineId);
  const file = memoryFile(bookId, lineId);
  const sig = await memoryFileSig(file);
  const key = memoryCacheKey(bookId, lineId);
  const cached = memoryParseCache.get(key);
  if (cached && cached.sig === sig) {
    memoryParseCache.delete(key);
    memoryParseCache.set(key, cached);
    memoryCacheHits += 1;
    return cached;
  }

  memoryCacheMisses += 1;
  const raw = sig === "missing" ? null : await readFileIfExists(file);
  const events: MemoryEvent[] = [];
  const corruptLines: CorruptMemoryLine[] = [];
  if (raw) {
    const rawLines = raw.split(/\r?\n/);
    let nonEmptyCount = 0;
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i]!;
      if (line.trim().length === 0) continue;
      nonEmptyCount += 1;
      const lineNumber = i + 1;
      const parsed = parseEventLine(line, lineNumber);
      if (!parsed.ok) {
        corruptLines.push(parsed.error);
        console.warn("[memory] 跳过损坏事件行", { bookId, lineId, lineNumber, reason: parsed.error.reason });
        continue;
      }
      for (const partial of parsed.partialErrors) {
        corruptLines.push(partial);
        console.warn("[memory] 跳过批次内损坏条目", { bookId, lineId, lineNumber, reason: partial.reason });
      }
      events.push(parsed.event);
    }
    if (nonEmptyCount > 0 && events.length === 0 && corruptLines.length > 0) {
      const first = corruptLines[0]!;
      throw new AppError(
        "memory_corrupt",
        `记忆本第 ${first.lineNumber} 行读不了：${first.reason}。原始内容：${first.rawPreview}`,
        500,
      );
    }
  }

  const entry: MemoryParseCacheEntry = {
    sig,
    events,
    corruptLines,
    resolved: resolveRecords(events),
  };
  memoryParseCache.delete(key);
  memoryParseCache.set(key, entry);
  while (memoryParseCache.size > SCALE_BUDGETS.memoryCacheMaxEntries) {
    const oldestKey = memoryParseCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryParseCache.delete(oldestKey);
  }
  return entry;
}

export async function readMemoryEventsResult(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<MemoryEventsReadResult> {
  const entry = await loadParsedMemory(bookId, lineId);
  return { events: entry.events.slice(), corruptLines: entry.corruptLines.slice() };
}

export async function readMemoryEvents(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<MemoryEvent[]> {
  return (await readMemoryEventsResult(bookId, lineId)).events;
}

export function resolveRecords(events: MemoryEvent[]): Map<string, ResolvedMemoryRecord> {
  const map = new Map<string, ResolvedMemoryRecord>();
  for (const event of events) {
    if (event.type === "batch") {
      for (const replaced of event.replaces) {
        const existing = map.get(replaced);
        if (existing && (existing.source === "auto" || event.userEdit)) existing.superseded = true;
      }
      for (const record of event.records) {
        const previous = map.get(record.id);
        map.set(record.id, {
          ...record,
          revoked: previous?.revoked ?? record.status === "revoked",
          superseded: false,
          chapterNumber: previous?.chapterNumber ?? 0,
        });
      }
    } else if (event.type === "revoke") {
      const record = map.get(event.recordId);
      if (record) record.revoked = true;
    } else {
      const record = map.get(event.recordId);
      if (record) {
        record.revoked = false;
        if (event.promote) {
          record.status = "active";
          record.verified = true;
          record.source = "user";
          record.checkNote = "";
        }
      }
    }
  }
  return map;
}

async function appendEvents(
  bookId: string,
  lineId: string,
  events: readonly MemoryEvent[],
  message: string | null,
): Promise<void> {
  if (events.length === 0) return;
  const file = memoryFile(bookId, lineId);
  const existing = (await readFileIfExists(file)) ?? "";
  const next = existing.endsWith("\n") || existing.length === 0 ? existing : `${existing}\n`;
  const lines = events.map((event) => `${JSON.stringify(event)}\n`).join("");

  await writeFileAtomic(file, next + lines);
  invalidateMemoryCache(bookId, lineId);
  if (message !== null) await commitBook(bookId, [MEMORY_FILE], message, lineId);
}

async function appendEvent(
  bookId: string,
  lineId: string,
  event: MemoryEvent,
  message: string | null,
): Promise<void> {
  await appendEvents(bookId, lineId, [event], message);
}

function withChapterNumbers(
  framework: Framework,
  records: Map<string, ResolvedMemoryRecord>,
): ResolvedMemoryRecord[] {
  const chapters = allChapters(framework);
  const numbers = new Map(chapters.map((chapter, index) => [chapter.id, index + 1]));
  const out: ResolvedMemoryRecord[] = [];
  for (const record of records.values()) {
    out.push({
      ...record,
      chapterNumber: numbers.get(record.fromChapterId) ?? 0,
    });
  }
  out.sort(
    (a, b) =>
      a.chapterNumber - b.chapterNumber ||
      (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return out;
}

export function statusOf(record: ResolvedMemoryRecord): MemoryRecordStatus {
  if (record.revoked) return "revoked";
  if (record.superseded) return "superseded";
  if (record.status === "pending_review" || !record.verified) return "pending_review";
  return "active";
}

export interface MemorySnapshot {

  all: ResolvedMemoryRecord[];

  active: ResolvedMemoryRecord[];

  pending: ResolvedMemoryRecord[];
  events: MemoryEvent[];

  corruptLines: CorruptMemoryLine[];
}

function frameworkChaptersSig(framework: Framework): string {
  let sig = `${framework.parts.length}:`;
  for (const p of framework.parts) for (const c of p.chapters) sig += `${c.id},`;
  return sig;
}

export async function loadMemory(bookId: string, framework: Framework, lineId: string = MAIN_LINE): Promise<MemorySnapshot> {
  const entry = await loadParsedMemory(bookId, lineId);
  const sig = frameworkChaptersSig(framework);
  if (!entry.snapshot || entry.snapshotSig !== sig) {
    const resolved = withChapterNumbers(framework, entry.resolved);
    entry.snapshot = { all: resolved, active: resolved.filter((r) => statusOf(r) === "active"), pending: resolved.filter((r) => statusOf(r) === "pending_review") };
    entry.snapshotSig = sig;
  }
  return { events: entry.events.slice(), corruptLines: entry.corruptLines.slice(), ...entry.snapshot };
}

export interface MemoryPageQuery {
  limit?: number;
  offset?: number;
  category?: string;
  subject?: string;
  status?: MemoryRecordStatus | "all";
  q?: string;
  asOfChapterId?: string;
}

export interface MemoryPageResult {
  records: Array<MemoryRecordView & { anchorMissing?: boolean }>;
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export async function queryMemoryPage(
  bookId: string,
  framework: Framework,
  lineId: string = MAIN_LINE,
  query: MemoryPageQuery = {},
  loaded?: MemorySnapshot,
): Promise<MemoryPageResult> {
  const snapshot = loaded ?? await loadMemory(bookId, framework, lineId);
  const category = typeof query.category === "string" ? query.category.trim() : "";
  const subject = typeof query.subject === "string" ? query.subject.trim() : "";
  const statusFilter = query.status && query.status !== "all" ? query.status : null;
  const q = typeof query.q === "string" ? query.q.trim().toLowerCase() : "";
  const asOfChapterId = typeof query.asOfChapterId === "string" ? query.asOfChapterId.trim() : "";
  let asOfChapterNo: number | null = null;
  if (asOfChapterId) {
    assertChapterId(asOfChapterId);
    const no = chapterNumber(framework, asOfChapterId);
    asOfChapterNo = no > 0 ? no : 0;
  }

  const filtered = snapshot.all.filter((record) => {
    if (isKnowledgeStateRecord(record)) return false;
    if (statusFilter && statusOf(record) !== statusFilter) return false;
    if (category && record.category !== category) return false;
    if (subject && record.subject !== subject) return false;
    if (asOfChapterNo !== null && (record.chapterNumber <= 0 || record.chapterNumber > asOfChapterNo)) return false;
    if (q) {
      const hay = `${record.subject}\n${record.content}\n${record.category}\n${record.aspect}\n${record.quote}\n${record.knowledgeTopic ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const limit = Math.max(1, Math.min(500, Math.floor(query.limit ?? 80)));
  const offset = Math.max(0, Math.floor(query.offset ?? 0));
  const chapters = allChapters(framework);
  const page = filtered.slice(offset, offset + limit).map((record) => recordView(record, framework, chapters));
  return {
    records: page,
    total: filtered.length,
    limit,
    offset,
    hasMore: offset + page.length < filtered.length,
  };
}

export function chapterUserDecisions(events: MemoryEvent[], chapterId: string): MemoryEvent[] {
  const owners = new Map<string, string>();
  return events.filter((event) => {
    if (event.type !== "batch") return owners.get(event.recordId) === chapterId;
    const replacesChapter = event.userEdit && event.replaces.some((id) => owners.get(id) === chapterId);
    for (const record of event.records) owners.set(record.id, record.fromChapterId);
    return !!event.userEdit && (event.chapterId === chapterId || replacesChapter);
  });
}

export function recordView(
  record: ResolvedMemoryRecord,
  framework: Framework,
  chapters = allChapters(framework),
): MemoryRecordView & { anchorMissing?: boolean } {
  const from = chapters[record.chapterNumber - 1];
  return {
    id: record.id,
    category: record.category,
    subject: record.subject,
    aspect: record.aspect,
    content: record.content,
    fromChapterId: record.fromChapterId,
    quote: record.quote,
    anchorBefore: record.anchorBefore,
    anchorAfter: record.anchorAfter,
    ...(record.anchorMissing ? { anchorMissing: true } : {}),
    status: statusOf(record),
    source: record.source,
    verified: record.verified,
    checkNote: record.checkNote,
    ...(record.knowledgeTopic ? { knowledgeTopic: record.knowledgeTopic } : {}),
    createdAt: record.createdAt,
    fromChapterNumber: record.chapterNumber,
    fromChapterTitle: from?.title ?? "",
    chapterNumber: record.chapterNumber,
  };
}

export type MemoryBatchCandidate = Omit<MemoryRecord, "id" | "createdAt" | "source" | "status"> & {
  comparedRevokedIds?: readonly string[];
  equivalentRevokedIds?: readonly string[];
};

const REVOKED_NOTE = "你撤销过";
const USER_CONFLICT_NOTE = "与重记结果不同";

function normalizedFact(record: Pick<MemoryRecord, "subject" | "content">): string {
  const content = record.content.normalize("NFKC").replace(/[\p{P}\s]/gu, "");
  const subject = record.subject.normalize("NFKC").replace(/[\p{P}\s]/gu, "");
  return content.startsWith(subject) ? content.slice(subject.length) : content;
}

export async function writeMemoryBatch(
  bookId: string,
  chapterId: string,
  records: MemoryBatchCandidate[],
  lineId: string = MAIN_LINE,
): Promise<MemoryRecord[]> {
  assertChapterId(chapterId);

  return withLineLock(bookId, lineId, async () => {
    const events = await readMemoryEvents(bookId, lineId);
    const resolved = resolveRecords(events);
    const chapterRecords = [...resolved.values()].filter((entry) => entry.fromChapterId === chapterId);
    const priorDecisions = chapterRecords.filter((entry) => entry.revoked ||
      (entry.source === "user" && statusOf(entry) === "active"));
    const replaces = chapterRecords
      .filter((entry) => entry.source === "auto" && !entry.revoked && !entry.superseded)
      .map((entry) => entry.id);
    const index = makeStateIndex([...priorDecisions, ...records]
      .map((entry) => ({ ...entry, chapterNumber: 1 })));
    const projected = (
      entry: Pick<MemoryRecord, "category" | "subject" | "aspect" | "content" | "quote" | "fromChapterId" | "knowledgeTopic">,
    ) => projectState({ ...entry, chapterNumber: 1 }, index);
    const createdAt = new Date().toISOString();
    const written: MemoryRecord[] = [];
    for (const { comparedRevokedIds = [], equivalentRevokedIds = [], ...record } of records) {
      const state = projected(record);
      const related = priorDecisions.filter((entry) => {
        const existing = projected(entry);
        return state.subject === existing.subject && state.slot === existing.slot;
      });
      const equal = (entry: MemoryRecord) => normalizedFact(entry) === normalizedFact(record);
      if (related.some((entry) => !entry.revoked && equal(entry))) continue;

      const revoked = related.filter((entry) => entry.revoked);
      const revokedMatch = revoked.some((entry) => equal(entry) || equivalentRevokedIds.includes(entry.id));
      const unexaminedRevocation = revoked.some((entry) => !comparedRevokedIds.includes(entry.id));
      const userDifference = related.some((entry) => !entry.revoked);
      const checkNote = revokedMatch ? REVOKED_NOTE
        : userDifference ? USER_CONFLICT_NOTE
        : unexaminedRevocation ? "这方面你撤销过记录，请确认是不是同一件事"
        : record.checkNote;
      const verified = record.verified && !revokedMatch && !userDifference && !unexaminedRevocation;
      const cleanTopic = typeof record.knowledgeTopic === "string" && record.knowledgeTopic.trim()
        ? record.knowledgeTopic.trim().slice(0, 32)
        : undefined;
      written.push({
        ...record,
        ...(cleanTopic ? { knowledgeTopic: cleanTopic } : {}),
        id: newMemoryId(),
        fromChapterId: chapterId,
        createdAt,
        source: "auto",
        verified,
        checkNote,
        status: verified ? "active" : "pending_review",
      });
    }
    await appendEvent(
      bookId,
      lineId,
      {
        type: "batch",
        at: createdAt,
        chapterId,
        records: written,
        replaces,
      },
      `记忆更新：第 ${written.length} 条记录`,
    );
    return written;
  });
}

export interface MemoryEditInput {
  category?: unknown;
  subject?: unknown;
  aspect?: unknown;
  content?: unknown;
  fromChapterId?: unknown;
  quote?: unknown;
  knowledgeTopic?: unknown;
}

interface MemoryEditOptions {

  withinAcceptance?: boolean;
}

function requiredText(value: unknown, label: string, limit: number): string {
  const valueText = typeof value === "string" ? value.trim() : "";
  if (!valueText || valueText.length > limit) {
    throw new AppError("invalid_memory_record", `${label}须填写且不能超过 ${limit} 个字`, 400);
  }
  return valueText;
}

function selectedValue(input: MemoryEditInput, field: keyof MemoryEditInput, previous: unknown): unknown {
  return Object.hasOwn(input, field) ? input[field] : previous;
}

async function writeUserMemory(
  bookId: string,
  lineId: string,
  recordId: string | null,
  input: MemoryEditInput,
  options: MemoryEditOptions,
): Promise<MemoryRecordView> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AppError("invalid_memory_record", "请填写记忆记录", 400);
  }
  const write = async () => {
    const events = await readMemoryEvents(bookId, lineId);
    const previous = recordId === null ? undefined : resolveRecords(events).get(recordId);
    if (recordId !== null && !previous) {
      throw new AppError("memory_record_not_found", "没有找到要修改的记忆记录", 404);
    }
    if (previous?.superseded) {
      throw new AppError("memory_record_superseded", "这条记录已经有新版本，请打开新版本修改", 409);
    }
    const category = selectedValue(input, "category", previous?.category);
    const template = await getBookTemplate(bookId, lineId);
    const allowedCategories = new Set(template.memoryRecords.map((item) => item.category));
    if (
      !isCategory(category) ||
      (!allowedCategories.has(category) && category !== previous?.category)
    ) {
      throw new AppError("invalid_memory_record", "请选择记忆类别", 400);
    }
    const subject = requiredText(selectedValue(input, "subject", previous?.subject), "记录对象", 60);
    const content = requiredText(selectedValue(input, "content", previous?.content), "记忆内容", 500);
    const aspect = selectedValue(input, "aspect", previous?.aspect ?? defaultAspect(category));

    if (typeof aspect !== "string" || (!isAspect(aspect) && aspect !== previous?.aspect)) {
      throw new AppError("invalid_memory_record", "请选择记忆方面", 400);
    }
    const isKnowledge = isKnowledgeStateRecord({ category, aspect });
    if (isKnowledge && !template.knowledgeTrackingEnabled && category !== previous?.category && aspect !== previous?.aspect) {
      throw new AppError("invalid_memory_record", "当前文体模板未启用人物知情记录", 400);
    }
    const rawKnowledgeTopic = selectedValue(input, "knowledgeTopic", previous?.knowledgeTopic);
    let knowledgeTopic: string | undefined;
    if (isKnowledge && rawKnowledgeTopic !== undefined && rawKnowledgeTopic !== null) {
      if (typeof rawKnowledgeTopic !== "string") {
        throw new AppError("invalid_memory_record", "知识点主题须填写文字", 400);
      }
      const trimmedTopic = rawKnowledgeTopic.trim();
      if (trimmedTopic.length > 32) {
        throw new AppError("invalid_memory_record", "知识点主题不能超过 32 个字", 400);
      }
      if (trimmedTopic) knowledgeTopic = trimmedTopic;
    }
    const fromChapterId = assertChapterId(requiredText(
      selectedValue(input, "fromChapterId", previous?.fromChapterId), "起点章", 60,
    ));
    const framework = await readFramework(bookId, lineId);
    const chapterNo = chapterNumber(framework, fromChapterId);
    if (chapterNo < 1) throw new AppError("chapter_not_found", "起点章不在当前剧情线里", 404);

    const sameChapter = previous?.fromChapterId === fromChapterId;
    const quoteInput = selectedValue(input, "quote", sameChapter ? previous?.quote ?? "" : "");
    if (typeof quoteInput !== "string" || quoteInput.length > 1_000) {
      throw new AppError("invalid_memory_record", "原文引文不能超过 1000 个字", 400);
    }
    let quote = quoteInput.trim();
    let anchorBefore = "";
    let anchorAfter = "";
    let anchorMissing = false;
    if (sameChapter && previous && !Object.hasOwn(input, "quote")) {
      ({ quote, anchorBefore, anchorAfter } = previous);
      anchorMissing = Boolean(previous.anchorMissing);
    } else if (quote) {
      const body = await readChapterBody(bookId, fromChapterId, lineId);
      const anchor = locateQuote(body.text, quote);
      if (anchor) {
        ({ quote, before: anchorBefore, after: anchorAfter } = anchor);
      } else {
        anchorMissing = true;
      }
    }

    const createdAt = new Date().toISOString();
    const record: StoredMemoryRecord = {
      id: newMemoryId(), category, subject, aspect, content, fromChapterId, quote,
      anchorBefore, anchorAfter,
      ...(anchorMissing ? { anchorMissing: true } : {}),
      ...(knowledgeTopic ? { knowledgeTopic } : {}),
      createdAt, source: "user", status: "active", verified: true,
      checkNote: anchorMissing ? "未定位到原文" : "",
    };
    await appendEvent(bookId, lineId, {
      type: "batch", at: createdAt, chapterId: fromChapterId, records: [record],
      replaces: previous ? [previous.id] : [], userEdit: true,
    }, options.withinAcceptance ? null : "记忆更新");
    if (!options.withinAcceptance) publish(bookId, "memory", { lineId, chapterId: fromChapterId });
    return recordView({ ...record, revoked: false, superseded: false, chapterNumber: chapterNo }, framework);
  };
  return options.withinAcceptance ? write() : withLineLock(bookId, lineId, write);
}

export function addMemoryRecord(
  bookId: string,
  lineId: string,
  input: MemoryEditInput,
  options: MemoryEditOptions = {},
): Promise<MemoryRecordView> {
  return writeUserMemory(bookId, lineId, null, input, options);
}

export function editMemoryRecord(
  bookId: string,
  lineId: string,
  recordId: string,
  input: MemoryEditInput,
  options: MemoryEditOptions = {},
): Promise<MemoryRecordView> {
  return writeUserMemory(bookId, lineId, recordId, input, options);
}

export async function revokeMemoryRecord(
  bookId: string,
  recordId: string,
  lineId: string = MAIN_LINE,
): Promise<void> {
  return withLineLock(bookId, lineId, async () => {
    const events = await readMemoryEvents(bookId, lineId);
    const resolved = resolveRecords(events);
    const record = resolved.get(recordId);
    if (!record) {
      throw new AppError("memory_record_not_found", "没有找到要撤销的记忆记录", 404);
    }
    if (record.revoked) return;
    if (record.superseded) throw new AppError("memory_record_superseded", "这条记录已经有新版本，请打开新版本撤销", 409);
    await appendEvent(
      bookId,
      lineId,
      { type: "revoke", at: new Date().toISOString(), recordId },
      "撤销一条记忆",
    );
    publish(bookId, "memory", { lineId, chapterId: record.fromChapterId });
  });
}

export async function restoreMemoryRecord(
  bookId: string,
  recordId: string,
  lineId: string = MAIN_LINE,
): Promise<void> {
  return withLineLock(bookId, lineId, async () => {
    const events = await readMemoryEvents(bookId, lineId);
    const resolved = resolveRecords(events);
    const record = resolved.get(recordId);
    if (!record) {
      throw new AppError("memory_record_not_found", "这条记忆不在了，可能已经被撤销", 404);
    }
    if (record.superseded) {
      throw new AppError(
        "memory_record_superseded",
        "这一章重记过，这条旧记录已被新的记录替换，不能再恢复",
        409,
      );
    }
    const promote = statusOf(record) === "pending_review";
    if (!promote && !record.revoked) {
      if (statusOf(record) === "active") return;
      throw new AppError("memory_record_not_restorable", "这条记忆没有核对通过，可以修改后再保存", 409);
    }
    await appendEvent(
      bookId,
      lineId,
      { type: "restore", at: new Date().toISOString(), recordId, promote: promote ? true : undefined },
      "恢复一条记忆",
    );
    publish(bookId, "memory", { lineId, chapterId: record.fromChapterId });
  });
}

export const confirmMemoryRecord = restoreMemoryRecord;

export async function confirmPendingMemoryRecords(
  bookId: string,
  lineId: string = MAIN_LINE,
  chapterId?: string,
): Promise<string[]> {
  if (chapterId !== undefined) assertChapterId(chapterId);
  return withLineLock(bookId, lineId, async () => {
    const events = await readMemoryEvents(bookId, lineId);
    const resolved = resolveRecords(events);
    const pending = [...resolved.values()].filter(
      (record) => statusOf(record) === "pending_review" && (!chapterId || record.fromChapterId === chapterId),
    );
    if (pending.length === 0) return [];
    const at = new Date().toISOString();
    await appendEvents(
      bookId,
      lineId,
      pending.map((record) => ({
        type: "restore" as const,
        at,
        recordId: record.id,
        promote: true as const,
      })),
      `确认 ${pending.length} 条待确认记忆`,
    );
    const chapterIds = new Set(pending.map((record) => record.fromChapterId));
    for (const id of chapterIds) {
      publish(bookId, "memory", { lineId, chapterId: id });
    }
    return pending.map((record) => record.id);
  });
}

export type MemoryQueryRecord = MemoryRecord & {
  revoked?: boolean;
  superseded?: boolean;
  chapterNumber?: number;
};

function resolveQueryRecords(
  framework: Framework,
  all: readonly MemoryQueryRecord[],
): ResolvedMemoryRecord[] {
  let chapterNumbers: Map<string, number> | null = null;
  return all.map((record) => {
    const hasResolvedFlags =
      "revoked" in record &&
      typeof record.revoked === "boolean" &&
      "superseded" in record &&
      typeof record.superseded === "boolean" &&
      typeof record.chapterNumber === "number";
    if (hasResolvedFlags) return record as ResolvedMemoryRecord;
    const chNo = typeof record.chapterNumber === "number"
      ? record.chapterNumber
      : ((chapterNumbers ??= new Map(allChapters(framework).map((c, idx) => [c.id, idx + 1]))).get(
          record.fromChapterId,
        ) ?? 0);
    return {
      ...record,
      revoked: typeof record.revoked === "boolean" ? record.revoked : record.status === "revoked",
      superseded: typeof record.superseded === "boolean" ? record.superseded : record.status === "superseded",
      chapterNumber: chNo,
    };
  });
}

const asOfResultCache = new WeakMap<readonly MemoryQueryRecord[], Map<string, AsOfEntry[]>>();

export function asOf(
  framework: Framework,
  all: readonly MemoryQueryRecord[],
  chapterNo: number,
  options: { subject?: string; includeKnowledge?: boolean } = {},
): AsOfEntry[] {
  const includeKnowledge = options.includeKnowledge === true;
  const cacheable = !options.subject && !includeKnowledge && all.length >= 200;
  let cacheKey = "";
  let cachedBucket: Map<string, AsOfEntry[]> | undefined;
  if (cacheable) {
    cacheKey = `${chapterNo}:${frameworkChaptersSig(framework)}`;
    cachedBucket = asOfResultCache.get(all);
    const hit = cachedBucket?.get(cacheKey);
    if (hit) return hit;
  }
  const chapters = allChapters(framework);

  const rows = resolveQueryRecords(framework, all)
    .filter(
      (record) =>
        statusOf(record) === "active" &&
        record.chapterNumber > 0 &&
        record.chapterNumber <= chapterNo &&
        (includeKnowledge || !isKnowledgeStateRecord(record)),
    )
    .sort(
      (a, b) =>
        a.chapterNumber - b.chapterNumber ||
        (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

  const index = makeStateIndex(rows);

  type Group = {
    record: ResolvedMemoryRecord;
    state: StateProjection;
    contents: string[];
  };

  const latest = new Map<string, Group>();

  function recordState(record: ResolvedMemoryRecord, state: StateProjection): void {
    const key = `${state.subject}\u0000${state.slot}`;
    const current = latest.get(key);

    if (!current) {
      latest.set(key, { record, state, contents: [record.content] });
      return;
    }

    if (record.chapterNumber > current.record.chapterNumber) {
      const terminal = terminalKind(current.record, current.state);

      if (terminal && !reversesTerminal(terminal, record.content)) {
        if (!current.contents.includes(record.content)) {
          current.contents.push(record.content);
        }
      } else {
        current.record = record;
        current.state = state;
        current.contents = [record.content];
      }
    } else if (record.chapterNumber === current.record.chapterNumber) {
      const derived = state.aspect === "占用" && state.subject !== record.subject;
      const previousDerived = state.aspect === "占用" && state.subject !== current.record.subject;
      if (derived && !previousDerived) return;
      if (previousDerived && !derived) {
        current.record = record;
        current.state = state;
        current.contents = [record.content];
        return;
      }
      if (
        !current.contents.some(
          (content) =>
            content.includes(record.content) ||
            record.content.includes(content),
        )
      ) {
        current.contents.push(record.content);
      }

      if (
        terminalKind(record, state) &&
        !terminalKind(current.record, current.state)
      ) {
        current.record = record;
        current.state = state;
      }
    }
  }

  for (const record of rows) {
    recordState(record, projectState(record, index));
    const occupancy = occupancyFromResidence(record, index);
    if (occupancy) recordState(record, occupancy);
  }

  const deaths = new Map<string, number>();

  for (const entry of latest.values()) {
    if (
      entry.state.aspect === "生死" &&
      lifeKind(entry.record.content) === "dead"
    ) {
      deaths.set(entry.state.subject, entry.record.chapterNumber);
    }
  }

  for (const [key, entry] of latest) {
    const diedAt = deaths.get(entry.state.subject);

    if (
      diedAt !== undefined &&
      entry.record.chapterNumber < diedAt &&
      ["伤情", "状态"].includes(entry.state.aspect)
    ) {
      latest.delete(key);
    }
  }

  const wanted = options.subject
    ? canonicalStateSubject(options.subject, index)
    : null;

  const computed = [...latest.values()]
    .filter(
      (entry) =>
        wanted === null ||
        entry.state.subject === wanted ||
        entry.record.subject === options.subject,
    )
    .sort(
      (a, b) =>
        a.record.chapterNumber - b.record.chapterNumber ||
        ZH_COLLATOR.compare(a.state.subject, b.state.subject) ||
        ZH_COLLATOR.compare(a.state.aspect, b.state.aspect),
    )
    .map(({ record, state, contents }) => ({
      subject: state.subject,
      aspect: state.aspect,
      category: record.category,
      content: contents.join("；"),
      chapterNumber: record.chapterNumber,
      chapterTitle: chapters[record.chapterNumber - 1]?.title ?? "",
      quote: record.quote,
      recordId: record.id,
    }));
  if (cacheable) {
    if (!cachedBucket) asOfResultCache.set(all, (cachedBucket = new Map()));
    cachedBucket.set(cacheKey, computed);
  }
  return computed;
}

export function knowledgeAsOf(
  framework: Framework,
  all: readonly MemoryQueryRecord[],
  chapterNo: number,
  options: { subject?: string } = {},
): MemoryRecordView[] {
  const activeRows = resolveQueryRecords(framework, all)
    .filter(
      (record) =>
        statusOf(record) === "active" &&
        record.chapterNumber > 0 &&
        record.chapterNumber <= chapterNo,
    )
    .sort(
      (a, b) =>
        a.chapterNumber - b.chapterNumber ||
        (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  const knowledgeRows = activeRows.filter((record) => isKnowledgeStateRecord(record));
  if (knowledgeRows.length === 0) return [];

  const index = makeStateIndex(activeRows);
  const latest = new Map<string, { record: ResolvedMemoryRecord; state: StateProjection }>();
  for (const record of knowledgeRows) {
    const state = projectState(record, index);
    latest.set(`${state.subject}\u0000${state.slot}`, { record, state });
  }

  const wanted = options.subject
    ? canonicalPerson(options.subject, index)
    : null;

  return [...latest.values()]
    .filter(
      (entry) =>
        wanted === null ||
        entry.state.subject === wanted ||
        entry.record.subject === options.subject,
    )
    .map(({ record }) => recordView(record, framework))
    .sort(
      (a, b) =>
        a.chapterNumber - b.chapterNumber ||
        (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

export function chapterMemoryRecords(
  all: ResolvedMemoryRecord[],
  chapterId: string,
): ResolvedMemoryRecord[] {
  return all.filter((record) => record.fromChapterId === chapterId);
}

export function subjectList(all: ResolvedMemoryRecord[]): Array<{ name: string; count: number }> {
  const counts = new Map<string, number>();
  for (const record of all) {
    if (statusOf(record) !== "active") continue;
    counts.set(record.subject, (counts.get(record.subject) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
}

export function chapterNumberOf(framework: Framework, chapterId: string): number {
  return chapterNumber(framework, chapterId);
}

export type ChapterStatusRow = MemoryChapterStatus;
