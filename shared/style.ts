import type { TextAnchor } from "./types.js";

export type StyleCompareScope =
  | { kind: "chapters"; chapterIds: string[] }
  | { kind: "part"; partId: string }
  | { kind: "recent"; count: number };

export interface StyleGapRow {
  metric: string;
  label: string;
  unit?: string;
  userValue: number;
  referenceValues: Array<{ workId: string; workTitle: string; value: number }>;
  referenceAvg: number;
  delta: number;
  direction: "higher" | "lower" | "aligned";
}

export interface RhythmPoint {
  progressPct: number;
  label: string;
  value: number;
  chapterId?: string;
}

export interface RhythmSeries {
  id: string;
  label: string;
  source: "user" | "reference";
  workId?: string;
  points: RhythmPoint[];
}

export interface StyleCompareSuggestion {
  id: string;
  dimension: string;
  reason: string;
  action: string;
  anchor?: TextAnchor | null;
  anchorMissing?: boolean;
}

export interface StyleComparisonReport {
  id: string;
  bookId: string;
  lineId: string;
  workIds: string[];
  workTitles?: Record<string, string>;
  scope: StyleCompareScope;
  chapterIds: string[];
  fingerprint: string;
  status: "complete" | "failed";
  statsOnlyWorks?: string[];
  gaps: StyleGapRow[];
  rhythmSeries: RhythmSeries[];
  summary: string;
  suggestions: StyleCompareSuggestion[];
  rawOutputPreview?: string | null;
  errorMessage?: string | null;
  createdAt: string;
}

export interface BlendItem {
  workId: string;
  weight: number;
  normalizedWeight?: number;
  workTitle?: string;
}

export interface BlendedStyle {
  targetMetrics: {
    avgSentenceLength: number;
    shortSentenceRatio: number;
    longSentenceRatio: number;
    dialogueRatio: number;
    avgParagraphLength: number;
    shortParagraphRatio: number;
    vocabRichness: number;
  };
  styleNotes: string;
  styleSample: string;
  guardWarnings: string[];
  generatedAt: string;
}

export interface StyleBlendView {
  id: string;
  name: string;
  items: BlendItem[];
  result: BlendedStyle | null;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}
