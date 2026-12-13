import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  CorruptSourceAnnotationRecord,
  CorruptSourceRecord,
  SourceAnnotationItem,
  SourceAnnotationKind,
  SourceKind,
  SourceRecord,
  SourcesListResponse,
} from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { pathExists, readFileIfExists, writeFileAtomic } from "../git.js";
import { publish } from "./events.js";
import { allChapters, readFramework } from "./framework.js";
import { isSourceTrackingEnabled } from "./book-template.js";
import { commitBook, lineDir, MAIN_LINE, withLineLock } from "./storage.js";

export { isSourceTrackingEnabled };
export const SOURCES_INDEX_PATH = "sources/index.json";
export const SOURCES_ANNOTATIONS_PATH = "sources/annotations.json";

const SOURCE_ID_RE = /^src_[a-zA-Z0-9_-]{4,64}$/;
const ANNOTATION_ID_RE = /^srcann_[a-zA-Z0-9_-]{4,64}$/;
const VALID_KINDS = new Set<SourceKind>(["interview", "doc", "note", "archive"]);
const VALID_RELIABILITY = new Set<SourceRecord["reliability"]>(["verified", "secondary", "unverified"]);

interface StoredSourceAnnotation {
  id: string;
  chapterId: string;
  kind: SourceAnnotationKind;
  sourceId: string | null;
  sourceTitle: string | null;
  quote: string;
  before: string;
  after: string;
  note: string;
  confirmed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSourceInput {
  id?: string;
  title: string;
  kind?: SourceKind;
  origin?: string;
  occurredAt?: string;
  summary?: string;
  content?: string;
  reliability?: SourceRecord["reliability"];
  tags?: string[];
}

export interface UpdateSourceInput {
  title?: string;
  kind?: SourceKind;
  origin?: string;
  occurredAt?: string;
  summary?: string;
  content?: string;
  reliability?: SourceRecord["reliability"];
  tags?: string[];
  version?: number;
}

export interface CreateSourceAnnotationInput {
  id?: string;
  chapterId: string;
  kind: SourceAnnotationKind;
  sourceId?: string | null;
  sourceTitle?: string | null;
  quote: string;
  before?: string;
  after?: string;
  note?: string;
  confirmed?: boolean;
}

export interface UpdateSourceAnnotationInput {
  kind?: SourceAnnotationKind;
  sourceId?: string | null;
  sourceTitle?: string | null;
  note?: string;
  confirmed?: boolean;
}

export type SourceAnnotationProposalAction =
  | {
      action: "add";
      id?: string;
      chapterId: string;
      kind: SourceAnnotationKind;
      sourceId?: string | null;
      sourceTitle?: string | null;
      quote: string;
      before?: string;
      after?: string;
      note?: string;
      confirmed?: boolean;
    }
  | {
      action: "update" | "confirm";
      id: string;
      kind?: SourceAnnotationKind;
      sourceId?: string | null;
      sourceTitle?: string | null;
      note?: string;
      confirmed?: boolean;
    }
  | {
      action: "delete";
      id: string;
    };

function now(): string {
  return new Date().toISOString();
}

function cleanText(raw: unknown, max: number): string {
  return typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").trim().slice(0, max) : "";
}

function cleanTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const tag = cleanText(item, 24);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 20) break;
  }
  return out;
}

export function sourceFileRel(sourceId: string): string {
  assertSourceId(sourceId);
  return `sources/${sourceId}.json`;
}

export function assertSourceId(id: string): string {
  if (!SOURCE_ID_RE.test(id)) {
    throw new AppError("invalid_source_id", "这条信源记录编号不对", 400);
  }
  return id;
}

export function assertAnnotationId(id: string): string {
  if (!ANNOTATION_ID_RE.test(id)) {
    throw new AppError("invalid_source_annotation_id", "这条来源/推测标注编号不对", 400);
  }
  return id;
}

