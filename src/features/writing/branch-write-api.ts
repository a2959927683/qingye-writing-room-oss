import type {
  BranchWriteSessionView,
  Proposal,
  StartWritingResponse,
  WriteTask,
} from "../../../shared/types";
import { api, getDeviceId, jsonBody } from "../../lib/api";

export async function fetchBranchSession(
  bookId: string,
  chapterId: string,
  lineId?: string,
): Promise<BranchWriteSessionView | null> {
  const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
  const { session } = await api<{ session: BranchWriteSessionView | null }>(
    `/api/books/${bookId}/chapters/${chapterId}/branch-session${qs}`,
  );
  return session;
}

export async function startBranchWriteApi(
  bookId: string,
  chapterId: string,
  options: { confirm?: boolean; finishPrevious?: string; fresh?: boolean } = {},
  lineId?: string,
): Promise<StartWritingResponse & { session?: BranchWriteSessionView; lineId?: string }> {
  const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
  return api(`/api/books/${bookId}/chapters/${chapterId}/write-branch${qs}`, {
    method: "POST",
    body: jsonBody({ ...options, deviceId: getDeviceId() }),
  });
}

export async function continueBranchWriteApi(
  bookId: string,
  sessionId: string,
  input: { choiceId?: string; customDirection?: string; skip?: boolean },
  lineId?: string,
): Promise<{ ok: true; task: WriteTask; session: BranchWriteSessionView }> {
  const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
  return api(`/api/books/${bookId}/branch-sessions/${encodeURIComponent(sessionId)}/continue${qs}`, {
    method: "POST",
    body: jsonBody(input),
  });
}

export async function stopBranchWriteApi(
  bookId: string,
  sessionId: string,
  lineId?: string,
): Promise<{ session: BranchWriteSessionView; task: WriteTask | null }> {
  const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
  return api(`/api/books/${bookId}/branch-sessions/${encodeURIComponent(sessionId)}/stop${qs}`, {
    method: "POST",
  });
}

export async function adoptPartialBranchApi(
  bookId: string,
  sessionId: string,
  lineId?: string,
): Promise<{ proposal: Proposal; session: BranchWriteSessionView }> {
  const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
  return api(`/api/books/${bookId}/branch-sessions/${encodeURIComponent(sessionId)}/adopt-partial${qs}`, {
    method: "POST",
  });
}
