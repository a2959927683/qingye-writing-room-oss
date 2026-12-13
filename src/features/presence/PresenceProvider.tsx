import {
  createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  useSyncExternalStore, type ReactNode,
} from "react";
import type { TextAnchor } from "../../../shared/types";
import { ApiError, getDeviceId } from "../../lib/api";
import { accountKey } from "../auth/account-storage";
import { fetchRestoreTarget, restoreRevision, type DeviceRestoreTarget } from "./presence-api";
import { PositionReporter, type PresenceLocation } from "./position-reporter";
import "./presence.css";

type SavedPosition = Extract<DeviceRestoreTarget, { kind: "position" }>;
type DraftUpdate = string | ((previous: string) => string);
type ActivePosition = { owner: symbol; location: PresenceLocation; anchor: TextAnchor | null };
type Drafts = Record<string, string>;

interface PresenceContextValue {
  restored: SavedPosition | null;
  enter(owner: symbol, location: PresenceLocation): void;
  leave(owner: symbol): void;
  reportAnchor(owner: symbol, anchor: TextAnchor): void;
  updateDraft(bookId: string, lineId: string, update: DraftUpdate): void;
  subscribeDraft(key: string, listener: () => void): () => void;
  readDraft(key: string): string;
}

const PresenceContext = createContext<PresenceContextValue | null>(null);
const DRAFT_PREFIX = "qingye-unsent-chat:";
const draftScope = (bookId: string, lineId: string) => `${bookId}:${lineId}`;

function readLocalDrafts(localDraftPrefix: string): { values: Drafts; readable: boolean } {
  try {
    const values: Drafts = {};
    let readable = true;
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith(localDraftPrefix)) continue;
      const value = localStorage.getItem(key);
      if (value === null || value.length > 8000) readable = false;
      else values[key.slice(localDraftPrefix.length)] = value;
    }
    return { values, readable };
  } catch {
    return { values: {}, readable: false };
  }
}

function sameLocation(a: PresenceLocation, b: PresenceLocation) {
  return a.bookId === b.bookId && a.lineId === b.lineId && a.view === b.view &&
    a.chapterId === b.chapterId && a.selectedCardId === b.selectedCardId;
}

function sameAnchor(a: TextAnchor | null, b: TextAnchor | null) {
  return a === b || (a !== null && b !== null && a.chapterId === b.chapterId &&
    a.quote === b.quote && a.before === b.before && a.after === b.after);
}

function errorMessage(error: unknown) {
  return error instanceof ApiError ? error.message : "上次的位置没有打开，请稍后再试。";
}

function offerText(target: DeviceRestoreTarget) {
  if (target.kind === "position" && target.chapterNumber !== null) {
    return `你在另一台设备上看到第 ${target.chapterNumber} 章，跳过去？`;
  }
  return "你在另一台设备上换了位置，跳过去？";
}

interface PresenceProviderProps {
  children: ReactNode;
  initialRestore: boolean;
  userId?: string;
  onRestore(target: DeviceRestoreTarget): void | Promise<void>;
}