function newSourceId(): string {
  return `src_${randomBytes(8).toString("hex")}`;
}

function newAnnotationId(): string {
  return `srcann_${randomBytes(8).toString("hex")}`;
}

async function readSourceIndex(bookId: string, lineId: string): Promise<string[]> {
  const raw = await readFileIfExists(path.join(lineDir(bookId, lineId), SOURCES_INDEX_PATH));
  if (raw === null) return [];
  try {
    const parsed = JSON.parse(raw) as { order?: unknown };
    if (Array.isArray(parsed.order)) {
      return parsed.order.filter((id): id is string => typeof id === "string" && SOURCE_ID_RE.test(id));
    }
  } catch {

  }
  return [];
}

async function writeSourceIndex(bookId: string, lineId: string, order: string[]): Promise<void> {
  await writeFileAtomic(
    path.join(lineDir(bookId, lineId), SOURCES_INDEX_PATH),
    JSON.stringify({ version: 1, order }, null, 2) + "\n",
  );
}

function parseSourceRecord(id: string, raw: string): { ok: true; record: SourceRecord } | { ok: false; corrupt: CorruptSourceRecord } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, corrupt: { corrupt: true, id, raw: raw.slice(0, 600), reason: "信源 JSON 格式损坏" } };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, corrupt: { corrupt: true, id, raw: raw.slice(0, 600), reason: "信源记录格式无效" } };
  }
  const obj = parsed as Record<string, unknown>;
  const title = cleanText(obj.title, 120);
  if (!title) {
    return { ok: false, corrupt: { corrupt: true, id, raw: raw.slice(0, 600), reason: "信源标题缺失或为空" } };
  }
  const kind = VALID_KINDS.has(obj.kind as SourceKind) ? (obj.kind as SourceKind) : "note";
  const reliability = VALID_RELIABILITY.has(obj.reliability as SourceRecord["reliability"])
    ? (obj.reliability as SourceRecord["reliability"])
    : "verified";
  const version = typeof obj.version === "number" && Number.isInteger(obj.version) && obj.version >= 1 ? obj.version : 1;
  const createdAt = typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : now();
  const updatedAt = typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : createdAt;
  return {
    ok: true,
    record: {
      id,
      title,
      kind,
      origin: cleanText(obj.origin, 200),
      occurredAt: cleanText(obj.occurredAt, 80),
      summary: cleanText(obj.summary, 400),
      content: cleanText(obj.content, 12000),
      reliability,
      tags: cleanTags(obj.tags),
      version,
      createdAt,
      updatedAt,
    },
  };
}

interface AnnotationsRawResult {
  items: StoredSourceAnnotation[];
  slots: Array<{ recordIndex?: number; raw: unknown }> | null;
  corrupt: CorruptSourceAnnotationRecord[];
  corruptFileError?: string;
}

function parseAnnotationEntry(entry: unknown, index: number): { ok: true; record: StoredSourceAnnotation } | { ok: false; corrupt: CorruptSourceAnnotationRecord } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return {
      ok: false,
      corrupt: { corrupt: true, index, raw: JSON.stringify(entry ?? null).slice(0, 600), reason: "标注项不是对象" },
    };
  }
  const obj = entry as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const chapterId = cleanText(obj.chapterId, 60);
  const kind = obj.kind === "citation" || obj.kind === "speculation" ? obj.kind : null;
  const quote = cleanText(obj.quote, 800);
  if (!ANNOTATION_ID_RE.test(id)) {
    return { ok: false, corrupt: { corrupt: true, index, ...(id ? { id } : {}), raw: JSON.stringify(entry).slice(0, 600), reason: "标注编号无效" } };
  }
  if (!chapterId || !kind || !quote) {
    return { ok: false, corrupt: { corrupt: true, index, id, raw: JSON.stringify(entry).slice(0, 600), reason: "缺少章节、类型或引文" } };
  }
  const createdAt = typeof obj.createdAt === "string" && obj.createdAt ? obj.createdAt : now();
  const updatedAt = typeof obj.updatedAt === "string" && obj.updatedAt ? obj.updatedAt : createdAt;
  return {
    ok: true,
    record: {
      id,
      chapterId,
      kind,
      sourceId: typeof obj.sourceId === "string" && SOURCE_ID_RE.test(obj.sourceId) ? obj.sourceId : null,
      sourceTitle: typeof obj.sourceTitle === "string" ? cleanText(obj.sourceTitle, 120) : null,
      quote,
      before: cleanText(obj.before, 120),
      after: cleanText(obj.after, 120),
      note: cleanText(obj.note, 600),
      confirmed: Boolean(obj.confirmed),
      createdAt,
      updatedAt,
    },
  };
}

