import type { OriginalityCheckResult, OriginalityOverlapHit } from "../../../shared/deconstruct.js";
import type { TextAnchor } from "../../../shared/types.js";
import type { ChapterScanIssue } from "../../../shared/writing-review.js";
import { getBookSettings } from "./books.js";
import { checkOriginalityOverlap } from "./deconstruct.js";
import type { OriginalityOverlapOptions } from "./deconstruct-guard.js";

import { compileLoreMatcher, filterLoreCards, type LoreFilters } from "../../../src/features/lore-ref/catalog.js";
import { allChapters, chapterByIdOrThrow, readFramework } from "./framework.js";
import { listCards, listCardSummaries } from "./lore.js";
import { getProjectedSeriesCards } from "./series.js";
import { readChapterBody } from "./manuscript.js";
import { MAIN_LINE } from "./storage.js";

export { compileLoreMatcher, duplicateLoreNames, filterLoreCards } from "../../../src/features/lore-ref/catalog.js";

export async function searchLore(
  bookId: string,
  filters: LoreFilters,
  lineId: string = MAIN_LINE,
) {
  return filterLoreCards(await listCards(bookId, lineId), filters);
}

export async function searchLoreSummaries(
  bookId: string,
  filters: LoreFilters,
  lineId: string = MAIN_LINE,
) {
  const catalog = await listCardSummaries(bookId, lineId);
  return {
    ...catalog,
    cards: filterLoreCards(catalog.cards, filters),
  };
}

export async function scanChapterNames(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
) {
  const [framework, cards] = await Promise.all([
    readFramework(bookId, lineId),
    listCards(bookId, lineId),
  ]);
  chapterByIdOrThrow(framework, chapterId);
  const sharedCards = getProjectedSeriesCards(bookId, cards).filter(
    (card) => !card.overriddenByLocalCardId,
  );
  const { text, version } = await readChapterBody(bookId, chapterId, lineId);
  const matches = compileLoreMatcher([...cards, ...sharedCards]).find(text).map(({ start, end, text: quote, cardIds }) => ({
    chapterId,
    quote,
    before: text.slice(Math.max(0, start - 40), start),
    after: text.slice(end, end + 40),
    start,
    end,
    cardIds,
  }));
  return { version, matches };
}

const MIN_REPEAT = 14;
const EDGE_LENGTH = 90;
const ANCHOR_CONTEXT = 40;

export function chapterAnchor(chapterId: string, text: string, start: number, end: number): TextAnchor {
  return {
    chapterId,
    quote: text.slice(start, end),
    before: text.slice(Math.max(0, start - ANCHOR_CONTEXT), start),
    after: text.slice(end, end + ANCHOR_CONTEXT),
  };
}

interface ScanChapter {
  chapterId: string;
  text: string;
}

export interface CompactScanText {
  letters: string;
  offsets: Int32Array;
  hashes12?: Uint32Array;
  strideHashes12?: Uint32Array;
  edgeSpan?: number;
  openEdge?: string;
  endEdge?: string;
  openShingles?: Set<string>;
  endShingles?: Set<string>;
}

const STRIDE_STEP = 3;
const STRIDE_WINDOW = MIN_REPEAT - (STRIDE_STEP - 1);
const ROLLING_BASE = 131;
const ROLLING_POW12 = (() => {
  let p = 1;
  for (let i = 0; i < STRIDE_WINDOW - 1; i++) p = Math.imul(p, ROLLING_BASE) >>> 0;
  return p;
})();

function getHashes12(compacted: CompactScanText): Uint32Array {
  if (compacted.hashes12) return compacted.hashes12;
  const { letters } = compacted;
  const count = letters.length - STRIDE_WINDOW + 1;
  if (count <= 0) {
    compacted.hashes12 = new Uint32Array(0);
    return compacted.hashes12;
  }
  const hashes = new Uint32Array(count);
  let h = 0;
  for (let i = 0; i < STRIDE_WINDOW; i++) {
    h = (Math.imul(h, ROLLING_BASE) + letters.charCodeAt(i)) >>> 0;
  }
  hashes[0] = h;
  for (let i = 1; i < count; i++) {
    h = (h - Math.imul(letters.charCodeAt(i - 1), ROLLING_POW12)) >>> 0;
    h = (Math.imul(h, ROLLING_BASE) + letters.charCodeAt(i + STRIDE_WINDOW - 1)) >>> 0;
    hashes[i] = h;
  }
  compacted.hashes12 = hashes;
  return hashes;
}

