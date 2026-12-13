export const SCALE_BUDGETS = {
  maxChaptersPerPart: 150,
  blockSummarySize: 20,
  hierarchicalThresholdChapters: 30,
  maxCandidateBlocks: 6,
  recentChaptersAlwaysIncluded: 10,
  maxStage2Summaries: 60,
  consistencyShardThresholdChars: 36_000,
  consistencyBaselineMaxChars: 14_000,
  consistencyShardTargetChars: 24_000,
  consistencyShardConcurrency: 2,
  regexSearchBatchChapters: 40,
  memoryCacheMaxEntries: 8,
  virtualListThresholdChapters: 40,
  virtualListOverscan: 8,
} as const;

export interface ChapterIndexRow {
  bookId: string;
  lineId: string;
  chapterId: string;
  sig: string;
  charCount: number;
  text: string;
  updatedAt: string;
}

export interface CoverageInfo {
  totalChapters: number;
  consideredChapters: number;
  shards?: number;
  failedShards?: number;
  failedChapterIds?: string[];
  omitted?: number;
  truncated?: boolean;
  stage?: "parts" | "chapters";
}

export interface ScaleStats {
  bookId: string;
  lineId: string;
  partCount: number;
  chapterCount: number;
  doneChapterCount: number;
  totalChars: number;
  indexedChapters: number;
  staleIndexedChapters: number;
  memoryRecordCount: number;
  memoryCacheHit: boolean;
  rssBytes?: number;
  updatedAt: string;
}
