import type { ChapterContent } from "../../shared/types";
import { accountKey } from "../features/auth/account-storage";
import { ApiError, api, jsonBody } from "./api";

export interface OfflineChapterKey {
  ownerId?: string;
  bookId: string;
  lineId: string;
  chapterId: string;
  editSessionId: string;
}

export interface OfflineChapterInput extends OfflineChapterKey {
  baseVersion: string;
  text: string;
}

export interface OfflineChapterSnapshot extends OfflineChapterInput {
  clientMutationId: string;
  updatedAt: number;
}

interface StoredChapter {
  key: string;
  latest: OfflineChapterSnapshot;
  sending?: OfflineChapterSnapshot;
}

export type OfflineIssueSnapshot = OfflineChapterSnapshot & { conflictLineId?: string };

export type OfflineFlushResult =
  | { status: "empty" }
  | { status: "saved"; chapter: ChapterContent; snapshot: OfflineChapterSnapshot }
  | { status: "network" | "conflict" | "line_deleted" | "error"; snapshot: OfflineIssueSnapshot; message: string };

type SendChapter = (snapshot: OfflineChapterSnapshot) => Promise<ChapterContent>;

const DATABASE = "qingye-offline";
const CHAPTERS = "chapter_edits";
let database: Promise<IDBDatabase> | null = null;
const localFlushes = new Map<string, Promise<OfflineFlushResult>>();

export const OFFLINE_SAVE_MESSAGE = "连不上服务器，输入已暂存在本机";
export const OFFLINE_READ_MESSAGE = "本机暂存读不了，请先复制这一章再继续";

export function createOfflineEditSessionId(): string {
  return randomId();
}

function randomId(): string {

  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) => value.toString(16).padStart(2, "0")).join("");
}

function keyOf(input: OfflineChapterKey): string {
  return accountKey(JSON.stringify([input.bookId, input.lineId, input.chapterId, input.editSessionId]), input.ownerId);
}

function openDatabase(): Promise<IDBDatabase> {
  if (database) return database;
  database = new Promise<IDBDatabase>((resolve, reject) => {
    if (!globalThis.indexedDB) {
      reject(new Error(OFFLINE_READ_MESSAGE));
      return;
    }
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(CHAPTERS, { keyPath: "key" });
    };
    request.onerror = request.onblocked = () => reject(new Error(OFFLINE_READ_MESSAGE));
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        database = null;
      };
      resolve(request.result);
    };
  }).catch((error: unknown) => {
    database = null;
    throw error;
  });
  return database;
}

function isValidSnapshot(value: unknown): value is OfflineChapterSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<OfflineChapterSnapshot>;
  return (
    (candidate.ownerId === undefined || typeof candidate.ownerId === "string") &&
    typeof candidate.bookId === "string" &&
    typeof candidate.lineId === "string" &&
    typeof candidate.chapterId === "string" &&
    typeof candidate.editSessionId === "string" &&
    typeof candidate.baseVersion === "string" &&
    typeof candidate.text === "string" &&
    typeof candidate.clientMutationId === "string" &&
    typeof candidate.updatedAt === "number" &&
    Number.isFinite(candidate.updatedAt)
  );
}

function isValidStoredChapter(value: unknown): value is StoredChapter {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<StoredChapter>;
  return (
    typeof candidate.key === "string" &&
    isValidSnapshot(candidate.latest) &&
    candidate.key === keyOf(candidate.latest) &&
    (candidate.sending === undefined || (isValidSnapshot(candidate.sending) && candidate.key === keyOf(candidate.sending)))
  );
}

async function editRecord<T>(
  key: string,
  update: (row: StoredChapter | undefined) => { row?: StoredChapter; result: T },
): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(CHAPTERS, "readwrite");
    const store = tx.objectStore(CHAPTERS);
    const read = store.get(key);
    let result: T;
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(new Error(OFFLINE_READ_MESSAGE));
    read.onsuccess = () => {
      const existing = isValidStoredChapter(read.result) ? read.result : undefined;
      const next = update(existing);
      result = next.result;
      if (next.row) store.put(next.row);
      else store.delete(key);
    };
  });
}

export function stashOfflineChapter(input: OfflineChapterInput): Promise<OfflineChapterSnapshot> {
  const key = keyOf(input);
  const mutation = { ...input, clientMutationId: randomId(), updatedAt: Date.now() };
  return editRecord(key, (row) => ({
    row: { key, latest: { ...mutation, baseVersion: row?.latest.baseVersion ?? mutation.baseVersion }, sending: row?.sending },
    result: mutation,
  }));
}

function chapterRange(bookId: string, ownerId?: string): IDBKeyRange {
  const prefix = accountKey("[" + JSON.stringify(bookId) + ",", ownerId);
  return IDBKeyRange.bound(prefix, prefix + "\uffff");
}

function readRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error(OFFLINE_READ_MESSAGE));
  });
}

export async function listOfflineChapters(bookId: string, ownerId?: string): Promise<OfflineChapterSnapshot[]> {
  const db = await openDatabase();
  const store = () => db.transaction(CHAPTERS, "readonly").objectStore(CHAPTERS);
  const rows: unknown[] = await readRequest(store().getAll(chapterRange(bookId, ownerId)));

  if (ownerId && await readRequest(store().count(chapterRange(bookId)))) {
    const match = await api<{ book: { id: string } }>(`/api/books/${encodeURIComponent(bookId)}`, {
      cache: "no-store",
    }).catch(() => null);
    if (match?.book?.id === bookId) rows.push(...await readRequest(store().getAll(chapterRange(bookId))));
  }
  return rows.filter(isValidStoredChapter).map((row) => row.latest).sort((a, b) => a.updatedAt - b.updatedAt);
}

async function sendChapter(snapshot: OfflineChapterSnapshot): Promise<ChapterContent> {
  const book = encodeURIComponent(snapshot.bookId);
  const chapterId = encodeURIComponent(snapshot.chapterId);
  const response = await api<{ chapter: ChapterContent }>("/api/books/" + book + "/chapters/" + chapterId, {
    method: "PUT",
    body: jsonBody({
      text: snapshot.text,
      baseVersion: snapshot.baseVersion,
      clientMutationId: snapshot.clientMutationId,
      editSessionId: snapshot.editSessionId,
      targetLineId: snapshot.lineId,
    }),
  });
  if (response?.chapter?.chapterId !== snapshot.chapterId || typeof response.chapter.version !== "string") {
    throw new Error("服务器没有确认这份正文已保存，本机仍保留暂存");
  }
  return response.chapter;
}

function failure(error: unknown, snapshot: OfflineChapterSnapshot): OfflineFlushResult {
  if (error instanceof ApiError) {
    if (error.code === "network") return { status: "network", snapshot, message: OFFLINE_SAVE_MESSAGE };
    if (error.code === "version_conflict") {
      const copy = error.details.copy as { lineId?: string } | undefined;
      return { status: "conflict", snapshot: { ...snapshot, conflictLineId: copy?.lineId }, message: error.message };
    }
    if (error.code === "target_line_deleted") return { status: "line_deleted", snapshot, message: error.message };
  }
  return { status: "error", snapshot, message: error instanceof Error ? error.message : "这份正文还没保存，本机仍保留暂存" };
}

async function sendQueued(key: string, send: SendChapter): Promise<OfflineFlushResult> {
  let last: OfflineFlushResult = { status: "empty" };
  while (true) {
    const pending = await editRecord(key, (row) => {
      if (!row) return { result: null };
      const sending = row.sending ?? row.latest;
      return { row: { ...row, sending }, result: sending };
    });
    if (!pending) return last;
    let saved: ChapterContent;
    try {
      saved = await send(pending);
    } catch (error) {

      const latest = await editRecord(key, (row) => ({ row, result: row?.latest ?? pending }));
      return failure(error, latest);
    }
    await editRecord(key, (row) => {
      if (!row || row.sending?.clientMutationId !== pending.clientMutationId) return { row, result: null };
      if (row.latest.clientMutationId === pending.clientMutationId) return { result: null };
      return {
        row: { key, latest: { ...row.latest, baseVersion: saved.version } },
        result: null,
      };
    });
    last = { status: "saved", chapter: saved, snapshot: pending };
  }
}

export function flushOfflineChapter(key: OfflineChapterKey, send: SendChapter = sendChapter): Promise<OfflineFlushResult> {
  const id = keyOf(key);
  const already = localFlushes.get(id);
  if (already) return already;
  const open = () => sendQueued(id, send);
  const run = Promise.resolve(globalThis.navigator?.locks?.request("qingye-chapter-" + id, open) ?? open()).finally(() => {
    localFlushes.delete(id);
  });
  localFlushes.set(id, run);
  return run;
}

export async function replayOfflineChapters(bookId: string, ownerId?: string): Promise<OfflineFlushResult[]> {
  const snapshots = await listOfflineChapters(bookId, ownerId);
  const results: OfflineFlushResult[] = [];
  for (const snapshot of snapshots) {
    const result = await flushOfflineChapter(snapshot);
    results.push(result);
    if (result.status === "network") break;
  }
  return results;
}

export async function discardOfflineChapter(snapshot: OfflineChapterSnapshot): Promise<boolean> {
  return editRecord(keyOf(snapshot), (row) => {
    const matches = row?.latest.clientMutationId === snapshot.clientMutationId;
    return { row: matches ? undefined : row, result: matches };
  });
}