function getStrideHashes12(compacted: CompactScanText): Uint32Array {
  if (compacted.strideHashes12) return compacted.strideHashes12;
  const all = getHashes12(compacted);
  const count = all.length > 0 ? Math.floor((all.length - 1) / STRIDE_STEP) + 1 : 0;
  const out = new Uint32Array(count);
  for (let k = 0; k < count; k++) {
    out[k] = all[k * STRIDE_STEP]!;
  }
  compacted.strideHashes12 = out;
  return out;
}

const SINGLE_LETTER_OR_NUM_RE = /[\p{L}\p{N}]/u;

export function compactScanText(text: string): CompactScanText {
  const len = text.length;
  const offsets = new Int32Array(len);
  const chunks: string[] = [];
  let outLen = 0;
  let runStart = -1;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);

    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      if (runStart === -1) runStart = i;
      offsets[outLen++] = i;
      continue;
    }

    if (
      code <= 0x2f ||
      (code >= 0x3a && code <= 0x40) ||
      (code >= 0x5b && code <= 0x60) ||
      (code >= 0x7b && code <= 0x7f) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xff0f) ||
      (code >= 0xff1a && code <= 0xff20) ||
      (code >= 0x2000 && code <= 0x206f)
    ) {
      if (runStart !== -1) {
        chunks.push(text.slice(runStart, i));
        runStart = -1;
      }
      continue;
    }

    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const pair = text.slice(i, i + 2);
      if (SINGLE_LETTER_OR_NUM_RE.test(pair)) {
        if (runStart === -1) runStart = i;
        offsets[outLen++] = i;
        offsets[outLen++] = i + 1;
      } else if (runStart !== -1) {
        chunks.push(text.slice(runStart, i));
        runStart = -1;
      }
      i += 1;
      continue;
    }
    if (SINGLE_LETTER_OR_NUM_RE.test(text[i]!)) {
      if (runStart === -1) runStart = i;
      offsets[outLen++] = i;
    } else if (runStart !== -1) {
      chunks.push(text.slice(runStart, i));
      runStart = -1;
    }
  }
  if (runStart !== -1) {
    chunks.push(text.slice(runStart, len));
  }
  const letters = chunks.length === 1 ? chunks[0]! : chunks.join("");
  return { letters, offsets: offsets.subarray(0, outLen) };
}

function getCompacted(
  chapter: ScanChapter,
  cache?: Map<string, CompactScanText>,
): CompactScanText {
  if (!cache) return compactScanText(chapter.text);
  const existing = cache.get(chapter.chapterId);
  if (existing) return existing;
  const computed = compactScanText(chapter.text);
  cache.set(chapter.chapterId, computed);
  return computed;
}

