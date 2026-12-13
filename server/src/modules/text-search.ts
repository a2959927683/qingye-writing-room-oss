export interface TextHit {
  start: number;
  end: number;
  matchText: string;
}

interface TextParagraphSpan {
  index: number;
  start: number;
  end: number;
  text: string;
}

export function splitParagraphSpans(text: string): TextParagraphSpan[] {
  const spans: TextParagraphSpan[] = [];
  let cursor = 0;
  let idx = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const start = cursor;
    const end = cursor + line.length;
    if (line.trim().length > 0) {
      spans.push({ index: idx++, start, end, text: line });
    }
    cursor = end + 1;
  }
  return spans;
}

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function unfoldedOffsets(source: string, foldedLength: number): Uint32Array {
  const starts = new Uint32Array(foldedLength + 1);
  let original = 0, folded = 0;
  for (const ch of source) {
    const width = ch.toLowerCase().length;
    for (let j = 0; j < width; j++) starts[folded++] = original + Math.floor(j * ch.length / width);
    original += ch.length;
  }
  starts[folded] = original;
  return starts;
}

export function* findLiteralMatches(
  text: string,
  query: string,
  options: { caseSensitive: boolean; wholeWord: boolean },
): Generator<TextHit> {
  if (!query) return;

  const haystack = options.caseSensitive ? text : text.toLowerCase();
  const needle = options.caseSensitive ? query : query.toLowerCase();
  const starts = haystack.length === text.length ? null : unfoldedOffsets(text, haystack.length);
  const checkLeftWord = isWordChar(query[0]);
  const checkRightWord = isWordChar(query[query.length - 1]);

  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx < 0) break;
    const next = idx + needle.length;
    const start = starts ? starts[idx]! : idx;
    const end = starts ? Math.max(starts[next]!, starts[next - 1]! + 1) : next;
    let boundaryOk = true;
    if (options.wholeWord) {
      if (checkLeftWord && isWordChar(text[start - 1])) boundaryOk = false;
      if (checkRightWord && isWordChar(text[end])) boundaryOk = false;
    }
    if (boundaryOk) {
      yield { start, end, matchText: text.slice(start, end) };
      cursor = next;

      while (starts && cursor < haystack.length && starts[cursor]! < end) cursor++;
    } else {
      cursor = idx + 1;
    }
  }
}

export function* findRegexMatches(
  text: string,
  pattern: string,
  caseSensitive: boolean,
): Generator<TextHit> {
  const regex = new RegExp(pattern, caseSensitive ? "g" : "gi");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const matchText = match[0] ?? "";
    if (matchText.length === 0) {
      regex.lastIndex = match.index + 1;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    yield {
      start: match.index,
      end: match.index + matchText.length,
      matchText,
    };
  }
}

export function snippetAround(paragraph: string, localStart: number, localEnd: number): string {
  const left = Math.max(0, localStart - 24);
  const right = Math.min(paragraph.length, localEnd + 24);
  return `${left > 0 ? "…" : ""}${paragraph.slice(left, right)}${right < paragraph.length ? "…" : ""}`;
}

export function paragraphForOffset(spans: readonly TextParagraphSpan[], offset: number): TextParagraphSpan | null {
  for (const span of spans) {
    if (offset >= span.start && offset <= span.end) return span;
  }
  return null;
}

export function* withAdjacentHits(hits: Iterable<TextHit>) {
  let previous: TextHit | undefined;
  let current: TextHit | undefined;
  for (const next of hits) {
    if (current) yield { previous, current, next };
    previous = current;
    current = next;
  }
  if (current) yield { previous, current, next: undefined };
}
