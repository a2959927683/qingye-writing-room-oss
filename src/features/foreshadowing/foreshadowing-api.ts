import type {
  ForeshadowingItem,
  ForeshadowingListResponse,
  ForeshadowingStatus,
} from "../../../shared/types";
import { api, jsonBody } from "../../lib/api";

function withQuery(base: string, params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) qs.set(k, v);
  }
  const str = qs.toString();
  return str ? `${base}?${str}` : base;
}

export async function fetchForeshadowing(
  bookId: string,
  options?: { lineId?: string; asOfChapterId?: string },
): Promise<ForeshadowingListResponse> {
  return api<ForeshadowingListResponse>(
    withQuery(`/api/books/${bookId}/foreshadowing`, {
      line: options?.lineId,
      asOfChapterId: options?.asOfChapterId,
    }),
  );
}

export async function createForeshadowingItem(
  bookId: string,
  input: {
    title: string;
    content?: string;
    plantedChapterId: string;
    plannedPayoffChapterId?: string | null;
    remindAfterChapters?: number;
    note?: string;
  },
  lineId?: string,
): Promise<ForeshadowingItem> {
  const { item } = await api<{ item: ForeshadowingItem }>(
    withQuery(`/api/books/${bookId}/foreshadowing`, { line: lineId }),
    { method: "POST", body: jsonBody(input) },
  );
  return item;
}

export async function updateForeshadowingItem(
  bookId: string,
  fshId: string,
  patch: {
    title?: string;
    content?: string;
    plantedChapterId?: string;
    plannedPayoffChapterId?: string | null;
    remindAfterChapters?: number;
    resolvedChapterId?: string | null;
    status?: ForeshadowingStatus;
    note?: string;
  },
  lineId?: string,
): Promise<ForeshadowingItem> {
  const { item } = await api<{ item: ForeshadowingItem }>(
    withQuery(`/api/books/${bookId}/foreshadowing/${encodeURIComponent(fshId)}`, { line: lineId }),
    { method: "PUT", body: jsonBody(patch) },
  );
  return item;
}

export async function deleteForeshadowingItem(
  bookId: string,
  fshId: string,
  lineId?: string,
): Promise<void> {
  await api(
    withQuery(`/api/books/${bookId}/foreshadowing/${encodeURIComponent(fshId)}`, { line: lineId }),
    { method: "DELETE" },
  );
}
