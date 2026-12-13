export * from "./book-events.js";
export * from "./deconstruct.js";
export * from "./device-presence.js";
export type { ApiErrorBody, ApiErrorDetail } from "./errors.js";
export * from "./story-lines.js";
export * from "./writing-review.js";
export * from "./ai-trace.js";
export * from "./beta-reader.js";
export * from "./graph.js";
export * from "./line-merge.js";
export * from "./quality.js";
export * from "./scale.js";
export * from "./series.js";
export * from "./style.js";

import type { ApiErrorDetail } from "./errors.js";
import type { EditorAnnotationKind, ReviewAnnotation } from "./writing-review.js";

export const LORE_CATEGORIES = ["世界观与规则", "人物", "势力与地点", "核心冲突"] as const;

export const LORE_LIMITS = {
  name: 60,
  summary: 240,
  detail: 6000,
  alias: 40,
  maxAliases: 20,
  fieldLabel: 30,
  fieldValue: 800,
  maxFields: 20,
} as const;

export const BOOK_LIMITS = {
  title: 60,
  synopsis: 500,
} as const;

export type LoreCategory = string;

export type BringMode = "always" | "mentioned" | "never";

export interface LoreField {
  label: string;
  value: string;
}

export interface LoreCard {
  id: string;
  category: LoreCategory;
  name: string;
  summary: string;
  detail: string;
  aliases: string[];
  fields: LoreField[];
  bring: BringMode;

  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CorruptLoreCard {
  id: string;
  corrupt: true;
  reason: string;
  raw: string;
}

export interface DraftPart {
  title: string;
  summary: string;
  climax: string;
  chapters: Array<{
    title: string;
    outline: string;
    emotion: string;
    characters: string[];
  }>;
}

export interface ChapterDraft {
  chapterId: string;
  title: string;
  text: string;
  status: "writing" | "complete" | "incomplete" | "failed";
  targetWords: number;
  error: { code: string; message: string } | null;

  taskId: string | null;

  baseVersion: string;

  speculations?: DraftSpeculationItem[];

  source?: "manual" | "prewrite" | "batch_write";

  batchJobId?: string | null;

  staleReason?: string | null;

  improvNotes?: ImprovNote[];
  createdAt: string;
  updatedAt: string;
}

export type ProposalKind = "lore" | "framework_part" | "chapter_draft";
export type ProposalStatus = "pending" | "approved" | "rejected" | "superseded" | "rolled_back";

export interface Proposal {
  id: string;
  bookId: string;
  kind: ProposalKind;
  status: ProposalStatus;

  card: LoreCard | null;

  part: DraftPart | null;

  draft: ChapterDraft | null;
  revision: number;
  source?: "manual" | "prewrite" | "batch_write";
  staleReason?: string | null;
  autoAccepted?: boolean;
  rollbackCommitHash?: string | null;
  acceptCommitHash?: string | null;
  affectedPaths?: string[];
  createdAt: string;
  updatedAt: string;
}

export type ProposalItemDecision = "apply" | "keep_mine" | "skip";
export type ProposalItemDecisions = Record<string, ProposalItemDecision>;
export type ProposalAcceptStatus = "applying" | "committed" | "rolled_back";
export type ProposalItemStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "conflict"
  | "expired"
  | "superseded"
  | "skipped";

export interface ProposalAcceptOperation {
  operationId: string;
  proposalId: string;
  bookId: string;
  lineId: string;

  deviceId: string | null;
  itemIds: string[];

  itemDecisionsJson: string | null;
  targetLineId: string;

  forkedObjectsJson?: string | null;
  status: ProposalAcceptStatus;
  commitHash: string | null;
}

export type TaskStatus =
  | "queued"
  | "running"
  | "complete"
  | "stopped"
  | "failed"
  | "interrupted"
  | "truncated";

export interface WriteTask {
  id: string;
  bookId: string;
  chapterId: string;
  proposalId: string;
  status: TaskStatus;
  text: string;
  error: { code: string; message: string } | null;
  firstTokenMs: number | null;

