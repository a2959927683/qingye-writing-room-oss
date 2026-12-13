import { createHash, randomBytes } from "node:crypto";
import {
  FRAMEWORK_LIMITS,
  type Chapter,
  type ChapterFreedom,
  type ChapterOutlineInput,
  type Framework,
  type FrameworkPart,
  type DraftPart,
} from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { pathExists } from "../git.js";
import { getBookTemplate } from "./book-template.js";
import { createFileSignatureCache } from "./file-cache.js";
import { publish } from "./events.js";
import type { GenreField } from "./genres.js";
import {
  MAIN_LINE,
  assertBookId,
  assertChapterId,
  assertLineId,
  commitBook,
  frameworkFile,
  manuscriptFile,
  readJsonFileResult,
  withLineLock,
  writeJsonFile,
} from "./storage.js";

type FrameworkFieldValue = string | string[] | number;

export interface ChapterWithHook extends Chapter {
  hook?: string;
  fields?: Record<string, FrameworkFieldValue>;
}

export interface EditablePart extends FrameworkPart {
  chapters: ChapterWithHook[];
}

export interface EditableFramework extends Framework {
  parts: EditablePart[];
}

export interface EditableChapterInput extends ChapterOutlineInput {
  hook?: string;
  fields?: Record<string, unknown>;

  version?: string;
}

interface EditOptions {
  commit?: boolean;
}

const EMPTY_FRAMEWORK: EditableFramework = { parts: [] };
const HOOK_LIMIT = 400;
const FRAMEWORK_PATH = "framework.json";
const CHAPTER_FREEDOMS = new Set<ChapterFreedom>(["tight", "medium", "loose"]);

export function normalizeChapterFreedom(value: unknown): ChapterFreedom {
  return typeof value === "string" && CHAPTER_FREEDOMS.has(value as ChapterFreedom)
    ? (value as ChapterFreedom)
    : "medium";
}

function assertChapterFreedom(value: unknown): ChapterFreedom {
  if (typeof value !== "string" || !CHAPTER_FREEDOMS.has(value as ChapterFreedom)) {
    throw new AppError("invalid_chapter_freedom", "写作自由度只能是紧、中或松", 400);
  }
  return value as ChapterFreedom;
}

export function newId(prefix: "part" | "ch"): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function normalizeChapter(raw: ChapterWithHook): ChapterWithHook {
  if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.title !== "string") {
    throw new Error("chapter shape");
  }
  const { freedom: rawFreedom, ...rest } = raw;
  const freedom =
    typeof rawFreedom === "string" && CHAPTER_FREEDOMS.has(rawFreedom as ChapterFreedom)
      ? (rawFreedom as ChapterFreedom)
      : undefined;
  return {
    ...rest,
    status: raw.status === "done" ? "done" : "draft",
    outline: typeof raw.outline === "string" ? raw.outline : "",
    emotion: typeof raw.emotion === "string" ? raw.emotion : "",
    characters: Array.isArray(raw.characters)
      ? raw.characters.filter((item): item is string => typeof item === "string")
      : [],
    hook: typeof raw.hook === "string" ? raw.hook : "",
    ...(freedom !== undefined ? { freedom } : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date(0).toISOString(),
  };
}

export function normalizeFramework(parsed: unknown): EditableFramework {
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as EditableFramework).parts)) {
    throw new Error("framework shape");
  }
  const parts = (parsed as EditableFramework).parts.map((part) => {
    if (!part || typeof part.id !== "string" || !part.id || typeof part.title !== "string" ||
      !Array.isArray(part.chapters)) {
      throw new Error("part shape");
    }
    return {
      ...part,
      summary: typeof part.summary === "string" ? part.summary : "",
      climax: typeof part.climax === "string" ? part.climax : "",
      chapters: part.chapters.map(normalizeChapter),
    };
  });
  const ids = parts.flatMap((part) => [part.id, ...part.chapters.map((chapter) => chapter.id)]);
  if (new Set(ids).size !== ids.length) throw new Error("duplicate framework ids");
  return { ...parsed, parts };
}

function corruptFrameworkError(raw: string): AppError {
  return new AppError("framework_corrupt", "框架文件读不了，请检查数据目录里的原文", 500, {
    rawOutputPreview: raw.slice(0, 2048),
  });
}

