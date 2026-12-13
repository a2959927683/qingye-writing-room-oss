import { randomBytes } from "node:crypto";
import {
  DECONSTRUCT_LIMITS,
  type AbstractTechniqueForPrompt,
  type DeconstructTechnique,
  type OriginalityCheckResult,
  type OriginalityOverlapHit,
} from "../../../shared/deconstruct.js";
import type { TextAnchor } from "../../../shared/types.js";

const ANCHOR_CONTEXT = 40;
const SNIPPET_CONTEXT = 20;
const MAX_POSITIONS_PER_SEED = 16;

const GENERIC_NON_ENTITIES = new Set<string>([
  "主角",
  "反派",
  "配角",
  "人物",
  "少年",
  "少女",
  "老人",
  "男子",
  "女子",
  "众人",
  "大家",
  "师父",
  "师兄",
  "师姐",
  "师弟",
  "师妹",
  "父亲",
  "母亲",
  "哥哥",
  "姐姐",
  "弟弟",
  "妹妹",
  "先生",
  "小姐",
  "夫人",
  "大人",
  "长老",
  "掌门",
  "皇帝",
  "王爷",
  "公主",
  "将军",
  "士兵",
  "路人",
  "群众",
  "系统",
  "世界",
  "城市",
  "村庄",
  "学院",
  "公司",
  "学校",
  "老师",
  "同学",
  "朋友",
  "敌人",
  "对手",
  "老板",
  "警察",
  "医生",
  "记者",
  "读者",
  "作者",
  "人物甲",
  "人物乙",
  "人物丙",
  "人物丁",
  "人物戊",
  "某城",
  "某地",
  "某派",
  "某处",
]);

const PLACE_SUFFIX_RE = /[城镇村山谷峰岭林江河湖海岛州郡县省市国都京府街巷道口港湾楼阁殿宫院堂轩斋馆]$/;
const ORG_SUFFIX_RE = /[宗派门帮会盟教社团司局部营军卫司]$/;
const PERSON_PLACEHOLDERS = ["人物甲", "人物乙", "人物丙", "人物丁", "人物戊", "人物己", "人物庚", "人物辛"];

export function compactWithOffsets(text: string): { letters: string; offsets: number[] } {
  const offsets: number[] = [];
  let letters = "";
  for (const match of text.matchAll(/[\p{L}\p{N}]/gu)) {
    letters += match[0];
    for (let index = 0; index < match[0].length; index += 1) {
      offsets.push(match.index! + index);
    }
  }
  return { letters, offsets };
}

