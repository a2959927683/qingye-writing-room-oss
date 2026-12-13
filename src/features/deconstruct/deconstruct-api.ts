import type {
  BookOriginalityCheckResult,
  BookSettings,
  DeconstructAnalysisMode,
  DeconstructApplyStyleMode,
  DeconstructAskResult,
  DeconstructBookMap,
  DeconstructChapter,
  DeconstructChapterCard,
  DeconstructCostEstimate,
  DeconstructJob,
  DeconstructQuoteRef,
  DeconstructSourceFormat,
  DeconstructStyleProfile,
  DeconstructTechnique,
  DeconstructTechniqueGroup,
  DeconstructWorkDetail,
  DeconstructWorkSummary,
  OriginalityCheckResult,
  TrashItemView,
} from "../../../shared/types";
import { api, jsonBody } from "../../lib/api";

export interface DeconstructWorksListResponse {
  works: DeconstructWorkSummary[];
  diagnostics?: string[];
}

export interface ImportDeconstructWorkJsonInput {
  filename: string;
  contentBase64?: string;
  text?: string;
  format?: DeconstructSourceFormat;
  title?: string;
  author?: string;
  genreId?: string;
  encoding?: string;
}

export interface ImportDeconstructWorkFileInput {
  file: File;
  format?: DeconstructSourceFormat;
  title?: string;
  author?: string;
  genreId?: string;
  encoding?: string;
}

export type ImportDeconstructWorkInput =
  | FormData
  | ImportDeconstructWorkFileInput
  | ImportDeconstructWorkJsonInput;

export interface ImportDeconstructWorkResponse {
  work: DeconstructWorkSummary;
  chapters: DeconstructChapter[];
}

export interface UpdateDeconstructWorkInput {
  title?: string;
  author?: string;
  genreId?: string;
}

export interface DeleteDeconstructWorkResponse {
  ok: true;
  trashItem: TrashItemView;
}

export interface DeconstructChapterTextResponse {
  chapter: DeconstructChapter;
  text: string;
  paragraphs: string[];
}

export interface UpdateDeconstructChapterInput {
  title?: string;
  volumeTitle?: string;
}

export interface SplitDeconstructChapterInput {
  splitAtCharOffset?: number;
  afterParagraphIndex?: number;
  newTitle?: string;
}

export interface SplitDeconstructChapterResponse {
  leftChapter: DeconstructChapter;
  rightChapter: DeconstructChapter;
  chapters: DeconstructChapter[];
}

export interface MergeDeconstructChapterResponse {
  mergedChapter: DeconstructChapter;
  chapters: DeconstructChapter[];
}

export interface StartDeconstructJobInput {
  mode: Exclude<DeconstructAnalysisMode, "none">;
  retryFailedOnly?: boolean;
  overwriteUserEdited?: boolean;
}

export interface DeconstructTemplateMeta {
  genreId: string;
  genreName: string;
  payoffLabel?: string;
  moodLabel?: string;
  hookLabel?: string;
  foreshadowingLabel?: string;
  worldbuildingLabel?: string;
  extraFields?: Array<{ key: string; label: string; description?: string }>;
  [key: string]: unknown;
}

export interface DeconstructCardsResponse {
  cards: DeconstructChapterCard[];
  templateMeta?: DeconstructTemplateMeta;
}

export interface UpdateDeconstructChapterCardInput {
  summary?: string;
  narrativeFunction?: string;
  dominantMood?: string;
  moodIntensity?: number;
  payoffType?: string;
  payoffScore?: number;
  cliffhangerHook?: string;
  foreshadowing?: { planted: string[]; paidOff: string[] };
  cast?: string[];
  genreFields?: Record<string, string>;
  quotes?: DeconstructQuoteRef[];
}

export interface DeconstructMapResponse {
  map: DeconstructBookMap | null;
  templateMeta?: DeconstructTemplateMeta;
}

export interface ApplyDeconstructStyleInput {
  bookId: string;
  lineId?: string;
  mode?: DeconstructApplyStyleMode;
}

export interface ApplyDeconstructStyleResponse {
  ok: true;
  settings: BookSettings;
  bookId: string;
  lineId: string;
  warnings?: string[];
}

export interface CheckChapterOriginalityOptions {
  lineId?: string;
  draftText?: string;
  workIds?: string[];
  signal?: AbortSignal;
}

export interface CheckBookOriginalityOptions {
  lineId?: string;
  workIds?: string[];
  signal?: AbortSignal;
}