const frameworkCache = createFileSignatureCache<EditableFramework>();

export async function readFrameworkCached(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<EditableFramework> {
  const file = frameworkFile(assertBookId(bookId), lineId);
  return frameworkCache.getOrLoad(file, async () => {
    const read = await readJsonFileResult<unknown>(file, "全书框架");
    if (!read.ok) {
      if (read.reason === "missing") return structuredClone(EMPTY_FRAMEWORK);
      throw corruptFrameworkError(read.raw);
    }
    try {
      return normalizeFramework(read.value);
    } catch {
      throw corruptFrameworkError(read.raw);
    }
  });
}

export async function readFramework(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<EditableFramework> {
  return structuredClone(await readFrameworkCached(bookId, lineId));
}

export async function writeFramework(
  bookId: string,
  framework: Framework,
  lineId: string = MAIN_LINE,
): Promise<void> {
  await writeJsonFile(frameworkFile(bookId, lineId), framework);
}

export function frameworkVersion(framework: Framework): string {
  const structural = framework.parts.map((part) => ({
    id: part.id,
    title: part.title,
    summary: part.summary,
    climax: part.climax,
    chapterIds: part.chapters.map((chapter) => chapter.id),
  }));
  return createHash("sha256").update(JSON.stringify(structural)).digest("hex").slice(0, 16);
}

function assertFrameworkVersion(framework: Framework, expected?: string): void {
  if (expected !== undefined && expected !== frameworkVersion(framework)) {
    throw new AppError("version_conflict", "框架在别处改过了，重新载入后再操作", 409);
  }
}


export function allChapters(framework: Framework): Chapter[] {
  return framework.parts.flatMap((part) => part.chapters);
}

export function findChapter(framework: Framework, chapterId: string): Chapter | null {
  return allChapters(framework).find((chapter) => chapter.id === chapterId) ?? null;
}

export function chapterNumber(framework: Framework, chapterId: string): number {
  return allChapters(framework).findIndex((chapter) => chapter.id === chapterId) + 1;
}

export function chapterByIdOrThrow(framework: Framework, chapterId: string): Chapter {
  const chapter = findChapter(framework, chapterId);
  if (!chapter) throw new AppError("chapter_not_found", "这一章不在框架里", 404);
  return chapter;
}

export async function createFirstChapter(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<{ framework: Framework; chapter: Chapter; created: boolean }> {
  const framework = await readFramework(bookId, lineId);
  const existing = allChapters(framework)[0];
  if (existing) return { framework, chapter: existing, created: false };
  const template = await getBookTemplate(bookId, lineId);
  const now = new Date().toISOString();
  const chapter: Chapter = {
    id: newId("ch"),
    title: `第一${template.chapterLabel ?? "章"}`,
    status: "draft",
    outline: "",
    emotion: "",
    characters: [],
    updatedAt: now,
  };
  const part = framework.parts[0] ?? await createDefaultPart(bookId, lineId, template);
  if (framework.parts.length === 0) framework.parts.push(part);
  part.chapters.push(chapter);
  await writeFramework(bookId, framework, lineId);
  await commitBook(bookId, ["framework.json"], `新建第一${template.chapterLabel ?? "章"}：${chapter.title}`, lineId);
  return { framework, chapter, created: true };
}

export async function markChapterDone(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
): Promise<{ chapter: Chapter; number: number; changed: boolean }> {
  assertChapterId(chapterId);
  const framework = await readFramework(bookId, lineId);
  const chapter = chapterByIdOrThrow(framework, chapterId);
  const number = chapterNumber(framework, chapterId);
  if (chapter.status === "done") return { chapter, number, changed: false };

  chapter.status = "done";
  await writeFramework(bookId, framework, lineId);
  return { chapter, number, changed: true };
}

export async function resetChapterStatus(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
): Promise<void> {
  const framework = await readFramework(bookId, lineId);
  const chapter = findChapter(framework, chapterId);
  if (!chapter || chapter.status !== "done") return;
  chapter.status = "draft";
  await writeFramework(bookId, framework, lineId);
}

export async function commitChapterDone(
  bookId: string,
  chapterId: string,
  message: string,
  lineId: string = MAIN_LINE,
): Promise<string | null> {
  return commitBook(
    bookId,
    ["framework.json", `manuscript/${assertChapterId(chapterId)}.txt`],
    message,
    lineId,
  );
}

export async function finishChapter(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
): Promise<{ chapter: Chapter; archive: string | null; number: number }> {
  const { chapter, number } = await markChapterDone(bookId, chapterId, lineId);
  const archive = await commitChapterDone(
    bookId,
    chapterId,
    `本章写完：第 ${number} 章 ${chapter.title}`,
    lineId,
  );
  return { chapter, archive, number };
}

export async function appendChapter(
  bookId: string,
  input: EditableChapterInput,
  lineId: string = MAIN_LINE,
): Promise<ChapterWithHook> {
  return insertChapter(bookId, input, lineId);
}

async function createDefaultPart(
  bookId: string,
  lineId: string,
  existingTemplate?: Awaited<ReturnType<typeof getBookTemplate>>,
): Promise<EditablePart> {
  const template = existingTemplate ?? await getBookTemplate(bookId, lineId);
  return {
    id: newId("part"),
    title: template.framework.partFields ? `第一${template.partLabel ?? "部"}` : "",
    summary: "",
    climax: "",
    chapters: [],
  };
}

function partById(framework: EditableFramework, partId: string): EditablePart {
  const part = framework.parts.find((candidate) => candidate.id === partId);
  if (!part) throw new AppError("part_not_found", "这一部不在框架里", 404);
  return part;
}

function chapterPart(framework: EditableFramework, chapterId: string): EditablePart {
  assertChapterId(chapterId);
  const owner = framework.parts.find((part) => part.chapters.some((chapter) => chapter.id === chapterId));
  if (!owner) throw new AppError("chapter_not_found", "这一章不在框架里", 404);
  return owner;
}

function insertionIndex(part: EditablePart, beforeChapterId?: string | null): number {
  if (!beforeChapterId) return part.chapters.length;
  const index = part.chapters.findIndex((chapter) => chapter.id === beforeChapterId);
  if (index < 0) {
    throw new AppError("chapter_position_changed", "要插入的位置已变动，请重新选择", 409);
  }
  return index;
}

async function persistFrameworkEdit(
  bookId: string,
  lineId: string,
  framework: EditableFramework,
  message: string,
  event: Record<string, unknown>,
  options: EditOptions,
  paths: string[] = [FRAMEWORK_PATH],
): Promise<void> {
  await writeFramework(bookId, framework, lineId);
  if (options.commit !== false) {
    await commitBook(bookId, paths, message, lineId);
    publish(bookId, "framework", { ...event, lineId });
  }
}

export async function insertChapter(
  bookId: string,
  input: EditableChapterInput & { partId?: string; beforeChapterId?: string | null },
  lineId: string = MAIN_LINE,
  options: EditOptions = {},
): Promise<ChapterWithHook> {
  const framework = await readFramework(bookId, lineId);
  assertFrameworkVersion(framework, input.version);
  const part = input.partId
    ? partById(framework, input.partId)
    : (input.beforeChapterId && chapterPart(framework, input.beforeChapterId)) ||
      framework.parts.at(-1) || await createDefaultPart(bookId, lineId);
  const index = insertionIndex(part, input.beforeChapterId);
  const freedom = input.freedom !== undefined ? assertChapterFreedom(input.freedom) : undefined;
  const chapter: ChapterWithHook = {
    id: newId("ch"),
    status: "draft",
    updatedAt: new Date().toISOString(),
    ...chapterFields(input),
    ...(freedom !== undefined ? { freedom } : {}),
  };

  const { framework: template } = await getBookTemplate(bookId, lineId);
  const fields = customChapterFields(input.fields, template.chapterFields);
  if (fields) chapter.fields = fields;
  if (framework.parts.length === 0) framework.parts.push(part);
  part.chapters.splice(index, 0, chapter);
  await persistFrameworkEdit(bookId, lineId, framework, `添加章节：${chapter.title}`, {
    chapterId: chapter.id,
    created: true,
  }, options);
  return chapter;
}

export async function moveChapter(
  bookId: string,
  chapterId: string,
  input: { partId: string; beforeChapterId?: string | null; version?: string },
  lineId: string = MAIN_LINE,
  options: EditOptions = {},
): Promise<ChapterWithHook> {
  const framework = await readFramework(bookId, lineId);
  assertFrameworkVersion(framework, input.version);
  const source = chapterPart(framework, chapterId);
  const target = partById(framework, input.partId);
  const index = source.chapters.findIndex((chapter) => chapter.id === chapterId);
  const chapter = source.chapters[index]!;
  if (source === target && input.beforeChapterId === chapterId) return chapter;
  insertionIndex(target, input.beforeChapterId);
  source.chapters.splice(index, 1);
  target.chapters.splice(insertionIndex(target, input.beforeChapterId), 0, chapter);
  await persistFrameworkEdit(bookId, lineId, framework, `调整章节顺序：${chapter.title}`, {
    chapterId,
    moved: true,
  }, options);
  return chapter;
}

export async function deleteChapter(
  bookId: string,
  chapterId: string,
  input: { confirmed: boolean; version?: string },
  lineId: string = MAIN_LINE,
  options: EditOptions = {},
): Promise<ChapterWithHook> {
  if (input.confirmed !== true) throw new AppError("needs_confirmation", "请先确认从目录删除这一章", 400);
  const framework = await readFramework(bookId, lineId);
  assertFrameworkVersion(framework, input.version);
  const part = chapterPart(framework, chapterId);
  const index = part.chapters.findIndex((chapter) => chapter.id === chapterId);
  const [chapter] = part.chapters.splice(index, 1);
  const paths = [FRAMEWORK_PATH];
  if (options.commit !== false && await pathExists(manuscriptFile(bookId, chapterId, lineId))) {
    paths.push(`manuscript/${chapterId}.txt`);
  }
  await persistFrameworkEdit(bookId, lineId, framework, `从目录删除章节：${chapter!.title}`, {
    chapterId,
    deleted: true,
  }, options, paths);
  return chapter!;
}

export interface FrameworkPartInput {
  title: string;
  summary?: string;
  climax?: string;
  chapterIds?: string[];
  moveUnlistedToPartId?: string;
  version?: string;
}

export async function saveFrameworkPart(
  bookId: string,
  partId: string | null,
  input: FrameworkPartInput,
  lineId: string = MAIN_LINE,
  options: EditOptions = {},
): Promise<EditablePart> {
  const template = await getBookTemplate(bookId, lineId);
  if (template.framework.partFields === null) {
    throw new AppError("genre_has_no_parts", "这个文体的框架只有章节，无需分部", 400);
  }
  const framework = await readFramework(bookId, lineId);
  assertFrameworkVersion(framework, input.version);
  const part = partId ? partById(framework, partId) : {
    id: newId("part"), title: "", summary: "", climax: "", chapters: [],
  };
  const title = limitText(input.title, FRAMEWORK_LIMITS.partTitle, "部标题", "part_title_too_long");
  if (!title) throw new AppError("invalid_part_title", "请为这一部填写标题", 400);
  part.title = title;
  part.summary = limitText(input.summary ?? part.summary, FRAMEWORK_LIMITS.partSummary, "本部讲什么", "part_summary_too_long");
  part.climax = limitText(input.climax ?? part.climax, FRAMEWORK_LIMITS.partClimax, "本部高潮与结尾", "part_climax_too_long");
  if (input.chapterIds !== undefined) setPartMembership(framework, part, input.chapterIds, input.moveUnlistedToPartId);
  if (!partId) framework.parts.push(part);
  await persistFrameworkEdit(bookId, lineId, framework, `保存分部：${title}`, { partId: part.id }, options);
  return part;
}

function setPartMembership(
  framework: EditableFramework,
  part: EditablePart,
  ids: string[],
  destinationId?: string,
): void {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string") || new Set(ids).size !== ids.length) {
    throw new AppError("invalid_part_chapters", "请选择不重复的章节", 400);
  }
  const excluded = part.chapters.filter((chapter) => !ids.includes(chapter.id));
  if (excluded.length && (!destinationId || destinationId === part.id)) {
    throw new AppError("missing_partition_destination", "请为移出这一部的章节选择去向", 400);
  }
  const selected = ids.map((id) => chapterPart(framework, id).chapters.find((chapter) => chapter.id === id)!);
  const destination = destinationId ? partById(framework, destinationId) : null;
  const selectedIds = new Set(ids);
  for (const other of framework.parts) {
    other.chapters = other.chapters.filter((chapter) => !selectedIds.has(chapter.id));
  }
  part.chapters = selected;
  destination?.chapters.push(...excluded);
}


function limitText(value: unknown, max: number, label: string, code: string): string {
  const text = typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "";
  if (text.length > max) {
    throw new AppError(
      code,
      `${label}最多 ${max} 字，这次有 ${text.length} 字，多出 ${text.length - max} 字。你填的内容还在，删短一点再保存。`,
      400,
    );
  }
  return text;
}

function normalizeCharacterNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new AppError("invalid_characters", "出场人物请逐个填写名字", 400);
  }
  const characters = [...new Set(value
    .map((item) => limitText(item, FRAMEWORK_LIMITS.characters, "出场人物", "character_too_long"))
    .filter(Boolean))];
  if (characters.length > 20) {
    throw new AppError("too_many_characters", "一章最多 20 个出场人物，删掉几个再保存", 400);
  }
  return characters;
}

