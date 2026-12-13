import type { TaskStatus, TextAnchor } from "./types.js";

export type BookConfirmMode = "checklist" | "auto_with_checkpoint";

export interface BookSettings {
  styleSample: string;
  styleNotes: string;
  bannedWords: string[];
  preferences: string;
  targetWords: number;
  lookahead: number;
  reviewStrictness: "low" | "medium" | "high";
  repeatWindow: number;
  contextLimit: number;
  largeEditThreshold: number;

  confirmMode?: BookConfirmMode;

  prewriteEnabled?: boolean;
}

export const EDITOR_ANNOTATION_KINDS = [
  "missing_event", "continuity", "repetition", "ai_tone",
] as const;

export const CHAPTER_SCAN_KINDS = [
  "repetition", "similar_opening", "similar_ending", "short_paragraphs", "banned_word", "deconstruct_overlap",
] as const;

export type EditorAnnotationKind = (typeof EDITOR_ANNOTATION_KINDS)[number];
export type ChapterScanKind = (typeof CHAPTER_SCAN_KINDS)[number];

interface AnchoredIssue {
  anchor: TextAnchor;
  message: string;
  suggestion: string | null;

  matchedChapterId: string | null;
}

export interface ChapterScanIssue extends AnchoredIssue {
  kind: ChapterScanKind;
}

export const READER_ANNOTATION_KINDS = ["reader_note"] as const;
export type ReaderAnnotationKind = (typeof READER_ANNOTATION_KINDS)[number] | string;

export type ReviewAnnotation = AnchoredIssue & {
  id: string;
  ignored: boolean;

  anchorMissing: boolean;
} & (
  | { source: "editor"; kind: EditorAnnotationKind }
  | { source: "scan"; kind: ChapterScanKind }
  | { source: "reader"; kind: ReaderAnnotationKind }
);

export type ReviewStatus = TaskStatus | "expired";

export interface ChapterReview {
  id: string;
  bookId: string;
  lineId: string;
  chapterId: string;

  proposalId: string | null;
  sourceVersion: string;
  taskId: string | null;
  status: ReviewStatus;
  error: { code: string; message: string } | null;
  annotations: ReviewAnnotation[];
  createdAt: string;
  updatedAt: string;
}
