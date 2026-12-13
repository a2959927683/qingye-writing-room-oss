import type {
  AiTraceBatchItem,
  AiTraceReport,
  BetaFinding,
  BetaPersona,
  BetaReport,
  BetaRunView,
  BlendItem,
  BringMode,
  Framework,
  LineMergeOpView,
  LoreCard,
  LoreField,
  MemoryCategory,
  MemoryChapterStatus,
  MemoryRecordStatus,
  MemoryRecordView,
  MergePlan,
  MergeProposalResult,
  MergeRequest,
  QualityTrend,
  RelationshipGraph,
  ScaleStats,
  SeriesCardFork,
  SeriesDetailResponse,
  SeriesLoreRevision,
  SeriesMember,
  SeriesView,
  SharedLoreCardView,
  StoryTimeline,
  StyleBlendView,
  StyleCompareScope,
  StyleComparisonReport,
} from "../../shared/types";
import { api, jsonBody } from "../lib/api";
import type { ChecklistView } from "./proposals/ProposalChecklistPanel";

function encode(value: string): string {
  return encodeURIComponent(value);
}

function withQuery(
  path: string,
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const search = new URLSearchParams();
  for (const [key, raw] of Object.entries(params)) {
    if (raw === undefined || raw === null || raw === "") continue;
    search.set(key, typeof raw === "boolean" ? (raw ? "1" : "0") : String(raw));
  }
  const qs = search.toString();
  return qs ? `${path}?${qs}` : path;
}

export interface CreateSeriesInput {
  name: string;
  description?: string;
}

export interface UpdateSeriesInput {
  name?: string;
  description?: string;
}

export interface CreateSeriesCardInput {
  category: string;
  name: string;
  summary?: string;
  detail?: string;
  aliases?: string[];
  fields?: LoreField[];
  bring?: BringMode;
  visibleFromPosition?: number;
}

export interface UpdateSeriesCardInput {
  version: number;
  category?: string;
  name?: string;
  summary?: string;
  detail?: string;
  aliases?: string[];
  fields?: LoreField[];
  bring?: BringMode;
  visibleFromPosition?: number;
}

export interface PromoteLocalCardInput {
  localCardId: string;
  seriesId: string;
  mode: "create" | "update";
  targetSharedCardId?: string;
}

export async function listSeries(): Promise<{ series: SeriesView[] }> {
  return api<{ series: SeriesView[] }>("/api/series");
}

export async function createSeries(
  input: CreateSeriesInput,
): Promise<{ series: SeriesView }> {
  return api<{ series: SeriesView }>("/api/series", {
    method: "POST",
    body: jsonBody(input),
  });
}

export async function getSeriesDetail(
  seriesId: string,
): Promise<SeriesDetailResponse> {
  return api<SeriesDetailResponse>(`/api/series/${encode(seriesId)}`);
}

export async function updateSeries(
  seriesId: string,
  input: UpdateSeriesInput,
): Promise<{ series: SeriesView }> {
  return api<{ series: SeriesView }>(`/api/series/${encode(seriesId)}`, {
    method: "PATCH",
    body: jsonBody(input),
  });
}

export async function deleteSeries(
  seriesId: string,
): Promise<{ ok: true }> {
  return api<{ ok: true }>(`/api/series/${encode(seriesId)}`, {
    method: "DELETE",
  });
}