function chapterFields(input: EditableChapterInput): Pick<ChapterWithHook, "title" | "outline" | "emotion" | "characters" | "hook"> {
  const title = limitText(input.title, FRAMEWORK_LIMITS.chapterTitle, "章节标题", "chapter_title_too_long");
  if (!title) throw new AppError("invalid_chapter_title", "章节要有一个标题", 400);
  return {
    title,
    outline: limitText(input.outline, FRAMEWORK_LIMITS.outline, "必须发生的事", "outline_too_long"),
    emotion: limitText(input.emotion, FRAMEWORK_LIMITS.emotion, "本章情绪走向", "emotion_too_long"),
    characters: normalizeCharacterNames(input.characters ?? []),
    hook: limitText(input.hook, HOOK_LIMIT, "章末钩子", "hook_too_long"),
  };
}

function customChapterFields(
  input: Record<string, unknown> | undefined,
  fields: readonly GenreField[],
): Record<string, FrameworkFieldValue> | undefined {
  if (!input) return undefined;
  const base = new Set(["title", "outline", "emotion", "characters", "hook"]);
  const result: Record<string, FrameworkFieldValue> = {};
  for (const field of fields) {
    if (base.has(field.id) || input[field.id] === undefined) continue;
    const value = input[field.id];
    if (field.type === "names") {
      result[field.id] = normalizeCharacterNames(value);
    } else if (field.type === "number") {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new AppError("invalid_framework_field", `${field.label}请填写数字`, 400);
      }
      result[field.id] = value;
    } else {
      if (typeof value !== "string") {
        throw new AppError("invalid_framework_field", `${field.label}请填写文字`, 400);
      }
      result[field.id] = limitText(value, FRAMEWORK_LIMITS.outline, field.label, "framework_field_too_long");
    }
  }
  return result;
}

