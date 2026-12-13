import { randomBytes } from "node:crypto";
import {
  DECONSTRUCT_LIMITS,
  type DeconstructAnonymizedExcerpt,
  type DeconstructAskCitation,
  type DeconstructAskResult,
  type DeconstructBookMap,
  type DeconstructChapter,
  type DeconstructChapterCard,
  type DeconstructQuoteRef,
  type DeconstructStyleProfile,
  type DeconstructTechnique,
} from "../../../shared/deconstruct.js";
import { AppError } from "../errors.js";
import { streamComplete, type CompleteResult } from "./ai.js";
import {
  assertDeconstructChapterId,
  assertDeconstructWorkId,
  getDeconstructBookMap,
  getDeconstructChapterCards,
  getDeconstructChapterAnalysisInput,
  getDeconstructChapterText,
  getDeconstructStyleProfile,
  getDeconstructTechniques,
  getDeconstructWorkDetail,
  replaceDeconstructTechniques,
  saveDeconstructBookMap,
  saveDeconstructChapterCard,
  saveDeconstructStyleProfile,
  type SaveChapterCardInput,
} from "./deconstruct.js";
import {
  collectSensitiveEntities,
  compactWithOffsets,
  maskEntityNames,
  sanitizeTechniqueEntities,
  scanOverlapAgainstSources,
  verifyExcerptAnonymized,
  type OverlapSourceChapter,
} from "./deconstruct-guard.js";
import {
  buildAskBookMessages,
  buildBookMapMessages,
  buildChapterCardMessages,
  buildStyleProfileMessages,
  buildTechniquesMessages,
  getDeconstructTemplateMeta,
  type DeconstructTemplateMeta,
} from "./deconstruct-prompts.js";
import { computeTextStyleStats } from "./deconstruct-stats.js";

export { getDeconstructTemplateMeta, type DeconstructTemplateMeta };

export interface DeconstructTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

const AI_TIMEOUT_MS = 120_000;
const RAW_PREVIEW_LIMIT = 500;
const ANCHOR_CONTEXT = 40;

function extractUsage(result: CompleteResult): DeconstructTokenUsage {
  return {
    inputTokens: Math.max(0, Math.round(result.usage?.input ?? 0)),
    outputTokens: Math.max(0, Math.round(result.usage?.output ?? 0)),
  };
}

function rawPreviewOf(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= RAW_PREVIEW_LIMIT) return cleaned;
  return `${cleaned.slice(0, RAW_PREVIEW_LIMIT)}…`;
}

function stripReasoningBlocks(text: string): { primary: string; fallback: string } {
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  return { primary: stripped || text.trim(), fallback: text.trim() };
}

function stripTrailingCommas(jsonLike: string): string {
  return jsonLike.replace(/,\s*([}\]])/g, "$1");
}

function collectBalancedJson(segment: string): string[] {
  const results: string[] = [];
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch !== "{" && ch !== "[") continue;
    const open = ch;
    const close = ch === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let j = i; j < segment.length; j += 1) {
      const cur = segment[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (cur === "\\") {
          escaped = true;
        } else if (cur === '"') {
          inString = false;
        }
        continue;
      }
      if (cur === '"') {
        inString = true;
        continue;
      }
      if (cur === open) depth += 1;
      else if (cur === close) {
        depth -= 1;
        if (depth === 0) {
          results.push(segment.slice(i, j + 1));
          break;
        }
      }
    }
    if (results.length >= 8) break;
  }
  return results;
}

function tryParseJsonCandidate(candidate: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    try {
      return { ok: true, value: JSON.parse(stripTrailingCommas(trimmed)) };
    } catch {
      return { ok: false };
    }
  }
}

export function parseTolerantJson(text: string, arrayField?: string): Record<string, unknown> | null {
  const { primary, fallback } = stripReasoningBlocks(text);
  const segments = primary === fallback ? [primary] : [primary, fallback];
  for (const seg of segments) {
    const candidates: string[] = [];
    const trimmed = seg.replace(/^\uFEFF/, "").trim();
    if (!trimmed) continue;

    const fences = [...trimmed.matchAll(/```(?:json|json5)?\s*([\s\S]*?)```/gi)];
    for (let i = fences.length - 1; i >= 0; i -= 1) {
      const block = fences[i]?.[1]?.trim();
      if (block) {
        candidates.push(block);
        candidates.push(...collectBalancedJson(block));
      }
    }
    const unclosed = /```(?:json|json5)?\s*([\s\S]*)$/i.exec(trimmed);
    if (unclosed && fences.length === 0) {
      const body = unclosed[1]!.replace(/```\s*$/, "").trim();
      if (body) {
        candidates.push(body);
        candidates.push(...collectBalancedJson(body));
      }
    }
    candidates.push(trimmed);
    candidates.push(...collectBalancedJson(trimmed));

    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const parsed = tryParseJsonCandidate(candidate);
      if (parsed.ok && arrayField && Array.isArray(parsed.value)) {
        return { [arrayField]: parsed.value };
      }
      if (parsed.ok && parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
        return parsed.value as Record<string, unknown>;
      }
    }
  }
  return null;
}