function withLine(path: string, lineId?: string): string {
  if (!lineId) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}line=${encodeURIComponent(lineId)}`;
}

function isFileInput(input: ImportDeconstructWorkInput): input is ImportDeconstructWorkFileInput {
  return !(input instanceof FormData) && "file" in input;
}

export function listDeconstructWorks(signal?: AbortSignal): Promise<DeconstructWorksListResponse> {
  return api<DeconstructWorksListResponse>("/api/deconstruct/works", { signal });
}

export function importDeconstructWork(
  input: ImportDeconstructWorkInput,
  signal?: AbortSignal,
): Promise<ImportDeconstructWorkResponse> {
  if (input instanceof FormData) {
    return api("/api/deconstruct/works/import", { method: "POST", body: input, signal });
  }
  if (isFileInput(input)) {
    const form = new FormData();
    form.append("file", input.file, input.file.name);
    if (input.format) form.append("format", input.format);
    if (input.title?.trim()) form.append("title", input.title.trim());
    if (input.author?.trim()) form.append("author", input.author.trim());
    if (input.genreId?.trim()) form.append("genreId", input.genreId.trim());
    if (input.encoding?.trim()) form.append("encoding", input.encoding.trim());
    return api("/api/deconstruct/works/import", { method: "POST", body: form, signal });
  }
  return api<ImportDeconstructWorkResponse>("/api/deconstruct/works/import", {
    method: "POST",
    body: jsonBody(input),
    signal,
  });
}

export function getDeconstructWorkDetail(
  workId: string,
  signal?: AbortSignal,
): Promise<DeconstructWorkDetail> {
  return api<DeconstructWorkDetail>(`/api/deconstruct/works/${encodeURIComponent(workId)}`, { signal });
}

export function updateDeconstructWork(
  workId: string,
  patch: UpdateDeconstructWorkInput,
): Promise<{ work: DeconstructWorkSummary }> {
  return api<{ work: DeconstructWorkSummary }>(`/api/deconstruct/works/${encodeURIComponent(workId)}`, {
    method: "PATCH",
    body: jsonBody(patch),
  });
}

export function deleteDeconstructWork(workId: string): Promise<DeleteDeconstructWorkResponse> {
  return api<DeleteDeconstructWorkResponse>(`/api/deconstruct/works/${encodeURIComponent(workId)}`, {
    method: "DELETE",
    body: jsonBody({ confirmed: true }),
  });
}

export function getDeconstructChapterText(
  workId: string,
  dchId: string,
  signal?: AbortSignal,
): Promise<DeconstructChapterTextResponse> {
  return api<DeconstructChapterTextResponse>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/chapters/${encodeURIComponent(dchId)}/text`,
    { signal },
  );
}

export function updateDeconstructChapter(
  workId: string,
  dchId: string,
  patch: UpdateDeconstructChapterInput,
): Promise<{ chapter: DeconstructChapter }> {
  return api<{ chapter: DeconstructChapter }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/chapters/${encodeURIComponent(dchId)}`,
    {
      method: "PATCH",
      body: jsonBody(patch),
    },
  );
}

export function splitDeconstructChapter(
  workId: string,
  dchId: string,
  input: SplitDeconstructChapterInput,
): Promise<SplitDeconstructChapterResponse> {
  return api<SplitDeconstructChapterResponse>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/chapters/${encodeURIComponent(dchId)}/split`,
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export function mergeDeconstructChapterNext(
  workId: string,
  dchId: string,
): Promise<MergeDeconstructChapterResponse> {
  return api<MergeDeconstructChapterResponse>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/chapters/${encodeURIComponent(dchId)}/merge-next`,
    {
      method: "POST",
      body: jsonBody({}),
    },
  );
}

export function estimateDeconstructCost(
  workId: string,
  mode: Exclude<DeconstructAnalysisMode, "none">,
  signal?: AbortSignal,
): Promise<{ estimate: DeconstructCostEstimate }> {
  const query = new URLSearchParams({ mode });
  return api<{ estimate: DeconstructCostEstimate }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/estimate?${query}`,
    { signal },
  );
}

export function startDeconstructJob(
  workId: string,
  input: StartDeconstructJobInput,
): Promise<{ job: DeconstructJob }> {
  return api<{ job: DeconstructJob }>(`/api/deconstruct/works/${encodeURIComponent(workId)}/jobs`, {
    method: "POST",
    body: jsonBody(input),
  });
}

export function pauseDeconstructJob(workId: string, jobId: string): Promise<{ job: DeconstructJob }> {
  return api<{ job: DeconstructJob }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/jobs/${encodeURIComponent(jobId)}/pause`,
    {
      method: "POST",
      body: jsonBody({}),
    },
  );
}

export function resumeDeconstructJob(workId: string, jobId: string): Promise<{ job: DeconstructJob }> {
  return api<{ job: DeconstructJob }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/jobs/${encodeURIComponent(jobId)}/resume`,
    {
      method: "POST",
      body: jsonBody({}),
    },
  );
}

