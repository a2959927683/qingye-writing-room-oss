import type { StoryLine, StoryLineSummary } from "../../../shared/story-lines";
import type { ChapterEditDeparture } from "../../../shared/story-lines";
import { api, getDeviceId, jsonBody } from "../../lib/api";

export type LineListEntry = StoryLineSummary & { sourceLineName?: string; forkChapterNumber?: number };

export async function listBookLines(bookId: string): Promise<LineListEntry[]> {

  const { lines } = await api<{ lines: LineListEntry[] }>(`/api/books/${bookId}/lines`);
  return lines;
}

export async function switchBookLine(bookId: string, lineId: string): Promise<StoryLine> {
  const { line } = await api<{ line: StoryLine }>(`/api/books/${bookId}/lines/${lineId}/switch`, {
    method: "POST",
  });
  return line;
}

export async function renameBookLine(bookId: string, lineId: string, name: string): Promise<StoryLine> {
  const { line } = await api<{ line: StoryLine }>(`/api/books/${bookId}/lines/${lineId}`, {
    method: "PUT",
    body: jsonBody({ name }),
  });
  return line;
}

export async function deleteBookLine(bookId: string, lineId: string, confirmed: true): Promise<string> {
  const { fallbackLineId } = await api<{ fallbackLineId: string }>(`/api/books/${bookId}/lines/${lineId}`, {
    method: "DELETE",
    body: jsonBody({ confirmed }),
  });
  return fallbackLineId;
}

export async function stayBookLine(bookId: string, lineId: string): Promise<string> {
  const result = await api<{ lineId: string }>(`/api/books/${bookId}/lines/${lineId}/stay`, {
    method: "POST",
  });
  return result.lineId;
}

export async function setBookOfficialLine(bookId: string, lineId: string): Promise<{ officialLineId: string }> {
  return api<{ ok: true; officialLineId: string }>(`/api/books/${bookId}/official-line`, {
    method: "PUT",
    body: jsonBody({ lineId }),
  });
}

export async function forkLineFromArchive(
  bookId: string,
  commitHash: string,
  name: string,
): Promise<{ line: StoryLine; commitHash: string }> {
  return api<{ ok: true; line: StoryLine; commitHash: string }>(`/api/books/${bookId}/lines/fork-archive`, {
    method: "POST",
    body: jsonBody({ commitHash, name }),
  });
}

export interface StayConflictFileDetail {
  path: string;
  label: string;
  sourceText: string;
  forkText: string;
  isJson: boolean;
  sourceDeleted: boolean;
  forkDeleted: boolean;
}

export interface StayConflictDetail {
  previewDigest: string;
  opId: string;
  sourceLineId: string;
  newLineId: string;
  files: StayConflictFileDetail[];
}

export async function getStayConflictDetail(bookId: string, lineId: string): Promise<StayConflictDetail> {
  return api<StayConflictDetail>(`/api/books/${bookId}/lines/${lineId}/stay-conflict`);
}

export async function resolveStayConflict(
  bookId: string,
  { newLineId: lineId, opId, previewDigest }: StayConflictDetail,
  resolutions: Record<string, { choice: "keep_source" | "use_fork" | "merged"; content?: string }>,
): Promise<{ lineId: string }> {
  return api<{ lineId: string }>(`/api/books/${bookId}/lines/${lineId}/stay/resolve`, {
    method: "POST",
    body: jsonBody({ resolutions, opId, previewDigest }),
  });
}

export function departChapterEdit(
  bookId: string,
  departure: ChapterEditDeparture,
  useBeacon = false,
): void {
  const url = `/api/books/${bookId}/chapters/${departure.chapterId}/depart`;
  const payload = JSON.stringify({ ...departure, deviceId: getDeviceId() });
  if (useBeacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
    const queued = navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }));
    if (queued) return;
  }
  void api(url, { method: "POST", body: payload, keepalive: true }).catch(() => undefined);
}