export async function saveChapterOutline(
  bookId: string,
  chapterId: string,
  input: EditableChapterInput,
  lineId: string = MAIN_LINE,
  options: EditOptions = {},
): Promise<ChapterWithHook> {
  const framework = await readFramework(bookId, lineId);
  const chapter = chapterPart(framework, chapterId).chapters.find((item) => item.id === chapterId)!;
  if (input.version !== undefined && input.version !== chapter.updatedAt) {
    throw new AppError("version_conflict", "这一章的章纲在别处改过了，重新载入后再保存", 409);
  }
  const fields = chapterFields({ ...input, hook: input.hook ?? chapter.hook });
  const freedom = input.freedom !== undefined ? assertChapterFreedom(input.freedom) : chapter.freedom;
  const { framework: template } = await getBookTemplate(bookId, lineId);
  const extra = customChapterFields(input.fields, template.chapterFields);
  const updatedAt = new Date(Math.max(Date.now(), (Date.parse(chapter.updatedAt) || 0) + 1)).toISOString();
  Object.assign(chapter, fields, { updatedAt });
  if (freedom !== undefined) chapter.freedom = freedom;
  if (extra) {
    const nextFields: Record<string, FrameworkFieldValue> = { ...chapter.fields };
    const base = new Set(["title", "outline", "emotion", "characters", "hook"]);
    for (const field of template.chapterFields) {
      if (!base.has(field.id) && input.fields?.[field.id] === undefined) {
        delete nextFields[field.id];
      }
    }
    Object.assign(nextFields, extra);
    if (Object.keys(nextFields).length > 0) chapter.fields = nextFields;
    else delete chapter.fields;
  }
  await persistFrameworkEdit(bookId, lineId, framework, `改章纲：第 ${chapterNumber(framework, chapterId)} 章 ${chapter.title}`, {
    chapterId,
    updated: true,
  }, options);
  return chapter;
}

