import { randomBytes } from "node:crypto";
import { countWords } from "../../../shared/text.js";
import type { ChapterFreedom, LoreCard } from "../../../shared/types.js";
import {
  MERGE_MAX_ITEMS,
  type LineMergeOpView,
  type MergeConsistencyStatus,
  type MergeDiffStatus,
  type MergeOpStatus,
  type MergePlan,
  type MergePlanChapterRow,
  type MergePlanLoreRow,
  type MergeProposalResult,
  type MergeRequest,
} from "../../../shared/line-merge.js";
import { getDb } from "../db.js";
import { AppError } from "../errors.js";
import { scheduleChapterMemory } from "./archivist.js";
import { runConsistencyCheck } from "./diagnostics.js";
import { publish, subscribePersistent, type AppEvent } from "./events.js";
import {
  findChapter,
  newId,
  readFramework,
  writeFramework,
  type ChapterWithHook,
  type EditableFramework,
  type EditablePart,
} from "./framework.js";
import { listStoryLines } from "./lines.js";
import {
  createCardFromProposal,
  getCard,
  listCards,
  loreCardPath,
  updateCard,
  type LoreCardWithExclusions,
} from "./lore.js";
import {
  readChapterBody,
  refreshChapterWordCount,
  writeChapterBody,
} from "./manuscript.js";
import {
  createProposalChecklist,
  registerProposalTarget,
  type NewProposalItem,
} from "./proposals.js";
import {
  MAIN_LINE,
  assertBookId,
  assertCardId,
  assertChapterId,
  assertLineId,
  isLineActive,
  outsideBookLock,
} from "./storage.js";

interface LineMergeOpRow {
  id: string;
  book_id: string;
  source_line_id: string;
  target_line_id: string;
  proposal_id: string;
  chapter_ids_json: string;
  lore_ids_json: string;
  status: MergeOpStatus;
  consistency_status: MergeConsistencyStatus;
  consistency_report_id: string | null;
  created_at: string;
  updated_at: string;
}

interface LineMergeChapterBefore {
  chapterId: string;
  title: string;
  status: "draft" | "done";
  wordCount: number;
  version: string;
  outline: string;
  textPreview: string;
}