async function readAnnotationsState(bookId: string, lineId: string): Promise<AnnotationsRawResult> {
  const filePath = path.join(lineDir(bookId, lineId), SOURCES_ANNOTATIONS_PATH);
  const raw = await readFileIfExists(filePath);
  if (raw === null) return { items: [], slots: [], corrupt: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      items: [],
      slots: null,
      corrupt: [],
      corruptFileError: "信源与推测标注文件（sources/annotations.json）损坏，已隔离保护，请先修复或重置",
    };
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown }).items)
      ? (parsed as { items: unknown[] }).items
      : null;
  if (!arr) {
    return {
      items: [],
      slots: null,
      corrupt: [],
      corruptFileError: "信源与推测标注文件格式不对，已隔离保护原文件",
    };
  }
  const items: StoredSourceAnnotation[] = [];
  const slots: Array<{ recordIndex?: number; raw: unknown }> = [];
  const corrupt: CorruptSourceAnnotationRecord[] = [];
  for (let i = 0; i < arr.length; i += 1) {
    const res = parseAnnotationEntry(arr[i], i);
    if (res.ok) {
      slots.push({ recordIndex: items.length, raw: arr[i] });
      items.push(res.record);
    } else {
      slots.push({ raw: arr[i] });
      corrupt.push(res.corrupt);
    }
  }
  return { items, slots, corrupt };
}

async function writeAnnotationsState(
  bookId: string,
  lineId: string,
  items: StoredSourceAnnotation[],
  slots: Array<{ recordIndex?: number; raw: unknown }> | null,
): Promise<void> {
  const ordered = new Map<string, StoredSourceAnnotation>(items.map((item) => [item.id, item]));
  const out: unknown[] = [];
  const seen = new Set<string>();
  if (slots) {
    for (const slot of slots) {
      if (slot.recordIndex === undefined) {
        out.push(slot.raw);
        continue;
      }
      const rawId = slot.raw && typeof slot.raw === "object" ? (slot.raw as { id?: unknown }).id : undefined;
      if (typeof rawId === "string" && ordered.has(rawId)) {
        out.push(ordered.get(rawId)!);
        seen.add(rawId);
      }
    }
  }
  for (const item of items) {
    if (!seen.has(item.id)) out.push(item);
  }
  await writeFileAtomic(
    path.join(lineDir(bookId, lineId), SOURCES_ANNOTATIONS_PATH),
    JSON.stringify({ version: 1, items: out }, null, 2) + "\n",
  );
}

function quoteStillPresent(body: string, quote: string): boolean {
  if (!body || !quote) return false;
  if (body.includes(quote)) return true;
  const compactBody = body.replace(/\s+/g, "");
  const compactQuote = quote.replace(/\s+/g, "");
  return compactQuote.length > 0 && compactBody.includes(compactQuote);
}