export async function setChapterFreedom(
  bookId: string,
  lineId: string,
  chapterId: string,
  freedom: ChapterFreedom,
): Promise<Chapter> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);
  const validFreedom = assertChapterFreedom(freedom);
  return withLineLock(bookId, lineId, async () => {
    const framework = await readFramework(bookId, lineId);
    const chapter = chapterPart(framework, chapterId).chapters.find((item) => item.id === chapterId)!;
    const number = chapterNumber(framework, chapterId);
    chapter.freedom = validFreedom;
    await persistFrameworkEdit(
      bookId,
      lineId,
      framework,
      `调整章节自由度：第 ${number} 章 ${chapter.title}（${validFreedom}）`,
      { chapterId, freedom: validFreedom },
      { commit: true },
    );
    return chapter;
  });
}

export async function applyDraftPart(
  bookId: string,
  draft: Omit<DraftPart, "chapters"> & { chapters: EditableChapterInput[] },
  lineId: string = MAIN_LINE,
  origin: { batchId?: string; order?: number; commit?: boolean } = {},
): Promise<FrameworkPart> {
  const framework = await readFramework(bookId, lineId);
  const part: EditablePart = {
    id: newId("part"),
    title: draft.title,
    summary: draft.summary,
    climax: draft.climax,
    chapters: draft.chapters.map((chapter) => ({
      id: newId("ch"),
      title: chapter.title,
      status: "draft",
      outline: chapter.outline,
      emotion: chapter.emotion,
      characters: chapter.characters,
      hook: limitText(chapter.hook, HOOK_LIMIT, "章末钩子", "hook_too_long"),
      updatedAt: new Date().toISOString(),
    })),
    ...(origin.batchId ? { sourceBatchId: origin.batchId } : {}),
    ...(typeof origin.order === "number" ? { sourceOrder: origin.order } : {}),
  };
  framework.parts.splice(insertIndexForPart(framework.parts, part), 0, part);
  await persistFrameworkEdit(bookId, lineId, framework, `采纳框架：${part.title}（${part.chapters.length} 章）`, {
    partId: part.id,
  }, origin);
  return part;
}

function insertIndexForPart(parts: FrameworkPart[], incoming: FrameworkPart): number {
  const order = incoming.sourceOrder;
  if (!incoming.sourceBatchId || typeof order !== "number") return parts.length;
  const sameBatch = parts
    .map((part, index) => ({ part, index }))
    .filter(({ part }) => part.sourceBatchId === incoming.sourceBatchId);
  if (sameBatch.length === 0) return parts.length;
  const before = sameBatch.find(
    ({ part }) => (part.sourceOrder ?? Number.MAX_SAFE_INTEGER) > order,
  );
  return before ? before.index : sameBatch[sameBatch.length - 1]!.index + 1;
}

export function chapterContext(
  framework: Framework,
  chapterId: string,
): { chapter: Chapter; number: number; previous: Chapter | null; partTitle: string } {
  const chapters = allChapters(framework);
  const index = chapters.findIndex((item) => item.id === chapterId);
  if (index < 0) throw new AppError("chapter_not_found", "这一章不在框架里", 404);
  const part = framework.parts.find((item) => item.chapters.some((c) => c.id === chapterId));
  return {
    chapter: chapters[index]!,
    number: index + 1,
    previous: index > 0 ? chapters[index - 1]! : null,
    partTitle: part?.title ?? "",
  };
}
