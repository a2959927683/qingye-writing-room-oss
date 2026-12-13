import type { TextAnchor } from "./types.js";

export const DECONSTRUCT_WORK_ID_RE = /^dec_[a-z0-9]{8,32}$/;
export const DECONSTRUCT_CHAPTER_ID_RE = /^dch_[a-z0-9]{8,32}$/;
export const DECONSTRUCT_CARD_ID_RE = /^dcc_[a-z0-9]{8,32}$/;
export const DECONSTRUCT_TECH_ID_RE = /^dtech_[a-z0-9]{8,32}$/;
export const DECONSTRUCT_JOB_ID_RE = /^djob_[a-z0-9]{8,32}$/;

export const DECONSTRUCT_LIMITS = {
  maxUploadBytes: 50 * 1024 * 1024,
  maxTotalChars: 10_000_000,
  fastSampleTargetChars: 40_000,
  fastSampleMaxChars: 45_000,
  minPlagiarismOverlapChars: 13,
  maxStyleNotesChars: 4000,
  maxStyleSampleChars: 12_000,
} as const;

export type DeconstructSourceFormat = "txt" | "epub";
export type DeconstructBoundarySource = "auto" | "epub_spine" | "manual";
export type DeconstructAnalysisMode = "none" | "fast" | "full";
export type DeconstructWorkStatus =
  | "imported"
  | "analyzing"
  | "paused"
  | "partial"
  | "complete"
  | "failed"
  | "corrupt";
export type DeconstructJobStatus =
  | "queued"
  | "running"
  | "paused"
  | "complete"
  | "failed"
  | "interrupted"
  | "stopped";
export type DeconstructJobPhase = "chapters" | "style" | "map" | "techniques" | "done";
export type DeconstructApplyStyleMode = "replace" | "merge_notes";

export interface DeconstructWorkSummary {
  id: string;
  title: string;
  author: string;
  genreId: string;
  genreName: string;
  sourceFormat: DeconstructSourceFormat;
  totalChars: number;
  chapterCount: number;
  analysisMode: DeconstructAnalysisMode;
  status: DeconstructWorkStatus;
  analyzedChapters: number;
  errorMessage: string | null;
  corrupt?: true;
  createdAt: string;
  updatedAt: string;
}

export interface DeconstructChapter {
  id: string;
  workId: string;
  chapterOrder: number;
  volumeTitle: string;
  title: string;
  charCount: number;
  startOffset: number;
  endOffset: number;
  boundarySource: DeconstructBoundarySource;
  contentHash: string;
  sampledForFast: boolean;
  cardStatus: "none" | "ready" | "failed" | "corrupt" | "stale";
}

export interface DeconstructQuoteRef {
  claim: string;
  anchor: {
    chapterId: string;
    quote: string;
    before: string;
    after: string;
  };
  anchorMissing?: boolean;
}

export interface DeconstructChapterCard {
  id: string;
  workId: string;
  chapterId: string;
  genreId: string;
  sourceContentHash: string;
  stale: boolean;
  summary: string;
  narrativeFunction: string;
  dominantMood: string;
  moodIntensity: number;
  payoffType: string;
  payoffScore: number;
  cliffhangerHook: string;
  foreshadowing: { planted: string[]; paidOff: string[] };
  cast: string[];
  genreFields: Record<string, string>;
  quotes: DeconstructQuoteRef[];
  userEdited: boolean;
  status: "ready" | "failed" | "corrupt";
  rawOutputPreview?: string | null;
  errorMessage?: string | null;
  createdAt?: string;
  updatedAt: string;
}

export interface DeconstructStyleStats {
  totalChars: number;
  chapterCount: number;
  avgChapterChars: number;
  sentenceCount: number;
  avgSentenceLength: number;
  medianSentenceLength: number;
  shortSentenceRatio: number;
  longSentenceRatio: number;
  dialogueRatio: number;
  paragraphCount: number;
  avgParagraphLength: number;
  shortParagraphRatio: number;
  vocabRichness: number;
  topWords: Array<{ word: string; count: number }>;
  topConnectors: Array<{ word: string; per1k: number }>;
  punctuationPer1k: {
    comma: number;
    period: number;
    exclamation: number;
    question: number;
    ellipsis: number;
    dash: number;
  };
}

export interface DeconstructAnonymizedExcerpt {
  id: string;
  chapterId: string;
  label: string;
  text: string;
  maskedEntities: string[];
  verifiedClean: boolean;
}