export async function listSources(
  bookId: string,
  lineId = MAIN_LINE,
): Promise<SourcesListResponse> {
  const [enabled, order, annState] = await Promise.all([
    isSourceTrackingEnabled(bookId, lineId),
    readSourceIndex(bookId, lineId),
    readAnnotationsState(bookId, lineId),
  ]);

  const dir = lineDir(bookId, lineId);
  const sourcesDir = path.join(dir, "sources");
  const diskFiles = await fs.readdir(sourcesDir, { withFileTypes: true }).catch(() => []);
  const discoveredIds = new Set<string>();
  for (const id of order) discoveredIds.add(id);
  for (const entry of diskFiles) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const stem = entry.name.slice(0, -5);
    if (SOURCE_ID_RE.test(stem)) discoveredIds.add(stem);
  }

  const sources: SourceRecord[] = [];
  const corruptSources: CorruptSourceRecord[] = [];
  for (const id of discoveredIds) {
    const raw = await readFileIfExists(path.join(sourcesDir, `${id}.json`));
    if (raw === null) continue;
    const parsed = parseSourceRecord(id, raw);
    if (parsed.ok) sources.push(parsed.record);
    else corruptSources.push(parsed.corrupt);
  }

  const sourceTitleById = new Map(sources.map((s) => [s.id, s.title]));
  const chapterBodyCache = new Map<string, string>();
  const annotations: SourceAnnotationItem[] = await Promise.all(
    annState.items.map(async (item) => {
      let body = chapterBodyCache.get(item.chapterId);
      if (body === undefined) {
        body = (await readFileIfExists(path.join(dir, "manuscript", `${item.chapterId}.txt`))) ?? "";
        chapterBodyCache.set(item.chapterId, body);
      }
      return {
        ...item,
        sourceTitle: (item.sourceId && sourceTitleById.get(item.sourceId)) || item.sourceTitle || null,
        anchorMissing: body ? !quoteStillPresent(body, item.quote) : true,
      };
    }),
  );

  return {
    enabled,
    sources,
    corruptSources,
    annotations,
    corruptAnnotations: annState.corrupt,
    ...(annState.corruptFileError ? { annotationsCorruptError: annState.corruptFileError } : {}),
  };
}

export async function getSourceRecord(
  bookId: string,
  sourceId: string,
  lineId = MAIN_LINE,
): Promise<SourceRecord> {
  assertSourceId(sourceId);
  const raw = await readFileIfExists(path.join(lineDir(bookId, lineId), sourceFileRel(sourceId)));
  if (raw === null) {
    throw new AppError("source_not_found", "找不到这条信源材料", 404);
  }
  const parsed = parseSourceRecord(sourceId, raw);
  if (!parsed.ok) {
    throw new AppError("source_corrupt", parsed.corrupt.reason, 422);
  }
  return parsed.record;
}

async function createSourceInsideLock(
  bookId: string,
  lineId: string,
  input: CreateSourceInput,
  options?: { commit?: boolean },
): Promise<SourceRecord> {
  const title = cleanText(input.title, 120);
  if (!title) throw new AppError("invalid_source", "请填写信源标题或受访对象", 400);
  const id = input.id ? assertSourceId(input.id) : newSourceId();
  const rel = sourceFileRel(id);
  const filePath = path.join(lineDir(bookId, lineId), rel);
  if (await pathExists(filePath)) {
    throw new AppError("duplicate_source", "这条信源编号已存在", 409);
  }
  const ts = now();
  const record: SourceRecord = {
    id,
    title,
    kind: VALID_KINDS.has(input.kind as SourceKind) ? (input.kind as SourceKind) : "interview",
    origin: cleanText(input.origin, 200),
    occurredAt: cleanText(input.occurredAt, 80),
    summary: cleanText(input.summary, 400),
    content: cleanText(input.content, 12000),
    reliability: VALID_RELIABILITY.has(input.reliability as SourceRecord["reliability"])
      ? (input.reliability as SourceRecord["reliability"])
      : "verified",
    tags: cleanTags(input.tags),
    version: 1,
    createdAt: ts,
    updatedAt: ts,
  };
  const order = await readSourceIndex(bookId, lineId);
  const nextOrder = order.includes(id) ? order : [...order, id];
  await writeFileAtomic(filePath, JSON.stringify(record, null, 2) + "\n");
  await writeSourceIndex(bookId, lineId, nextOrder);
  if (options?.commit !== false) {
    await commitBook(bookId, [rel, SOURCES_INDEX_PATH], `添加信源：${record.title}`, lineId);
    publish(bookId, "sources", { lineId, action: "created", sourceId: record.id });
  }
  return record;
}

