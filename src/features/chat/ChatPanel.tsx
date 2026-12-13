import { createLiveValue } from "../../lib/live-value";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import { actionGuard, type ActionPointer } from "../../lib/action-guard";
import { useBookEvents, type BookEvent } from "../../lib/events";
import {
  createChatTransport,
  type ChatMessage,
  type ChatPage,
  type ChatReply,
  type ChatTransport,
} from "./chat-api";
import { PlanConfirmCard } from "./PlanConfirmCard";
import "./chat-panel.css";

export type { ChatTransport } from "./chat-api";

interface ChatPanelProps {
  bookId: string;
  lineId: string;
  chapterId?: string | null;
  cardId?: string | null;
  headerExtra?: ReactNode;
  onOpenChecklist?: (proposalId: string) => void;
  transport?: ChatTransport;
  draft?: string;
  onDraftChange?: (next: string | ((previous: string) => string)) => void;
}

const EMPTY_PAGE: ChatPage = { conversationId: null, messages: [], before: null };
const retryable = new Set(["complete", "stopped", "failed", "interrupted", "truncated"]);

function responseMessage(error: unknown): string {
  return error instanceof Error ? error.message : "服务器出错了，请稍后再试";
}

function isStreaming(message: ChatMessage): boolean {
  return message.status === "running" || message.status === "queued";
}

function mergeMessages(existing: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const messages = new Map(existing.map((message) => [message.id, message]));
  for (const message of incoming) {
    const prior = messages.get(message.id);
    if (prior && !isStreaming(prior) && isStreaming(message)) continue;
    if (prior && isStreaming(prior) && isStreaming(message) && prior.text.length > message.text.length) continue;
    messages.set(message.id, message);
  }
  return [...messages.values()].sort((a, b) => a.sequence - b.sequence);
}

function pointerOf(event: MouseEvent): ActionPointer | undefined {
  return event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
}

function requestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function ScopedChatPanel(props: ChatPanelProps) {
  const { bookId, lineId, chapterId, cardId, onOpenChecklist } = props;
  const fallbackTransport = useMemo(() => createChatTransport(bookId), [bookId]);
  const transport = props.transport ?? fallbackTransport;
  const transportRef = useRef(transport);
  const [historyStore] = useState(() => createLiveValue<ChatPage>(EMPTY_PAGE, window));
  const page = useSyncExternalStore(historyStore.subscribe, historyStore.get);
  const [ready, setReady] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [actionError, setActionError] = useState("");
  const error = actionError || historyError;
  const [localDraft, setLocalDraft] = useState("");
  const draft = props.draft ?? localDraft;
  const setDraft = props.onDraftChange ?? setLocalDraft;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [pending, setPending] = useState(false);
  const loadingOlder = useRef(false);
  const active = useRef(false);
  const fetchOrder = useRef(0);
  const refreshTimer = useRef<number | undefined>(undefined);
  const savedSend = useRef<{ text: string; requestId: string; chapterId: string | null; cardId: string | null } | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const actionScope = `chat:${bookId}:${lineId}`;

  useEffect(() => {
    transportRef.current = transport;
  }, [transport]);

  const refresh = useCallback(async (before?: number) => {
    const request = before === undefined ? ++fetchOrder.current : null;
    const priorId = historyStore.get().conversationId;

    const relevant = () => active.current && (request === null
      ? historyStore.get().conversationId === priorId : request === fetchOrder.current);
    try {
      const next = await transportRef.current.history(before);
      if (!relevant()) return;
      const current = historyStore.get();
      if (before !== undefined && next.conversationId !== priorId) return;
      const same = current.conversationId === next.conversationId;
      const retainedOlder = same && current.messages.length && next.messages.length &&
        current.messages[0]!.sequence < next.messages[0]!.sequence;
      historyStore.set({
        ...next,
        messages: mergeMessages(same ? current.messages : [], next.messages),
        before: before === undefined && retainedOlder ? current.before : next.before,
      });
      setReady(true);
      setHistoryError("");
    } catch (failure) {
      if (relevant()) setHistoryError(responseMessage(failure));
    }
  }, [historyStore]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current !== undefined) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = undefined;
      void refresh();
    }, 120);
  }, [refresh]);

  useEffect(() => {
    active.current = true;
    void refresh();
    return () => {
      active.current = false;
      fetchOrder.current += 1;
      actionGuard.invalidate(actionScope);
      if (refreshTimer.current !== undefined) {
        window.clearTimeout(refreshTimer.current);
        refreshTimer.current = undefined;
      }
    };
  }, [actionScope, refresh]);

  const receive = useCallback((event: BookEvent) => {
    const { data } = event;
    if (event.kind !== "task" || data.taskKind !== "chat" || data.lineId !== lineId) return;
    const current = historyStore.get();
    if (data.conversationId !== current.conversationId || data.reset || data.status !== "running") {
      scheduleRefresh();
      return;
    }
    const index = current.messages.findIndex((message) => message.id === data.messageId);
    const item = current.messages[index];
    if (!item || typeof data.delta !== "string" || typeof data.length !== "number") {
      scheduleRefresh();
      return;
    }
    if (!isStreaming(item) || data.length <= item.text.length) return;
    if (item.text.length + data.delta.length !== data.length) {
      scheduleRefresh();
      return;
    }
    const messages = current.messages.slice();
    messages[index] = { ...item, text: item.text + data.delta };
    historyStore.set({ ...current, messages }, "frame");
  }, [historyStore, lineId, scheduleRefresh]);
  useBookEvents({ bookId, lineId, onEvent: receive, onResync: scheduleRefresh });

  useEffect(() => {
    const history = historyRef.current;
    if (follow.current && history) history.scrollTop = history.scrollHeight;
  }, [page.messages]);

  function showReply(reply: ChatReply) {
    const current = historyStore.get();
    const conversationId = reply.message.conversationId;
    if (current.conversationId && current.conversationId !== conversationId) {
      scheduleRefresh();
      return;
    }
    if (reply.message.lineId !== lineId) {
      setActionError("这条回复属于另一条剧情线，请重新打开对话");
      return;
    }
    historyStore.set({
      ...current,
      conversationId,
      messages: mergeMessages(current.messages, [reply.userMessage, reply.message]),
    });
    setReady(true);
    scheduleRefresh();
  }

  async function perform(objectId: string, work: () => Promise<void>, pointer?: ActionPointer) {
    const round = actionGuard.begin({ scope: actionScope, objectId }, pointer);
    if (!round) return;
    setPending(true);
    setActionError("");
    try {
      await work();
    } catch (failure) {
      if (actionGuard.isCurrent(round)) setActionError(responseMessage(failure));
    } finally {
      if (actionGuard.isCurrent(round)) setPending(false);
      actionGuard.finish(round);
    }
  }

  function focusComposerIfLocal(): void {
    const activeEl = document.activeElement;
    const chatRoot = historyRef.current?.closest(".book-chat");
    if (!activeEl || activeEl === document.body || chatRoot?.contains(activeEl)) {
      composerRef.current?.focus();
    }
  }

  function send(pointer?: ActionPointer) {
    const text = draftRef.current.trim();
    if (!text || running || pending) return;
    const transaction = savedSend.current?.text === text && savedSend.current.chapterId === (chapterId ?? null) &&
      savedSend.current.cardId === (cardId ?? null)
      ? savedSend.current
      : { text, requestId: requestId(), chapterId: chapterId ?? null, cardId: cardId ?? null };
    void perform("send", async () => {
      savedSend.current = transaction;
      const reply = await transport.send(transaction);
      if (!active.current) return;
      showReply(reply);
      savedSend.current = null;
      setDraft((current) => current.trim() === text ? "" : current);
      follow.current = true;
      focusComposerIfLocal();
    }, pointer);
  }

  function reset(event: MouseEvent) {
    void perform(page.conversationId ?? "new", async () => {
      const next = await transport.newConversation();
      if (!active.current) return;
      fetchOrder.current += 1;
      historyStore.set(next);
      setReady(true);
      setHistoryError("");
      focusComposerIfLocal();
    }, pointerOf(event));
  }

  function stop(taskId: string) {
    void perform(taskId, async () => {
      const message = await transport.stop(taskId);
      const current = historyStore.get();
      if (!active.current || current.conversationId !== message.conversationId) return;
      historyStore.set({ ...current, messages: mergeMessages(current.messages, [message]) });
      scheduleRefresh();
    });
  }

  function retry(taskId: string, pointer?: ActionPointer) {
    void perform(taskId, async () => {
      const reply = await transport.retry(taskId);
      if (active.current) showReply(reply);
    }, pointer);
  }

  async function confirmPlan(planId: string): Promise<void> {
    const result = await transportRef.current.confirmPlan(planId);
    if (!active.current) return;
    const current = historyStore.get();
    historyStore.set({
      ...current,
      messages: current.messages.map((item) =>
        item.pendingPlan?.id === planId ? { ...item, pendingPlan: result.plan } : item,
      ),
    });
    showReply(result.reply);
  }

  async function rejectPlan(planId: string, reason?: string): Promise<void> {
    const result = await transportRef.current.rejectPlan(planId, reason);
    if (!active.current) return;
    const current = historyStore.get();
    historyStore.set({
      ...current,
      messages: current.messages.map((item) =>
        item.pendingPlan?.id === planId ? { ...item, pendingPlan: result.plan } : item,
      ),
    });
    scheduleRefresh();
  }

  useEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  const running = page.messages.find(isStreaming);
  const newest = page.messages.at(-1);
  return (
    <section className="book-chat" aria-label="写作对话">
      <header className="book-chat__header">
        <strong className="book-chat__title">AI 写作对话</strong>
        <div className="book-chat__header-actions">
          {props.headerExtra}
          <button className="btn btn-sm btn-outline" type="button" onClick={reset} disabled={pending}>
            新对话
          </button>
        </div>
      </header>
      {error && (
        <div className="book-chat__error" role="alert">
          <span>{error}</span>
          {historyError && <button className="book-chat__button" type="button" onClick={() => void refresh()}>重试读取</button>}
        </div>
      )}
      <div
        ref={historyRef}
        className="book-chat__history"
        aria-label="对话内容"
        onScroll={(event) => {
          const element = event.currentTarget;
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 44;
        }}
      >
        {page.before !== null && (
          <button
            type="button"
            className="book-chat__button book-chat__earlier"
            disabled={pending}
            onClick={(event) => {
              if (loadingOlder.current || page.before === null) return;
              const cursor = page.before;
              follow.current = false;
              void perform(String(cursor), async () => {
                loadingOlder.current = true;
                try {
                  await refresh(cursor);
                } finally {
                  loadingOlder.current = false;
                }
              }, pointerOf(event));
            }}
          >
            加载更早的消息
          </button>
        )}
        {!ready && !error && <p className="book-chat__hint">正在读取对话…</p>}
        {ready && !page.messages.length && !error && (
          <p className="book-chat__hint">问这本书里的事，或请 AI 写一章、拟一份改动。</p>
        )}
        {page.messages.map((message) => (
          <article className={`book-chat__message book-chat__message--${message.role}`} key={message.id}>
            <div className="book-chat__byline">{message.role === "user" ? "你" : "写作助理"}</div>
            {message.text && <p className="book-chat__text">{message.text}</p>}
            {isStreaming(message) && !message.text && <p className="book-chat__hint">正在回复…</p>}
            {message.corruptNote && <p className="book-chat__hint">{message.corruptNote}</p>}
            {message.error && <p className="book-chat__message-error">{message.error.message}</p>}
            {message.pendingPlan && (
              <PlanConfirmCard
                plan={message.pendingPlan}
                bookId={bookId}
                lineId={lineId}
                busy={pending}
                onConfirm={confirmPlan}
                onReject={rejectPlan}
              />
            )}
            {message.id === newest?.id && retryable.has(message.status) && message.taskId && (
              <button type="button" className="book-chat__button" disabled={pending}
                onClick={(event) => retry(message.taskId!, pointerOf(event))}>
                重试回复
              </button>
            )}
            {message.proposalId && onOpenChecklist && (
              <button type="button" className="book-chat__button" disabled={pending}
                onClick={(event) => {
                  void perform(message.proposalId!, async () => onOpenChecklist(message.proposalId!), pointerOf(event));
                }}>
                查看改动清单
              </button>
            )}
          </article>
        ))}
      </div>
      <form className="book-chat__composer" onSubmit={(event) => {
        event.preventDefault();
        send();
      }}>
        <div className="book-chat__input-box">
          <textarea
            ref={composerRef}
            rows={2}
            maxLength={8000}
            aria-label="发给写作助理的消息"
            placeholder="想做什么？"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                send();
              } else if (event.key === "Escape" && running?.taskId) {
                event.preventDefault();
                stop(running.taskId);
              }
            }}
          />
          <div className="book-chat__composer-foot">
            <span className="book-chat__shortcut">Enter 发送 · Shift+Enter 换行</span>
            {running?.taskId ? (
              <button className="btn btn-sm btn-danger book-chat__send" type="button" disabled={pending}
                onClick={() => stop(running.taskId!)}>停止</button>
            ) : (
              <button className="btn btn-sm btn-primary book-chat__send" type="submit"
                disabled={pending || !draft.trim()}
                onClick={(event) => {
                  event.preventDefault();
                  send(pointerOf(event));
                }}>发送</button>
            )}
          </div>
        </div>
      </form>
    </section>
  );
}

export function ChatPanel(props: ChatPanelProps) {
  return <ScopedChatPanel key={`${props.bookId}:${props.lineId}`} {...props} />;
}