  stopReason?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ArchiveEntry {
  hash: string;
  message: string;
  at: string;
  isManual?: boolean;
}

export interface ChapterDraftView {
  proposal: Proposal | null;
  task: WriteTask | null;
}

export interface FrameworkDraftRequest {
  techniqueIds?: string[];
}

export interface FrameworkAuditRequest {
  techniqueIds?: string[];
}

export interface FrameworkDraftResponse {
  ok: boolean;
  parts?: Proposal[];
  summary?: ProposalsResponse;
  diagnostics?: string[];
  rawOutputPreview?: string;
  error?: ApiErrorDetail;
}

export interface StartWritingResponse {
  ok: boolean;
  task?: WriteTask;
  proposal?: Proposal;

  needsConfirm?: boolean;
  finishPrevious?: string;
  message?: string;
  error?: { code: string; message: string };
}

export interface BookSummary {
  id: string;
  title: string;
  genre: string;
  synopsis: string;
  createdAt: string;
  lastOpenedAt: string;

  activeLineId?: string;

  officialLineId?: string | null;
  approvedLoreCount: number;
  pendingDraftCount: number;
  pendingFrameworkCount: number;
  chapterCount: number;
  doneChapterCount: number;
}

export type ChapterFreedom = "tight" | "medium" | "loose";

export interface Chapter {
  id: string;
  title: string;
  status: "draft" | "done";

  outline: string;

  emotion: string;

  characters: string[];

  freedom?: ChapterFreedom;
  updatedAt: string;
}

export interface FrameworkPart {
  id: string;
  title: string;

  summary: string;

  climax: string;
  chapters: Chapter[];

  sourceBatchId?: string;
  sourceOrder?: number;
}

export interface ChapterOutlineInput {
  title: string;
  outline: string;
  emotion: string;
  characters: string[];
  freedom?: ChapterFreedom;
}

export const FRAMEWORK_LIMITS = {
  partTitle: 40,
  partSummary: 600,
  partClimax: 300,
  chapterTitle: 60,
  outline: 1200,
  emotion: 200,
  characters: 30,
  maxChaptersPerPart: 150,
} as const;

export const WRITING_DEFAULTS = {
  targetWords: 3000,
  maxWords: 20000,
} as const;

export interface Framework {
  parts: FrameworkPart[];
}

export interface ChapterContent {
  chapterId: string;
  title: string;
  status: "draft" | "done";
  text: string;
  version: string;
  wordCount: number;

  outline: string;
  emotion: string;
  characters: string[];

  freedom?: ChapterFreedom;

  outlineAvailable: boolean;
}

export interface WritingRoomData {
  book: BookSummary;
  framework: Framework;
  chapter: ChapterContent;

  draft: ChapterDraftView;

  archives: ArchiveEntry[];
}

export const AI_PROTOCOLS = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
export type AiProtocol = (typeof AI_PROTOCOLS)[number];

export const AI_TASK_TYPES = ["write", "review", "chat", "memory", "book-analysis"] as const;
export type AiTaskType = (typeof AI_TASK_TYPES)[number];
export type TaskKind = AiTaskType | "prewrite" | "batch_write";
export type AiThinking = "low" | "medium" | "high";

export interface GenreField {
  id: string;
  label: string;
  type: "text" | "long-text" | "names" | "number";
}

export interface GenreTemplate {
  id: string;
  version: number;
  name: string;
  description?: string;
  isBuiltin?: boolean;
  partLabel?: string;
  chapterLabel?: string;
  loreCategories: readonly string[];
  loreFields: Readonly<Record<string, readonly string[]>>;
  characterCategory: string | null;
  framework: {
    partFields: readonly GenreField[] | null;
    chapterFields: readonly GenreField[];
  };
  memoryRecords: readonly { category: string; tracksState: boolean }[];
  setupFields: readonly GenreField[];
  reviewChecks?: Readonly<Partial<Record<EditorAnnotationKind, string>>>;
  foreshadowingEnabled: boolean;
  foreshadowingLabel: string;
  sourceTrackingEnabled: boolean;

