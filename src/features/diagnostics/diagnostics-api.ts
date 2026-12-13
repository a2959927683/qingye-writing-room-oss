import type {
  Chapter,
  ChapterSyncStateView,
  DiagnosticReportKind,
  DiagnosticReportView,
} from "../../../shared/types";
import { ApiError, api, jsonBody } from "../../lib/api";
import type {
  ChecklistAcceptInput,
  ChecklistAcceptResult,
  ChecklistView,
} from "../proposals/ProposalChecklistPanel";

function withLine(path: string, lineId?: string): string {
  if (!lineId) return path;
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}line=${encodeURIComponent(lineId)}`;
}

export async function fetchSyncStates(
  bookId: string,
  lineId?: string,
): Promise<ChapterSyncStateView[]> {
  const { states } = await api<{ states: ChapterSyncStateView[] }>(
    withLine(`/api/books/${bookId}/sync-states`, lineId),
  );
  return states;
}

export interface ChapterDriftDetail {
  state: ChapterSyncStateView;
  chapter: Chapter;
  bodyWordCount: number;
  bodyPreview: string;
}

export async function fetchChapterDrift(
  bookId: string,
  chapterId: string,
  lineId?: string,
): Promise<ChapterDriftDetail> {
  return api<ChapterDriftDetail>(
    withLine(`/api/books/${bookId}/chapters/${chapterId}/drift`, lineId),
  );
}

export async function dismissChapterDriftApi(
  bookId: string,
  chapterId: string,
  lineId?: string,
): Promise<ChapterSyncStateView> {
  const { state } = await api<{ state: ChapterSyncStateView }>(
    withLine(`/api/books/${bookId}/chapters/${chapterId}/drift/dismiss`, lineId),
    { method: "POST" },
  );
  return state;
}

export async function syncOutlineFromBodyApi(
  bookId: string,
  chapterId: string,
  lineId?: string,
): Promise<{ proposal: ChecklistView; proposedOutline: Chapter }> {
  return api<{ proposal: ChecklistView; proposedOutline: Chapter }>(
    withLine(`/api/books/${bookId}/chapters/${chapterId}/drift/sync-outline`, lineId),
    { method: "POST" },
  );
}

export async function fetchDiagnosticReports(
  bookId: string,
  kind?: DiagnosticReportKind,
  targetId = "",
  lineId?: string,
): Promise<{ reports: DiagnosticReportView[]; latest: DiagnosticReportView | null }> {
  const params = new URLSearchParams();
  if (kind) params.set("kind", kind);
  if (targetId) params.set("targetId", targetId);
  if (lineId) params.set("line", lineId);
  const qs = params.toString();
  return api<{ reports: DiagnosticReportView[]; latest: DiagnosticReportView | null }>(
    `/api/books/${bookId}/diagnostics/reports${qs ? `?${qs}` : ""}`,
  );
}

export async function runConsistencyCheckApi(
  bookId: string,
  lineId?: string,
): Promise<DiagnosticReportView> {
  const { report } = await api<{ report: DiagnosticReportView }>(
    withLine(`/api/books/${bookId}/diagnostics/consistency`, lineId),
    { method: "POST" },
  );
  return report;
}

export async function ignoreConsistencyIssueApi(
  bookId: string,
  reportId: string,
  issueId: string,
  ignored: boolean,
  lineId?: string,
): Promise<DiagnosticReportView> {
  const { report } = await api<{ report: DiagnosticReportView }>(
    withLine(
      `/api/books/${bookId}/diagnostics/reports/${encodeURIComponent(reportId)}/issues/${encodeURIComponent(issueId)}/ignore`,
      lineId,
    ),
    { method: "PUT", body: jsonBody({ ignored }) },
  );
  return report;
}

export async function proposeConsistencyFixApi(
  bookId: string,
  reportId: string,
  issueId: string,
  lineId?: string,
): Promise<{ proposal: ChecklistView; report: DiagnosticReportView }> {
  return api<{ proposal: ChecklistView; report: DiagnosticReportView }>(
    withLine(
      `/api/books/${bookId}/diagnostics/reports/${encodeURIComponent(reportId)}/issues/${encodeURIComponent(issueId)}/propose-fix`,
      lineId,
    ),
    { method: "POST" },
  );
}

export async function acceptChecklistApi(
  bookId: string,
  proposalId: string,
  input: ChecklistAcceptInput,
): Promise<ChecklistAcceptResult> {
  try {
    return await api<ChecklistAcceptResult>(
      `/api/books/${bookId}/checklists/${encodeURIComponent(proposalId)}/accept`,
      { method: "POST", body: jsonBody(input) },
    );
  } catch (caught) {
    if (caught instanceof ApiError && caught.code === "proposal_conflict" && Array.isArray(caught.details.items)) {
      return { conflicts: caught.details.items as Array<{ id: string; current: unknown }> };
    }
    throw caught;
  }
}

export async function rejectChecklistApi(
  bookId: string,
  proposalId: string,
  itemIds: string[],
): Promise<ChecklistView> {
  const { checklist } = await api<{ checklist: ChecklistView }>(
    `/api/books/${bookId}/checklists/${encodeURIComponent(proposalId)}/reject`,
    { method: "POST", body: jsonBody({ itemIds }) },
  );
  return checklist;
}

export async function runFrameworkAuditApi(
  bookId: string,
  lineId?: string,
): Promise<DiagnosticReportView> {
  const { report } = await api<{ report: DiagnosticReportView }>(
    withLine(`/api/books/${bookId}/diagnostics/framework-audit`, lineId),
    { method: "POST" },
  );
  return report;
}

export async function runPartAuditApi(
  bookId: string,
  partId: string,
  lineId?: string,
): Promise<DiagnosticReportView> {
  const { report } = await api<{ report: DiagnosticReportView }>(
    withLine(`/api/books/${bookId}/diagnostics/parts/${encodeURIComponent(partId)}/audit`, lineId),
    { method: "POST" },
  );
  return report;
}

export async function runBookAuditApi(
  bookId: string,
  lineId?: string,
): Promise<DiagnosticReportView> {
  const { report } = await api<{ report: DiagnosticReportView }>(
    withLine(`/api/books/${bookId}/diagnostics/book-audit`, lineId),
    { method: "POST" },
  );
  return report;
}
