export const MERGE_MAX_ITEMS = 300;
export const LMOP_ID_RE = /^lmop_[a-z0-9]{8,32}$/;

export type MergeDiffStatus = "only_in_source" | "modified" | "identical";
export type MergeOpStatus = "proposed" | "accepted" | "discarded" | "failed";
export type MergeConsistencyStatus = "none" | "running" | "complete" | "partial" | "failed";

export interface MergePlanChapterRow {
  chapterId: string;
  diffStatus: MergeDiffStatus;
  sourcePartId: string;
  sourcePartTitle: string;
  sourceChapterNumber: number;
  sourceTitle: string;
  sourceStatus: "draft" | "done";
  sourceWordCount: number;
  sourceVersion: string;
  sourceOutline: string;
  targetPartId: string | null;
  targetPartTitle: string | null;
  targetChapterNumber: number | null;
  targetTitle: string | null;
  targetStatus: "draft" | "done" | null;
  targetWordCount: number | null;
  targetVersion: string | null;
  targetOutline: string | null;
  outlineChanged: boolean;
  bodyChanged: boolean;
  recommendedTargetPartId: string | null;
}

export interface MergePlanLoreRow {
  cardId: string;
  diffStatus: MergeDiffStatus;
  category: string;
  name: string;
  sourceSummary: string;
  sourceVersion: number;
  targetSummary: string | null;
  targetVersion: number | null;
  duplicateNameCardId?: string | null;
}

export interface MergePlan {
  bookId: string;
  sourceLineId: string;
  sourceLineName: string;
  targetLineId: string;
  targetLineName: string;
  targetParts: Array<{ id: string; title: string }>;
  chapters: MergePlanChapterRow[];
  loreCards: MergePlanLoreRow[];
  summary: {
    chaptersOnlyInSource: number;
    chaptersModified: number;
    chaptersIdentical: number;
    loreOnlyInSource: number;
    loreModified: number;
    loreIdentical: number;
  };
}

export interface MergeRequest {
  sourceLineId: string;
  targetLineId: string;
  chapterIds: string[];
  loreIds: string[];
  includeOutline?: boolean;
  targetPartIdForMissing?: string;
}

export interface LineMergeOpView {
  id: string;
  bookId: string;
  sourceLineId: string;
  targetLineId: string;
  proposalId: string;
  chapterIds: string[];
  loreIds: string[];
  status: MergeOpStatus;
  consistencyStatus: MergeConsistencyStatus;
  consistencyReportId: string | null;
  consistencyMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MergeProposalResult {
  opId: string;
  proposalId: string;
  itemCount: number;
  op?: LineMergeOpView;
  checklist?: unknown;
}