  knowledgeTrackingEnabled?: boolean;
  consistencyChecks: readonly string[];
  auditDimensions: readonly string[];
  defaultBannedWords: readonly string[];
  defaultChapterWords: number;
}

export interface AiTaskModel {
  model: string;
  thinking: AiThinking;
}

export interface AiSettingsPublic {
  configured: boolean;
  baseUrl: string;
  model: string;
  protocol: AiProtocol;
  keyMasked: string;
  taskModels?: Partial<Record<AiTaskType, AiTaskModel>>;
}

export interface AiTestResult {
  ok: boolean;
  firstTokenMs?: number;
  message: string;
  code?: string;
}

export interface ProposalsResponse {
  proposals: Proposal[];
  total: number;
  pendingCount: number;
  allHandled: boolean;

  pendingFrameworkCount: number;
  categories?: readonly string[];
  diagnostics?: string[];
}

export interface RewriteProposalResponse {
  ok: boolean;
  proposal?: Proposal;
  summary?: ProposalsResponse;
  diagnostics?: string[];
  rawOutputPreview?: string;
  error?: ApiErrorDetail;
}

export interface LoreListResponse {
  categories: readonly LoreCategory[];
  cards: LoreCard[];
  corruptCards?: CorruptLoreCard[];
}

export interface CreateBookResponse {

  ok: boolean;
  book?: BookSummary;
  proposals?: Proposal[];
  diagnostics?: string[];
  rawOutputPreview?: string;
  error?: ApiErrorDetail;
}

export const MEMORY_CATEGORIES = [
  "人物状态",
  "人物关系",
  "物品归属",
  "新人物与设定",
  "重要事件",
] as const;

export type MemoryCategory = string;

export type MemoryRecordStatus = "active" | "revoked" | "pending_review" | "superseded";

export interface MemoryRecord {
  id: string;
  category: MemoryCategory;

  subject: string;

  aspect: string;
  content: string;

  fromChapterId: string;

  quote: string;

  anchorBefore: string;
  anchorAfter: string;
  status: MemoryRecordStatus;
  source: "auto" | "user";

  verified: boolean;
  checkNote: string;

  knowledgeTopic?: string;
  createdAt: string;
}

export interface MemoryChapterStatus {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;

  activeCount: number;

  pendingCount: number;

  status: "none" | "queued" | "running" | "complete" | "failed" | "interrupted" | "stopped" | "expired";
  error: { code: string; message: string } | null;
  updatedAt: string | null;
}

export interface MemoryRecordView extends MemoryRecord {
  fromChapterNumber: number;
  fromChapterTitle: string;

  chapterNumber: number;
}

export interface MemoryListResponse {
  categories: readonly MemoryCategory[];
  records: MemoryRecordView[];

  subjects: Array<{ name: string; count: number }>;

  chapters: MemoryChapterStatus[];
}

export interface MemoryChapterView {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  status: MemoryChapterStatus;
  records: MemoryRecordView[];
}

export interface AsOfEntry {
  subject: string;
  aspect: string;
  category: MemoryCategory;
  content: string;
  chapterNumber: number;
  chapterTitle: string;
  quote: string;
  recordId: string;
}

export interface AsOfResponse {
  chapterNumber: number;
  entries: AsOfEntry[];
}

export type ContextGroup = "书" | "记忆本" | "资料卡" | "章纲" | "上一章";
export type ContextCardOverride = "include" | "exclude";

export interface ContextItemView {
  id: string;
  group: ContextGroup;
  title: string;

  summary: string;
  text: string;

  source: string;

  reason: string;
}

export interface ContextPackageView {
  chapterId: string;
  chapterTitle: string;
  chapterNumber: number;
  targetWords: number;
  items: ContextItemView[];