export interface DeconstructStyleProfile {
  workId: string;
  stats: DeconstructStyleStats;
  aiSummary: string;
  styleNotesDraft: string;
  anonymizedExcerpts: DeconstructAnonymizedExcerpt[];
  status: "ready" | "stats_only" | "failed" | "corrupt";
  rawOutputPreview?: string | null;
  updatedAt: string;
}

export interface DeconstructBookMap {
  workId: string;
  genreId: string;
  analysisMode: "fast" | "full";
  summary: string;
  emotionCurve: Array<{
    chapterId: string;
    chapterNumber: number;
    title: string;
    mood: string;
    intensity: number;
    valence: number;
  }>;
  payoffDensity: Array<{
    bucketLabel: string;
    startChapterNumber: number;
    endChapterNumber: number;
    count: number;
    avgScore: number;
  }>;
  twists: Array<{
    chapterId: string;
    chapterNumber: number;
    title: string;
    kind: string;
    description: string;
  }>;
  volumes: Array<{
    title: string;
    startChapterNumber: number;
    endChapterNumber: number;
    summary: string;
    climax: string;
  }>;
  characters: {
    nodes: Array<{ name: string; role: string; appearances: number }>;
    edges: Array<{ from: string; to: string; relation: string; evolution: string }>;
  };
  worldbuildingPacing: Array<{
    chapterId: string;
    chapterNumber: number;
    category: string;
    disclosure: string;
    pacingNote: string;
  }>;
  status: "ready" | "failed" | "corrupt";
  rawOutputPreview?: string | null;
  updatedAt: string;
}

export interface DeconstructTechnique {
  id: string;
  workId: string;
  genreId: string;
  category: string;
  title: string;
  abstractPrinciple: string;
  executionSteps: string[];
  pitfalls: string;
  applicableScenarios: string;
  sourceChapterIds: string[];
  sortOrder: number;
  createdAt?: string;
  updatedAt: string;
}

export interface AbstractTechniqueForPrompt {
  title: string;
  category: string;
  abstractPrinciple: string;
  executionSteps: string[];
  pitfalls: string;
  applicableScenarios?: string;
}

export interface DeconstructTechniqueGroup {
  workId: string;
  workTitle: string;
  genreId: string;
  techniques: DeconstructTechnique[];
}

export interface DeconstructCostEstimate {
  workId: string;
  mode: "fast" | "full";
  totalChapters: number;
  selectedChapters: number;
  totalChars: number;
  selectedChars: number;
  estimatedCalls: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedSecondsMin: number;
  estimatedSecondsMax: number;
  costNote: string;
}

export interface DeconstructJob {
  id: string;
  workId: string;
  mode: "fast" | "full";
  status: DeconstructJobStatus;
  currentPhase: DeconstructJobPhase;
  totalSteps: number;
  completedSteps: number;
  failedChapterIds: string[];
  targetChapterIds?: string[];
  completedChapterIds?: string[];
  estimatedTotalTokens: number;
  estimatedCostLabel: string;
  actualInputTokens: number;
  actualOutputTokens: number;
  elapsedMs: number;
  etaSeconds: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  pausedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

export interface DeconstructWorkDetail {
  work: DeconstructWorkSummary;
  chapters: DeconstructChapter[];
  latestJob: DeconstructJob | null;
  hasStyle: boolean;
  hasMap: boolean;
  techniqueCount: number;
}

export interface DeconstructAskCitation {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  quote?: string;
}

export interface DeconstructAskResult {
  answer: string;
  citations: DeconstructAskCitation[];
}

export interface OriginalityOverlapHit {
  id: string;
  anchor: TextAnchor;
  overlapLength: number;
  matchedWorkId: string;
  matchedWorkTitle: string;
  matchedChapterId: string;
  matchedChapterNumber: number;
  matchedChapterTitle: string;
  matchedSnippet: string;
}

export interface OriginalityCheckResult {
  hits: OriginalityOverlapHit[];
  checkedWorks: number;
  durationMs: number;
}

export interface BookOriginalityCheckChapterResult {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  hits: OriginalityOverlapHit[];
}

export interface BookOriginalityCheckResult {
  chaptersWithHits: BookOriginalityCheckChapterResult[];
  totalHits: number;
  checkedWorks: number;
  durationMs: number;
}
