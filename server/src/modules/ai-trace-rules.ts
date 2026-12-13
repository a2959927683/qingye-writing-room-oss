import { createHash } from "node:crypto";
import type { TextAnchor } from "../../../shared/types.js";
import {
  AI_TRACE_FAMILIES,
  AI_TRACE_LEXICON_VERSION,
  AI_TRACE_THRESHOLDS,
  type AiTraceFamily,
  type AiTraceFamilyBreakdown,
  type AiTraceLevel,
  type AiTraceSpan,
} from "../../../shared/ai-trace.js";
import { AI_TRACE_LEXICON_RULES, type AiTraceLexiconRule } from "./ai-trace-lexicon.js";

const ANCHOR_CONTEXT_CHARS = 40;
const UNIFORMITY_MIN_CV_RUN = 5;
const UNIFORMITY_MAX_CV = 0.18;
const UNIFORMITY_MIN_MEAN_CHARS = 15;
const UNIFORMITY_MIN_SAME_OPENING_RUN = 4;
const UNIFORMITY_QUOTE_MAX_CHARS = 120;

const FAMILY_SCORE_CAPS: Readonly<Record<AiTraceFamily, number>> = {
  cliche: 35,
  template: 25,
  uniformity: 25,
  tell_emotion: 25,
  edge_repeat: 20,
  ngram_repeat: 20,
  originality: 40,
};

const DEFAULT_EXTRA_WEIGHTS: Readonly<Record<AiTraceFamily, number>> = {
  cliche: 5,
  template: 6,
  uniformity: 12,
  tell_emotion: 7,
  edge_repeat: 10,
  ngram_repeat: 8,
  originality: 18,
};

const BANNED_WORD_WEIGHT = 6;
const UNIFORMITY_CV_WEIGHT = 14;
const UNIFORMITY_OPENING_WEIGHT = 12;

const SINGLE_CHAR_OPENING_SUBJECTS = new Set(["他", "她", "它", "我", "你", "这", "那"]);

interface CompiledRule {
  rule: AiTraceLexiconRule;
  regex: RegExp;
}