export async function createSource(
  bookId: string,
  input: CreateSourceInput,
  lineId = MAIN_LINE,
): Promise<SourceRecord> {
  return withLineLock(bookId, lineId, () => createSourceInsideLock(bookId, lineId, input));
}

export async function updateSource(
  bookId: string,
  sourceId: string,
  input: UpdateSourceInput,
  lineId = MAIN_LINE,
): Promise<SourceRecord> {
  return withLineLock(bookId, lineId, async () => {
    const existing = await getSourceRecord(bookId, sourceId, lineId);
    if (input.version !== undefined && input.version !== existing.version) {
      throw new AppError("source_version_conflict", "这条信源刚刚被更新过，请刷新后再保存", 409);
    }
    const nextTitle = input.title !== undefined ? cleanText(input.title, 120) : existing.title;
    if (!nextTitle) throw new AppError("invalid_source", "信源标题不能为空", 400);
    const updated: SourceRecord = {
      ...existing,
      title: nextTitle,
      kind: input.kind && VALID_KINDS.has(input.kind) ? input.kind : existing.kind,
      origin: input.origin !== undefined ? cleanText(input.origin, 200) : existing.origin,
      occurredAt: input.occurredAt !== undefined ? cleanText(input.occurredAt, 80) : existing.occurredAt,
      summary: input.summary !== undefined ? cleanText(input.summary, 400) : existing.summary,
      content: input.content !== undefined ? cleanText(input.content, 12000) : existing.content,
      reliability: input.reliability && VALID_RELIABILITY.has(input.reliability)
        ? input.reliability
        : existing.reliability,
      tags: input.tags !== undefined ? cleanTags(input.tags) : existing.tags,
      version: existing.version + 1,
      updatedAt: now(),
    };
    const rel = sourceFileRel(sourceId);
    await writeFileAtomic(path.join(lineDir(bookId, lineId), rel), JSON.stringify(updated, null, 2) + "\n");
    await commitBook(bookId, [rel], `更新信源：${updated.title}`, lineId);
    publish(bookId, "sources", { lineId, action: "updated", sourceId });
    return updated;
  });
}

export async function deleteSource(
  bookId: string,
  sourceId: string,
  lineId = MAIN_LINE,
): Promise<void> {
  assertSourceId(sourceId);
  return withLineLock(bookId, lineId, async () => {
    const rel = sourceFileRel(sourceId);
    const filePath = path.join(lineDir(bookId, lineId), rel);
    if (!(await pathExists(filePath))) {
      throw new AppError("source_not_found", "找不到这条信源材料", 404);
    }
    await fs.rm(filePath, { force: true });
    const order = (await readSourceIndex(bookId, lineId)).filter((id) => id !== sourceId);
    await writeSourceIndex(bookId, lineId, order);
    await commitBook(bookId, [rel, SOURCES_INDEX_PATH], `移除信源：${sourceId}`, lineId);
    publish(bookId, "sources", { lineId, action: "deleted", sourceId });
  });
}

