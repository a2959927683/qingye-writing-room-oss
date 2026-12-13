export function textToParagraphs(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function paragraphsToText(paragraphs: string[]): string {
  return paragraphs
    .map((paragraph) => paragraph.replace(/\r\n?/g, "\n").trim())
    .filter((paragraph) => paragraph.length > 0)
    .join("\n\n");
}

const WHITESPACE_CHAR_RE = /\s/;

export function countWords(text: string): number {
  let count = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);

    if (code >= 0xdc00 && code <= 0xdfff) continue;

    if (code <= 0x20 || code === 0x3000 || code === 0x00a0 || code === 0xfeff) continue;
    if (code >= 0x2000 && code <= 0x200a) continue;
    if (code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x1680) continue;
    if (code > 0x7f && code < 0x4e00 && WHITESPACE_CHAR_RE.test(text[i]!)) continue;
    count += 1;
  }
  return count;
}

export function quoteForDisplay(quote: string): string {
  return quote.replace(/^[”’」』]+/, "").replace(/[“‘「『]+$/, "").trim();
}

const SENTENCE_END_RE = /[。！？.!?][”’」』）)"'】》]*$/;
const CONTINUATION_CLOSER_OR_PUNCT_RE = /^[”’」』）)"'】》，。！？、；：,.!?;:]/;
const OPENING_QUOTE_RE = /^[“「『]/;
const SEAM_PUNCTUATION_RE = /^([，。！？、；：,.!?;:])/;
const MAX_SEAM_OVERLAP = 200;
const MIN_TEXT_OVERLAP = 2;

function countChar(text: string, target: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === target) count += 1;
  }
  return count;
}

function continuesUnclosedQuoteInLastParagraph(base: string, rest: string): boolean {
  if (OPENING_QUOTE_RE.test(rest)) return false;
  const lastLineBreak = base.lastIndexOf("\n");
  const lastParagraph = lastLineBreak >= 0 ? base.slice(lastLineBreak + 1) : base;
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["“", "”"],
    ["「", "」"],
    ["『", "』"],
  ];
  return pairs.some(
    ([open, close]) => countChar(lastParagraph, open) > countChar(lastParagraph, close),
  );
}

function isSplitAsciiTokenOverlap(base: string, continuation: string, overlapLength: number): boolean {
  const overlap = continuation.slice(0, overlapLength);
  if (!/^[A-Za-z0-9]+$/.test(overlap)) return false;
  const beforeIdx = base.length - overlapLength - 1;
  if (beforeIdx >= 0 && /[A-Za-z0-9]/.test(base[beforeIdx]!)) return true;
  if (overlapLength < 4 && continuation.length > overlapLength && /[A-Za-z0-9]/.test(continuation[overlapLength]!)) {
    return true;
  }
  return false;
}

function findSeamOverlapLength(base: string, contTrimmed: string): number {
  const maxLength = Math.min(base.length, contTrimmed.length, MAX_SEAM_OVERLAP);
  for (let length = maxLength; length >= MIN_TEXT_OVERLAP; length -= 1) {
    const candidate = contTrimmed.slice(0, length);
    if (!base.endsWith(candidate)) continue;
    if (isSplitAsciiTokenOverlap(base, contTrimmed, length)) continue;
    return length;
  }
  const punct = SEAM_PUNCTUATION_RE.exec(contTrimmed)?.[1];
  if (punct && base.endsWith(punct)) return 1;
  return 0;
}

export function joinContinuation(existing: string, continuation: string): string {
  const rawExisting = existing.replace(/\r\n?/g, "\n");
  const rawContinuation = continuation.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n");
  const base = rawExisting.trimEnd();
  const contTrimmed = rawContinuation.trim();

  if (!base.trim()) return contTrimmed;
  if (!contTrimmed) return base;

  const hadTrailingHorizontalSpace = /[ \t]+$/.test(rawExisting);
  const existingHasParagraphBreak = /\n[ \t]*\n[ \t]*$/.test(rawExisting);
  const hadLeadingHorizontalSpace = /^[ \t]+/.test(rawContinuation);
  const hasExplicitParagraphBreak = /^[ \t]*\n[ \t]*\n/.test(rawContinuation);

  const overlapLength = findSeamOverlapLength(base, contTrimmed);
  const afterOverlap = contTrimmed.slice(overlapLength);
  const remainderHasParagraphBreak = /^[ \t]*\n[ \t]*\n/.test(afterOverlap);
  const rest = afterOverlap.trimStart();

  if (!rest) return base;

  if (CONTINUATION_CLOSER_OR_PUNCT_RE.test(rest)) {
    return `${base}${rest}`;
  }

  if (
    (overlapLength === 0 && (existingHasParagraphBreak || hasExplicitParagraphBreak)) ||
    remainderHasParagraphBreak
  ) {
    return `${base}\n\n${rest}`;
  }

  if (SENTENCE_END_RE.test(base) && !continuesUnclosedQuoteInLastParagraph(base, rest)) {
    return `${base}\n\n${rest}`;
  }

  const needsAsciiSpace =
    /[A-Za-z0-9]$/.test(base) &&
    /^[A-Za-z0-9]/.test(rest) &&
    (hadTrailingHorizontalSpace ||
      (overlapLength === 0 ? hadLeadingHorizontalSpace : /^[ \t]+/.test(afterOverlap)));
  return needsAsciiSpace ? `${base} ${rest}` : `${base}${rest}`;
}