  snapshotOf: string | null;
  createdAt: string | null;

  note: string;
}

export type ReadingBackground = "white" | "yellow" | "dark";

export interface TextAnchor {
  chapterId: string;
  quote: string;
  before: string;
  after: string;
  paragraphIndex?: number;
}

export interface ReadingProgress {
  bookId: string;
  lineId: string;
  anchor: TextAnchor;
  updatedAt: string;
}

export interface ReadingSettings {
  background: ReadingBackground;
  fontSize: number;
  lineHeight: number;
}

export interface ReadingChapter {
  id: string;
  number: number;
  title: string;
  partTitle: string;
  wordCount: number;
  text: string;
}

export interface ReadingLineOption {
  id: string;
  name: string;
  isOfficial: boolean;
  doneChapterCount: number;
}

export interface ReadingCommitOption {
  hash: string;
  shortHash: string;
  message: string;
  at: string;
}

export interface ReadingView {
  book: BookSummary;
  lineId?: string;
  deviceLineId?: string;
  officialLineId?: string | null;
  readOnly?: boolean;
  viewSource?: "official" | "active" | "line" | "commit";
  commitHash?: string | null;
  lines?: ReadingLineOption[];
  commits?: ReadingCommitOption[];
  reviewId?: string | null;
  annotations?: ReviewAnnotation[];
  sourceAnnotations?: SourceAnnotationItem[];
  sourceTrackingEnabled?: boolean;