function repeatIssues(
  chapter: ScanChapter,
  chapterCompact: CompactScanText,
  previousCompacts: ReadonlyArray<{ chapterId: string; compact: CompactScanText }>,
): ChapterScanIssue[] {
  const { chapterId, text } = chapter;
  const { letters, offsets } = chapterCompact;
  if (letters.length < MIN_REPEAT || previousCompacts.length === 0) return [];
  const chHashes = getHashes12(chapterCompact);

  const buckets = new Int32Array(8192);
  const mask = buckets.length - 1;
  const next = new Int32Array(chHashes.length);
  for (let i = chHashes.length - 1; i >= 0; i--) {
    const bucket = chHashes[i]! & mask;
    next[i] = buckets[bucket]!;
    buckets[bucket] = i + 1;
  }

  let rawMatches: Array<{ start: number; end: number; matchedChapterId: string }> | null = null;

  for (const prev of previousCompacts) {
    const pLetters = prev.compact.letters;
    if (pLetters.length < MIN_REPEAT) continue;
    const pStride = getStrideHashes12(prev.compact);
    for (let k = 0; k < pStride.length; k++) {
      const h = pStride[k]!;
      const pPos = k * STRIDE_STEP;
      let checked = 0;
      let maxRightInPrev = 0;
      for (let link = buckets[h & mask]!; link > 0; link = next[link - 1]!) {
        const cPos = link - 1;
        if (chHashes[cPos] !== h) continue;
        if (++checked > 8) break;
        let eq = true;
        for (let j = 0; j < STRIDE_WINDOW; j++) {
          if (letters.charCodeAt(cPos + j) !== pLetters.charCodeAt(pPos + j)) {
            eq = false;
            break;
          }
        }
        if (!eq) continue;
        let left = 0;
        while (
          cPos - left > 0 &&
          pPos - left > 0 &&
          letters.charCodeAt(cPos - left - 1) === pLetters.charCodeAt(pPos - left - 1)
        ) {
          left += 1;
        }
        let right = STRIDE_WINDOW;
        while (
          cPos + right < letters.length &&
          pPos + right < pLetters.length &&
          letters.charCodeAt(cPos + right) === pLetters.charCodeAt(pPos + right)
        ) {
          right += 1;
        }
        if (left + right >= MIN_REPEAT) {
          if (!rawMatches) rawMatches = [];
          rawMatches.push({
            start: cPos - left,
            end: cPos + right - 1,
            matchedChapterId: prev.chapterId,
          });
          if (right > maxRightInPrev) maxRightInPrev = right;
        }
      }
      if (maxRightInPrev > STRIDE_STEP) {
        k += Math.floor((maxRightInPrev - 1) / STRIDE_STEP);
      }
    }
  }

  if (!rawMatches) return [];
  rawMatches.sort((a, b) => a.start - b.start || b.end - a.end);
  const issues: ChapterScanIssue[] = [];
  let lastEnd = -1;
  for (const m of rawMatches) {
    if (m.start <= lastEnd) continue;
    lastEnd = m.end;
    const startOffset = offsets[m.start]!;
    const endOffset = offsets[m.end]! + 1;
    issues.push({
      kind: "repetition",
      anchor: chapterAnchor(chapterId, text, startOffset, endOffset),
      matchedChapterId: m.matchedChapterId,
      message: "这段较长的文字也出现在前文中。",
      suggestion: "核对是否有意呼应，必要时调整措辞或场面。",
    });
  }
  return issues;
}

function buildShingles(value: string): Set<string> {
  const out = new Set<string>();
  for (let index = 0; index < value.length - 3; index++) {
    out.add(value.slice(index, index + 4));
  }
  return out;
}

function ensureEdges(compact: CompactScanText, span: number): void {
  if (compact.edgeSpan === span && compact.openShingles && compact.endShingles) return;
  const { letters } = compact;
  const openEdge = letters.slice(0, span);
  const endEdge = letters.slice(-span);
  compact.edgeSpan = span;
  compact.openEdge = openEdge;
  compact.endEdge = endEdge;
  compact.openShingles = buildShingles(openEdge);
  compact.endShingles = buildShingles(endEdge);
}