async function createAnnotationInsideLock(
  bookId: string,
  lineId: string,
  input: CreateSourceAnnotationInput,
  options?: { commit?: boolean },
): Promise<SourceAnnotationItem> {
  const framework = await readFramework(bookId, lineId);
  if (!allChapters(framework).some((c) => c.id === input.chapterId)) {
    throw new AppError("chapter_not_found", "标注所引用的章节不存在", 404);
  }
  const quote = cleanText(input.quote, 800);
  if (!quote) throw new AppError("invalid_source_annotation", "请选中或填写正文引文", 400);
  const kind: SourceAnnotationKind = input.kind === "speculation" ? "speculation" : "citation";
  const state = await readAnnotationsState(bookId, lineId);
  if (state.corruptFileError) {
    throw new AppError("sources_annotations_corrupt", state.corruptFileError, 409);
  }
  let sourceTitle: string | null = input.sourceTitle ? cleanText(input.sourceTitle, 120) : null;
  let sourceId: string | null = null;
  if (input.sourceId) {
    sourceId = assertSourceId(input.sourceId);
    try {
      const rec = await getSourceRecord(bookId, sourceId, lineId);
      sourceTitle = rec.title;
    } catch {

    }
  }
  const id = input.id ? assertAnnotationId(input.id) : newAnnotationId();
  if (state.items.some((i) => i.id === id)) {
    throw new AppError("duplicate_source_annotation", "这条标注记录已存在", 409);
  }
  const ts = now();
  const record: StoredSourceAnnotation = {
    id,
    chapterId: input.chapterId,
    kind,
    sourceId,
    sourceTitle,
    quote,
    before: cleanText(input.before, 120),
    after: cleanText(input.after, 120),
    note: cleanText(input.note, 600),
    confirmed: kind === "citation" ? (input.confirmed ?? true) : Boolean(input.confirmed),
    createdAt: ts,
    updatedAt: ts,
  };
  await writeAnnotationsState(bookId, lineId, [...state.items, record], state.slots);
  if (options?.commit !== false) {
    await commitBook(bookId, [SOURCES_ANNOTATIONS_PATH], `记录${kind === "speculation" ? "AI 推测标注" : "信源出处"}`, lineId);
    publish(bookId, "sources", { lineId, action: "annotation_created", annotationId: id, chapterId: input.chapterId });
  }
  const body = (await readFileIfExists(path.join(lineDir(bookId, lineId), "manuscript", `${input.chapterId}.txt`))) ?? "";
  return {
    ...record,
    anchorMissing: body ? !quoteStillPresent(body, record.quote) : true,
  };
}

export async function createSourceAnnotation(
  bookId: string,
  input: CreateSourceAnnotationInput,
  lineId = MAIN_LINE,
): Promise<SourceAnnotationItem> {
  return withLineLock(bookId, lineId, () => createAnnotationInsideLock(bookId, lineId, input));
}

async function updateAnnotationInsideLock(
  bookId: string,
  lineId: string,
  annotationId: string,
  patch: UpdateSourceAnnotationInput,
  options?: { commit?: boolean },
): Promise<SourceAnnotationItem> {
  assertAnnotationId(annotationId);
  const state = await readAnnotationsState(bookId, lineId);
  if (state.corruptFileError) {
    throw new AppError("sources_annotations_corrupt", state.corruptFileError, 409);
  }
  const index = state.items.findIndex((i) => i.id === annotationId);
  if (index < 0) {
    throw new AppError("source_annotation_not_found", "找不到这条信源/推测标注", 404);
  }
  const existing = state.items[index]!;
  let sourceId = existing.sourceId;
  let sourceTitle = existing.sourceTitle;
  if (patch.sourceId !== undefined) {
    if (patch.sourceId === null || patch.sourceId === "") {
      sourceId = null;
      sourceTitle = patch.sourceTitle !== undefined ? cleanText(patch.sourceTitle, 120) || null : null;
    } else {
      sourceId = assertSourceId(patch.sourceId);
      try {
        sourceTitle = (await getSourceRecord(bookId, sourceId, lineId)).title;
      } catch {
        sourceTitle = patch.sourceTitle !== undefined ? cleanText(patch.sourceTitle, 120) || existing.sourceTitle : existing.sourceTitle;
      }
    }
  } else if (patch.sourceTitle !== undefined) {
    sourceTitle = cleanText(patch.sourceTitle, 120) || null;
  }

  const next: StoredSourceAnnotation = {
    ...existing,
    kind: patch.kind === "citation" || patch.kind === "speculation" ? patch.kind : existing.kind,
    sourceId,
    sourceTitle,
    note: patch.note !== undefined ? cleanText(patch.note, 600) : existing.note,
    confirmed: patch.confirmed !== undefined ? Boolean(patch.confirmed) : existing.confirmed,
    updatedAt: now(),
  };
  const updatedList = [...state.items];
  updatedList[index] = next;
  await writeAnnotationsState(bookId, lineId, updatedList, state.slots);
  if (options?.commit !== false) {
    await commitBook(bookId, [SOURCES_ANNOTATIONS_PATH], `更新信源标注：${next.quote.slice(0, 20)}`, lineId);
    publish(bookId, "sources", { lineId, action: "annotation_updated", annotationId, chapterId: next.chapterId });
  }
  return { ...next, anchorMissing: false };
}