export function PresenceProvider({ children, initialRestore, onRestore, userId }: PresenceProviderProps) {
  const localDraftPrefix = accountKey(DRAFT_PREFIX, userId);
  const [loadedDrafts] = useState(() => readLocalDrafts(localDraftPrefix));
  const draftRef = useRef(loadedDrafts.values);
  const draftListeners = useRef(new Map<string, Set<() => void>>());
  const active = useRef<ActivePosition | null>(null);
  const highestSeen = useRef("");
  const restoreRef = useRef(onRestore);
  const restoredRef = useRef<SavedPosition | null>(null);
  const [restored, setRestored] = useState<SavedPosition | null>(null);
  const offerRef = useRef<DeviceRestoreTarget | null>(null);
  const [offer, setOffer] = useState<DeviceRestoreTarget | null>(null);
  const busy = useRef(false);
  const [applying, setApplying] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [localError, setLocalError] = useState(loadedDrafts.readable ? null : "本机的未发送文字暂存读不了。");
  const [otherDraft, setOtherDraft] = useState<string | null>(null);
  const [reporter] = useState(() => new PositionReporter((position) => {
    highestSeen.current = position.updatedAt > highestSeen.current ? position.updatedAt : highestSeen.current;
  }, setSaveError));

  useLayoutEffect(() => { restoreRef.current = onRestore; }, [onRestore]);

  const capture = useCallback((current: ActivePosition, scrolling = false) => {
    const { location, anchor } = current;
    const key = draftScope(location.bookId, location.lineId);
    reporter.capture({ ...location, anchor, unsentChatText: draftRef.current[key] ?? "" }, scrolling);
  }, [reporter]);

  const subscribeDraft = useCallback((key: string, listener: () => void) => {
    const map = draftListeners.current;
    const listeners = map.get(key) ?? new Set<() => void>();
    listeners.add(listener);
    map.set(key, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) map.delete(key);
    };
  }, []);

  const readDraft = useCallback((key: string) => draftRef.current[key] ?? "", []);

  const storeDraft = useCallback((key: string, update: DraftUpdate) => {
    const previous = draftRef.current[key] ?? "";
    const next = typeof update === "string" ? update : update(previous);
    if (next === previous) return;
    draftRef.current = { ...draftRef.current, [key]: next };
    for (const listener of draftListeners.current.get(key) ?? []) listener();
    if (loadedDrafts.readable) {
      try {
        localStorage.setItem(localDraftPrefix + key, next);
        setLocalError(null);
      } catch {
        setLocalError("这台设备没能暂存未发送的文字，请等位置同步后再关闭页面。");
      }
    }
  }, [loadedDrafts.readable, localDraftPrefix]);

  const updateDraft = useCallback((bookId: string, lineId: string, update: DraftUpdate) => {
    storeDraft(draftScope(bookId, lineId), update);
    const current = active.current;
    if (current?.location.bookId === bookId && current.location.lineId === lineId) capture(current);
  }, [capture, storeDraft]);

  const enter = useCallback((owner: symbol, location: PresenceLocation) => {
    const last = restoredRef.current;
    const matchesRestore = last && sameLocation(last.position, location);
    const prior = active.current;
    const anchor = matchesRestore ? last.position.anchor : prior && sameLocation(prior.location, location) ? prior.anchor : null;
    const next = { owner, location, anchor };
    active.current = next;
    if (last && !matchesRestore && !busy.current) {
      restoredRef.current = null;
      setRestored(null);
    }
    capture(next);
  }, [capture]);

  const leave = useCallback((owner: symbol) => {
    if (active.current?.owner === owner) active.current = null;
  }, []);

  const reportAnchor = useCallback((owner: symbol, anchor: TextAnchor) => {
    const current = active.current;
    if (current?.owner !== owner || current.location.chapterId !== anchor.chapterId) return;
    current.anchor = anchor;
    capture(current, true);
  }, [capture]);

  const clearOffer = useCallback(() => {
    offerRef.current = null;
    setOffer(null);
  }, []);

  const apply = useCallback(async (target: DeviceRestoreTarget) => {
    if (busy.current) return;
    busy.current = true;
    reporter.pause();
    setApplying(true);
    setRestoreError(null);
    try {
      const position = target.kind === "position" ? target.position : null;
      if (position) {
        const key = draftScope(position.bookId, position.lineId);
        const own = draftRef.current[key];
        const sameDevice = position.deviceId === getDeviceId();
        if (!sameDevice && position.unsentChatText && own && own !== position.unsentChatText) {
          setOtherDraft(position.unsentChatText);
        } else if (position.unsentChatText && (sameDevice ? own === undefined : !own)) {
          storeDraft(key, position.unsentChatText);
        }
      }
      reporter.useAsBaseline(position?.deviceId === getDeviceId() ? position : null);
      restoredRef.current = target.kind === "position" ? target : null;
      setRestored(restoredRef.current);
      await restoreRef.current(target);
      if (position && active.current && sameLocation(active.current.location, position)) {
        active.current.anchor = position.anchor;
        capture(active.current);
      }
      clearOffer();
    } catch (error) {
      restoredRef.current = null;
      setRestored(null);
      setRestoreError(errorMessage(error));
    } finally {
      busy.current = false;
      setApplying(false);
      if (document.visibilityState !== "hidden") reporter.resume();
    }
  }, [capture, clearOffer, reporter, storeDraft]);

  useEffect(() => {
    let alive = true;
    let checking = false;
    let refreshPending = false;
    let ready = !initialRestore;
    const startingUrl = `${window.location.pathname}${window.location.search}`;
    const check = async (startup: boolean) => {
      if (checking || busy.current) return;
      checking = true;
      try {
        const next = await fetchRestoreTarget();
        if (!alive || document.visibilityState === "hidden") return;
        setRestoreError(null);
        const { deviceId, updatedAt } = restoreRevision(next);
        if (!updatedAt || updatedAt <= highestSeen.current) return;
        if (startup) {
          highestSeen.current = updatedAt;
          if (`${window.location.pathname}${window.location.search}` === startingUrl) await apply(next);
          return;
        }
        if (deviceId === getDeviceId()) {
          highestSeen.current = updatedAt;
          return;
        }
        const current = active.current;
        if (next.kind === "position" && current && sameLocation(current.location, next.position) &&
            sameAnchor(current.anchor, next.position.anchor) &&
            (draftRef.current[draftScope(next.position.bookId, next.position.lineId)] ?? "") === next.position.unsentChatText) {
          highestSeen.current = updatedAt;
          return;
        }

        if (!offerRef.current) {
          highestSeen.current = updatedAt;
          offerRef.current = next;
          setOffer(next);
        }
      } catch (error) {
        if (alive) setRestoreError(errorMessage(error));
      } finally {
        checking = false;
        if (alive && startup) {
          ready = true;
          if (document.visibilityState !== "hidden") reporter.resume();
        }

        if (alive && refreshPending) {
          refreshPending = false;
          foreground();
        }
      }
    };
    const foreground = () => {
      if (!alive || document.visibilityState === "hidden") return;
      if (checking) {
        refreshPending = true;
        return;
      }
      if (busy.current) return;
      void check(!ready).finally(() => {
        if (alive && !busy.current && document.visibilityState !== "hidden") reporter.resume();
      });
    };
    const leaving = () => {
      reporter.flush(true);
      reporter.pause();
    };
    const visibility = () => document.visibilityState === "hidden" ? leaving() : foreground();
    if (document.visibilityState !== "hidden") {
      if (initialRestore) void check(true);
      else reporter.resume();
    }
    window.addEventListener("focus", foreground);
    window.addEventListener("pageshow", foreground);
    window.addEventListener("pagehide", leaving);
    window.addEventListener("online", foreground);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      alive = false;
      reporter.pause();
      window.removeEventListener("focus", foreground);
      window.removeEventListener("pageshow", foreground);
      window.removeEventListener("pagehide", leaving);
      window.removeEventListener("online", foreground);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [apply, initialRestore, reporter]);

  const contextValue = useMemo<PresenceContextValue>(() => ({
    restored, enter, leave, reportAnchor, updateDraft, subscribeDraft, readDraft,
  }), [enter, leave, readDraft, reportAnchor, restored, subscribeDraft, updateDraft]);

  const message = localError ?? restoreError ?? saveError;
  return (
    <PresenceContext.Provider value={contextValue}>
      {children}
      {offer || message || otherDraft ? (
        <aside className="toast-region presence-region" aria-label="设备接力">
          {offer ? (
            <div className="toast is-info presence-notice">
              <span role="status">{offerText(offer)}</span>
              <div className="presence-actions">
                <button className="btn btn-sm btn-primary" type="button" disabled={applying}
                  onClick={() => void apply(offer)}>跳过去</button>
                <button className="btn btn-sm btn-quiet" type="button" disabled={applying}
                  onClick={clearOffer}>先留在这里</button>
              </div>
            </div>
          ) : null}
          {message ? (
            <div className="toast is-info presence-notice" role="status">
              <span>{message}</span>
              <div className="presence-actions">
                <button className="btn btn-sm btn-quiet" type="button" onClick={() => {
                  setLocalError(null);
                  setRestoreError(null);
                  setSaveError(null);
                }}>关闭</button>
              </div>
            </div>
          ) : null}
          {otherDraft ? (
            <div className="toast is-info presence-notice">
              <span>本机已有未发送的话。另一台设备的文字也保留在这里，可手动复制。</span>
              <textarea className="presence-other-draft" aria-label="另一台设备的未发送文字" readOnly value={otherDraft} />
              <button className="btn btn-sm btn-quiet" type="button" onClick={() => setOtherDraft(null)}>收起</button>
            </div>
          ) : null}
        </aside>
      ) : null}
    </PresenceContext.Provider>
  );
}

