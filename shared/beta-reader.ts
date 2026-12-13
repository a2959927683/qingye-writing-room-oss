import type { TextAnchor } from "./types.js";

export const BETA_PERSONAS = ["casual", "genre_fan", "critical"] as const;
export type BetaPersona = (typeof BETA_PERSONAS)[number];

export const BETA_DIMENSIONS = ["hook", "pacing", "clarity", "emotion", "payoff", "ending"] as const;
export type BetaDimension = (typeof BETA_DIMENSIONS)[number];

export type BetaScores = Record<BetaDimension, number>;

export const BETA_FINDING_KINDS = [
  "pacing_slow",
  "pacing_rushed",
  "confusing",
  "highlight",
  "emotional_peak",
  "wants_more",
  "boring_risk",
] as const;
export type BetaFindingKind = (typeof BETA_FINDING_KINDS)[number];

export type BetaReportStatus =
  | "queued"
  | "running"
  | "complete"
  | "failed"
  | "interrupted"
  | "stopped"
  | "expired";

export type BetaRunStatus = "queued" | "running" | "complete" | "failed" | "interrupted" | "stopped";

export interface BetaFinding {
  id: string;
  kind: BetaFindingKind;
  severity: 1 | 2 | 3 | 4 | 5;
  anchor: TextAnchor | null;
  anchorMissing?: boolean;
  readerComment: string;
  suggestion: string | null;
  ignored: boolean;
}

export interface BetaReport {
  id: string;
  bookId: string;
  lineId: string;
  chapterId: string;
  sourceVersion: string;
  stale: boolean;
  persona: BetaPersona;
  status: BetaReportStatus;
  scores: BetaScores | null;
  verdict: string;
  summary: string;
  findings: BetaFinding[];
  error: { code: string; message: string } | null;
  rawOutputPreview?: string;
  model?: string | null;
  runId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BetaRunView {
  id: string;
  bookId: string;
  lineId: string;
  persona: BetaPersona;
  chapterIds: string[];
  completedChapterIds: string[];
  failedChapterIds: string[];
  status: BetaRunStatus;
  error: { code: string; message: string } | null;
  createdAt: string;
  updatedAt: string;
}

const NOVEL_DIMENSION_LABELS: Record<BetaDimension, string> = {
  hook: "钩子",
  pacing: "节奏",
  clarity: "清晰",
  emotion: "情绪",
  payoff: "爽点",
  ending: "章末拉动",
};

const ESSAY_DIMENSION_LABELS: Record<BetaDimension, string> = {
  hook: "起笔",
  pacing: "节奏",
  clarity: "通透",
  emotion: "气韵",
  payoff: "点睛",
  ending: "余味",
};

const NONFICTION_DIMENSION_LABELS: Record<BetaDimension, string> = {
  hook: "切入",
  pacing: "节奏",
  clarity: "清晰",
  emotion: "张力",
  payoff: "现场感",
  ending: "留白",
};

export function betaDimensionLabels(genreId?: string): Record<BetaDimension, string> {
  const normalized = (genreId ?? "").trim().toLowerCase();
  if (normalized === "essay" || normalized === "prose" || normalized.includes("散文")) {
    return { ...ESSAY_DIMENSION_LABELS };
  }
  if (
    normalized === "nonfiction" ||
    normalized === "documentary" ||
    normalized === "biography" ||
    normalized.includes("纪实")
  ) {
    return { ...NONFICTION_DIMENSION_LABELS };
  }
  return { ...NOVEL_DIMENSION_LABELS };
}