export function collectSensitiveEntities(sources: {
  title?: string;
  cast?: readonly string[];
  characters?: readonly string[];
  extraNames?: readonly string[];
}): string[] {
  const collected = new Set<string>();
  const addName = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim().replace(/[《》「」『』“”"']/g, "");
    if (trimmed.length < 2) return;
    if (GENERIC_NON_ENTITIES.has(trimmed)) return;
    collected.add(trimmed);
  };

  addName(sources.title);
  for (const name of sources.cast ?? []) addName(name);
  for (const name of sources.characters ?? []) addName(name);
  for (const name of sources.extraNames ?? []) addName(name);

  return [...collected].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function placeholderForEntity(entity: string, personIndex: number): string {
  if (PLACE_SUFFIX_RE.test(entity)) return "某地";
  if (ORG_SUFFIX_RE.test(entity)) return "某派";
  return PERSON_PLACEHOLDERS[personIndex] ?? `某人物${personIndex + 1}`;
}

export function maskEntityNames(
  text: string,
  entities: readonly string[],
): { text: string; maskedEntities: string[] } {
  if (!text || entities.length === 0) {
    return { text, maskedEntities: [] };
  }
  const sorted = [...new Set(entities.map((e) => e.trim()).filter((e) => e.length >= 2 && !GENERIC_NON_ENTITIES.has(e)))]
    .sort((a, b) => b.length - a.length || a.localeCompare(b));

  let result = text;
  const maskedEntities: string[] = [];
  let personIndex = 0;

  for (const entity of sorted) {
    if (!result.includes(entity)) continue;
    const replacement = placeholderForEntity(entity, personIndex);
    if (!PLACE_SUFFIX_RE.test(entity) && !ORG_SUFFIX_RE.test(entity)) {
      personIndex += 1;
    }
    result = result.split(entity).join(replacement);
    maskedEntities.push(entity);
  }

  return { text: result, maskedEntities };
}

export function verifyExcerptAnonymized(
  text: string,
  entities: readonly string[],
): { clean: boolean; leakedEntities: string[] } {
  if (!text || entities.length === 0) {
    return { clean: true, leakedEntities: [] };
  }
  const leakedEntities: string[] = [];
  for (const raw of entities) {
    const entity = raw.trim();
    if (entity.length < 2 || GENERIC_NON_ENTITIES.has(entity)) continue;
    if (text.includes(entity) && !leakedEntities.includes(entity)) {
      leakedEntities.push(entity);
    }
  }
  return { clean: leakedEntities.length === 0, leakedEntities };
}

export function sanitizeTechniqueEntities<
  T extends Pick<
    DeconstructTechnique,
    "title" | "category" | "abstractPrinciple" | "executionSteps" | "pitfalls" | "applicableScenarios"
  >,
>(technique: T, entities: readonly string[]): T {
  if (entities.length === 0) return technique;
  return {
    ...technique,
    title: maskEntityNames(technique.title, entities).text,
    abstractPrinciple: maskEntityNames(technique.abstractPrinciple, entities).text,
    executionSteps: technique.executionSteps.map((step) => maskEntityNames(step, entities).text),
    pitfalls: maskEntityNames(technique.pitfalls, entities).text,
    applicableScenarios: maskEntityNames(technique.applicableScenarios, entities).text,
  };
}

export function toAbstractTechniqueForPrompt(
  technique: DeconstructTechnique,
  entities: readonly string[] = [],
): AbstractTechniqueForPrompt {
  const cleaned = sanitizeTechniqueEntities(technique, entities);
  return {
    title: cleaned.title,
    category: cleaned.category,
    abstractPrinciple: cleaned.abstractPrinciple,
    executionSteps: cleaned.executionSteps,
    pitfalls: cleaned.pitfalls,
    ...(cleaned.applicableScenarios ? { applicableScenarios: cleaned.applicableScenarios } : {}),
  };
}

export interface OverlapSourceChapter {
  workId: string;
  workTitle: string;
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  text: string;
}

export interface OriginalityOverlapOptions {

  chapterId?: string;

  workIds?: readonly string[];

  minOverlap?: number;

  maxHits?: number;
}

interface RawCandidateHit {
  uStart: number;
  uEnd: number;
  overlapLength: number;
  matchedWorkId: string;
  matchedWorkTitle: string;
  matchedChapterId: string;
  matchedChapterNumber: number;
  matchedChapterTitle: string;
  matchedSnippet: string;
}

function buildTextAnchor(chapterId: string | undefined, text: string, start: number, end: number): TextAnchor {
  return {
    chapterId: chapterId ?? "",
    quote: text.slice(start, end),
    before: text.slice(Math.max(0, start - ANCHOR_CONTEXT), start),
    after: text.slice(end, end + ANCHOR_CONTEXT),
  };
}

function buildSeedIndex(letters: string, minOverlap: number): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (let i = 0; i <= letters.length - minOverlap; i += 1) {
    const seed = letters.slice(i, i + minOverlap);
    const list = map.get(seed);
    if (!list) {
      map.set(seed, [i]);
    } else if (list.length < MAX_POSITIONS_PER_SEED) {
      list.push(i);
    }
  }
  return map;
}

function matchSingleSourceChapter(
  userLetters: string,
  seedIndex: Map<string, number[]>,
  source: OverlapSourceChapter,
  minOverlap: number,
  out: RawCandidateHit[],
): void {
  const { letters: srcLetters, offsets: srcOffsets } = compactWithOffsets(source.text);
  if (srcLetters.length < minOverlap) return;

  for (let srcPos = 0; srcPos <= srcLetters.length - minOverlap; srcPos += 1) {
    const seed = srcLetters.slice(srcPos, srcPos + minOverlap);
    const positions = seedIndex.get(seed);
    if (!positions) continue;

    for (const uPos of positions) {

      if (srcPos > 0 && uPos > 0 && srcLetters[srcPos - 1] === userLetters[uPos - 1]) {
        continue;
      }
      let len = minOverlap;
      while (
        uPos + len < userLetters.length &&
        srcPos + len < srcLetters.length &&
        userLetters[uPos + len] === srcLetters[srcPos + len]
      ) {
        len += 1;
      }
      const srcStartOffset = srcOffsets[srcPos]!;
      const srcEndOffset = srcOffsets[srcPos + len - 1]! + 1;
      const snippetStart = Math.max(0, srcStartOffset - SNIPPET_CONTEXT);
      const snippetEnd = Math.min(source.text.length, srcEndOffset + SNIPPET_CONTEXT);
      const matchedSnippet = source.text.slice(snippetStart, snippetEnd).replace(/\s+/g, " ").trim();

      out.push({
        uStart: uPos,
        uEnd: uPos + len,
        overlapLength: len,
        matchedWorkId: source.workId,
        matchedWorkTitle: source.workTitle,
        matchedChapterId: source.chapterId,
        matchedChapterNumber: source.chapterNumber,
        matchedChapterTitle: source.chapterTitle,
        matchedSnippet,
      });
    }
  }
}

function finalizeOverlapHits(
  userText: string,
  userOffsets: readonly number[],
  candidates: RawCandidateHit[],
  chapterId: string | undefined,
  maxHits: number,
): OriginalityOverlapHit[] {
  if (candidates.length === 0) return [];

  candidates.sort((a, b) => a.uStart - b.uStart || b.overlapLength - a.overlapLength);

  const merged: RawCandidateHit[] = [];
  for (const item of candidates) {
    const prev = merged[merged.length - 1];
    if (!prev || item.uStart >= prev.uEnd) {
      merged.push(item);
    } else if (item.uEnd > prev.uEnd && item.overlapLength > prev.overlapLength) {
      merged[merged.length - 1] = item;
    }
  }

  return merged.slice(0, maxHits).map((hit) => {
    const startOffset = userOffsets[hit.uStart]!;
    const endOffset = userOffsets[hit.uEnd - 1]! + 1;
    return {
      id: `ovlp_${randomBytes(6).toString("hex")}`,
      anchor: buildTextAnchor(chapterId, userText, startOffset, endOffset),
      overlapLength: hit.overlapLength,
      matchedWorkId: hit.matchedWorkId,
      matchedWorkTitle: hit.matchedWorkTitle,
      matchedChapterId: hit.matchedChapterId,
      matchedChapterNumber: hit.matchedChapterNumber,
      matchedChapterTitle: hit.matchedChapterTitle,
      matchedSnippet: hit.matchedSnippet,
    };
  });
}

export function scanOverlapAgainstSources(
  text: string,
  sources: Iterable<OverlapSourceChapter>,
  options?: OriginalityOverlapOptions,
): OriginalityCheckResult {
  const startedAt = Date.now();
  const minOverlap = Math.max(
    DECONSTRUCT_LIMITS.minPlagiarismOverlapChars,
    options?.minOverlap ?? DECONSTRUCT_LIMITS.minPlagiarismOverlapChars,
  );
  const maxHits = options?.maxHits ?? 100;
  const { letters: userLetters, offsets: userOffsets } = compactWithOffsets(text);
  const checkedWorkIds = new Set<string>();

  if (userLetters.length < minOverlap) {
    for (const source of sources) checkedWorkIds.add(source.workId);
    return { hits: [], checkedWorks: checkedWorkIds.size, durationMs: Date.now() - startedAt };
  }

  const seedIndex = buildSeedIndex(userLetters, minOverlap);
  const candidates: RawCandidateHit[] = [];

  for (const source of sources) {
    checkedWorkIds.add(source.workId);
    matchSingleSourceChapter(userLetters, seedIndex, source, minOverlap, candidates);
  }

  return {
    hits: finalizeOverlapHits(text, userOffsets, candidates, options?.chapterId, maxHits),
    checkedWorks: checkedWorkIds.size,
    durationMs: Date.now() - startedAt,
  };
}

export async function scanOverlapAgainstAsyncSources(
  text: string,
  sources: AsyncIterable<OverlapSourceChapter>,
  options?: OriginalityOverlapOptions,
): Promise<OriginalityCheckResult> {
  const startedAt = Date.now();
  const minOverlap = Math.max(
    DECONSTRUCT_LIMITS.minPlagiarismOverlapChars,
    options?.minOverlap ?? DECONSTRUCT_LIMITS.minPlagiarismOverlapChars,
  );
  const maxHits = options?.maxHits ?? 100;
  const { letters: userLetters, offsets: userOffsets } = compactWithOffsets(text);
  const checkedWorkIds = new Set<string>();

  if (userLetters.length < minOverlap) {
    for await (const source of sources) checkedWorkIds.add(source.workId);
    return { hits: [], checkedWorks: checkedWorkIds.size, durationMs: Date.now() - startedAt };
  }

  const seedIndex = buildSeedIndex(userLetters, minOverlap);
  const candidates: RawCandidateHit[] = [];

  for await (const source of sources) {
    checkedWorkIds.add(source.workId);
    matchSingleSourceChapter(userLetters, seedIndex, source, minOverlap, candidates);
  }

  return {
    hits: finalizeOverlapHits(text, userOffsets, candidates, options?.chapterId, maxHits),
    checkedWorks: checkedWorkIds.size,
    durationMs: Date.now() - startedAt,
  };
}