export function retryDeconstructJob(workId: string, jobId: string): Promise<{ job: DeconstructJob }> {
  return api<{ job: DeconstructJob }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/jobs/${encodeURIComponent(jobId)}/retry`,
    { method: "POST", body: jsonBody({}) },
  );
}

export function stopDeconstructJob(workId: string, jobId: string): Promise<{ job: DeconstructJob }> {
  return api<{ job: DeconstructJob }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/jobs/${encodeURIComponent(jobId)}/stop`,
    {
      method: "POST",
      body: jsonBody({}),
    },
  );
}

export function getDeconstructCards(
  workId: string,
  signal?: AbortSignal,
): Promise<DeconstructCardsResponse> {
  return api<DeconstructCardsResponse>(`/api/deconstruct/works/${encodeURIComponent(workId)}/cards`, { signal });
}

export function updateDeconstructChapterCard(
  workId: string,
  dchId: string,
  patch: UpdateDeconstructChapterCardInput,
): Promise<{ card: DeconstructChapterCard }> {
  return api<{ card: DeconstructChapterCard }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/chapters/${encodeURIComponent(dchId)}/card`,
    {
      method: "PUT",
      body: jsonBody(patch),
    },
  );
}

export function analyzeDeconstructChapter(
  workId: string,
  dchId: string,
): Promise<{ card: DeconstructChapterCard }> {
  return api<{ card: DeconstructChapterCard }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/chapters/${encodeURIComponent(dchId)}/analyze`,
    {
      method: "POST",
      body: jsonBody({}),
    },
  );
}

export function getDeconstructMap(
  workId: string,
  signal?: AbortSignal,
): Promise<DeconstructMapResponse> {
  return api<DeconstructMapResponse>(`/api/deconstruct/works/${encodeURIComponent(workId)}/map`, { signal });
}

export function rebuildDeconstructMap(workId: string): Promise<{ map: DeconstructBookMap }> {
  return api<{ map: DeconstructBookMap }>(`/api/deconstruct/works/${encodeURIComponent(workId)}/map/rebuild`, {
    method: "POST",
    body: jsonBody({}),
  });
}

export function getDeconstructStyle(
  workId: string,
  signal?: AbortSignal,
): Promise<{ style: DeconstructStyleProfile | null }> {
  return api<{ style: DeconstructStyleProfile | null }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/style`,
    { signal },
  );
}

export function applyDeconstructStyle(
  workId: string,
  input: ApplyDeconstructStyleInput,
): Promise<ApplyDeconstructStyleResponse> {
  return api<ApplyDeconstructStyleResponse>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/apply-style`,
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
}

export function getDeconstructTechniques(
  workId: string,
  signal?: AbortSignal,
): Promise<{ techniques: DeconstructTechnique[] }> {
  return api<{ techniques: DeconstructTechnique[] }>(
    `/api/deconstruct/works/${encodeURIComponent(workId)}/techniques`,
    { signal },
  );
}

export function listAllDeconstructTechniques(
  genreId?: string,
  signal?: AbortSignal,
): Promise<{ groups: DeconstructTechniqueGroup[] }> {
  const path = genreId
    ? `/api/deconstruct/techniques?genreId=${encodeURIComponent(genreId)}`
    : "/api/deconstruct/techniques";
  return api<{ groups: DeconstructTechniqueGroup[] }>(path, { signal });
}

export function askDeconstructedBook(
  workId: string,
  question: string,
  signal?: AbortSignal,
): Promise<DeconstructAskResult> {
  return api<DeconstructAskResult>(`/api/deconstruct/works/${encodeURIComponent(workId)}/ask`, {
    method: "POST",
    body: jsonBody({ question }),
    signal,
  });
}

export function checkChapterOriginality(
  bookId: string,
  chapterId: string,
  options: CheckChapterOriginalityOptions = {},
): Promise<OriginalityCheckResult> {
  const payload: { draftText?: string; workIds?: string[] } = {};
  if (options.draftText !== undefined) payload.draftText = options.draftText;
  if (options.workIds?.length) payload.workIds = options.workIds;
  return api<OriginalityCheckResult>(
    withLine(
      `/api/books/${encodeURIComponent(bookId)}/chapters/${encodeURIComponent(chapterId)}/originality-check`,
      options.lineId,
    ),
    {
      method: "POST",
      body: jsonBody(payload),
      signal: options.signal,
    },
  );
}

export function checkBookOriginality(
  bookId: string,
  options: CheckBookOriginalityOptions = {},
): Promise<BookOriginalityCheckResult> {
  const payload: { workIds?: string[] } = {};
  if (options.workIds?.length) payload.workIds = options.workIds;
  return api<BookOriginalityCheckResult>(
    withLine(
      `/api/books/${encodeURIComponent(bookId)}/diagnostics/originality-check`,
      options.lineId,
    ),
    {
      method: "POST",
      body: jsonBody(payload),
      signal: options.signal,
    },
  );
}
