import type { TextAnchor } from "./types.js";

export const AI_TRACE_LEXICON_VERSION = 1;

export const AI_TRACE_THRESHOLDS = {
  lowMax: 24,
  mediumMax: 59,
  highMin: 60,
} as const;

export const AI_TRACE_FAMILIES = [
  "cliche",
  "template",
  "uniformity",
  "tell_emotion",
  "edge_repeat",
  "ngram_repeat",
  "originality",
] as const;
export type AiTraceFamily = (typeof AI_TRACE_FAMILIES)[number];

export type AiTraceLevel = "low" | "medium" | "high";
export type AiTraceHintsStatus = "none" | "running" | "complete" | "failed";

export interface AiTraceSpan {
  id: string;
  ruleId: string;
  family: AiTraceFamily;
  anchor: TextAnchor;
  message: string;
  fingerprint: string;
  ignored: boolean;
  anchorMissing?: boolean;
}

export interface AiTraceHint {
  spanId: string;
  hint: string;
  rewriteSample: string | null;
}

export interface AiTraceFamilyBreakdown {
  family: AiTraceFamily;
  score: number;
  hitCount: number;
  activeHitCount: number;
}

export interface AiTraceReport {
  id: string;
  bookId: string;
  lineId: string;
  chapterId: string;
  sourceVersion: string;
  lexiconVersion: number;
  stale?: boolean;
  score: number;
  level: AiTraceLevel;
  breakdown: AiTraceFamilyBreakdown[];
  spans: AiTraceSpan[];
  hints: AiTraceHint[] | null;
  hintsStatus: AiTraceHintsStatus;
  hintsError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiTraceBatchItem {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  score: number;
  level: AiTraceLevel;
  activeSpanCount: number;
  reportId: string;
}
