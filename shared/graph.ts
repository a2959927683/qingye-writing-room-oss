import type { TextAnchor } from "./types.js";

export interface GraphNode {
  id: string;
  name: string;
  category: string;
  origin: "local" | "series" | "memory";
  cardId: string | null;
  seriesId?: string | null;
  unregistered?: boolean;
  statusSummary: string;
  deceased: boolean;
  appearances: number;
  degree: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: "memory" | "co_appearance";
  label: string;
  content: string;
  weight: number;
  fromChapterId: string | null;
  fromChapterNumber: number | null;
  quote: string | null;
  anchor?: TextAnchor | null;
  recordId?: string | null;
}

export interface RelationshipGraph {
  bookId: string;
  lineId: string;
  asOfChapterId: string | null;
  asOfChapterNumber: number | null;
  totalChapters: number;
  includeCoAppearance: boolean;
  maxNodes: number;
  hiddenNodeCount: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface TimelineChapterNode {
  chapterId: string;
  chapterNumber: number;
  title: string;
  partId: string;
  partTitle: string;
  status: "draft" | "done";
  wordCount: number;
  isForkPoint: boolean;
  forkedLineIds: string[];
  memoryEventCounts: Record<string, number>;
  memoryEventTotal: number;
  repetitionRatio: number | null;
  betaAvgScore: number | null;
  aiTraceScore: number | null;
}

export interface TimelineForeshadowingArc {
  id: string;
  title: string;
  plantedChapterId: string;
  plantedChapterNumber: number | null;
  plannedPayoffChapterId: string | null;
  plannedPayoffChapterNumber: number | null;
  resolvedChapterId: string | null;
  resolvedChapterNumber: number | null;
  status: "open" | "resolved" | "abandoned";
  overdue: boolean;
}

export interface TimelineLineBranch {
  id: string;
  name: string;
  sourceLineId: string | null;
  forkChapterId: string | null;
  forkChapterNumber: number | null;
  isCurrent: boolean;
}

export interface TimelineTrack {
  partId: string;
  partTitle: string;
  chapters: TimelineChapterNode[];
}

export interface StoryTimeline {
  bookId: string;
  lineId: string;
  partId: string | null;
  tracks: TimelineTrack[];
  foreshadowing: TimelineForeshadowingArc[];
  branches: TimelineLineBranch[];
}
