import type { AsOfEntry, MemoryRecordView } from "../../../shared/types";
import { api, jsonBody } from "../../lib/api";

export interface KnowledgeListResponse {
  enabled: boolean;
  records: MemoryRecordView[];
  asOfByChapter?: AsOfEntry[];
}

export interface CreateKnowledgeInput {
  subject: string;
  fromChapterId: string;
  content: string;
  quote: string;
  before?: string;
  after?: string;
  knowledgeTopic?: string;
}

function buildQuery(params: Record<string, string | number | undefined | null>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && String(value) !== "") {
      qs.set(key, String(value));
    }
  }
  const encoded = qs.toString();
  return encoded ? `?${encoded}` : "";
}

export async function fetchKnowledge(
  bookId: string,
  options?: { lineId?: string; chapter?: string | number; subject?: string },
): Promise<KnowledgeListResponse> {
  const query = buildQuery({
    line: options?.lineId,
    chapter: options?.chapter,
    subject: options?.subject,
  });
  return api<KnowledgeListResponse>(`/api/books/${encodeURIComponent(bookId)}/knowledge${query}`);
}

export async function createKnowledgeRecord(
  bookId: string,
  input: CreateKnowledgeInput,
  lineId?: string,
): Promise<MemoryRecordView> {
  const query = buildQuery({ line: lineId });
  const { record } = await api<{ record: MemoryRecordView }>(
    `/api/books/${encodeURIComponent(bookId)}/knowledge${query}`,
    {
      method: "POST",
      body: jsonBody(input),
    },
  );
  return record;
}

export async function revokeKnowledgeRecord(
  bookId: string,
  recordId: string,
  lineId?: string,
): Promise<void> {
  const query = buildQuery({ line: lineId });
  await api(`/api/books/${encodeURIComponent(bookId)}/memory/records/${encodeURIComponent(recordId)}/revoke${query}`, {
    method: "POST",
  });
}

export async function restoreKnowledgeRecord(
  bookId: string,
  recordId: string,
  lineId?: string,
): Promise<void> {
  const query = buildQuery({ line: lineId });
  await api(`/api/books/${encodeURIComponent(bookId)}/memory/records/${encodeURIComponent(recordId)}/restore${query}`, {
    method: "POST",
  });
}

export async function confirmKnowledgeRecord(
  bookId: string,
  recordId: string,
  lineId?: string,
): Promise<void> {
  const query = buildQuery({ line: lineId });
  await api(`/api/books/${encodeURIComponent(bookId)}/memory/records/${encodeURIComponent(recordId)}/confirm${query}`, {
    method: "POST",
  });
}