function similarEdges(
  chapter: ScanChapter,
  chapterCompact: CompactScanText,
  previousCompacts: ReadonlyArray<{ chapterId: string; compact: CompactScanText }>,
): ChapterScanIssue[] {
  const { chapterId, text } = chapter;
  const { letters, offsets } = chapterCompact;
  if (letters.length < MIN_REPEAT * 2 || previousCompacts.length === 0) return [];

  const span = Math.min(EDGE_LENGTH, Math.max(MIN_REPEAT, Math.floor(letters.length / 3)));
  ensureEdges(chapterCompact, span);
  const candidates = previousCompacts.filter((candidate) => candidate.compact.letters.length >= MIN_REPEAT * 2);
  for (const candidate of candidates) ensureEdges(candidate.compact, span);
  const issues: ChapterScanIssue[] = [];
  for (let side = 0; side < 2; side++) {
    const opening = side === 0;
    const leftEdge = opening ? chapterCompact.openEdge! : chapterCompact.endEdge!;
    const leftShingles = opening ? chapterCompact.openShingles! : chapterCompact.endShingles!;
    const leftKey = opening ? leftEdge.slice(0, MIN_REPEAT) : leftEdge.slice(-MIN_REPEAT);
    const matched = candidates.find((candidate) => {
      const rightEdge = opening ? candidate.compact.openEdge! : candidate.compact.endEdge!;
      const rightKey = opening ? rightEdge.slice(0, MIN_REPEAT) : rightEdge.slice(-MIN_REPEAT);
      if (leftKey === rightKey) return true;
      const rightShingles = opening ? candidate.compact.openShingles! : candidate.compact.endShingles!;
      let common = 0;
      for (const shingle of leftShingles) if (rightShingles.has(shingle)) common++;
      return common >= 12 && common / (leftShingles.size + rightShingles.size - common) >= 0.35;
    });
    if (!matched) continue;
    const start = side === 0 ? 0 : offsets[letters.length - span]!;
    const end = side === 0 ? offsets[span - 1]! + 1 : text.length;
    const label = side === 0 ? "开头" : "收尾";
    issues.push({
      kind: side === 0 ? "similar_opening" : "similar_ending",
      anchor: chapterAnchor(chapterId, text, start, end),
      matchedChapterId: matched.chapterId,
      message: `本章${label}和前文的${label}有相似的表达。`,
      suggestion: `核对是否有意呼应，必要时换一个${label}。`,
    });
  }
  return issues;
}

export function countScanLetters(text: string, limit = Infinity): number {
  let count = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      count += 1;
      if (count > limit) return count;
      continue;
    }
    if (
      code <= 0x2f ||
      (code >= 0x3a && code <= 0x40) ||
      (code >= 0x5b && code <= 0x60) ||
      (code >= 0x7b && code <= 0x7f) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xff0f) ||
      (code >= 0xff1a && code <= 0xff20) ||
      (code >= 0x2000 && code <= 0x206f)
    ) {
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      if (SINGLE_LETTER_OR_NUM_RE.test(text.slice(i, i + 2))) {
        count += 2;
        if (count > limit) return count;
      }
      i += 1;
      continue;
    }
    if (SINGLE_LETTER_OR_NUM_RE.test(text[i]!)) {
      count += 1;
      if (count > limit) return count;
    }
  }
  return count;
}

function shortParagraphIssue(chapter: ScanChapter): ChapterScanIssue | null {
  const { chapterId, text } = chapter;
  const len = text.length;
  let totalParagraphs = 0;
  let shortCount = 0;
  let firstShortStart = -1;
  let firstShortEnd = -1;

  let i = 0;
  while (i < len) {

    while (i < len && (text.charCodeAt(i) <= 0x20 || text.charCodeAt(i) === 0x3000)) i += 1;
    if (i >= len) break;
    const start = i;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 0x0a || c === 0x0d) break;
      i += 1;
    }
    const end = i;
    totalParagraphs += 1;
    const paragraph = text.slice(start, end);
    if (countScanLetters(paragraph, 36) <= 36) {
      let sentences = 0;
      let hasLetter = false;
      for (let k = 0; k < paragraph.length; k += 1) {
        const ch = paragraph[k]!;
        if (ch === "。" || ch === "！" || ch === "？" || ch === "!" || ch === "?") {
          if (hasLetter) {
            sentences += 1;
            hasLetter = false;
          }
        } else if (!hasLetter && SINGLE_LETTER_OR_NUM_RE.test(ch)) {
          hasLetter = true;
        }
      }
      if (hasLetter) sentences += 1;
      if (sentences === 1) {
        shortCount += 1;
        if (firstShortStart === -1) {
          firstShortStart = start;
          firstShortEnd = end;
        }
      }
    }
  }

  if (totalParagraphs < 4 || firstShortStart === -1 || shortCount / totalParagraphs < 0.65) return null;
  return {
    kind: "short_paragraphs",
    anchor: chapterAnchor(chapterId, text, firstShortStart, firstShortEnd),
    matchedChapterId: null,
    message: `这一章有 ${shortCount}/${totalParagraphs} 段只有一句短句，读起来可能太零碎。`,
    suggestion: "检查连续的短段落，可以合并相关句子或补充必要细节。",
  };
}