  toc: Array<{ id: string; number: number; title: string; partTitle: string; wordCount: number }>;
  chapter: ReadingChapter | null;
  previousId: string | null;
  nextId: string | null;
}


export type ForeshadowingStatus = "open" | "resolved" | "abandoned";

export interface ForeshadowingItem {
  id: string;
  title: string;
  content: string;
  plantedChapterId: string;
  plantedChapterNumber: number | null;
  plantedChapterTitle: string | null;
  plantedChapterDeleted: boolean;
  plannedPayoffChapterId: string | null;
  plannedPayoffChapterNumber: number | null;
  plannedPayoffChapterTitle: string | null;
  plannedPayoffChapterDeleted: boolean;
  remindAfterChapters: number;
  resolvedChapterId: string | null;
  resolvedChapterNumber: number | null;
  resolvedChapterTitle: string | null;
  resolvedChapterDeleted: boolean;
  status: ForeshadowingStatus;
  note: string;
  overdue: boolean;
  overdueChapters: number;
  createdAt: string;
  updatedAt: string;
}

export interface CorruptForeshadowingRecord {
  corrupt: true;
  index: number;
  id?: string;
  raw: string;
  reason: string;
}

export interface ForeshadowingListResponse {
  enabled: boolean;
  label: string;
  chapterLabel?: string;
  currentProgressOrder: number;
  items: ForeshadowingItem[];
  corrupt: CorruptForeshadowingRecord[];
  corruptFileError?: string;
}

export type ChapterDriftKind = "outline_changed" | "body_changed" | "both";

export interface ChapterSyncStateView {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  outlineHash: string;
  bodyHash: string;
  drifted: boolean;
  driftKind: ChapterDriftKind | null;
  dismissedPairHash: string | null;
  updatedAt: string;
}

export type DiagnosticReportKind = "consistency" | "framework_audit" | "part_audit" | "book_audit";
export type DiagnosticSeverity = "high" | "medium" | "low";

export interface DiagnosticIssue {
  id: string;
  title: string;
  severity: DiagnosticSeverity;
  detail: string;
  dimension?: string;
  partId?: string | null;
  chapterId?: string | null;
  quote?: string | null;
  suggestion?: string | null;
  fixAfter?: string | null;
  ignored?: boolean;
  fixProposalId?: string | null;
}

export interface DiagnosticSection {
  title: string;
  summary: string;
}

export interface DiagnosticReportView {
  id: string;
  kind: DiagnosticReportKind;
  targetId: string;
  status: "ready" | "empty" | "failed" | "corrupt";
  summary: string;
  sections: DiagnosticSection[];
  issues: DiagnosticIssue[];
  rawOutputPreview?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type BranchWriteStatus =
  | "writing_stage1"
  | "choosing"
  | "writing_stage2"
  | "stopped"
  | "completed"
  | "failed";

export interface BranchChoice {
  id: string;
  title: string;
  summary: string;
}

export interface BranchWriteSessionView {
  id: string;
  bookId: string;
  lineId: string;
  chapterId: string;
  status: BranchWriteStatus;
  partialText: string;
  choices: BranchChoice[];
  selectedChoice: string | null;
  customDirection: string | null;
  taskId: string | null;
  proposalId: string | null;
  baseVersion: string;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SearchMatchItem {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  partId: string;
  partTitle: string;
  paragraphIndex: number;
  offset: number;
  matchText: string;
  snippet: string;
  anchor: TextAnchor;
}

export interface SearchManuscriptResult {
  query: string;
  totalMatches: number;
  matchedChapters: number;
  matches: SearchMatchItem[];
  truncated: boolean;
}

export interface BatchReplacePreviewItem {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  matchCount: number;
  baseVersion: string;
  samples: Array<{
    paragraphIndex: number;
    before: string;
    after: string;
    anchor: TextAnchor;
  }>;
}

export interface BatchReplacePreviewResult {
  query: string;
  replacement: string;
  totalMatches: number;
  matchedChapters: number;
  items: BatchReplacePreviewItem[];
  exceedsLimit: boolean;
}

export type VersionDiffStatus = "added" | "deleted" | "modified" | "unchanged";

export interface CompareChapterDiff {
  chapterId: string;
  chapterNumber: number;
  title: string;
  status: VersionDiffStatus;
  leftWordCount: number;
  rightWordCount: number;
  leftText: string;
  rightText: string;
  summary: string;
}

export interface CompareFrameworkDiff {
  addedChapters: string[];
  deletedChapters: string[];
  changedOutlines: string[];
}

export interface CompareLoreDiff {
  added: string[];
  deleted: string[];
  modified: string[];
}

export interface VersionCompareResult {
  leftLabel: string;
  rightLabel: string;
  leftRef: string;
  rightRef: string;
  chapters: CompareChapterDiff[];
  frameworkDiff: CompareFrameworkDiff;
  loreDiff: CompareLoreDiff;
}

export type TrashItemKind = "book" | "chapter" | "line" | "deconstruct";

export interface TrashItemView {
  id: string;
  kind: TrashItemKind;
  bookId: string;
  lineId: string | null;
  targetId: string;
  title: string;
  summary: string;
  deletedAt: string;
  expiresAt: string;
  remainingDays: number;
}

export interface CorruptTrashRecord {
  corrupt: true;
  id: string;
  title: string;
  reason: string;
}

export interface TrashListResponse {
  retentionDays: number;
  items: TrashItemView[];
  corrupt: CorruptTrashRecord[];
}

export type SourceKind = "interview" | "doc" | "note" | "archive";

export interface SourceRecord {
  id: string;
  title: string;
  kind: SourceKind;
  origin: string;
  occurredAt: string;
  summary: string;
  content: string;
  reliability: "verified" | "secondary" | "unverified";
  tags: string[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface CorruptSourceRecord {
  corrupt: true;
  id: string;
  raw: string;
  reason: string;
}

export type SourceAnnotationKind = "citation" | "speculation";

export interface SourceAnnotationItem {
  id: string;
  chapterId: string;
  kind: SourceAnnotationKind;
  sourceId: string | null;
  sourceTitle: string | null;
  quote: string;
  before: string;
  after: string;
  anchorMissing?: boolean;
  note: string;
  confirmed: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CorruptSourceAnnotationRecord {
  corrupt: true;
  index: number;
  id?: string;
  raw: string;
  reason: string;
}

export interface SourcesListResponse {
  enabled: boolean;
  sources: SourceRecord[];
  corruptSources: CorruptSourceRecord[];
  annotations: SourceAnnotationItem[];
  corruptAnnotations: CorruptSourceAnnotationRecord[];
  annotationsCorruptError?: string;
}

export interface DraftSpeculationItem {
  quote: string;
  note: string;
  sourceId?: string | null;
}

export interface BuildContextOptions {
  pendingPreviousChapterDraft?: {
    chapterId: string;
    chapterNumber: number;
    text: string;
  };
}

export type ImprovKind = "character" | "event" | "subplot" | "setting";
export type ImprovNoteStatus = "pending" | "promoted_lore" | "promoted_outline" | "dismissed";

export interface ImprovNote {
  id: string;
  bookId: string;
  lineId: string;
  chapterId: string;
  draftId: string | null;
  proposalId: string | null;
  kind: ImprovKind;
  label: string;
  description: string;
  anchor: TextAnchor;
  status: ImprovNoteStatus;
  createdAt: string;
  updatedAt: string;
}

export type PrewriteState =
  | "idle"
  | "queued"
  | "writing"
  | "ready"
  | "stale"
  | "skipped_no_outline"
  | "skipped_has_body"
  | "failed"
  | "canceled";

export interface PrewriteStatusView {
  bookId: string;
  lineId: string;
  anchorChapterId: string | null;
  targetChapterId: string | null;
  targetChapterNumber: number | null;
  targetChapterTitle: string | null;
  state: PrewriteState;
  proposalId: string | null;
  draftId: string | null;
  taskId: string | null;
  message: string | null;
  updatedAt: string | null;
}

export type BatchWriteJobStatus = "queued" | "running" | "paused" | "completed" | "canceled" | "failed";
export type BatchWriteItemStatus =
  | "pending"
  | "writing"
  | "draft_ready"
  | "auto_adopted"
  | "skipped"
  | "interrupted"
  | "failed"
  | "canceled";

export interface BatchWriteItemView {
  id: string;
  jobId: string;
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  orderIndex: number;
  status: BatchWriteItemStatus;
  proposalId: string | null;
  draftId: string | null;
  taskId: string | null;
  rollbackCommitHash: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface BatchWriteJobView {
  id: string;
  bookId: string;
  lineId: string;
  startChapterId: string;
  endChapterId: string;
  status: BatchWriteJobStatus;
  totalCount: number;
  completedCount: number;
  failedCount: number;
  currentChapterId: string | null;
  currentChapterNumber: number | null;
  createdAt: string;
  updatedAt: string;
  items: BatchWriteItemView[];
}

export interface ChatPendingPlanView {
  id: string;
  bookId: string;
  lineId: string;
  conversationId: string;
  messageId: string;
  planSummary: string;
  scopeSummary: string;
  affectedChapters: string[];
  status: "pending" | "approved" | "rejected" | "superseded";
  rejectionReason: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface AutoAcceptReceipt {
  autoAccepted: true;
  proposalId: string;

  rollbackCommitHash: string;
  acceptCommitHash: string;
  affectedPaths: string[];
  summary: string;
  acceptedAt: string;
}

export type WorkflowStepId = "new-book" | "lore" | "framework" | "write" | "memory" | "read";

export interface WorkflowActionLink {
  label: string;
  route: string;
  step: WorkflowStepId;
  hint?: string;
}

export interface WorkflowSummaryView {
  bookId: string;
  lineId: string;
  currentStep: WorkflowStepId;
  stepIndex: number;
  totalSteps: 6;
  statusLabel: string;
  nextAction: WorkflowActionLink;
  secondaryAction?: WorkflowActionLink | null;
  counts: {
    loreCards: number;
    pendingLoreProposals: number;
    totalChapters: number;
    outlinedChapters: number;
    doneChapters: number;
    pendingDraftProposals: number;
    pendingMemoryRecords: number;
    activeBatchJobId: string | null;
    readyPrewriteChapterId: string | null;
  };
}
