import type { TextAnchor } from "../../../shared/types";
import { makeReadingAnchor, readingParagraphs, type ReadingParagraph } from "../reading/anchors";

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

export function resolvePresenceParagraphOffset(text: string, anchor: TextAnchor): number | null {
  return matchPresenceParagraph(text, anchor, readingParagraphs(text));
}

export function matchPresenceParagraph(text: string, anchor: TextAnchor, paragraphs: ReadingParagraph[]): number | null {
  const candidates: Array<{ index: number; offset: number; exact: boolean; score: number }> = [];
  for (let index = 0; index < paragraphs.length; index += 1) {
    const paragraph = paragraphs[index]!;
    const current = makeReadingAnchor(anchor.chapterId, text, paragraph);
    if (current.quote !== anchor.quote) continue;
    const exact = current.before === anchor.before && current.after === anchor.after;
    const beforeScore = anchor.before ? commonSuffixLength(current.before, anchor.before) : (current.before === "" ? 40 : 0);
    const afterScore = anchor.after ? commonPrefixLength(current.after, anchor.after) : (current.after === "" ? 40 : 0);
    candidates.push({ index, offset: paragraph.offset, exact, score: beforeScore + afterScore });
  }
  if (candidates.length === 0) return null;
  const preferred = anchor.paragraphIndex;
  const exactMatches = candidates.filter((item) => item.exact);
  const pool = exactMatches.length > 0 ? exactMatches : candidates;
  if (preferred === undefined) {
    if (exactMatches.length > 0) return exactMatches[0]!.offset;
    return pool.sort((a, b) => b.score - a.score || a.index - b.index)[0]!.offset;
  }
  return pool.sort((a, b) => {
    if (exactMatches.length === 0 && b.score !== a.score) return b.score - a.score;
    return Math.abs(a.index - preferred) - Math.abs(b.index - preferred) || a.index - b.index;
  })[0]!.offset;
}
