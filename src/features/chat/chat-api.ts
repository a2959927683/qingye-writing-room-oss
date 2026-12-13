import type { ChatPendingPlanView, TaskStatus } from "../../../shared/types";
import { api, jsonBody } from "../../lib/api";

export interface ChatMessage {
  id: string;
  sequence: number;
  conversationId: string;
  lineId: string;
  role: "user" | "assistant";
  text: string;
  status: TaskStatus;
  taskId: string | null;
  proposalId: string | null;
  pendingPlan?: ChatPendingPlanView | null;
  error: { code: string; message: string } | null;
  corruptNote?: string | null;
}

export interface ChatPage {
  conversationId: string | null;
  messages: ChatMessage[];
  before: number | null;
}

export interface ChatReply {
  taskId: string;
  userMessage: ChatMessage;
  message: ChatMessage;
}

export interface ChatSendInput {
  text: string;
  requestId: string;
  chapterId: string | null;
  cardId: string | null;
}

export interface ChatTransport {
  history(before?: number): Promise<ChatPage>;
  send(input: ChatSendInput): Promise<ChatReply>;
  newConversation(): Promise<ChatPage>;
  stop(taskId: string): Promise<ChatMessage>;
  retry(taskId: string): Promise<ChatReply>;
  confirmPlan(planId: string): Promise<{ plan: ChatPendingPlanView; reply: ChatReply }>;
  rejectPlan(planId: string, reason?: string): Promise<{ plan: ChatPendingPlanView; preferenceSaved: boolean }>;
}

export function createChatTransport(bookId: string): ChatTransport {
  const path = `/api/books/${encodeURIComponent(bookId)}/chat`;
  return {
    history: (before) => api<ChatPage>(`${path}${before === undefined ? "" : `?before=${before}`}`),
    send: (input) => api<ChatReply>(path, { method: "POST", body: jsonBody(input) }),
    newConversation: () => api<ChatPage>(`${path}/new`, { method: "POST" }),
    stop: (taskId) => api<ChatMessage>(`${path}/${encodeURIComponent(taskId)}/stop`, { method: "POST" }),
    retry: (taskId) => api<ChatReply>(`${path}/${encodeURIComponent(taskId)}/retry`, { method: "POST" }),
    confirmPlan: (planId) =>
      api<{ plan: ChatPendingPlanView; reply: ChatReply }>(
        `${path}/plans/${encodeURIComponent(planId)}/confirm`,
        { method: "POST", body: jsonBody({}) },
      ),
    rejectPlan: (planId, reason) =>
      api<{ plan: ChatPendingPlanView; preferenceSaved: boolean }>(
        `${path}/plans/${encodeURIComponent(planId)}/reject`,
        { method: "POST", body: jsonBody(reason ? { reason } : {}) },
      ),
  };
}