function pickString(obj: Record<string, unknown>, keys: readonly string[], fallback = ""): string {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return fallback;
}

function pickNumber(obj: Record<string, unknown>, keys: readonly string[], min: number, max: number, fallback: number): number {
  for (const key of keys) {
    const val = obj[key];
    const num = typeof val === "number" ? val : typeof val === "string" ? Number(val) : Number.NaN;
    if (Number.isFinite(num)) {
      return Math.max(min, Math.min(max, Math.round(num)));
    }
  }
  return fallback;
}

function pickStringArray(obj: Record<string, unknown>, keys: readonly string[], limit = 30): string[] {
  for (const key of keys) {
    const val = obj[key];
    if (Array.isArray(val)) {
      return val
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter(Boolean)
        .slice(0, limit);
    }
  }
  return [];
}

function locateDeconstructQuote(
  chapterId: string,
  chapterText: string,
  rawQuote: string,
): { chapterId: string; quote: string; before: string; after: string } | null {
  const trimmed = rawQuote.trim();
  if (!trimmed) return null;

  const exactIdx = chapterText.indexOf(trimmed);
  if (exactIdx !== -1) {
    const end = exactIdx + trimmed.length;
    return {
      chapterId,
      quote: chapterText.slice(exactIdx, end),
      before: chapterText.slice(Math.max(0, exactIdx - ANCHOR_CONTEXT), exactIdx),
      after: chapterText.slice(end, end + ANCHOR_CONTEXT),
    };
  }

  const targetCompact = compactWithOffsets(trimmed).letters;
  if (targetCompact.length < 4) return null;
  const { letters, offsets } = compactWithOffsets(chapterText);
  const compactIdx = letters.indexOf(targetCompact);
  if (compactIdx !== -1) {
    const startOffset = offsets[compactIdx]!;
    const endOffset = offsets[compactIdx + targetCompact.length - 1]! + 1;
    return {
      chapterId,
      quote: chapterText.slice(startOffset, endOffset),
      before: chapterText.slice(Math.max(0, startOffset - ANCHOR_CONTEXT), startOffset),
      after: chapterText.slice(endOffset, endOffset + ANCHOR_CONTEXT),
    };
  }

  if (targetCompact.length >= 8) {
    const headCore = targetCompact.slice(0, 8);
    const coreIdx = letters.indexOf(headCore);
    if (coreIdx !== -1) {
      const endCompactIdx = Math.min(letters.length - 1, coreIdx + targetCompact.length - 1);
      const startOffset = offsets[coreIdx]!;
      const endOffset = offsets[endCompactIdx]! + 1;
      return {
        chapterId,
        quote: chapterText.slice(startOffset, endOffset),
        before: chapterText.slice(Math.max(0, startOffset - ANCHOR_CONTEXT), startOffset),
        after: chapterText.slice(endOffset, endOffset + ANCHOR_CONTEXT),
      };
    }
  }

  return null;
}