export async function updateSourceAnnotation(
  bookId: string,
  annotationId: string,
  patch: UpdateSourceAnnotationInput,
  lineId = MAIN_LINE,
): Promise<SourceAnnotationItem> {
  return withLineLock(bookId, lineId, () => updateAnnotationInsideLock(bookId, lineId, annotationId, patch));
}

async function deleteAnnotationInsideLock(
  bookId: string,
  lineId: string,
  annotationId: string,
  options?: { commit?: boolean },
): Promise<void> {
  assertAnnotationId(annotationId);
  const state = await readAnnotationsState(bookId, lineId);
  if (state.corruptFileError) {
    throw new AppError("sources_annotations_corrupt", state.corruptFileError, 409);
  }
  const index = state.items.findIndex((i) => i.id === annotationId);
  if (index < 0) {
    throw new AppError("source_annotation_not_found", "找不到这条信源/推测标注", 404);
  }
  const target = state.items[index]!;
  const updatedList = state.items.filter((i) => i.id !== annotationId);
  await writeAnnotationsState(bookId, lineId, updatedList, state.slots);
  if (options?.commit !== false) {
    await commitBook(bookId, [SOURCES_ANNOTATIONS_PATH], `删除信源标注：${target.quote.slice(0, 20)}`, lineId);
    publish(bookId, "sources", { lineId, action: "annotation_deleted", annotationId, chapterId: target.chapterId });
  }
}

export async function deleteSourceAnnotation(
  bookId: string,
  annotationId: string,
  lineId = MAIN_LINE,
): Promise<void> {
  return withLineLock(bookId, lineId, () => deleteAnnotationInsideLock(bookId, lineId, annotationId));
}

export async function applySourceAnnotationProposal(
  bookId: string,
  lineId: string,
  action: SourceAnnotationProposalAction,
): Promise<SourceAnnotationItem | null> {
  if (action.action === "delete") {
    await deleteAnnotationInsideLock(bookId, lineId, action.id, { commit: false });
    return null;
  }
  if (action.action === "add") {
    return createAnnotationInsideLock(bookId, lineId, action, { commit: false });
  }
  return updateAnnotationInsideLock(
    bookId,
    lineId,
    action.id,
    {
      ...(action.kind !== undefined ? { kind: action.kind } : {}),
      ...(action.sourceId !== undefined ? { sourceId: action.sourceId } : {}),
      ...(action.sourceTitle !== undefined ? { sourceTitle: action.sourceTitle } : {}),
      ...(action.note !== undefined ? { note: action.note } : {}),
      ...(action.action === "confirm" ? { confirmed: true } : action.confirmed !== undefined ? { confirmed: action.confirmed } : {}),
    },
    { commit: false },
  );
}