export async function addBookToSeries(
  seriesId: string,
  bookId: string,
  input: { position?: number } = {},
): Promise<{ books: SeriesMember[] }> {
  return api<{ books: SeriesMember[] }>(
    `/api/series/${encode(seriesId)}/books/${encode(bookId)}`,
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export async function updateSeriesBookPosition(
  seriesId: string,
  bookId: string,
  position: number,
): Promise<{ books: SeriesMember[] }> {
  return api<{ books: SeriesMember[] }>(
    `/api/series/${encode(seriesId)}/books/${encode(bookId)}`,
    {
      method: "PATCH",
      body: jsonBody({ position }),
    },
  );
}

export async function removeBookFromSeries(
  seriesId: string,
  bookId: string,
): Promise<{ books: SeriesMember[] }> {
  return api<{ books: SeriesMember[] }>(
    `/api/series/${encode(seriesId)}/books/${encode(bookId)}`,
    { method: "DELETE" },
  );
}

export async function createSeriesCard(
  seriesId: string,
  input: CreateSeriesCardInput,
): Promise<{ card: SharedLoreCardView }> {
  return api<{ card: SharedLoreCardView }>(
    `/api/series/${encode(seriesId)}/cards`,
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export async function updateSeriesCard(
  seriesId: string,
  cardId: string,
  input: UpdateSeriesCardInput,
): Promise<{ card: SharedLoreCardView }> {
  return api<{ card: SharedLoreCardView }>(
    `/api/series/${encode(seriesId)}/cards/${encode(cardId)}`,
    {
      method: "PATCH",
      body: jsonBody(input),
    },
  );
}

export async function deleteSeriesCard(
  seriesId: string,
  cardId: string,
): Promise<{ ok: true }> {
  return api<{ ok: true }>(
    `/api/series/${encode(seriesId)}/cards/${encode(cardId)}`,
    { method: "DELETE" },
  );
}

export async function listSeriesCardRevisions(
  seriesId: string,
  cardId: string,
): Promise<{ revisions: SeriesLoreRevision[] }> {
  return api<{ revisions: SeriesLoreRevision[] }>(
    `/api/series/${encode(seriesId)}/cards/${encode(cardId)}/revisions`,
  );
}

export async function restoreSeriesCardRevision(
  seriesId: string,
  cardId: string,
  version: number,
): Promise<{ card: SharedLoreCardView }> {
  return api<{ card: SharedLoreCardView }>(
    `/api/series/${encode(seriesId)}/cards/${encode(cardId)}/revisions/restore`,
    {
      method: "POST",
      body: jsonBody({ version }),
    },
  );
}

export async function forkSeriesCardToBook(
  bookId: string,
  sharedCardId: string,
  lineId?: string,
): Promise<{ localCard: LoreCard; fork: SeriesCardFork }> {
  return api<{ localCard: LoreCard; fork: SeriesCardFork }>(
    withQuery(`/api/books/${encode(bookId)}/series/fork-card`, { line: lineId }),
    {
      method: "POST",
      body: jsonBody({ sharedCardId }),
    },
  );
}

export async function promoteLocalCardToSeries(
  bookId: string,
  input: PromoteLocalCardInput,
  lineId?: string,
): Promise<{ sharedCard: SharedLoreCardView }> {
  return api<{ sharedCard: SharedLoreCardView }>(
    withQuery(`/api/books/${encode(bookId)}/series/promote-card`, { line: lineId }),
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export async function planLineMerge(
  bookId: string,
  sourceLineId: string,
  targetLineId: string,
): Promise<{ plan: MergePlan }> {
  return api<{ plan: MergePlan }>(
    `/api/books/${encode(bookId)}/lines/merge/plan`,
    {
      method: "POST",
      body: jsonBody({ sourceLineId, targetLineId }),
    },
  );
}

export async function proposeLineMerge(
  bookId: string,
  input: MergeRequest,
): Promise<MergeProposalResult> {
  return api<MergeProposalResult>(
    `/api/books/${encode(bookId)}/lines/merge/propose`,
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export async function listLineMergeOps(
  bookId: string,
  lineId?: string,
): Promise<{ ops: LineMergeOpView[] }> {
  return api<{ ops: LineMergeOpView[] }>(
    withQuery(`/api/books/${encode(bookId)}/lines/merge/ops`, { line: lineId }),
  );
}

export interface MemoryPageQuery {
  limit?: number;
  offset?: number;
  category?: MemoryCategory | string;
  subject?: string;
  status?: MemoryRecordStatus | string;
  q?: string;
  asOfChapterId?: string;
  lineId?: string;
}

export interface MemoryPageResponse {
  records: MemoryRecordView[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  categories?: readonly MemoryCategory[];
  subjects?: Array<{ name: string; count: number }>;
  chapters?: MemoryChapterStatus[];
}

export async function getLiteFramework(
  bookId: string,
  lineId?: string,
): Promise<{ framework: Framework }> {
  return api<{ framework: Framework }>(
    withQuery(`/api/books/${encode(bookId)}/framework`, { lite: 1, line: lineId }),
  );
}

export async function queryMemoryPage(
  bookId: string,
  query: MemoryPageQuery = {},
): Promise<MemoryPageResponse> {
  return api<MemoryPageResponse>(
    withQuery(`/api/books/${encode(bookId)}/memory`, {
      limit: query.limit,
      offset: query.offset,
      category: query.category,
      subject: query.subject,
      status: query.status,
      q: query.q,
      asOfChapterId: query.asOfChapterId,
      line: query.lineId,
    }),
  );
}

export async function getScaleStats(
  bookId: string,
  lineId?: string,
): Promise<{ stats: ScaleStats }> {
  return api<{ stats: ScaleStats }>(
    withQuery(`/api/books/${encode(bookId)}/scale/stats`, { line: lineId }),
  );
}

export interface StartBetaReaderInput {
  persona?: BetaPersona;
  force?: boolean;
  lineId?: string;
}

export interface StartBetaReaderRunInput {
  chapterIds: string[];
  persona?: BetaPersona;
  force?: boolean;
  lineId?: string;
}

export async function getBetaReaderReport(
  bookId: string,
  chapterId: string,
  options: { persona?: BetaPersona; lineId?: string } = {},
): Promise<{ report: BetaReport | null }> {
  return api<{ report: BetaReport | null }>(
    withQuery(
      `/api/books/${encode(bookId)}/chapters/${encode(chapterId)}/beta-reader`,
      { persona: options.persona, line: options.lineId },
    ),
  );
}

export async function startBetaReader(
  bookId: string,
  chapterId: string,
  input: StartBetaReaderInput = {},
): Promise<{ report: BetaReport }> {
  const { lineId, ...body } = input;
  return api<{ report: BetaReport }>(
    withQuery(
      `/api/books/${encode(bookId)}/chapters/${encode(chapterId)}/beta-reader`,
      { line: lineId },
    ),
    {
      method: "POST",
      body: jsonBody(body),
    },
  );
}

export async function setBetaFindingIgnored(
  bookId: string,
  chapterId: string,
  reportId: string,
  findingId: string,
  ignored: boolean,
  lineId?: string,
): Promise<{ finding: BetaFinding }> {
  return api<{ finding: BetaFinding }>(
    withQuery(
      `/api/books/${encode(bookId)}/chapters/${encode(chapterId)}/beta-reader/${encode(reportId)}/findings/${encode(findingId)}`,
      { line: lineId },
    ),
    {
      method: "POST",
      body: jsonBody({ ignored }),
    },
  );
}

export async function startBetaReaderRun(
  bookId: string,
  input: StartBetaReaderRunInput,
): Promise<{ run: BetaRunView }> {
  const { lineId, ...body } = input;
  return api<{ run: BetaRunView }>(
    withQuery(`/api/books/${encode(bookId)}/beta-reader/runs`, { line: lineId }),
    {
      method: "POST",
      body: jsonBody(body),
    },
  );
}

export async function getBetaReaderRun(
  bookId: string,
  runId: string,
  lineId?: string,
): Promise<{ run: BetaRunView }> {
  return api<{ run: BetaRunView }>(
    withQuery(
      `/api/books/${encode(bookId)}/beta-reader/runs/${encode(runId)}`,
      { line: lineId },
    ),
  );
}

export async function stopBetaReaderRun(
  bookId: string,
  runId: string,
  lineId?: string,
): Promise<{ run: BetaRunView }> {
  return api<{ run: BetaRunView }>(
    withQuery(
      `/api/books/${encode(bookId)}/beta-reader/runs/${encode(runId)}/stop`,
      { line: lineId },
    ),
    { method: "POST" },
  );
}

export interface AiTraceRewriteSelection {
  spanId: string;
  replacement: string;
}

export interface ProposeAiTraceRewritesInput {
  items: AiTraceRewriteSelection[];
}

export interface BatchScanAiTraceInput {
  chapterIds?: string[];
  partId?: string;
  includeOriginality?: boolean;
  lineId?: string;
}

export async function getAiTraceReport(
  bookId: string,
  chapterId: string,
  lineId?: string,
): Promise<{ report: AiTraceReport | null }> {
  return api<{ report: AiTraceReport | null }>(
    withQuery(
      `/api/books/${encode(bookId)}/chapters/${encode(chapterId)}/ai-trace`,
      { line: lineId },
    ),
  );
}

export async function runAiTrace(
  bookId: string,
  chapterId: string,
  options: { force?: boolean; includeOriginality?: boolean; lineId?: string } = {},
): Promise<{ report: AiTraceReport }> {
  const { lineId, ...body } = options;
  return api<{ report: AiTraceReport }>(
    withQuery(
      `/api/books/${encode(bookId)}/chapters/${encode(chapterId)}/ai-trace`,
      { line: lineId },
    ),
    {
      method: "POST",
      body: jsonBody(body),
    },
  );
}

export async function requestAiTraceHints(
  bookId: string,
  chapterId: string,
  reportId: string,
  options: { spanIds?: string[]; lineId?: string } = {},
): Promise<{ report: AiTraceReport }> {
  const { lineId, ...body } = options;
  return api<{ report: AiTraceReport }>(
    withQuery(
      `/api/books/${encode(bookId)}/chapters/${encode(chapterId)}/ai-trace/${encode(reportId)}/hints`,
      { line: lineId },
    ),
    {
      method: "POST",
      body: jsonBody(body),
    },
  );
}

export async function proposeAiTraceRewrites(
  bookId: string,
  chapterId: string,
  reportId: string,
  input: ProposeAiTraceRewritesInput,
  lineId?: string,
): Promise<{ checklist: ChecklistView }> {
  return api<{ checklist: ChecklistView }>(
    withQuery(
      `/api/books/${encode(bookId)}/chapters/${encode(chapterId)}/ai-trace/${encode(reportId)}/propose-rewrites`,
      { line: lineId },
    ),
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export async function addAiTraceIgnore(
  bookId: string,
  fingerprint: string,
): Promise<{ ok: true }> {
  return api<{ ok: true }>(`/api/books/${encode(bookId)}/ai-trace/ignores`, {
    method: "POST",
    body: jsonBody({ fingerprint }),
  });
}

export async function removeAiTraceIgnore(
  bookId: string,
  fingerprint: string,
): Promise<{ ok: true }> {
  return api<{ ok: true }>(`/api/books/${encode(bookId)}/ai-trace/ignores`, {
    method: "DELETE",
    body: jsonBody({ fingerprint }),
  });
}

export async function batchScanAiTrace(
  bookId: string,
  input: BatchScanAiTraceInput = {},
): Promise<{ items: AiTraceBatchItem[] }> {
  const { lineId, ...body } = input;
  return api<{ items: AiTraceBatchItem[] }>(
    withQuery(`/api/books/${encode(bookId)}/ai-trace/batch`, { line: lineId }),
    {
      method: "POST",
      body: jsonBody(body),
    },
  );
}

export interface QualityTrendQuery {
  partId?: string;
  from?: number;
  to?: number;
  lineId?: string;
}

export async function getQualityTrend(
  bookId: string,
  query: QualityTrendQuery = {},
): Promise<{ trend: QualityTrend }> {
  return api<{ trend: QualityTrend }>(
    withQuery(`/api/books/${encode(bookId)}/quality/trend`, {
      partId: query.partId,
      from: query.from,
      to: query.to,
      line: query.lineId,
    }),
  );
}

export interface RelationshipGraphQuery {
  asOfChapterId?: string;
  coAppearance?: boolean;
  maxNodes?: number;
  lineId?: string;
}

export interface StoryTimelineQuery {
  partId?: string;
  lineId?: string;
}

export async function getRelationshipGraph(
  bookId: string,
  query: RelationshipGraphQuery = {},
): Promise<{ graph: RelationshipGraph }> {
  return api<{ graph: RelationshipGraph }>(
    withQuery(`/api/books/${encode(bookId)}/graphs/relationships`, {
      asOfChapterId: query.asOfChapterId,
      coAppearance: query.coAppearance,
      maxNodes: query.maxNodes,
      line: query.lineId,
    }),
  );
}

export async function getStoryTimeline(
  bookId: string,
  query: StoryTimelineQuery = {},
): Promise<{ timeline: StoryTimeline }> {
  return api<{ timeline: StoryTimeline }>(
    withQuery(`/api/books/${encode(bookId)}/graphs/timeline`, {
      partId: query.partId,
      line: query.lineId,
    }),
  );
}

export interface RunStyleCompareInput {
  workIds: string[];
  scope: StyleCompareScope;
  skipAi?: boolean;
  lineId?: string;
}

export async function runStyleCompare(
  bookId: string,
  input: RunStyleCompareInput,
): Promise<{ comparison: StyleComparisonReport }> {
  const { lineId, ...body } = input;
  return api<{ comparison: StyleComparisonReport }>(
    withQuery(`/api/books/${encode(bookId)}/style-compare`, { line: lineId }),
    {
      method: "POST",
      body: jsonBody(body),
    },
  );
}

export async function listStyleComparisons(
  bookId: string,
  lineId?: string,
): Promise<{ comparisons: StyleComparisonReport[] }> {
  return api<{ comparisons: StyleComparisonReport[] }>(
    withQuery(`/api/books/${encode(bookId)}/style-compare`, { line: lineId }),
  );
}

export interface CreateStyleBlendInput {
  name: string;
  items: Array<Pick<BlendItem, "workId" | "weight">>;
}

export interface UpdateStyleBlendInput {
  name?: string;
  items?: Array<Pick<BlendItem, "workId" | "weight">>;
}

export async function listStyleBlends(): Promise<{ blends: StyleBlendView[] }> {
  return api<{ blends: StyleBlendView[] }>("/api/style-blends");
}

export async function createStyleBlend(
  input: CreateStyleBlendInput,
): Promise<{ blend: StyleBlendView }> {
  return api<{ blend: StyleBlendView }>("/api/style-blends", {
    method: "POST",
    body: jsonBody(input),
  });
}

export async function updateStyleBlend(
  blendId: string,
  input: UpdateStyleBlendInput,
): Promise<{ blend: StyleBlendView }> {
  return api<{ blend: StyleBlendView }>(`/api/style-blends/${encode(blendId)}`, {
    method: "PATCH",
    body: jsonBody(input),
  });
}

export async function deleteStyleBlend(
  blendId: string,
): Promise<{ ok: true }> {
  return api<{ ok: true }>(`/api/style-blends/${encode(blendId)}`, {
    method: "DELETE",
  });
}

export async function generateStyleBlend(
  blendId: string,
  input: { focusNote?: string } = {},
): Promise<{ blend: StyleBlendView }> {
  return api<{ blend: StyleBlendView }>(
    `/api/style-blends/${encode(blendId)}/generate`,
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export async function proposeStyleBlendForBook(
  bookId: string,
  blendId: string,
  lineId?: string,
): Promise<{ checklist: ChecklistView }> {
  return api<{ checklist: ChecklistView }>(
    withQuery(
      `/api/books/${encode(bookId)}/style-blends/${encode(blendId)}/propose`,
      { line: lineId },
    ),
    { method: "POST" },
  );
}