export function scanChapterText(
  chapter: ScanChapter,
  previous: readonly ScanChapter[],
  bannedWords: readonly string[],
  compactCache?: Map<string, CompactScanText>,
  options?: { skipShortParagraphs?: boolean },
): ChapterScanIssue[] {
  const { chapterId, text } = chapter;
  const chapterCompact = getCompacted(chapter, compactCache);
  const previousCompacts = previous.map((prev) => ({
    chapterId: prev.chapterId,
    compact: getCompacted(prev, compactCache),
  }));
  const issues = [
    ...repeatIssues(chapter, chapterCompact, previousCompacts),
    ...similarEdges(chapter, chapterCompact, previousCompacts),
  ];
  if (!options?.skipShortParagraphs) {
    const short = shortParagraphIssue(chapter);
    if (short) issues.push(short);
  }
  for (const word of new Set(bannedWords)) {
    if (!word) continue;
    for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
      issues.push({
        kind: "banned_word",
        anchor: chapterAnchor(chapterId, text, at, at + word.length),
        matchedChapterId: null,
        message: `命中本书禁用词「${word}」。`,
        suggestion: "删掉这处套话或改成具体的描写。",
      });
    }
  }
  return issues;
}

const MAX_OVERLAP_SNIPPET_CHARS = 120;

function trimOverlapSnippet(snippet: string): string {
  const compactSnippet = snippet.replace(/\s+/g, " ").trim();
  if (compactSnippet.length <= MAX_OVERLAP_SNIPPET_CHARS) return compactSnippet;
  return `${compactSnippet.slice(0, MAX_OVERLAP_SNIPPET_CHARS)}…`;
}

export function originalityHitToScanIssue(hit: OriginalityOverlapHit): ChapterScanIssue {
  return {
    kind: "deconstruct_overlap",
    anchor: hit.anchor,
    matchedChapterId: null,
    message: `这段文字与拆书库《${hit.matchedWorkTitle}》第 ${hit.matchedChapterNumber} 章存在 ${hit.overlapLength} 字连续重叠。`,
    suggestion: "请改用自己的叙事与措辞重写，避免与拆书参考原文连续雷同。",
  };
}

export async function scanDeconstructOverlap(
  chapterId: string,
  text: string,
  options?: Omit<OriginalityOverlapOptions, "chapterId">,
): Promise<{ result: OriginalityCheckResult; issues: ChapterScanIssue[] }> {
  const rawResult = await checkOriginalityOverlap(text, { ...options, chapterId });
  const hits: OriginalityOverlapHit[] = rawResult.hits.map((hit) => ({
    ...hit,
    matchedSnippet: trimOverlapSnippet(hit.matchedSnippet),
  }));
  const result: OriginalityCheckResult = {
    ...rawResult,
    hits,
  };
  return {
    result,
    issues: hits.map(originalityHitToScanIssue),
  };
}

export async function scanChapterIssues(
  bookId: string,
  lineId: string,
  chapterId: string,
  draftText?: string,
  settingsOverride?: { repeatWindow: number; bannedWords: readonly string[] },
  options?: { includeDeconstructOverlap?: boolean },
): Promise<ChapterScanIssue[]> {
  const [framework, settings] = await Promise.all([
    readFramework(bookId, lineId),
    settingsOverride ?? getBookSettings(bookId, lineId),
  ]);
  chapterByIdOrThrow(framework, chapterId);
  const chapters = allChapters(framework);
  const index = chapters.findIndex(({ id }) => id === chapterId);
  const earlier = chapters.slice(Math.max(0, index - settings.repeatWindow), index).reverse();
  const previous = await Promise.all(earlier.map(async ({ id }) => ({
    chapterId: id,
    text: (await readChapterBody(bookId, id, lineId)).text,
  })));
  const text = draftText ?? (await readChapterBody(bookId, chapterId, lineId)).text;
  const issues = scanChapterText({ chapterId, text }, previous, settings.bannedWords);
  if (options?.includeDeconstructOverlap !== false) {
    const overlap = await scanDeconstructOverlap(chapterId, text);
    issues.push(...overlap.issues);
  }
  return issues;
}
