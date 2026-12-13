import type { TextAnchor } from "../../../shared/types";

export interface ReadingParagraph {
  offset: number;
  text: string;
}

export function readingParagraphs(text: string): ReadingParagraph[] {
  let offset = 0;
  const paragraphs: ReadingParagraph[] = [];
  for (const line of text.split("\n")) {
    if (line.trim()) paragraphs.push({ offset, text: line });
    offset += line.length + 1;
  }
  return paragraphs;
}

export function makeReadingAnchor(
  chapterId: string,
  text: string,
  paragraph: ReadingParagraph,
): TextAnchor {
  const start = paragraph.offset;
  const end = start + Math.min(paragraph.text.length, 500);
  return {
    chapterId,
    quote: text.slice(start, end),
    before: text.slice(Math.max(0, start - 40), start),
    after: text.slice(end, end + 40),
  };
}

export function firstVisibleReadingParagraph(nodes: ArrayLike<{ getBoundingClientRect(): { bottom: number } }>, edge: number): number {
  let low = 0, high = nodes.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (nodes[mid]!.getBoundingClientRect().bottom > edge) high = mid;
    else low = mid + 1;
  }
  return Math.min(low, nodes.length - 1);
}

export function anchorAtParagraphIndex(
  chapterId: string,
  text: string,
  paragraphIndex: number,
): TextAnchor | null {
  const paragraphs = readingParagraphs(text);
  if (paragraphs.length === 0) return null;
  const clamped = Math.max(0, Math.min(paragraphIndex, paragraphs.length - 1));
  return makeReadingAnchor(chapterId, text, paragraphs[clamped]!);
}
