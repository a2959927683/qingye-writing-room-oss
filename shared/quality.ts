import type { BetaScores } from "./beta-reader.js";

export type QualityDimensionKey =
  | "repetitionRatio"
  | "aiTraceScore"
  | "betaAvgScore"
  | "wordCount"
  | "shortParaRatio"
  | "dialogueRatio"
  | "avgSentenceLen"
  | "sentenceLenCv"
  | "bannedHits"
  | "reviewAnnotationCount";

export interface ChapterQualityMetrics {
  bookId: string;
  lineId: string;
  chapterId: string;
  sourceVersion: string;
  wordCount: number;
  repetitionRatio: number;
  repeatHits: number;
  similarOpen: number;
  similarEnd: number;
  shortParaRatio: number;
  bannedHits: number;
  avgSentenceLen: number;
  sentenceLenCv: number;
  dialogueRatio: number;
  computedAt: string;
}

export interface QualityPoint {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  partId: string;
  partTitle: string;
  status: "draft" | "done";
  wordCount: number;
  repetitionRatio: number;
  repeatHits: number;
  similarOpen: number;
  similarEnd: number;
  shortParaRatio: number;
  bannedHits: number;
  avgSentenceLen: number;
  sentenceLenCv: number;
  dialogueRatio: number;
  reviewAnnotationCount: number;
  aiTraceScore: number | null;
  aiTraceStale?: boolean;
  betaScores: BetaScores | null;
  betaAvgScore: number | null;
  betaStale: boolean;
}

export interface QualityRankingItem {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  value: number;
}

export interface QualityTrend {
  bookId: string;
  lineId: string;
  partId: string | null;
  points: QualityPoint[];
  summary: {
    totalChapters: number;
    avgWordCount: number;
    avgRepetitionRatio: number;
    avgAiTraceScore: number | null;
    avgBetaScore: number | null;
    highestRepetition: QualityRankingItem[];
    highestAiTrace: QualityRankingItem[];
    lowestBetaScore: QualityRankingItem[];
  };
  generatedAt: string;
}