const COMPILED_LEXICON_RULES: readonly CompiledRule[] = AI_TRACE_LEXICON_RULES.map((rule) => {
  const flags = rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`;
  return {
    rule,
    regex: new RegExp(rule.pattern.source, flags),
  };
});

interface ParagraphEntry {
  index: number;
  start: number;
  end: number;
  text: string;
  charLength: number;
}

interface InternalSpanRecord {
  span: AiTraceSpan;
  weight: number;
  sortOffset: number;
}

export interface ExtraAiTraceSpanInput {
  id?: string;
  ruleId: string;
  family: AiTraceFamily;
  anchor: TextAnchor;
  message: string;
  weight?: number;
  fingerprint?: string;
  anchorMissing?: boolean;
}

export interface AnalyzeChapterAiTraceInput {
  chapterId: string;
  text: string;
  bannedWords?: readonly string[];
  ignoredFingerprints?: ReadonlySet<string> | readonly string[];
  extraSpans?: readonly ExtraAiTraceSpanInput[];
}

export interface AnalyzeChapterAiTraceResult {
  chapterId: string;
  lexiconVersion: number;
  score: number;
  level: AiTraceLevel;
  breakdown: AiTraceFamilyBreakdown[];
  spans: AiTraceSpan[];
}

export function normalizeAiTraceQuote(quote: string): string {
  const normalized = quote.normalize("NFKC").replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
  if (normalized.length > 0) return normalized;
  return quote.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function computeAiTraceFingerprint(ruleId: string, quote: string): string {
  const normalizedQuote = normalizeAiTraceQuote(quote);
  return createHash("sha1").update(`${ruleId}:${normalizedQuote}`).digest("hex").slice(0, 16);
}

export function classifyAiTraceLevel(score: number): AiTraceLevel {
  if (score >= AI_TRACE_THRESHOLDS.highMin) return "high";
  if (score > AI_TRACE_THRESHOLDS.lowMax) return "medium";
  return "low";
}

export function buildTextAnchor(
  chapterId: string,
  text: string,
  start: number,
  end: number,
  paragraphIndex?: number,
): TextAnchor {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  const anchor: TextAnchor = {
    chapterId,
    quote: text.slice(safeStart, safeEnd),
    before: text.slice(Math.max(0, safeStart - ANCHOR_CONTEXT_CHARS), safeStart),
    after: text.slice(safeEnd, Math.min(text.length, safeEnd + ANCHOR_CONTEXT_CHARS)),
  };
  if (paragraphIndex !== undefined) {
    anchor.paragraphIndex = paragraphIndex;
  }
  return anchor;
}

function makeSpanId(chapterId: string, fingerprint: string, occurrenceKey: string): string {
  const hash = createHash("sha1")
    .update(`${chapterId}:${fingerprint}:${occurrenceKey}`)
    .digest("hex")
    .slice(0, 12);
  return `ats_${hash}`;
}

function parseParagraphs(text: string): ParagraphEntry[] {
  const paragraphs: ParagraphEntry[] = [];
  const lineRe = /[^\r\n]+/g;
  let match: RegExpExecArray | null;
  while ((match = lineRe.exec(text)) !== null) {
    const raw = match[0];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const leadingWs = raw.length - raw.trimStart().length;
    const start = match.index + leadingWs;
    const end = start + trimmed.length;
    const charLength = trimmed.replace(/\s+/g, "").length;
    paragraphs.push({
      index: paragraphs.length,
      start,
      end,
      text: trimmed,
      charLength,
    });
  }
  return paragraphs;
}

function findParagraphIndex(paragraphs: readonly ParagraphEntry[], offset: number): number | undefined {
  if (paragraphs.length === 0) return undefined;
  let low = 0;
  let high = paragraphs.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const para = paragraphs[mid]!;
    if (offset < para.start) {
      high = mid - 1;
    } else if (offset >= para.end) {
      low = mid + 1;
    } else {
      return para.index;
    }
  }
  return undefined;
}

function computeCv(values: readonly number[]): { mean: number; cv: number } {
  if (values.length === 0) return { mean: 0, cv: 1 };
  let sum = 0;
  for (const v of values) sum += v;
  const mean = sum / values.length;
  if (mean <= 0) return { mean: 0, cv: 1 };
  let varianceSum = 0;
  for (const v of values) {
    const diff = v - mean;
    varianceSum += diff * diff;
  }
  const stddev = Math.sqrt(varianceSum / values.length);
  return { mean, cv: stddev / mean };
}

function extractOpeningKey(paragraphText: string): { key: string; kind: "prefix2" | "pronoun" } | null {
  const trimmed = paragraphText.trimStart();
  if (!trimmed) return null;

  if (/^[“"「『‘']/.test(trimmed)) return null;
  const firstTwoMatch = /^[\p{Script=Han}A-Za-z]{2}/u.exec(trimmed);
  if (firstTwoMatch) {
    const two = firstTwoMatch[0];
    const first = two[0]!;
    if (SINGLE_CHAR_OPENING_SUBJECTS.has(first)) {
      return { key: first, kind: "pronoun" };
    }
    return { key: two, kind: "prefix2" };
  }
  const firstOne = trimmed[0]!;
  if (SINGLE_CHAR_OPENING_SUBJECTS.has(firstOne)) {
    return { key: firstOne, kind: "pronoun" };
  }
  return null;
}

function detectUniformitySpans(
  chapterId: string,
  text: string,
  paragraphs: readonly ParagraphEntry[],
  ignoredSet: ReadonlySet<string>,
): InternalSpanRecord[] {
  const records: InternalSpanRecord[] = [];
  if (paragraphs.length < UNIFORMITY_MIN_SAME_OPENING_RUN) return records;

  if (paragraphs.length >= UNIFORMITY_MIN_CV_RUN) {
    let i = 0;
    while (i <= paragraphs.length - UNIFORMITY_MIN_CV_RUN) {
      const windowLens = paragraphs
        .slice(i, i + UNIFORMITY_MIN_CV_RUN)
        .map((p) => p.charLength);
      const initial = computeCv(windowLens);
      if (initial.mean >= UNIFORMITY_MIN_MEAN_CHARS && initial.cv < UNIFORMITY_MAX_CV) {
        let endIdx = i + UNIFORMITY_MIN_CV_RUN;
        let finalStats = initial;
        while (endIdx < paragraphs.length) {
          const extendedLens = paragraphs.slice(i, endIdx + 1).map((p) => p.charLength);
          const nextStats = computeCv(extendedLens);
          if (nextStats.mean >= UNIFORMITY_MIN_MEAN_CHARS && nextStats.cv < UNIFORMITY_MAX_CV) {
            finalStats = nextStats;
            endIdx++;
          } else {
            break;
          }
        }
        const runCount = endIdx - i;
        const firstPara = paragraphs[i]!;
        const quoteEnd = Math.min(firstPara.end, firstPara.start + UNIFORMITY_QUOTE_MAX_CHARS);
        const anchor = buildTextAnchor(chapterId, text, firstPara.start, quoteEnd, firstPara.index);
        const ruleId = "uniformity.para_length_cv";
        const fingerprint = computeAiTraceFingerprint(ruleId, anchor.quote);
        const cvPercent = (finalStats.cv * 100).toFixed(1);
        records.push({
          span: {
            id: makeSpanId(chapterId, fingerprint, `cv:${firstPara.start}:${runCount}`),
            ruleId,
            family: "uniformity",
            anchor,
            message: `连续 ${runCount} 个自然段字数过于均匀（均长约 ${Math.round(finalStats.mean)} 字，变异系数 ${cvPercent}%），建议拉长或拆短部分段落打破机械节奏。`,
            fingerprint,
            ignored: ignoredSet.has(fingerprint),
          },
          weight: UNIFORMITY_CV_WEIGHT,
          sortOffset: firstPara.start,
        });
        i = endIdx;
      } else {
        i++;
      }
    }
  }

  let j = 0;
  while (j <= paragraphs.length - UNIFORMITY_MIN_SAME_OPENING_RUN) {
    const startKey = extractOpeningKey(paragraphs[j]!.text);
    if (!startKey) {
      j++;
      continue;
    }
    let endIdx = j + 1;
    while (endIdx < paragraphs.length) {
      const nextKey = extractOpeningKey(paragraphs[endIdx]!.text);
      if (nextKey && nextKey.key === startKey.key) {
        endIdx++;
      } else {
        break;
      }
    }
    const runCount = endIdx - j;
    if (runCount >= UNIFORMITY_MIN_SAME_OPENING_RUN) {
      const firstPara = paragraphs[j]!;
      const quoteEnd = Math.min(firstPara.end, firstPara.start + UNIFORMITY_QUOTE_MAX_CHARS);
      const anchor = buildTextAnchor(chapterId, text, firstPara.start, quoteEnd, firstPara.index);
      const ruleId = "uniformity.same_opening";
      const fingerprint = computeAiTraceFingerprint(ruleId, anchor.quote);
      records.push({
        span: {
          id: makeSpanId(chapterId, fingerprint, `open:${firstPara.start}:${runCount}`),
          ruleId,
          family: "uniformity",
          anchor,
          message: `连续 ${runCount} 个自然段以「${startKey.key}」开头，起笔结构重复，建议变换主语或切入视角。`,
          fingerprint,
          ignored: ignoredSet.has(fingerprint),
        },
        weight: UNIFORMITY_OPENING_WEIGHT,
        sortOffset: firstPara.start,
      });
      j = endIdx;
    } else {
      j = endIdx;
    }
  }

  return records;
}

function toIgnoredSet(input?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (!input) return new Set();
  if (input instanceof Set) return input;
  return new Set(input);
}

export function analyzeChapterAiTrace(input: AnalyzeChapterAiTraceInput): AnalyzeChapterAiTraceResult {
  const { chapterId, text } = input;
  const ignoredSet = toIgnoredSet(input.ignoredFingerprints);
  const paragraphs = parseParagraphs(text);
  const records: InternalSpanRecord[] = [];
  const clicheRanges = new Set<string>();

  if (text.length > 0) {

    for (const { rule, regex } of COMPILED_LEXICON_RULES) {
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(text)) !== null) {
        const matchedText = match[0];
        if (!matchedText) {
          regex.lastIndex++;
          continue;
        }
        const start = match.index;
        const end = start + matchedText.length;
        const paragraphIndex = findParagraphIndex(paragraphs, start);
        const anchor = buildTextAnchor(chapterId, text, start, end, paragraphIndex);
        const fingerprint = computeAiTraceFingerprint(rule.ruleId, anchor.quote);
        if (rule.family === "cliche") {
          clicheRanges.add(`${start}:${end}`);
        }
        records.push({
          span: {
            id: makeSpanId(chapterId, fingerprint, `${start}:${end}`),
            ruleId: rule.ruleId,
            family: rule.family,
            anchor,
            message: rule.message,
            fingerprint,
            ignored: ignoredSet.has(fingerprint),
          },
          weight: rule.weight,
          sortOffset: start,
        });
      }
      regex.lastIndex = 0;
    }

    if (input.bannedWords && input.bannedWords.length > 0) {
      const uniqueBanned = new Set<string>();
      for (const rawWord of input.bannedWords) {
        const word = rawWord.trim();
        if (word) uniqueBanned.add(word);
      }
      for (const word of uniqueBanned) {
        const ruleId = "cliche.banned_word";
        let at = text.indexOf(word);
        while (at !== -1) {
          const end = at + word.length;
          const rangeKey = `${at}:${end}`;
          if (!clicheRanges.has(rangeKey)) {
            clicheRanges.add(rangeKey);
            const paragraphIndex = findParagraphIndex(paragraphs, at);
            const anchor = buildTextAnchor(chapterId, text, at, end, paragraphIndex);
            const fingerprint = computeAiTraceFingerprint(ruleId, anchor.quote);
            records.push({
              span: {
                id: makeSpanId(chapterId, fingerprint, `banned:${at}:${end}`),
                ruleId,
                family: "cliche",
                anchor,
                message: `命中本书禁用词「${word}」，建议删除或改为具体描写。`,
                fingerprint,
                ignored: ignoredSet.has(fingerprint),
              },
              weight: BANNED_WORD_WEIGHT,
              sortOffset: at,
            });
          }
          at = text.indexOf(word, at + word.length);
        }
      }
    }

    const uniformityRecords = detectUniformitySpans(chapterId, text, paragraphs, ignoredSet);
    records.push(...uniformityRecords);
  }

  if (input.extraSpans && input.extraSpans.length > 0) {
    for (let idx = 0; idx < input.extraSpans.length; idx++) {
      const extra = input.extraSpans[idx]!;
      const anchor: TextAnchor = {
        ...extra.anchor,
        chapterId: extra.anchor.chapterId || chapterId,
      };
      const fingerprint = extra.fingerprint ?? computeAiTraceFingerprint(extra.ruleId, anchor.quote);
      const id = extra.id ?? makeSpanId(chapterId, fingerprint, `extra:${idx}:${anchor.quote.length}`);
      const span: AiTraceSpan = {
        id,
        ruleId: extra.ruleId,
        family: extra.family,
        anchor,
        message: extra.message,
        fingerprint,
        ignored: ignoredSet.has(fingerprint),
      };
      if (extra.anchorMissing !== undefined) {
        span.anchorMissing = extra.anchorMissing;
      }
      const sortOffset = anchor.quote ? Math.max(0, text.indexOf(anchor.quote)) : text.length + idx;
      records.push({
        span,
        weight: extra.weight ?? DEFAULT_EXTRA_WEIGHTS[extra.family],
        sortOffset,
      });
    }
  }

  records.sort((a, b) => a.sortOffset - b.sortOffset || a.span.ruleId.localeCompare(b.span.ruleId));

  const familyStats = new Map<
    AiTraceFamily,
    { rawScore: number; hitCount: number; activeHitCount: number }
  >();
  for (const family of AI_TRACE_FAMILIES) {
    familyStats.set(family, { rawScore: 0, hitCount: 0, activeHitCount: 0 });
  }

  for (const record of records) {
    const stat = familyStats.get(record.span.family);
    if (!stat) continue;
    stat.hitCount++;
    if (!record.span.ignored) {
      stat.activeHitCount++;
      stat.rawScore += record.weight;
    }
  }

  const breakdown: AiTraceFamilyBreakdown[] = AI_TRACE_FAMILIES.map((family) => {
    const stat = familyStats.get(family)!;
    const cappedScore = Math.min(FAMILY_SCORE_CAPS[family], Math.round(stat.rawScore));
    return {
      family,
      score: cappedScore,
      hitCount: stat.hitCount,
      activeHitCount: stat.activeHitCount,
    };
  });

  const totalScore = Math.min(
    100,
    breakdown.reduce((sum, item) => sum + item.score, 0),
  );

  return {
    chapterId,
    lexiconVersion: AI_TRACE_LEXICON_VERSION,
    score: totalScore,
    level: classifyAiTraceLevel(totalScore),
    breakdown,
    spans: records.map((r) => r.span),
  };
}
