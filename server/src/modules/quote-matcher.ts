export interface TextAnchor {

  quote: string;

  before: string;

  after: string;
}

export function locateProposalAnchor(
  text: string, anchor: TextAnchor, allowEditedQuote: boolean,
): TextMatch | null {
  const exact = anchor.before + anchor.quote + anchor.after;
  const at = text.indexOf(exact);
  if (at >= 0 && text.indexOf(exact, at + 1) < 0) {
    const start = at + anchor.before.length;
    return { start, end: start + anchor.quote.length };
  }
  if (!allowEditedQuote || at >= 0) return null;
  const before = anchor.before ? text.indexOf(anchor.before) : 0;
  if (before < 0 || (anchor.before && text.indexOf(anchor.before, before + 1) >= 0)) return null;
  const start = before + anchor.before.length;
  const end = anchor.after ? text.indexOf(anchor.after, start) : text.length;
  if (end < start || (anchor.after && text.indexOf(anchor.after, end + 1) >= 0)) return null;
  return { start, end };
}
const ANCHOR_CONTEXT = 40;

export interface TextMatch {

  start: number;

  end: number;
}

export function quoteSegments(quote: string): string[] {

  return quote
    .split(/…+|\.{3,}/)
    .map((segment) =>
      segment
        .replace(/\s/g, "")
        .replace(/^[“”"'「」『』]+/, "")
        .replace(/[“”"'「」『』]+$/, ""),
    )
    .filter((segment) => segment.length > 0);
}

const SENTENCE_END = /[。！？；…]/;

const CLAUSE_PAUSE = /[，、：,]/;
const STRIP_PUNCT_CHAR = /^[，。！？；：、,.!?;:'"“”‘’「」『』（）()【】[\]《》〈〉—－…·•~～-]$/;

const PUNCT_NORMALIZE_MAP: Readonly<Record<string, string>> = {
  ",": "，",
  "!": "！",
  "?": "？",
  ";": "；",
  ":": "：",
  "(": "（",
  ")": "）",
  "[": "【",
  "]": "】",
  "‘": "'",
  "’": "'",
  "“": "\"",
  "”": "\"",
  "「": "\"",
  "」": "\"",
  "『": "\"",
  "』": "\"",
  "•": "·",
};

const TIER3_MIN_CORE_LENGTH = 8;
const TIER3_TWO_EDIT_MIN_CORE_LENGTH = 20;
const TIER3_MIN_CONTENT_CHARS = 3;
const TIER3_ALLOWLIST = new Set(
  "的得地了着过啊呀呢吧嘛喔哦这那他她它也就都还再又很太更把被给向往从在到与和跟同之其而但可",
);
const SAFE_SUBST_GROUPS = [
  "的得地",
  "了着过",
  "啊呀呢吧嘛喔哦",
  "与和跟同",
  "向往",
] as const;

const SAFE_SUBST_GROUP_OF = new Map<string, number>();
SAFE_SUBST_GROUPS.forEach((group, groupIndex) => {
  for (const ch of group) SAFE_SUBST_GROUP_OF.set(ch, groupIndex);
});

const TIER3_INF = 99;

interface PreparedText {
  compact: string;
  at: number[];
  norm: string;
  normOrigStart: number[];
  normOrigEnd: number[];
  normCompactStart: number[];
  normCompactEnd: number[];
  core: string;
  coreOrigIdx: number[];
  coreCompactIdx: number[];
}

function compactText(text: string): { compact: string; at: number[] } {
  let compact = "";
  const at: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (/\s/.test(text[index]!)) continue;
    compact += text[index]!;
    at.push(index);
  }
  return { compact, at };
}

function isDecimalDot(compact: string, index: number): boolean {
  return (
    compact[index] === "." &&
    index > 0 &&
    index + 1 < compact.length &&
    /[0-9]/.test(compact[index - 1]!) &&
    /[0-9]/.test(compact[index + 1]!)
  );
}

function isNumericHyphen(compact: string, index: number): boolean {
  if (compact[index] !== "-") return false;
  if (compact[index - 1] === "-" || compact[index + 1] === "-") return false;
  return index + 1 < compact.length && /[0-9]/.test(compact[index + 1]!);
}

function buildNormalizedAndCore(compact: string, at: number[]): PreparedText {
  const normChars: string[] = [];
  const normOrigStart: number[] = [];
  const normOrigEnd: number[] = [];
  const normCompactStart: number[] = [];
  const normCompactEnd: number[] = [];
  const coreChars: string[] = [];
  const coreOrigIdx: number[] = [];
  const coreCompactIdx: number[] = [];

  for (let index = 0; index < compact.length; ) {
    const ch = compact[index]!;

    if ((ch === "—" || ch === "－") || (ch === "-" && compact[index + 1] === "-")) {
      let end = index + 1;
      while (end < compact.length && (compact[end] === "—" || compact[end] === "－" || compact[end] === "-")) {
        end += 1;
      }
      normChars.push("—");
      normOrigStart.push(at[index]!);
      normOrigEnd.push(at[end - 1]! + 1);
      normCompactStart.push(index);
      normCompactEnd.push(end - 1);
      index = end;
      continue;
    }

    if (ch === "…" || (ch === "." && compact[index + 1] === "." && compact[index + 2] === ".")) {
      let end = index + 1;
      while (end < compact.length && (compact[end] === "…" || compact[end] === ".")) end += 1;
      normChars.push("…");
      normOrigStart.push(at[index]!);
      normOrigEnd.push(at[end - 1]! + 1);
      normCompactStart.push(index);
      normCompactEnd.push(end - 1);
      index = end;
      continue;
    }

    let mapped = ch;
    if (ch === ".") {
      mapped = isDecimalDot(compact, index) ? "." : "。";
    } else if (Object.hasOwn(PUNCT_NORMALIZE_MAP, ch)) {
      mapped = PUNCT_NORMALIZE_MAP[ch]!;
    }
    normChars.push(mapped);
    normOrigStart.push(at[index]!);
    normOrigEnd.push(at[index]! + 1);
    normCompactStart.push(index);
    normCompactEnd.push(index);

    const keepInCore =
      isDecimalDot(compact, index) ||
      isNumericHyphen(compact, index) ||
      !STRIP_PUNCT_CHAR.test(ch);
    if (keepInCore) {
      coreChars.push(ch);
      coreOrigIdx.push(at[index]!);
      coreCompactIdx.push(index);
    }

    index += 1;
  }

  return {
    compact,
    at,
    norm: normChars.join(""),
    normOrigStart,
    normOrigEnd,
    normCompactStart,
    normCompactEnd,
    core: coreChars.join(""),
    coreOrigIdx,
    coreCompactIdx,
  };
}

function prepareText(text: string): PreparedText {
  const { compact, at } = compactText(text);
  return buildNormalizedAndCore(compact, at);
}

function findClausePauseFallback(
  haystack: string,
  needle: string,
  compact: string,
  mapCompactEnd: (pos: number) => number,
  mapOrigStart: (pos: number) => number,
  mapOrigEnd: (pos: number) => number,
): TextMatch | null {
  if (!SENTENCE_END.test(needle.slice(-1))) return null;
  const head = needle.slice(0, -1);
  if (!head) return null;

  let found = haystack.indexOf(head);
  while (found >= 0) {
    const afterCompactIndex = mapCompactEnd(found + head.length - 1) + 1;
    if (CLAUSE_PAUSE.test(compact[afterCompactIndex] ?? "")) {
      return {
        start: mapOrigStart(found),
        end: mapOrigEnd(found + head.length - 1),
      };
    }
    found = haystack.indexOf(head, found + 1);
  }
  return null;
}

function expandTrailingSentenceEnd(
  prepared: PreparedText,
  segment: string,
  lastCoreIndex: number,
  origEnd: number,
): number {
  const lastCompact = prepared.coreCompactIdx[lastCoreIndex]!;
  if (
    SENTENCE_END.test(segment.slice(-1)) &&
    lastCompact + 1 < prepared.compact.length &&
    SENTENCE_END.test(prepared.compact[lastCompact + 1]!)
  ) {
    return prepared.at[lastCompact + 1]! + 1;
  }
  return origEnd;
}

function charAlignCost(segChar: string, textChar: string): number {
  if (segChar === textChar) return 0;
  const segGroup = SAFE_SUBST_GROUP_OF.get(segChar);
  if (segGroup !== undefined && SAFE_SUBST_GROUP_OF.get(textChar) === segGroup) return 1;
  return TIER3_INF;
}

function alignFromStart(
  segCore: string,
  textCore: string,
  jStart: number,
  maxCost: number,
): { cost: number; endJ: number } | null {
  const m = segCore.length;
  const firstCost = charAlignCost(segCore[0]!, textCore[jStart]!);
  if (firstCost > maxCost) return null;

  const windowLen = Math.min(textCore.length - jStart, m + maxCost);
  if (windowLen < m - maxCost) return null;

  let row: Array<[number, number, number]> = Array.from({ length: windowLen + 1 }, () => [
    TIER3_INF,
    TIER3_INF,
    TIER3_INF,
  ]);
  row[1]![0] = firstCost;

  for (let i = 1; i <= m; i += 1) {
    if (i < m) {

      for (let dj = 1; dj < windowLen; dj += 1) {
        const textCh = textCore[jStart + dj]!;
        if (!TIER3_ALLOWLIST.has(textCh)) continue;
        const base = Math.min(row[dj]![0], row[dj]![2]);
        if (base + 1 <= maxCost && base + 1 < row[dj + 1]![2]) {
          row[dj + 1]![2] = base + 1;
        }
      }
    }
    if (i === m) break;

    const next: Array<[number, number, number]> = Array.from({ length: windowLen + 1 }, () => [
      TIER3_INF,
      TIER3_INF,
      TIER3_INF,
    ]);
    const segCh = segCore[i]!;
    const canDeleteSeg = i < m - 1 && TIER3_ALLOWLIST.has(segCh);

    for (let dj = 1; dj <= windowLen; dj += 1) {
      const state = row[dj]!;
      const bestHere = Math.min(state[0], state[1], state[2]);
      if (bestHere > maxCost) continue;

      if (canDeleteSeg) {

        const delBase = Math.min(state[0], state[1]);
        if (delBase + 1 <= maxCost && delBase + 1 < next[dj]![1]) {
          next[dj]![1] = delBase + 1;
        }
      }

      if (dj < windowLen) {
        const stepCost = charAlignCost(segCh, textCore[jStart + dj]!);
        const total = bestHere + stepCost;
        if (total <= maxCost && total < next[dj + 1]![0]) {
          next[dj + 1]![0] = total;
        }
      }
    }
    row = next;
  }

  let bestCost = maxCost + 1;
  let bestEndJ = -1;
  for (let dj = 1; dj <= windowLen; dj += 1) {
    const c = Math.min(row[dj]![0], row[dj]![1], row[dj]![2]);
    if (c < bestCost) {
      bestCost = c;
      bestEndJ = jStart + dj;
    }
  }
  return bestEndJ >= 0 ? { cost: bestCost, endJ: bestEndJ } : null;
}

function matchTier3Segment(prepared: PreparedText, segPrepared: PreparedText, segment: string): TextMatch | null {
  const segCore = segPrepared.core;
  const textCore = prepared.core;
  const m = segCore.length;
  if (m < TIER3_MIN_CORE_LENGTH) return null;

  let contentCount = 0;
  for (let index = 0; index < m; index += 1) {
    if (!TIER3_ALLOWLIST.has(segCore[index]!)) contentCount += 1;
  }
  if (contentCount < TIER3_MIN_CONTENT_CHARS) return null;

  const maxCost = m >= TIER3_TWO_EDIT_MIN_CORE_LENGTH ? 2 : 1;
  const chunkCount = maxCost + 1;
  const candidateStarts = new Set<number>();

  for (let chunk = 0; chunk < chunkCount; chunk += 1) {
    const cStart = Math.floor((m * chunk) / chunkCount);
    const cEnd = Math.floor((m * (chunk + 1)) / chunkCount);
    const seed = segCore.slice(cStart, cEnd);
    if (!seed) continue;

    let pos = textCore.indexOf(seed);
    while (pos >= 0) {
      const fromJ = Math.max(0, pos - cStart - maxCost);
      const toJ = Math.min(textCore.length - 1, pos - cStart + maxCost);
      for (let j = fromJ; j <= toJ; j += 1) {
        if (charAlignCost(segCore[0]!, textCore[j]!) <= maxCost) {
          candidateStarts.add(j);
        }
      }
      pos = textCore.indexOf(seed, pos + 1);
    }
  }

  if (candidateStarts.size === 0) return null;
  const sortedStarts = [...candidateStarts].sort((a, b) => a - b);

  let best: { cost: number; startJ: number; endJ: number } | null = null;
  for (const jStart of sortedStarts) {
    const aligned = alignFromStart(segCore, textCore, jStart, maxCost);
    if (!aligned) continue;
    if (!best || aligned.cost < best.cost) {
      best = { cost: aligned.cost, startJ: jStart, endJ: aligned.endJ };
    }
  }
  if (!best) return null;

  const start = prepared.coreOrigIdx[best.startJ]!;
  const lastCoreIndex = best.endJ - 1;
  const lastCompact = prepared.coreCompactIdx[lastCoreIndex]!;
  const rawEnd = prepared.at[lastCompact]! + 1;
  return {
    start,
    end: expandTrailingSentenceEnd(prepared, segment, lastCoreIndex, rawEnd),
  };
}

function matchSegment(
  prepared: PreparedText,
  segment: string,
  index: number,
  total: number,
): TextMatch | null {
  const { compact, at } = prepared;
  const isLast = index === total - 1;

  const exact = compact.indexOf(segment);
  if (exact >= 0) {
    return { start: at[exact]!, end: at[exact + segment.length - 1]! + 1 };
  }

  const segPrepared = prepareText(segment);
  const normFound = segPrepared.norm ? prepared.norm.indexOf(segPrepared.norm) : -1;
  if (normFound >= 0) {
    return {
      start: prepared.normOrigStart[normFound]!,
      end: prepared.normOrigEnd[normFound + segPrepared.norm.length - 1]!,
    };
  }

  if (isLast) {
    const exactPause = findClausePauseFallback(
      compact,
      segment,
      compact,
      (pos) => pos,
      (pos) => at[pos]!,
      (pos) => at[pos]! + 1,
    );
    if (exactPause) return exactPause;

    if (segPrepared.norm) {
      const normPause = findClausePauseFallback(
        prepared.norm,
        segPrepared.norm,
        compact,
        (pos) => prepared.normCompactEnd[pos]!,
        (pos) => prepared.normOrigStart[pos]!,
        (pos) => prepared.normOrigEnd[pos]!,
      );
      if (normPause) return normPause;
    }
  }

  if (!segPrepared.core) return null;

  const segHasPunct = STRIP_PUNCT_CHAR.test(segment.slice(-1));
  let searchFrom = 0;
  while (searchFrom <= prepared.core.length - segPrepared.core.length) {
    const found = prepared.core.indexOf(segPrepared.core, searchFrom);
    if (found < 0) break;
    const lastCoreIndex = found + segPrepared.core.length - 1;
    const lastCompact = prepared.coreCompactIdx[lastCoreIndex]!;
    const rawEnd = at[lastCompact]! + 1;
    const atBoundary =
      lastCompact + 1 >= compact.length ||
      STRIP_PUNCT_CHAR.test(compact[lastCompact + 1]!) ||
      rawEnd < at[lastCompact + 1]!;

    if (segHasPunct && !atBoundary) {
      searchFrom = found + 1;
      continue;
    }
    return {
      start: prepared.coreOrigIdx[found]!,
      end: expandTrailingSentenceEnd(prepared, segment, lastCoreIndex, rawEnd),
    };
  }

  return matchTier3Segment(prepared, segPrepared, segment);
}

export function matchQuote(text: string, quote: string): TextMatch | null {
  return new ChapterQuotes(text).match(quote);
}

export class ChapterQuotes {
  private prepared?: PreparedText;
  constructor(readonly text: string) {}

  match(quote: string): TextMatch | null {
    const segments = quoteSegments(quote);
    if (segments.length === 0) return null;

    const prepared = this.prepared ??= prepareText(this.text);
    let start = Number.POSITIVE_INFINITY;
    let end = -1;

    for (const [index, segment] of segments.entries()) {
      const match = matchSegment(prepared, segment, index, segments.length);
      if (!match) return null;

      start = Math.min(start, match.start);
      end = Math.max(end, match.end);
    }

    if (!Number.isFinite(start) || end <= start) return null;

    return {
      start: openQuoteBack(this.text, start),
      end: closeQuoteForward(this.text, end),
    };
  }

  locate(quote: string): TextAnchor | null {
    const match = this.match(quote);
    if (!match) return null;
    return {
      quote: this.text.slice(match.start, match.end),
      before: this.text.slice(Math.max(0, match.start - ANCHOR_CONTEXT), match.start),
      after: this.text.slice(match.end, match.end + ANCHOR_CONTEXT),
    };
  }
}

export function matchQuoteLoose(text: string, quote: string): TextMatch | null {
  return matchQuote(text, quote);
}

const OPEN_QUOTE = /[“「『]/;
const CLOSE_QUOTE = /[”」』]/;

function openQuoteBack(text: string, start: number): number {
  let cursor = start;
  while (cursor > 0 && OPEN_QUOTE.test(text[cursor - 1]!)) cursor -= 1;
  return cursor;
}

function closeQuoteForward(text: string, end: number): number {
  let cursor = end;

  let probe = cursor;
  while (probe < text.length && /\s/.test(text[probe]!)) probe += 1;
  if (probe < text.length && CLOSE_QUOTE.test(text[probe]!)) {
    cursor = probe + 1;
    while (cursor < text.length && CLOSE_QUOTE.test(text[cursor]!)) cursor += 1;
  }
  return cursor;
}

export function locateQuote(text: string, quote: string): TextAnchor | null {
  return new ChapterQuotes(text).locate(quote);
}