interface LineMergeChapterAfter {
  chapterId: string;
  sourceLineId: string;
  title: string;
  text: string;
  status: "draft" | "done";
  outline: string;
  emotion: string;
  characters: string[];
  hook?: string;
  freedom?: ChapterFreedom;
  fields?: Record<string, string | string[] | number>;
  includeOutline: boolean;
  targetPartId: string | null;
  sourcePartId: string;
  sourcePartTitle: string;
  sourcePartSummary: string;
  sourcePartClimax: string;
  insertBeforeChapterId: string | null;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

let runtimeInitialized = false;
let unsubscribePersistent: (() => void) | null = null;
const consistencyMessages = new Map<string, string>();

function now(): string {
  return new Date().toISOString();
}

function newMergeOpId(): string {
  return `lmop_${randomBytes(8).toString("hex")}`;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function rowToOpView(row: LineMergeOpRow): LineMergeOpView {
  let consistencyMessage = consistencyMessages.get(row.id) ?? null;
  if (!consistencyMessage && row.consistency_status === "failed") {
    consistencyMessage = "合并已保存；自动一致性检查未完成，可稍后手动重跑";
  }
  return {
    id: row.id,
    bookId: row.book_id,
    sourceLineId: row.source_line_id,
    targetLineId: row.target_line_id,
    proposalId: row.proposal_id,
    chapterIds: parseStringArray(row.chapter_ids_json),
    loreIds: parseStringArray(row.lore_ids_json),
    status: row.status,
    consistencyStatus: row.consistency_status,
    consistencyReportId: row.consistency_report_id,
    consistencyMessage,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function assertValidMergeLines(bookId: string, sourceLineId: string, targetLineId: string): {
  bookId: string;
  sourceLineId: string;
  targetLineId: string;
} {
  const cleanBookId = assertBookId(bookId);
  const cleanSource = assertLineId(sourceLineId);
  const cleanTarget = assertLineId(targetLineId);
  if (cleanSource === cleanTarget) {
    throw new AppError("merge_same_line", "来源剧情线和目标剧情线不能是同一条", 400);
  }
  if (!isLineActive(cleanBookId, cleanSource)) {
    throw new AppError("source_line_not_found", "来源剧情线不存在或已删除", 404);
  }
  if (!isLineActive(cleanBookId, cleanTarget)) {
    throw new AppError("target_line_not_found", "目标剧情线不存在或已删除", 404);
  }
  return { bookId: cleanBookId, sourceLineId: cleanSource, targetLineId: cleanTarget };
}

function normalizedOutlineSignature(chapter: ChapterWithHook): string {
  const rawFields = chapter.fields;
  const sortedFields = rawFields
    ? Object.keys(rawFields)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = rawFields[key];
          return acc;
        }, {})
    : {};
  return JSON.stringify({
    title: chapter.title.trim(),
    outline: chapter.outline.trim(),
    emotion: chapter.emotion.trim(),
    characters: chapter.characters.map((c) => c.trim()),
    hook: (chapter.hook ?? "").trim(),
    freedom: chapter.freedom ?? null,
    fields: sortedFields,
  });
}

function isLoreCardDifferent(source: LoreCardWithExclusions, target: LoreCardWithExclusions): boolean {
  return (
    source.category !== target.category ||
    source.name !== target.name ||
    source.summary !== target.summary ||
    source.detail !== target.detail ||
    source.bring !== target.bring ||
    JSON.stringify(source.aliases) !== JSON.stringify(target.aliases) ||
    JSON.stringify(source.exclusionWords) !== JSON.stringify(target.exclusionWords) ||
    JSON.stringify(source.fields) !== JSON.stringify(target.fields)
  );
}

function indexFrameworkChapters(framework: EditableFramework): Map<
  string,
  { chapter: ChapterWithHook; part: EditablePart; number: number; indexInPart: number }
> {
  const map = new Map<
    string,
    { chapter: ChapterWithHook; part: EditablePart; number: number; indexInPart: number }
  >();
  let number = 0;
  for (const part of framework.parts) {
    for (let indexInPart = 0; indexInPart < part.chapters.length; indexInPart += 1) {
      number += 1;
      const chapter = part.chapters[indexInPart]!;
      map.set(chapter.id, { chapter, part, number, indexInPart });
    }
  }
  return map;
}

function recommendTargetPartId(
  sourcePart: EditablePart,
  targetPartIds: ReadonlySet<string>,
  targetPartByTitle: ReadonlyMap<string, string>,
): string | null {
  if (targetPartIds.has(sourcePart.id)) return sourcePart.id;
  const trimmedTitle = sourcePart.title.trim();
  if (trimmedTitle && targetPartByTitle.has(trimmedTitle)) {
    return targetPartByTitle.get(trimmedTitle)!;
  }
  return null;
}

export async function planLineMerge(
  bookId: string,
  sourceLineId: string,
  targetLineId: string,
): Promise<MergePlan> {
  const scope = assertValidMergeLines(bookId, sourceLineId, targetLineId);

  const [lines, sourceFw, targetFw, sourceCards, targetCards] = await Promise.all([
    listStoryLines(scope.bookId),
    readFramework(scope.bookId, scope.sourceLineId),
    readFramework(scope.bookId, scope.targetLineId),
    listCards(scope.bookId, scope.sourceLineId),
    listCards(scope.bookId, scope.targetLineId),
  ]);

  const sourceLineName =
    lines.find((l) => l.id === scope.sourceLineId)?.name ??
    (scope.sourceLineId === MAIN_LINE ? "主线" : scope.sourceLineId);
  const targetLineName =
    lines.find((l) => l.id === scope.targetLineId)?.name ??
    (scope.targetLineId === MAIN_LINE ? "主线" : scope.targetLineId);

  const targetParts = targetFw.parts.map((p) => ({ id: p.id, title: p.title }));
  const targetPartIds = new Set(targetFw.parts.map((p) => p.id));
  const targetPartByTitle = new Map<string, string>();
  for (const part of targetFw.parts) {
    const trimmed = part.title.trim();
    if (trimmed && !targetPartByTitle.has(trimmed)) {
      targetPartByTitle.set(trimmed, part.id);
    }
  }
  const targetChapterIndex = indexFrameworkChapters(targetFw);

  const sourceChapterEntries: Array<{
    chapter: ChapterWithHook;
    part: EditablePart;
    number: number;
  }> = [];
  let sourceNum = 0;
  for (const part of sourceFw.parts) {
    for (const chapter of part.chapters) {
      sourceNum += 1;
      sourceChapterEntries.push({ chapter, part, number: sourceNum });
    }
  }

  const chapters: MergePlanChapterRow[] = await Promise.all(
    sourceChapterEntries.map(async ({ chapter, part, number }) => {
      const sourceBody = await readChapterBody(scope.bookId, chapter.id, scope.sourceLineId);
      const targetEntry = targetChapterIndex.get(chapter.id);

      if (!targetEntry) {
        return {
          chapterId: chapter.id,
          diffStatus: "only_in_source" as MergeDiffStatus,
          sourcePartId: part.id,
          sourcePartTitle: part.title,
          sourceChapterNumber: number,
          sourceTitle: chapter.title,
          sourceStatus: chapter.status,
          sourceWordCount: countWords(sourceBody.text),
          sourceVersion: sourceBody.version,
          sourceOutline: chapter.outline,
          targetPartId: null,
          targetPartTitle: null,
          targetChapterNumber: null,
          targetTitle: null,
          targetStatus: null,
          targetWordCount: null,
          targetVersion: null,
          targetOutline: null,
          outlineChanged: true,
          bodyChanged: true,
          recommendedTargetPartId: recommendTargetPartId(part, targetPartIds, targetPartByTitle),
        };
      }

      const targetBody = await readChapterBody(scope.bookId, chapter.id, scope.targetLineId);
      const bodyChanged = sourceBody.version !== targetBody.version;
      const outlineChanged =
        normalizedOutlineSignature(chapter) !== normalizedOutlineSignature(targetEntry.chapter);
      const statusChanged = chapter.status !== targetEntry.chapter.status;
      const diffStatus: MergeDiffStatus =
        bodyChanged || outlineChanged || statusChanged ? "modified" : "identical";

      return {
        chapterId: chapter.id,
        diffStatus,
        sourcePartId: part.id,
        sourcePartTitle: part.title,
        sourceChapterNumber: number,
        sourceTitle: chapter.title,
        sourceStatus: chapter.status,
        sourceWordCount: countWords(sourceBody.text),
        sourceVersion: sourceBody.version,
        sourceOutline: chapter.outline,
        targetPartId: targetEntry.part.id,
        targetPartTitle: targetEntry.part.title,
        targetChapterNumber: targetEntry.number,
        targetTitle: targetEntry.chapter.title,
        targetStatus: targetEntry.chapter.status,
        targetWordCount: countWords(targetBody.text),
        targetVersion: targetBody.version,
        targetOutline: targetEntry.chapter.outline,
        outlineChanged,
        bodyChanged,
        recommendedTargetPartId: targetEntry.part.id,
      };
    }),
  );

  const targetCardById = new Map(targetCards.map((card) => [card.id, card] as const));
  const targetCardsByLowerName = new Map<string, LoreCardWithExclusions[]>();
  for (const card of targetCards) {
    const key = card.name.trim().toLowerCase();
    const list = targetCardsByLowerName.get(key) ?? [];
    list.push(card);
    targetCardsByLowerName.set(key, list);
  }

  const loreCards: MergePlanLoreRow[] = sourceCards.map((card) => {
    const targetCard = targetCardById.get(card.id) ?? null;
    const sameNameOther = (targetCardsByLowerName.get(card.name.trim().toLowerCase()) ?? []).find(
      (candidate) => candidate.id !== card.id,
    );
    const diffStatus: MergeDiffStatus = !targetCard
      ? "only_in_source"
      : isLoreCardDifferent(card, targetCard)
        ? "modified"
        : "identical";

    return {
      cardId: card.id,
      diffStatus,
      category: card.category,
      name: card.name,
      sourceSummary: card.summary,
      sourceVersion: card.version,
      targetSummary: targetCard?.summary ?? null,
      targetVersion: targetCard?.version ?? null,
      duplicateNameCardId: sameNameOther?.id ?? null,
    };
  });

  const summary = {
    chaptersOnlyInSource: chapters.filter((c) => c.diffStatus === "only_in_source").length,
    chaptersModified: chapters.filter((c) => c.diffStatus === "modified").length,
    chaptersIdentical: chapters.filter((c) => c.diffStatus === "identical").length,
    loreOnlyInSource: loreCards.filter((l) => l.diffStatus === "only_in_source").length,
    loreModified: loreCards.filter((l) => l.diffStatus === "modified").length,
    loreIdentical: loreCards.filter((l) => l.diffStatus === "identical").length,
  };

  return {
    bookId: scope.bookId,
    sourceLineId: scope.sourceLineId,
    sourceLineName,
    targetLineId: scope.targetLineId,
    targetLineName,
    targetParts,
    chapters,
    loreCards,
    summary,
  };
}

export async function createLineMergeProposal(
  bookId: string,
  input: MergeRequest,
): Promise<MergeProposalResult> {
  initLineMergeRuntime();
  const scope = assertValidMergeLines(bookId, input.sourceLineId, input.targetLineId);

  const chapterIds = [...new Set((input.chapterIds ?? []).map((id) => assertChapterId(id)))];
  const loreIds = [...new Set((input.loreIds ?? []).map((id) => assertCardId(id)))];
  const totalItems = chapterIds.length + loreIds.length;

  if (totalItems === 0) {
    throw new AppError("merge_empty_selection", "请至少选择一章或一张资料卡再生成合并清单", 400);
  }
  if (totalItems > MERGE_MAX_ITEMS) {
    throw new AppError(
      "merge_too_many_items",
      `单次跨线合并最多选择 ${MERGE_MAX_ITEMS} 项，当前已选 ${totalItems} 项，请分批合并`,
      400,
    );
  }

  const includeOutline = input.includeOutline !== false;

  const [sourceFw, targetFw, sourceCards, targetCards] = await Promise.all([
    readFramework(scope.bookId, scope.sourceLineId),
    readFramework(scope.bookId, scope.targetLineId),
    listCards(scope.bookId, scope.sourceLineId),
    listCards(scope.bookId, scope.targetLineId),
  ]);

  const targetPartIds = new Set(targetFw.parts.map((p) => p.id));
  const targetPartByTitle = new Map<string, string>();
  const targetPartById = new Map<string, EditablePart>();
  for (const part of targetFw.parts) {
    targetPartById.set(part.id, part);
    const trimmed = part.title.trim();
    if (trimmed && !targetPartByTitle.has(trimmed)) {
      targetPartByTitle.set(trimmed, part.id);
    }
  }

  const fallbackPartId = input.targetPartIdForMissing?.trim() || null;
  if (fallbackPartId && !targetPartIds.has(fallbackPartId)) {
    throw new AppError("part_not_found", "指定的目标分部不存在，请重新选择", 404);
  }

  const sourceChapterIndex = indexFrameworkChapters(sourceFw);
  const targetChapterIndex = indexFrameworkChapters(targetFw);
  const sourceCardById = new Map(sourceCards.map((c) => [c.id, c] as const));
  const targetCardById = new Map(targetCards.map((c) => [c.id, c] as const));

  const items: NewProposalItem[] = [];

  for (const chapterId of chapterIds) {
    const sourceEntry = sourceChapterIndex.get(chapterId);
    if (!sourceEntry) {
      throw new AppError("chapter_not_found", `来源剧情线中找不到章节 ${chapterId}`, 404);
    }
    const sourceBody = await readChapterBody(scope.bookId, chapterId, scope.sourceLineId);
    const targetEntry = targetChapterIndex.get(chapterId);

    let before: LineMergeChapterBefore | null = null;
    let baseVersion: string | null = null;
    let resolvedTargetPartId: string | null = null;
    let insertBeforeChapterId: string | null = null;

    if (targetEntry) {
      const targetBody = await readChapterBody(scope.bookId, chapterId, scope.targetLineId);
      baseVersion = targetBody.version;
      resolvedTargetPartId = targetEntry.part.id;
      before = {
        chapterId,
        title: targetEntry.chapter.title,
        status: targetEntry.chapter.status,
        wordCount: countWords(targetBody.text),
        version: targetBody.version,
        outline: targetEntry.chapter.outline,
        textPreview: targetBody.text.slice(0, 200),
      };
    } else {
      resolvedTargetPartId =
        recommendTargetPartId(sourceEntry.part, targetPartIds, targetPartByTitle) ?? fallbackPartId;
      if (resolvedTargetPartId) {
        const destPart = targetPartById.get(resolvedTargetPartId);
        if (destPart) {
          const destChapterIds = new Set(destPart.chapters.map((c) => c.id));
          for (let i = sourceEntry.indexInPart + 1; i < sourceEntry.part.chapters.length; i += 1) {
            const nextId = sourceEntry.part.chapters[i]!.id;
            if (destChapterIds.has(nextId)) {
              insertBeforeChapterId = nextId;
              break;
            }
          }
        }
      }
    }

    const after: LineMergeChapterAfter = {
      chapterId,
      sourceLineId: scope.sourceLineId,
      title: sourceEntry.chapter.title,
      text: sourceBody.text,
      status: sourceEntry.chapter.status,
      outline: sourceEntry.chapter.outline,
      emotion: sourceEntry.chapter.emotion,
      characters: [...sourceEntry.chapter.characters],
      ...(sourceEntry.chapter.hook !== undefined ? { hook: sourceEntry.chapter.hook } : {}),
      ...(sourceEntry.chapter.freedom !== undefined ? { freedom: sourceEntry.chapter.freedom } : {}),
      ...(sourceEntry.chapter.fields !== undefined ? { fields: { ...sourceEntry.chapter.fields } } : {}),
      includeOutline,
      targetPartId: resolvedTargetPartId,
      sourcePartId: sourceEntry.part.id,
      sourcePartTitle: sourceEntry.part.title,
      sourcePartSummary: sourceEntry.part.summary,
      sourcePartClimax: sourceEntry.part.climax,
      insertBeforeChapterId,
    };

    items.push({
      targetKind: "line_merge_chapter",
      targetId: chapterId,
      operation: targetEntry ? "update" : "add",
      before,
      after,
      baseVersion,
    });
  }

  for (const cardId of loreIds) {
    const sourceCard = sourceCardById.get(cardId);
    if (!sourceCard) {
      throw new AppError("card_not_found", `来源剧情线中找不到资料卡 ${cardId}`, 404);
    }
    const targetCard = targetCardById.get(cardId) ?? null;

    items.push({
      targetKind: "line_merge_lore",
      targetId: cardId,
      operation: targetCard ? "update" : "add",
      before: targetCard,
      after: sourceCard,
      baseVersion: targetCard ? String(targetCard.version) : null,
    });
  }

  const checklistOptions = {
    source: "line_merge",
    noFork: true,
  } as unknown as Parameters<typeof createProposalChecklist>[3];

  const checklist = createProposalChecklist(
    scope.bookId,
    scope.targetLineId,
    items,
    checklistOptions,
  );

  const ts = now();
  const opId = newMergeOpId();
  getDb()
    .prepare(
      `INSERT INTO line_merge_ops
        (id, book_id, source_line_id, target_line_id, proposal_id, chapter_ids_json, lore_ids_json, status, consistency_status, consistency_report_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', 'none', NULL, ?, ?)`,
    )
    .run(
      opId,
      scope.bookId,
      scope.sourceLineId,
      scope.targetLineId,
      checklist.id,
      JSON.stringify(chapterIds),
      JSON.stringify(loreIds),
      ts,
      ts,
    );

  const opRow = getDb()
    .prepare("SELECT * FROM line_merge_ops WHERE id = ?")
    .get(opId) as unknown as LineMergeOpRow;
  const op = rowToOpView(opRow);

  publish(
    scope.bookId,
    "line",
    {
      action: "merge_proposed",
      opId,
      proposalId: checklist.id,
      sourceLineId: scope.sourceLineId,
      targetLineId: scope.targetLineId,
    },
    { type: "book" },
  );

  return {
    opId,
    proposalId: checklist.id,
    itemCount: items.length,
    op,
    checklist,
  };
}

export function listLineMergeOps(bookId: string, limit: number = DEFAULT_LIMIT): LineMergeOpView[] {
  const cleanBookId = assertBookId(bookId);
  const safeLimit = Number.isFinite(limit)
    ? Math.max(1, Math.min(MAX_LIMIT, Math.trunc(limit)))
    : DEFAULT_LIMIT;
  const rows = getDb()
    .prepare(
      "SELECT * FROM line_merge_ops WHERE book_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .all(cleanBookId, safeLimit) as unknown as LineMergeOpRow[];
  return rows.map(rowToOpView);
}

function asChapterAfter(value: unknown): LineMergeChapterAfter {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("invalid_merge_chapter", "跨线合并的章节数据格式不对", 400);
  }
  const obj = value as Partial<LineMergeChapterAfter>;
  if (typeof obj.text !== "string" || typeof obj.title !== "string") {
    throw new AppError("invalid_merge_chapter", "跨线合并的章节缺少标题或正文", 400);
  }
  return {
    chapterId: typeof obj.chapterId === "string" ? obj.chapterId : "",
    sourceLineId: typeof obj.sourceLineId === "string" ? obj.sourceLineId : MAIN_LINE,
    title: obj.title,
    text: obj.text,
    status: obj.status === "done" ? "done" : "draft",
    outline: typeof obj.outline === "string" ? obj.outline : "",
    emotion: typeof obj.emotion === "string" ? obj.emotion : "",
    characters: Array.isArray(obj.characters)
      ? obj.characters.filter((c): c is string => typeof c === "string")
      : [],
    ...(typeof obj.hook === "string" ? { hook: obj.hook } : {}),
    ...(obj.freedom !== undefined ? { freedom: obj.freedom } : {}),
    ...(obj.fields && typeof obj.fields === "object" ? { fields: obj.fields } : {}),
    includeOutline: obj.includeOutline !== false,
    targetPartId: typeof obj.targetPartId === "string" ? obj.targetPartId : null,
    sourcePartId: typeof obj.sourcePartId === "string" ? obj.sourcePartId : "",
    sourcePartTitle: typeof obj.sourcePartTitle === "string" ? obj.sourcePartTitle : "",
    sourcePartSummary: typeof obj.sourcePartSummary === "string" ? obj.sourcePartSummary : "",
    sourcePartClimax: typeof obj.sourcePartClimax === "string" ? obj.sourcePartClimax : "",
    insertBeforeChapterId:
      typeof obj.insertBeforeChapterId === "string" ? obj.insertBeforeChapterId : null,
  };
}

function asLoreAfter(value: unknown): LoreCard & { exclusionWords?: string[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("invalid_merge_lore", "跨线合并的资料卡数据格式不对", 400);
  }
  const card = value as Partial<LoreCard & { exclusionWords?: string[] }>;
  if (typeof card.name !== "string" || typeof card.category !== "string") {
    throw new AppError("invalid_merge_lore", "跨线合并的资料卡缺少名字或类别", 400);
  }
  return card as LoreCard & { exclusionWords?: string[] };
}

function findOrCreateTargetPart(framework: EditableFramework, after: LineMergeChapterAfter): EditablePart {
  if (after.targetPartId) {
    const explicit = framework.parts.find((p) => p.id === after.targetPartId);
    if (explicit) return explicit;
  }
  if (after.sourcePartId) {
    const sameId = framework.parts.find((p) => p.id === after.sourcePartId);
    if (sameId) return sameId;
  }
  const trimmedTitle = after.sourcePartTitle.trim();
  if (trimmedTitle) {
    const sameTitle = framework.parts.find((p) => p.title.trim() === trimmedTitle);
    if (sameTitle) return sameTitle;
  }
  const existingPartIds = new Set(framework.parts.map((p) => p.id));
  const partId =
    after.sourcePartId && !existingPartIds.has(after.sourcePartId)
      ? after.sourcePartId
      : newId("part");
  const created: EditablePart = {
    id: partId,
    title: trimmedTitle || "合入分部",
    summary: after.sourcePartSummary,
    climax: after.sourcePartClimax,
    chapters: [],
  };
  framework.parts.push(created);
  return created;
}

function registerLineMergeProposalTargets(): void {
  registerProposalTarget("line_merge_chapter", {
    paths: (item) => ["framework.json", `manuscript/${assertChapterId(item.targetId)}.txt`],
    async read(bookId, lineId, item) {
      const chapterId = assertChapterId(item.targetId);
      const framework = await readFramework(bookId, lineId);
      const chapter = findChapter(framework, chapterId);
      if (!chapter) return { value: null };
      const body = await readChapterBody(bookId, chapterId, lineId);
      return {
        value: { chapter, text: body.text, version: body.version },
        version: body.version,
      };
    },
    async apply(bookId, lineId, item) {
      const chapterId = assertChapterId(item.targetId);
      const after = asChapterAfter(item.after);
      const framework = await readFramework(bookId, lineId);
      const existing = findChapter(framework, chapterId) as ChapterWithHook | null;

      if (!existing) {
        const destPart = findOrCreateTargetPart(framework, after);
        const newChapter: ChapterWithHook = {
          id: chapterId,
          title: after.title,
          status: after.status,
          outline: after.includeOutline ? after.outline : "",
          emotion: after.includeOutline ? after.emotion : "",
          characters: after.includeOutline ? [...after.characters] : [],
          hook: after.includeOutline ? (after.hook ?? "") : "",
          ...(after.includeOutline && after.freedom !== undefined ? { freedom: after.freedom } : {}),
          ...(after.includeOutline && after.fields !== undefined
            ? { fields: { ...after.fields } }
            : {}),
          updatedAt: now(),
        };
        const insertIdx = after.insertBeforeChapterId
          ? destPart.chapters.findIndex((c) => c.id === after.insertBeforeChapterId)
          : -1;
        if (insertIdx >= 0) {
          destPart.chapters.splice(insertIdx, 0, newChapter);
        } else {
          destPart.chapters.push(newChapter);
        }
        await writeFramework(bookId, framework, lineId);
      } else if (after.includeOutline) {
        existing.title = after.title;
        existing.status = after.status;
        existing.outline = after.outline;
        existing.emotion = after.emotion;
        existing.characters = [...after.characters];
        existing.hook = after.hook ?? "";
        if (after.freedom !== undefined) existing.freedom = after.freedom;
        if (after.fields !== undefined) existing.fields = { ...after.fields };
        existing.updatedAt = new Date(
          Math.max(Date.now(), (Date.parse(existing.updatedAt) || 0) + 1),
        ).toISOString();
        await writeFramework(bookId, framework, lineId);
      }

      await writeChapterBody(bookId, chapterId, after.text, lineId);
      await refreshChapterWordCount(bookId, chapterId, lineId);
    },
  });

  registerProposalTarget("line_merge_lore", {
    paths: (item) => [loreCardPath(item.targetId)],
    async read(bookId, lineId, item) {
      const cardId = assertCardId(item.targetId);
      try {
        const card = await getCard(bookId, cardId, lineId);
        return { value: card, version: String(card.version) };
      } catch (error) {
        if (error instanceof AppError && error.code === "card_not_found") {
          return { value: null };
        }
        throw error;
      }
    },
    async apply(bookId, lineId, item) {
      const cardId = assertCardId(item.targetId);
      const after = asLoreAfter(item.after);
      let existing: LoreCardWithExclusions | null = null;
      try {
        existing = await getCard(bookId, cardId, lineId);
      } catch (error) {
        if (!(error instanceof AppError && error.code === "card_not_found")) {
          throw error;
        }
      }
      if (existing) {
        await updateCard(
          bookId,
          cardId,
          {
            category: after.category,
            name: after.name,
            summary: after.summary,
            detail: after.detail,
            aliases: after.aliases,
            exclusionWords: after.exclusionWords,
            fields: after.fields,
            bring: after.bring,
            version: existing.version,
          },
          lineId,
          { commit: false },
        );
      } else {
        await createCardFromProposal(
          bookId,
          { ...after, id: cardId },
          lineId,
          { commit: false },
        );
      }
    },
  });
}

function updateMergeOpConsistency(
  opId: string,
  status: MergeConsistencyStatus,
  reportId: string | null,
  message: string | null,
): void {
  if (message) consistencyMessages.set(opId, message);
  else consistencyMessages.delete(opId);
  getDb()
    .prepare(
      `UPDATE line_merge_ops
       SET consistency_status = ?, consistency_report_id = COALESCE(?, consistency_report_id), updated_at = ?
       WHERE id = ?`,
    )
    .run(status, reportId, now(), opId);
}

async function runPostMergeSideEffects(
  op: LineMergeOpRow,
  mergedChapterIds: string[],
  mergedLoreIds: string[],
): Promise<void> {
  const { id: opId, book_id: bookId, target_line_id: targetLineId, proposal_id: proposalId } = op;

  if (mergedChapterIds.length > 0) {
    publish(bookId, "framework", { lineId: targetLineId, proposalId, mergeOpId: opId });
    for (const chId of mergedChapterIds) {
      publish(bookId, "manuscript", {
        lineId: targetLineId,
        chapterId: chId,
        targetKind: "line_merge_chapter",
        proposalId,
        mergeOpId: opId,
      });
    }
  }
  if (mergedLoreIds.length > 0) {
    publish(bookId, "lore", {
      lineId: targetLineId,
      proposalId,
      mergeOpId: opId,
      count: mergedLoreIds.length,
    });
  }

  if (mergedChapterIds.length > 0) {
    try {
      const targetFw = await readFramework(bookId, targetLineId);
      for (const chId of mergedChapterIds) {
        const chapter = findChapter(targetFw, chId);
        if (chapter?.status === "done") {
          scheduleChapterMemory(bookId, targetLineId, chId, { force: true });
        }
      }
    } catch {

    }
  }

  updateMergeOpConsistency(opId, "running", null, "正在运行合并后一致性检查…");
  publish(
    bookId,
    "line",
    {
      action: "merge_consistency",
      opId,
      proposalId,
      targetLineId,
      consistencyStatus: "running",
    },
    { type: "book" },
  );

  try {
    const report = await runConsistencyCheck(bookId, targetLineId, {
      focusChapterIds: mergedChapterIds,
    });

    if (report.status === "failed") {
      const reason = report.errorMessage || report.summary || "一致性检查返回异常";
      const message = `合并已保存；自动一致性检查未完成（${reason}），可稍后手动重跑`;
      updateMergeOpConsistency(opId, "failed", report.id, message);
      publish(bookId, "diagnostics", {
        lineId: targetLineId,
        kind: "consistency",
        reportId: report.id,
        mergeOpId: opId,
        consistencyStatus: "failed",
        message,
      });
      publish(
        bookId,
        "line",
        {
          action: "merge_consistency",
          opId,
          proposalId,
          targetLineId,
          consistencyStatus: "failed",
          consistencyReportId: report.id,
          message,
        },
        { type: "book" },
      );
      return;
    }

    const failedShards = report.coverage?.failedShards ?? 0;
    const nextStatus: MergeConsistencyStatus = failedShards > 0 ? "partial" : "complete";
    const issueCount = report.issues.length;
    const message =
      report.status === "empty"
        ? "合并已保存；目标线暂无已写正文，无需一致性检查"
        : nextStatus === "partial"
          ? `合并后一致性检查部分完成（发现 ${issueCount} 处冲突，${failedShards} 个分片未完成）`
          : `合并后一致性检查完成（发现 ${issueCount} 处冲突）`;

    updateMergeOpConsistency(opId, nextStatus, report.id, message);
    publish(bookId, "diagnostics", {
      lineId: targetLineId,
      kind: "consistency",
      reportId: report.id,
      mergeOpId: opId,
      consistencyStatus: nextStatus,
      issueCount,
      message,
    });
    publish(
      bookId,
      "line",
      {
        action: "merge_consistency",
        opId,
        proposalId,
        targetLineId,
        consistencyStatus: nextStatus,
        consistencyReportId: report.id,
        issueCount,
        message,
      },
      { type: "book" },
    );
  } catch (error) {

    const reason =
      error instanceof AppError
        ? error.message
        : error instanceof Error && error.message
          ? error.message
          : "模型调用失败";
    const message = `合并已保存；自动一致性检查未完成（${reason}），可稍后手动重跑`;
    updateMergeOpConsistency(opId, "failed", null, message);
    publish(bookId, "diagnostics", {
      lineId: targetLineId,
      kind: "consistency",
      mergeOpId: opId,
      consistencyStatus: "failed",
      message,
    });
    publish(
      bookId,
      "line",
      {
        action: "merge_consistency",
        opId,
        proposalId,
        targetLineId,
        consistencyStatus: "failed",
        consistencyReportId: null,
        message,
      },
      { type: "book" },
    );
  }
}

function handleProposalEvent(event: AppEvent): void {
  if (event.kind !== "proposal") return;
  const data = event.data ?? {};
  const proposalId = typeof data.id === "string" ? data.id : null;
  if (!proposalId) return;

  const op = getDb()
    .prepare("SELECT * FROM line_merge_ops WHERE book_id = ? AND proposal_id = ? LIMIT 1")
    .get(event.bookId, proposalId) as unknown as LineMergeOpRow | undefined;
  if (!op) return;

  const appliedTargetsRaw = Array.isArray(data.appliedTargets) ? data.appliedTargets : [];
  const appliedTargets = appliedTargetsRaw
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((entry) => ({
      targetKind: typeof entry.targetKind === "string" ? entry.targetKind : "",
      targetId: typeof entry.targetId === "string" ? entry.targetId : "",
    }));

  const status = typeof data.status === "string" ? data.status : "";
  const action = typeof data.action === "string" ? data.action : "";

  const isAccepted =
    action === "accepted" ||
    status === "approved" ||
    appliedTargets.length > 0;

  if (isAccepted) {
    if (op.status === "accepted" && appliedTargets.length === 0) return;

    const mergedChapterIds =
      appliedTargets.length > 0
        ? appliedTargets
            .filter((t) => t.targetKind === "line_merge_chapter" && t.targetId)
            .map((t) => t.targetId)
        : parseStringArray(op.chapter_ids_json);
    const mergedLoreIds =
      appliedTargets.length > 0
        ? appliedTargets
            .filter((t) => t.targetKind === "line_merge_lore" && t.targetId)
            .map((t) => t.targetId)
        : parseStringArray(op.lore_ids_json);

    getDb()
      .prepare("UPDATE line_merge_ops SET status = 'accepted', updated_at = ? WHERE id = ?")
      .run(now(), op.id);

    const updatedOp: LineMergeOpRow = { ...op, status: "accepted" };

    outsideBookLock(() => {
      void runPostMergeSideEffects(updatedOp, mergedChapterIds, mergedLoreIds);
    });
    return;
  }

  const isDiscarded =
    action === "rejected" ||
    action === "discarded" ||
    status === "rejected" ||
    status === "superseded" ||
    status === "expired";

  if (isDiscarded && op.status === "proposed") {
    getDb()
      .prepare("UPDATE line_merge_ops SET status = 'discarded', updated_at = ? WHERE id = ?")
      .run(now(), op.id);
    publish(
      op.book_id,
      "line",
      {
        action: "merge_discarded",
        opId: op.id,
        proposalId: op.proposal_id,
        sourceLineId: op.source_line_id,
        targetLineId: op.target_line_id,
      },
      { type: "book" },
    );
  }
}

export function initLineMergeRuntime(): () => void {
  if (!runtimeInitialized) {
    registerLineMergeProposalTargets();
    unsubscribePersistent = subscribePersistent(handleProposalEvent);
    runtimeInitialized = true;
  }
  return () => {
    unsubscribePersistent?.();
    unsubscribePersistent = null;
    runtimeInitialized = false;
  };
}