export function useReportPresence(location: PresenceLocation | null) {
  const context = useContext(PresenceContext);
  const owner = useRef(Symbol("presence"));
  const { bookId, lineId, view, chapterId, selectedCardId } = location ?? {};
  const enter = context?.enter;
  const leave = context?.leave;
  const report = context?.reportAnchor;
  useLayoutEffect(() => {
    if (!enter || !leave || !bookId || !lineId || !view || chapterId === undefined || selectedCardId === undefined) return;
    const marker = owner.current;
    enter(marker, { bookId, lineId, view, chapterId, selectedCardId });
    return () => leave(marker);
  }, [bookId, lineId, view, chapterId, selectedCardId, enter, leave]);

  const reportAnchor = useCallback((anchor: TextAnchor) => report?.(owner.current, anchor), [report]);
  const saved = context?.restored;
  const restored = location && saved && sameLocation(saved.position, location) ? saved : null;
  return { reportAnchor, restored };
}

export function usePresenceDraft(bookId: string, lineId: string) {
  const context = useContext(PresenceContext);
  const update = context?.updateDraft;
  const subscribeDraft = context?.subscribeDraft;
  const readDraft = context?.readDraft;
  const key = draftScope(bookId, lineId);
  const [standalone, setStandalone] = useState("");
  const subscribe = useCallback(
    (listener: () => void) => subscribeDraft ? subscribeDraft(key, listener) : () => undefined,
    [key, subscribeDraft],
  );
  const getSnapshot = useCallback(
    () => readDraft ? readDraft(key) : standalone,
    [key, readDraft, standalone],
  );
  const draft = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const setDraft = useCallback((next: DraftUpdate) => {
    if (update) update(bookId, lineId, next);
    else setStandalone(next);
  }, [bookId, lineId, update]);
  return [draft, setDraft] as const;
}