function neutralizeLongOverlap(text: string, sources: readonly OverlapSourceChapter[]): string {
  if (!text.trim() || sources.length === 0) return text;
  const check = scanOverlapAgainstSources(text, sources, {
    minOverlap: DECONSTRUCT_LIMITS.minPlagiarismOverlapChars,
  });
  if (check.hits.length === 0) return text;
  let cleaned = text;

  const quotes = [...new Set(check.hits.map((h) => h.anchor.quote).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  for (const quote of quotes) {
    if (cleaned.includes(quote)) {
      cleaned = cleaned.split(quote).join("（此处已按抽象手法概括，略去原句）");
    }
  }
  return cleaned;
}

function truncateByParagraph(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const paras = text.split(/\n+/);
  const kept: string[] = [];
  let len = 0;
  for (const p of paras) {
    const extra = kept.length > 0 ? p.length + 2 : p.length;
    if (len + extra > maxChars) break;
    kept.push(p);
    len += extra;
  }
  if (kept.length > 0) return kept.join("\n\n");
  return text.slice(0, maxChars);
}

export interface AnalyzeChapterOptions {
  signal?: AbortSignal;
  overwriteUserEdited?: boolean;
}

export async function analyzeDeconstructChapter(
  workId: string,
  dchId: string,
  options: AnalyzeChapterOptions = {},
): Promise<{ card: DeconstructChapterCard; usage: DeconstructTokenUsage }> {
  const id = assertDeconstructWorkId(workId);
  const chapterId = assertDeconstructChapterId(dchId);
  const { workTitle, genreId, chapter, text, existingCard } = await getDeconstructChapterAnalysisInput(id, chapterId);

  if (existingCard && existingCard.userEdited && !options.overwriteUserEdited && !existingCard.stale) {
    return { card: existingCard, usage: { inputTokens: 0, outputTokens: 0 } };
  }

  const messages = buildChapterCardMessages({
    workTitle,
    genreId,
    chapter,
    chapterText: text,
  });

  const aiResult = await streamComplete({
    taskType: "book-analysis",
    messages,
    signal: options.signal,
    timeoutMs: AI_TIMEOUT_MS,
  });

  const usage = extractUsage(aiResult);
  const parsed = parseTolerantJson(aiResult.text);
  if (!parsed) {
    const failedInput: SaveChapterCardInput = {
      genreId,
      sourceContentHash: chapter.contentHash,
      summary: "",
      narrativeFunction: "",
      dominantMood: "",
      moodIntensity: 5,
      payoffType: "",
      payoffScore: 0,
      cliffhangerHook: "",
      foreshadowing: { planted: [], paidOff: [] },
      cast: [],
      genreFields: {},
      quotes: [],
      userEdited: false,
      status: "failed",
      rawOutputPreview: rawPreviewOf(aiResult.text),
      errorMessage: "AI 返回的章节卡格式无法解析，可点击单章重拆或手工编辑",
    };
    const saved = saveDeconstructChapterCard(id, chapterId, failedInput, {
      overwriteUserEdited: options.overwriteUserEdited,
    });
    return { card: saved, usage };
  }

  const sourceChapter: OverlapSourceChapter = {
    workId: id,
    workTitle,
    chapterId,
    chapterNumber: chapter.chapterOrder,
    chapterTitle: chapter.title,
    text,
  };

  const rawSummary = pickString(parsed, ["summary", "overview", "abstract", "synopsis"], "本章已完成结构概览。");
  const rawFunction = pickString(parsed, ["narrativeFunction", "function", "role", "chapterFunction"], "推进主线情节");
  const rawHook = pickString(parsed, ["cliffhangerHook", "hook", "endingHook"], "");

  const rawForeshadowing = parsed.foreshadowing;
  let planted: string[] = [];
  let paidOff: string[] = [];
  if (rawForeshadowing && typeof rawForeshadowing === "object" && !Array.isArray(rawForeshadowing)) {
    const fObj = rawForeshadowing as Record<string, unknown>;
    planted = pickStringArray(fObj, ["planted", "setup", "埋设"], 12);
    paidOff = pickStringArray(fObj, ["paidOff", "resolved", "回收"], 12);
  }

  const cast = pickStringArray(parsed, ["cast", "characters", "出场人物"], 30);

  const genreFields: Record<string, string> = {};
  if (parsed.genreFields && typeof parsed.genreFields === "object" && !Array.isArray(parsed.genreFields)) {
    for (const [k, v] of Object.entries(parsed.genreFields as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) {
        genreFields[k] = neutralizeLongOverlap(v.trim().slice(0, 500), [sourceChapter]);
      }
    }
  }

  const rawQuotes = Array.isArray(parsed.quotes)
    ? parsed.quotes
    : Array.isArray(parsed.evidence)
      ? parsed.evidence
      : [];
  const quotes: DeconstructQuoteRef[] = [];
  for (const item of rawQuotes.slice(0, 5)) {
    if (!item || typeof item !== "object") continue;
    const qObj = item as Record<string, unknown>;
    const claim = pickString(qObj, ["claim", "point", "note", "reason"], "关键出处");
    const quoteText = pickString(qObj, ["quote", "text", "excerpt"], "").slice(0, 120);
    if (!quoteText) continue;
    const anchored = locateDeconstructQuote(chapterId, text, quoteText);
    if (anchored) {
      quotes.push({ claim: claim.slice(0, 200), anchor: anchored });
    } else {
      quotes.push({
        claim: claim.slice(0, 200),
        anchor: { chapterId, quote: quoteText, before: "", after: "" },
        anchorMissing: true,
      });
    }
  }

  const cardInput: SaveChapterCardInput = {
    genreId,
    sourceContentHash: chapter.contentHash,
    summary: neutralizeLongOverlap(rawSummary.slice(0, 1200), [sourceChapter]),
    narrativeFunction: neutralizeLongOverlap(rawFunction.slice(0, 500), [sourceChapter]),
    dominantMood: pickString(parsed, ["dominantMood", "mood", "emotion"], "平稳").slice(0, 60),
    moodIntensity: pickNumber(parsed, ["moodIntensity", "intensity"], 1, 10, 5),
    payoffType: pickString(parsed, ["payoffType", "highlightType", "payoff"], "铺垫过渡").slice(0, 60),
    payoffScore: pickNumber(parsed, ["payoffScore", "highlightScore", "score"], 0, 10, 5),
    cliffhangerHook: neutralizeLongOverlap(rawHook.slice(0, 500), [sourceChapter]),
    foreshadowing: {
      planted: planted.map((p) => neutralizeLongOverlap(p.slice(0, 200), [sourceChapter])),
      paidOff: paidOff.map((p) => neutralizeLongOverlap(p.slice(0, 200), [sourceChapter])),
    },
    cast,
    genreFields,
    quotes,
    userEdited: false,
    status: "ready",
    rawOutputPreview: null,
    errorMessage: null,
  };

  const saved = saveDeconstructChapterCard(id, chapterId, cardInput, {
    overwriteUserEdited: options.overwriteUserEdited,
  });

  return { card: saved, usage };
}

export interface GenerateStyleOptions {
  signal?: AbortSignal;
  sampleChapterIds?: readonly string[];
}

export async function generateDeconstructStyleProfile(
  workId: string,
  options: GenerateStyleOptions = {},
): Promise<{ profile: DeconstructStyleProfile; usage: DeconstructTokenUsage }> {
  const id = assertDeconstructWorkId(workId);
  const detail = getDeconstructWorkDetail(id);
  const existingProfile = getDeconstructStyleProfile(id);
  const cards = getDeconstructChapterCards(id);
  const bookMap = getDeconstructBookMap(id);

  const candidateChapters: DeconstructChapter[] =
    options.sampleChapterIds && options.sampleChapterIds.length > 0
      ? detail.chapters.filter((ch) => options.sampleChapterIds!.includes(ch.id))
      : detail.chapters;
  const pickList: DeconstructChapter[] = [];
  if (candidateChapters.length <= 5) {
    pickList.push(...candidateChapters);
  } else {
    const step = (candidateChapters.length - 1) / 4;
    for (let i = 0; i < 5; i += 1) {
      pickList.push(candidateChapters[Math.round(i * step)]!);
    }
  }

  const sampleExcerpts: Array<{ chapterId: string; chapterOrder: number; title: string; text: string }> = [];
  const sourceChapters: OverlapSourceChapter[] = [];
  for (const ch of pickList) {
    try {
      const { text } = await getDeconstructChapterText(id, ch.id);
      sampleExcerpts.push({
        chapterId: ch.id,
        chapterOrder: ch.chapterOrder,
        title: ch.title,
        text,
      });
      sourceChapters.push({
        workId: id,
        workTitle: detail.work.title,
        chapterId: ch.id,
        chapterNumber: ch.chapterOrder,
        chapterTitle: ch.title,
        text,
      });
    } catch {

    }
  }

  const stats = existingProfile?.stats ?? computeTextStyleStats(
    sampleExcerpts.map((s) => ({ id: s.chapterId, text: s.text })),
  );

  const sensitiveEntities = collectSensitiveEntities({
    title: detail.work.title,
    cast: cards.flatMap((c) => c.cast),
    characters: bookMap?.characters.nodes.map((n) => n.name) ?? [],
  });

  const messages = buildStyleProfileMessages({
    workTitle: detail.work.title,
    genreId: detail.work.genreId,
    stats,
    sampleExcerpts,
    sensitiveEntities,
  });

  const aiResult = await streamComplete({
    taskType: "book-analysis",
    messages,
    signal: options.signal,
    timeoutMs: AI_TIMEOUT_MS,
  });
  const usage = extractUsage(aiResult);
  const parsed = parseTolerantJson(aiResult.text, "anonymizedExcerpts") ?? {};
  const rawAiSummary = pickString(parsed, ["aiSummary", "summary", "styleSummary"], "");
  const rawStyleNotes = pickString(parsed, ["styleNotesDraft", "styleNotes", "notes"], rawAiSummary);

  const maskedSummary = maskEntityNames(
    neutralizeLongOverlap(rawAiSummary, sourceChapters),
    sensitiveEntities,
  ).text;
  const maskedNotes = truncateByParagraph(
    maskEntityNames(neutralizeLongOverlap(rawStyleNotes, sourceChapters), sensitiveEntities).text,
    DECONSTRUCT_LIMITS.maxStyleNotesChars,
  );

  const rawExcerpts = Array.isArray(parsed.anonymizedExcerpts)
    ? parsed.anonymizedExcerpts
    : Array.isArray(parsed.excerpts)
      ? parsed.excerpts
      : [];

  const anonymizedExcerpts: DeconstructAnonymizedExcerpt[] = [];
  for (let i = 0; i < rawExcerpts.length && anonymizedExcerpts.length < 5; i += 1) {
    const item = rawExcerpts[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawText = pickString(obj, ["text", "content", "excerpt"], "");
    if (!rawText) continue;

    const masked = maskEntityNames(rawText, sensitiveEntities);

    const overlapCheck = scanOverlapAgainstSources(masked.text, sourceChapters, {
      minOverlap: DECONSTRUCT_LIMITS.minPlagiarismOverlapChars,
    });
    const finalText = overlapCheck.hits.length > 0
      ? neutralizeLongOverlap(masked.text, sourceChapters)
      : masked.text;

    const cleanCheck = verifyExcerptAnonymized(finalText, sensitiveEntities);
    const reOverlapCheck = scanOverlapAgainstSources(finalText, sourceChapters, {
      minOverlap: DECONSTRUCT_LIMITS.minPlagiarismOverlapChars,
    });

    const fallbackChId = sampleExcerpts[i % Math.max(1, sampleExcerpts.length)]?.chapterId
      ?? detail.chapters[0]?.id
      ?? "";
    const chapterId = pickString(obj, ["chapterId"], fallbackChId);

    anonymizedExcerpts.push({
      id: `ex_${randomBytes(5).toString("hex")}`,
      chapterId,
      label: pickString(obj, ["label", "title", "scene"], `风格样例 ${i + 1}`).slice(0, 60),
      text: finalText.slice(0, 1200),
      maskedEntities: masked.maskedEntities,
      verifiedClean: cleanCheck.clean && reOverlapCheck.hits.length === 0,
    });
  }

  const ready = Boolean(maskedSummary && anonymizedExcerpts.length >= 4);
  const saved = saveDeconstructStyleProfile(id, {
    stats,
    aiSummary: maskedSummary.slice(0, 2000) || existingProfile?.aiSummary || "",
    styleNotesDraft: maskedNotes || existingProfile?.styleNotesDraft || "",
    anonymizedExcerpts: anonymizedExcerpts.length ? anonymizedExcerpts : existingProfile?.anonymizedExcerpts ?? [],
    status: ready ? "ready" : "failed",
    rawOutputPreview: ready ? null : rawPreviewOf(aiResult.text),
  });

  return { profile: saved, usage };
}

export interface RebuildBookMapOptions {
  mode?: "fast" | "full";
  signal?: AbortSignal;
}

function buildFallbackEmotionCurve(
  chapters: readonly DeconstructChapter[],
  cards: readonly DeconstructChapterCard[],
): DeconstructBookMap["emotionCurve"] {
  const chMap = new Map(chapters.map((c) => [c.id, c]));
  return cards
    .filter((c) => c.status === "ready")
    .sort((a, b) => (chMap.get(a.chapterId)?.chapterOrder ?? 0) - (chMap.get(b.chapterId)?.chapterOrder ?? 0))
    .map((card) => {
      const ch = chMap.get(card.chapterId);
      return {
        chapterId: card.chapterId,
        chapterNumber: ch?.chapterOrder ?? 0,
        title: ch?.title ?? card.chapterId,
        mood: card.dominantMood || "平稳",
        intensity: card.moodIntensity,
        valence: card.payoffScore >= 6 ? 2 : 0,
      };
    });
}

function buildFallbackPayoffDensity(
  chapters: readonly DeconstructChapter[],
  cards: readonly DeconstructChapterCard[],
): DeconstructBookMap["payoffDensity"] {
  const chMap = new Map(chapters.map((c) => [c.id, c]));
  const ready = cards
    .filter((c) => c.status === "ready")
    .sort((a, b) => (chMap.get(a.chapterId)?.chapterOrder ?? 0) - (chMap.get(b.chapterId)?.chapterOrder ?? 0));
  if (ready.length === 0) return [];
  const bucketSize = Math.max(1, Math.ceil(ready.length / 5));
  const buckets: DeconstructBookMap["payoffDensity"] = [];
  for (let i = 0; i < ready.length; i += bucketSize) {
    const slice = ready.slice(i, i + bucketSize);
    const startNum = chMap.get(slice[0]!.chapterId)?.chapterOrder ?? i + 1;
    const endNum = chMap.get(slice[slice.length - 1]!.chapterId)?.chapterOrder ?? i + slice.length;
    const count = slice.filter((c) => c.payoffScore >= 5).length;
    const avgScore = Math.round((slice.reduce((sum, c) => sum + c.payoffScore, 0) / slice.length) * 10) / 10;
    buckets.push({
      bucketLabel: startNum === endNum ? `第${startNum}章` : `第${startNum}-${endNum}章`,
      startChapterNumber: startNum,
      endChapterNumber: endNum,
      count,
      avgScore,
    });
  }
  return buckets;
}

function buildFallbackCharacterNodes(
  cards: readonly DeconstructChapterCard[],
): DeconstructBookMap["characters"]["nodes"] {
  const counts = new Map<string, number>();
  for (const card of cards) {
    if (card.status !== "ready") continue;
    for (const name of card.cast) {
      const clean = name.trim();
      if (!clean) continue;
      counts.set(clean, (counts.get(clean) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([name, appearances], idx) => ({
      name,
      role: idx === 0 ? "核心人物" : "重要角色",
      appearances,
    }));
}

export async function rebuildDeconstructBookMap(
  workId: string,
  options: RebuildBookMapOptions = {},
): Promise<{ map: DeconstructBookMap; usage: DeconstructTokenUsage }> {
  const id = assertDeconstructWorkId(workId);
  const detail = getDeconstructWorkDetail(id);
  const cards = getDeconstructChapterCards(id);
  const mode: "fast" | "full" = options.mode
    ?? (detail.work.analysisMode === "full" ? "full" : "fast");

  const messages = buildBookMapMessages({
    workTitle: detail.work.title,
    genreId: detail.work.genreId,
    analysisMode: mode,
    chapters: detail.chapters,
    cards,
  });

  const aiResult = await streamComplete({
    taskType: "book-analysis",
    messages,
    signal: options.signal,
    timeoutMs: AI_TIMEOUT_MS,
  });
  const usage = extractUsage(aiResult);
  const parsed = parseTolerantJson(aiResult.text);

  if (!parsed) {
    const saved = saveDeconstructBookMap(id, {
      genreId: detail.work.genreId,
      analysisMode: mode,
      summary: "",
      emotionCurve: buildFallbackEmotionCurve(detail.chapters, cards),
      payoffDensity: buildFallbackPayoffDensity(detail.chapters, cards),
      twists: [],
      volumes: [],
      characters: { nodes: buildFallbackCharacterNodes(cards), edges: [] },
      worldbuildingPacing: [],
      status: "failed",
      rawOutputPreview: rawPreviewOf(aiResult.text),
    });
    return { map: saved, usage };
  }

  const chMap = new Map(detail.chapters.map((c) => [c.id, c]));
  const chByOrder = new Map(detail.chapters.map((c) => [c.chapterOrder, c]));

  const resolveChapterRef = (obj: Record<string, unknown>) => {
    const rawId = pickString(obj, ["chapterId"], "");
    const rawNum = pickNumber(obj, ["chapterNumber", "chapterOrder"], 1, Math.max(1, detail.chapters.length), 1);
    const ch = chMap.get(rawId) ?? chByOrder.get(rawNum) ?? detail.chapters[0];
    return {
      chapterId: ch?.id ?? rawId,
      chapterNumber: ch?.chapterOrder ?? rawNum,
      title: pickString(obj, ["title"], ch?.title ?? ""),
    };
  };

  const emotionCurve: DeconstructBookMap["emotionCurve"] = Array.isArray(parsed.emotionCurve)
    ? parsed.emotionCurve
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((obj) => {
          const ref = resolveChapterRef(obj);
          return {
            chapterId: ref.chapterId,
            chapterNumber: ref.chapterNumber,
            title: ref.title,
            mood: pickString(obj, ["mood", "dominantMood"], "平稳"),
            intensity: pickNumber(obj, ["intensity", "moodIntensity"], 1, 10, 5),
            valence: pickNumber(obj, ["valence"], -5, 5, 0),
          };
        })
    : [];

  const payoffDensity: DeconstructBookMap["payoffDensity"] = Array.isArray(parsed.payoffDensity)
    ? parsed.payoffDensity
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((obj) => ({
          bucketLabel: pickString(obj, ["bucketLabel", "label"], "阶段"),
          startChapterNumber: pickNumber(obj, ["startChapterNumber", "start"], 1, 99999, 1),
          endChapterNumber: pickNumber(obj, ["endChapterNumber", "end"], 1, 99999, 1),
          count: pickNumber(obj, ["count"], 0, 9999, 0),
          avgScore: typeof obj.avgScore === "number" && Number.isFinite(obj.avgScore)
            ? Math.max(0, Math.min(10, Math.round(obj.avgScore * 10) / 10))
            : 0,
        }))
    : [];

  const twists: DeconstructBookMap["twists"] = Array.isArray(parsed.twists)
    ? parsed.twists
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((obj) => {
          const ref = resolveChapterRef(obj);
          return {
            chapterId: ref.chapterId,
            chapterNumber: ref.chapterNumber,
            title: pickString(obj, ["title"], "关键反转"),
            kind: pickString(obj, ["kind", "type"], "情节反转"),
            description: pickString(obj, ["description", "summary"], ""),
          };
        })
    : [];

  const volumes: DeconstructBookMap["volumes"] = Array.isArray(parsed.volumes)
    ? parsed.volumes
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((obj) => ({
          title: pickString(obj, ["title", "name"], "分卷"),
          startChapterNumber: pickNumber(obj, ["startChapterNumber", "start"], 1, 99999, 1),
          endChapterNumber: pickNumber(obj, ["endChapterNumber", "end"], 1, 99999, 1),
          summary: pickString(obj, ["summary"], ""),
          climax: pickString(obj, ["climax"], ""),
        }))
    : [];

  const rawChars = parsed.characters && typeof parsed.characters === "object" && !Array.isArray(parsed.characters)
    ? (parsed.characters as Record<string, unknown>)
    : {};
  const nodes: DeconstructBookMap["characters"]["nodes"] = Array.isArray(rawChars.nodes)
    ? rawChars.nodes
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((obj) => ({
          name: pickString(obj, ["name"], ""),
          role: pickString(obj, ["role"], "角色"),
          appearances: pickNumber(obj, ["appearances", "count"], 1, 9999, 1),
        }))
        .filter((n) => n.name.length > 0)
    : [];
  const edges: DeconstructBookMap["characters"]["edges"] = Array.isArray(rawChars.edges)
    ? rawChars.edges
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((obj) => ({
          from: pickString(obj, ["from", "source"], ""),
          to: pickString(obj, ["to", "target"], ""),
          relation: pickString(obj, ["relation", "label"], "关联"),
          evolution: pickString(obj, ["evolution", "note"], ""),
        }))
        .filter((e) => e.from.length > 0 && e.to.length > 0)
    : [];

  const worldbuildingPacing: DeconstructBookMap["worldbuildingPacing"] = Array.isArray(parsed.worldbuildingPacing)
    ? parsed.worldbuildingPacing
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
        .map((obj) => {
          const ref = resolveChapterRef(obj);
          return {
            chapterId: ref.chapterId,
            chapterNumber: ref.chapterNumber,
            category: pickString(obj, ["category", "kind"], "设定"),
            disclosure: pickString(obj, ["disclosure", "content"], ""),
            pacingNote: pickString(obj, ["pacingNote", "note"], ""),
          };
        })
    : [];

  const saved = saveDeconstructBookMap(id, {
    genreId: detail.work.genreId,
    analysisMode: mode,
    summary: pickString(parsed, ["summary", "overview"], "全书结构图谱已汇总生成。").slice(0, 2000),
    emotionCurve: emotionCurve.length > 0 ? emotionCurve : buildFallbackEmotionCurve(detail.chapters, cards),
    payoffDensity: payoffDensity.length > 0 ? payoffDensity : buildFallbackPayoffDensity(detail.chapters, cards),
    twists,
    volumes,
    characters: {
      nodes: nodes.length > 0 ? nodes : buildFallbackCharacterNodes(cards),
      edges,
    },
    worldbuildingPacing,
    status: "ready",
    rawOutputPreview: null,
  });

  return { map: saved, usage };
}

export interface ExtractTechniquesOptions {
  signal?: AbortSignal;
}

export async function extractDeconstructTechniques(
  workId: string,
  options: ExtractTechniquesOptions = {},
): Promise<{ techniques: DeconstructTechnique[]; usage: DeconstructTokenUsage }> {
  const id = assertDeconstructWorkId(workId);
  const detail = getDeconstructWorkDetail(id);
  const cards = getDeconstructChapterCards(id);
  const bookMap = getDeconstructBookMap(id);

  const sensitiveEntities = collectSensitiveEntities({
    title: detail.work.title,
    cast: cards.flatMap((c) => c.cast),
    characters: bookMap?.characters.nodes.map((n) => n.name) ?? [],
  });

  const messages = buildTechniquesMessages({
    workTitle: detail.work.title,
    genreId: detail.work.genreId,
    chapters: detail.chapters,
    cards,
    bookMap,
    sensitiveEntities,
  });

  const aiResult = await streamComplete({
    taskType: "book-analysis",
    messages,
    signal: options.signal,
    timeoutMs: AI_TIMEOUT_MS,
  });
  const usage = extractUsage(aiResult);
  const parsed = parseTolerantJson(aiResult.text, "techniques");
  const rawList = parsed && Array.isArray(parsed.techniques)
    ? parsed.techniques
    : [];

  const validChapterIds = new Set(detail.chapters.map((ch) => ch.id));
  const sanitizedItems: Array<Omit<DeconstructTechnique, "id" | "workId" | "createdAt" | "updatedAt">> = [];

  for (let i = 0; i < rawList.length && sanitizedItems.length < 15; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const title = pickString(obj, ["title", "name"], "");
    const abstractPrinciple = pickString(obj, ["abstractPrinciple", "principle", "summary"], "");
    if (!title || !abstractPrinciple) continue;

    const rawTechnique = {
      genreId: detail.work.genreId,
      category: pickString(obj, ["category", "type"], "叙事结构").slice(0, 40),
      title: title.slice(0, 100),
      abstractPrinciple: abstractPrinciple.slice(0, 1000),
      executionSteps: pickStringArray(obj, ["executionSteps", "steps"], 8).map((s) => s.slice(0, 300)),
      pitfalls: pickString(obj, ["pitfalls", "caution", "warnings"], "").slice(0, 500),
      applicableScenarios: pickString(obj, ["applicableScenarios", "scenarios"], "").slice(0, 300),
      sourceChapterIds: pickStringArray(obj, ["sourceChapterIds", "chapterIds"], 12).filter((cid) =>
        validChapterIds.has(cid),
      ),
      sortOrder: i,
    };

    const cleaned = sanitizeTechniqueEntities(rawTechnique, sensitiveEntities);
    sanitizedItems.push(cleaned);
  }

  if (!sanitizedItems.length) {
    throw new AppError("deconstruct_invalid_techniques", `没有读到带标题和原理的技法。模型回复：${rawPreviewOf(aiResult.text)}`, 422);
  }
  const saved = replaceDeconstructTechniques(id, sanitizedItems);
  return { techniques: saved, usage };
}

export interface AskDeconstructedBookOptions {
  forWritingChat?: boolean;
  signal?: AbortSignal;
}

function tokenizeQuery(question: string): string[] {
  const tokens = new Set<string>();
  const trimmed = question.trim();
  if (!trimmed) return [];
  for (const match of trimmed.matchAll(/[\u4e00-\u9fff]{2,}|[A-Za-z0-9]+/g)) {
    const seg = match[0];
    tokens.add(seg);
    if (/^[\u4e00-\u9fff]{3,}$/.test(seg)) {
      for (let i = 0; i <= seg.length - 2; i += 1) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }
  return [...tokens].slice(0, 40);
}

function rankCardsForQuestion(
  question: string,
  chapters: readonly DeconstructChapter[],
  cards: readonly DeconstructChapterCard[],
  limit = 5,
): Array<{ chapter: DeconstructChapter; card: DeconstructChapterCard }> {
  const chMap = new Map(chapters.map((c) => [c.id, c]));
  const tokens = tokenizeQuery(question);
  const explicitChapterNum = /第\s*(\d+)\s*章/.exec(question)?.[1];
  const targetNum = explicitChapterNum ? Number(explicitChapterNum) : null;

  const scored = cards
    .filter((card) => card.status === "ready" && chMap.has(card.chapterId))
    .map((card) => {
      const chapter = chMap.get(card.chapterId)!;
      const haystack = [
        chapter.title,
        card.summary,
        card.narrativeFunction,
        card.dominantMood,
        card.payoffType,
        card.cliffhangerHook,
        ...card.cast,
        ...card.foreshadowing.planted,
        ...card.foreshadowing.paidOff,
        ...Object.values(card.genreFields),
      ].join(" ");

      let score = 0;
      if (targetNum !== null && chapter.chapterOrder === targetNum) {
        score += 50;
      }
      for (const token of tokens) {
        if (haystack.includes(token)) {
          score += token.length >= 3 ? 4 : 2;
        }
      }

      score += card.payoffScore * 0.1;
      return { chapter, card, score };
    });

  scored.sort((a, b) => b.score - a.score || a.chapter.chapterOrder - b.chapter.chapterOrder);
  return scored.slice(0, limit).map(({ chapter, card }) => ({ chapter, card }));
}

export async function askDeconstructedBook(
  workId: string,
  question: string,
  options: AskDeconstructedBookOptions = {},
): Promise<DeconstructAskResult> {
  const id = assertDeconstructWorkId(workId);
  const trimmedQ = question.trim();
  if (!trimmedQ) {
    throw new AppError("invalid_question", "请先输入想问这本书的问题", 400);
  }

  const detail = getDeconstructWorkDetail(id);
  const cards = getDeconstructChapterCards(id);
  const bookMap = getDeconstructBookMap(id);
  const styleProfile = getDeconstructStyleProfile(id);
  const techniques = getDeconstructTechniques(id);
  const forWritingChat = Boolean(options.forWritingChat);

  const matched = rankCardsForQuestion(trimmedQ, detail.chapters, cards, 5);
  const messages = buildAskBookMessages({
    workTitle: detail.work.title,
    genreId: detail.work.genreId,
    question: trimmedQ,
    forWritingChat,
    matchedChapters: matched,
    bookMap,
    styleSummary: styleProfile?.aiSummary,
    techniques,
  });

  const aiResult = await streamComplete({
    taskType: "book-analysis",
    messages,
    signal: options.signal,
    timeoutMs: AI_TIMEOUT_MS,
  });

  const parsed = parseTolerantJson(aiResult.text);
  const chMap = new Map(detail.chapters.map((c) => [c.id, c]));
  const cardMap = new Map(cards.map((c) => [c.chapterId, c]));

  let answer = "";
  const citations: DeconstructAskCitation[] = [];
  const seenCitationIds = new Set<string>();

  if (parsed) {
    answer = pickString(parsed, ["answer", "reply", "content"], aiResult.text.trim());
    if (Array.isArray(parsed.citations)) {
      for (const item of parsed.citations) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const cid = pickString(obj, ["chapterId"], "");
        const ch = chMap.get(cid);
        if (!ch || seenCitationIds.has(ch.id)) continue;
        seenCitationIds.add(ch.id);
        const card = cardMap.get(ch.id);
        const shortQuote = !forWritingChat && card?.quotes[0]?.anchor.quote
          ? card.quotes[0].anchor.quote.slice(0, 60)
          : undefined;
        citations.push({
          chapterId: ch.id,
          chapterNumber: ch.chapterOrder,
          chapterTitle: ch.title,
          ...(shortQuote ? { quote: shortQuote } : {}),
        });
      }
    }
  } else {
    answer = aiResult.text.trim();
  }

  if (citations.length === 0 && matched.length > 0) {
    for (const { chapter, card } of matched.slice(0, 3)) {
      const shortQuote = !forWritingChat && card.quotes[0]?.anchor.quote
        ? card.quotes[0].anchor.quote.slice(0, 60)
        : undefined;
      citations.push({
        chapterId: chapter.id,
        chapterNumber: chapter.chapterOrder,
        chapterTitle: chapter.title,
        ...(shortQuote ? { quote: shortQuote } : {}),
      });
    }
  }

  return { answer, citations };
}
