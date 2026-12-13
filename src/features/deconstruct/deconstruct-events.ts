import { useEffect, useRef } from "react";
import { DECONSTRUCT_CHANNEL, type BookEvent } from "../../../shared/book-events";
import { getDeviceId, invalidateApiCache, notifyUnauthorized } from "../../lib/api";

export type { BookEvent } from "../../../shared/book-events";

export interface DeconstructEventSubscriber {
  onEvent: (event: BookEvent) => void;
  onResync?: () => void;
}

export interface UseDeconstructEventsOptions extends DeconstructEventSubscriber {

  workId?: string;
  enabled?: boolean;
}

interface DeconstructConnection {
  listeners: Set<DeconstructEventSubscriber>;
  close: () => void;
}

let sharedConnection: DeconstructConnection | null = null;

export function closeDeconstructEvents(): void {
  if (!sharedConnection) return;
  const conn = sharedConnection;
  sharedConnection = null;
  conn.close();
}

async function checkDeconstructSessionExpired(): Promise<boolean> {
  try {
    const res = await fetch("/api/auth/me", { credentials: "same-origin" });
    if (res.status === 401) return true;
    if (!res.ok) return false;
    const data = (await res.json()) as { authEnabled?: boolean; user?: unknown };
    return Boolean(data.authEnabled && !data.user);
  } catch {
    return false;
  }
}

export function isDeconstructEvent(event: BookEvent): boolean {
  return (
    event.kind === "deconstruct" &&
    event.bookId === DECONSTRUCT_CHANNEL &&
    event.scope?.type === "global"
  );
}

function connectDeconstruct(deviceId: string): DeconstructConnection {
  const listeners = new Set<DeconstructEventSubscriber>();
  let closed = false;
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 800;
  let lastSeq = -1;
  let epoch: string | undefined;

  function connect() {
    if (closed) return;
    const query = new URLSearchParams({ device: deviceId });
    if (lastSeq >= 0) query.set("since", String(lastSeq));
    if (epoch) query.set("epoch", epoch);
    const stream = new EventSource(`/api/deconstruct/events?${query}`);
    source = stream;

    stream.addEventListener("update", (raw) => {
      if (stream !== source) return;
      let payload: { type?: string; event?: BookEvent; seq?: number; epoch?: string };
      try {
        payload = JSON.parse((raw as Event & { data: string }).data) as typeof payload;
      } catch {
        return;
      }
      if (!payload || typeof payload !== "object") return;
      retryDelay = 800;

      if (payload.type === "ready" || payload.type === "resync") {
        epoch = payload.epoch;
        if (Number.isSafeInteger(payload.seq) && typeof payload.seq === "number" && payload.seq >= 0) {
          lastSeq = payload.seq;
        }
        if (payload.type === "resync") {
          invalidateApiCache("/api/deconstruct");
          for (const listener of listeners) listener.onResync?.();
        }
      } else if (
        payload.event &&
        Number.isSafeInteger(payload.event.seq) &&
        payload.event.seq > lastSeq &&
        isDeconstructEvent(payload.event)
      ) {
        lastSeq = payload.event.seq;
        invalidateApiCache("/api/deconstruct");
        for (const listener of listeners) listener.onEvent(payload.event);
      }
    });

    stream.addEventListener("ping", () => {
      retryDelay = 800;
    });

    stream.onerror = () => {
      if (stream !== source || closed) return;
      stream.close();
      source = null;
      void checkDeconstructSessionExpired().then((expired) => {
        if (closed) return;
        if (expired) {
          notifyUnauthorized();
          return;
        }
        retry = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 10_000);
      });
    };
  }

  type EventTargetLike = {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
    visibilityState?: string;
  };
  const win = globalThis as unknown as EventTargetLike & { document?: EventTargetLike };
  const doc = win.document;

  const reconnectNow = () => {
    if (closed || source) return;
    clearTimeout(retry);
    retryDelay = 800;
    connect();
  };
  const onVisible = () => {
    if (doc?.visibilityState === "visible") reconnectNow();
  };
  win.addEventListener?.("online", reconnectNow);
  doc?.addEventListener?.("visibilitychange", onVisible);

  connect();
  return {
    listeners,
    close() {
      closed = true;
      clearTimeout(retry);
      win.removeEventListener?.("online", reconnectNow);
      doc?.removeEventListener?.("visibilitychange", onVisible);
      source?.close();
    },
  };
}

export function subscribeDeconstructEvents(subscriber: DeconstructEventSubscriber): () => void {
  const connection = sharedConnection ?? connectDeconstruct(getDeviceId());
  sharedConnection = connection;
  connection.listeners.add(subscriber);
  return () => {
    connection.listeners.delete(subscriber);
    if (!connection.listeners.size && sharedConnection === connection) {
      sharedConnection = null;
      connection.close();
    }
  };
}

export function useDeconstructEvents(
  onEvent: (event: BookEvent) => void,
  options?: Omit<UseDeconstructEventsOptions, "onEvent">,
): void;
export function useDeconstructEvents(options: UseDeconstructEventsOptions): void;
export function useDeconstructEvents(
  onEventOrOptions: ((event: BookEvent) => void) | UseDeconstructEventsOptions,
  extraOptions?: Omit<UseDeconstructEventsOptions, "onEvent">,
): void {
  const options: UseDeconstructEventsOptions =
    typeof onEventOrOptions === "function"
      ? { onEvent: onEventOrOptions, ...extraOptions }
      : onEventOrOptions;

  const { onEvent, onResync, workId, enabled = true } = options;
  const latest = useRef({ onEvent, onResync, workId });
  useEffect(() => {
    latest.current = { onEvent, onResync, workId };
  }, [onEvent, onResync, workId]);

  useEffect(() => {
    if (!enabled) return;
    return subscribeDeconstructEvents({
      onEvent: (event) => {
        const targetWorkId = latest.current.workId;
        if (targetWorkId && event.data?.workId !== targetWorkId) return;
        latest.current.onEvent(event);
      },
      onResync: () => latest.current.onResync?.(),
    });
  }, [enabled]);
}
