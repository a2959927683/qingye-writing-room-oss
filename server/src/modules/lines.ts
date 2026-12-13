import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import type {
  Chapter,
  CompareChapterDiff,
  Framework,
  LoreCard,
  VersionCompareResult,
} from "../../../shared/types.js";
import { countWords, textToParagraphs } from "../../../shared/text.js";
import type { DevicePosition, PresenceView } from "../../../shared/device-presence.js";
import type {
  ChapterEditDeparture, ForkedObject, StoryLine, StoryLineSummary,
} from "../../../shared/story-lines.js";
import {
  getCreatedRecord, getDb, insertCreatedRecord,
  type LineDeleteOpRow, type LineSessionRedirectRow, type LineStayOpRow, type ProposalAcceptOpRow, type StoryLineRow,
} from "../db.js";
import { AppError } from "../errors.js";
import { publish } from "./events.js";
import { getBookSettings } from "./books.js";
import {
  allChapters, chapterByIdOrThrow, finishChapter, markChapterDone, readFramework,
} from "./framework.js";
import {
  archiveChapterBody, cancelChapterActivity, chapterSaveReceipt, contentVersion, copyChapterWordCounts,
  isLargeChapterEdit, latestDeviceEdit, readChapterBody, trackChapterActivity,
  refreshChapterWordCount, writeChapterBody,
} from "./manuscript.js";
import {
  configureProposalLines, expireLineProposals, previewProposalBody,
  type ProposalLineHooks,
} from "./proposals.js";
import {
  copyMemoryRunLine, finishInheritedMemory, recoverInheritedMemory, transferChapterMemory,
  scheduleChapterMemory,
} from "./archivist.js";
import {
  assertBookId, assertChapterId, assertLineId, assertRequestId, changedBookPaths,
  commitBook, createLineWorktree, dirtyBookContentPaths, dirtyManuscriptPaths, effectiveBookLine,
  findLineOperationCommit, getStoredOfficialLineId, isLineActive, lineDir,
  isWhitelistBookPath, listCommitWhitelistFiles, MAIN_LINE, pathsChangedSince, readArchivedPath,
  readBookCommitFile, readBookFile, removeLineWorktree, resolveBookCommitRef,
  restoreBookPaths, snapshotBookPaths, withBookLock, type BookFileSnapshot,
} from "./storage.js";
import { currentHead, readFileIfExists } from "../git.js";
import { promises as fs } from "node:fs";

export interface LinePresence {
  setDeviceLine(bookId: string, deviceId: string, lineId: string, options?: {
    fromLineId?: string; chapterId?: string; view?: PresenceView;
  }): DevicePosition | null;
  migrateLinePositions(bookId: string, fromLineId: string, toLineId: string): DevicePosition[];
  publishDeviceLineChanged(position: DevicePosition, fromLineId: string): void;
}

let presence: LinePresence | undefined;

export function configureStoryLines(adapter?: LinePresence): void {
  presence = adapter;
  configureProposalLines({ chooseTarget, open: openProposalLine, rollback: rollbackProposalLine, finish: finishProposalLine });
}

function now(): string {
  return new Date().toISOString();
}

function nextLineId(): string {
  return "line_" + randomBytes(10).toString("hex");
}

function transaction<T>(work: () => T): T {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function rowFor(bookId: string, lineId: string): StoryLineRow | undefined {
  return getDb().prepare("SELECT * FROM lines WHERE book_id = ? AND id = ?")
    .get(assertBookId(bookId), assertLineId(lineId)) as StoryLineRow | undefined;
}

function activeRows(bookId: string): StoryLineRow[] {
  return getDb().prepare("SELECT * FROM lines WHERE book_id = ? AND deleted_at IS NULL ORDER BY created_at, id")
    .all(assertBookId(bookId)) as unknown as StoryLineRow[];
}

function asLine(row: StoryLineRow): StoryLine {
  return {
    id: row.id, bookId: row.book_id, name: row.name, sourceLineId: row.source_line_id,
    sourceCommit: row.source_commit, forkChapterId: row.fork_chapter_id,
    createdAt: row.created_at, updatedAt: row.updated_at, deletedAt: row.deleted_at,
  };
}

export function initializeStoryLine(bookId: string, createdAt: string): void {
  getDb().prepare(`
    INSERT INTO lines (book_id,id,name,created_at,updated_at) VALUES (?,?,'主线',?,?)
    ON CONFLICT(book_id,id) DO NOTHING
  `).run(assertBookId(bookId), MAIN_LINE, createdAt, createdAt);
}

async function ensureInitialLine(bookId: string): Promise<void> {
  if (!rowFor(bookId, MAIN_LINE)) initializeStoryLine(bookId, (await readBookFile(bookId, MAIN_LINE)).createdAt);
}

export type StoryLineListEntry = StoryLineSummary & { sourceLineName?: string; forkChapterNumber?: number };

export async function listStoryLines(bookId: string): Promise<StoryLineListEntry[]> {

  await ensureInitialLine(bookId);
  const officialId = getStoredOfficialLineId(bookId);
  return Promise.all(activeRows(bookId).map(async (row) => {
    const chapters = allChapters(await readFramework(bookId, row.id));
    const chapterNumber = row.fork_chapter_id && chapters.findIndex(({ id }) => id === row.fork_chapter_id) + 1;
    return {
      ...asLine(row),
      sourceLineName: row.source_line_id ? rowFor(bookId, row.source_line_id)?.name : undefined,
      forkChapterNumber: chapterNumber || undefined,
      doneChapterCount: chapters.filter(({ status }) => status === "done").length,
      isOfficial: officialId === row.id,
    };
  }));
}

function activeRow(bookId: string, lineId: string): StoryLineRow {
  const row = rowFor(bookId, lineId);
  if (!row || row.deleted_at) throw new AppError("target_line_deleted", "这条剧情线已删除，暂存正文仍留在本机", 409);
  return row;
}

function moveDevice(bookId: string, fromLineId: string, toLineId: string, deviceId?: string | null, chapterId?: string): void {
  if (!deviceId) return;
  const position = presence?.setDeviceLine(bookId, deviceId, toLineId, {
    fromLineId, chapterId, view: chapterId ? "write" : undefined,
  });
  if (position) presence?.publishDeviceLineChanged(position, fromLineId);
}

export async function switchStoryLine(bookId: string, lineId: string, deviceId?: string): Promise<StoryLine> {
  return withBookLock(bookId, async () => {
    await ensureInitialLine(bookId);
    const row = activeRow(bookId, lineId);
    if (!presence) throw new AppError("line_position_unavailable", "暂时无法切换剧情线，请稍后再试", 503);
    if (deviceId) {
      const from = effectiveBookLine(bookId, deviceId) ?? MAIN_LINE;
      const position = presence.setDeviceLine(bookId, deviceId, lineId);
      if (position && from !== lineId) presence.publishDeviceLineChanged(position, from);
    }
    return asLine(row);
  });
}

export async function renameStoryLine(bookId: string, lineId: string, name: string): Promise<StoryLine> {
  return withBookLock(bookId, async () => {
    await ensureInitialLine(bookId);
    const old = activeRow(bookId, lineId);
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed || trimmed.length > 80 || /[\r\n]/.test(trimmed)) {
      throw new AppError("invalid_line_name", "剧情线名请填 1 到 80 个字，不能换行", 400);
    }
    if (old.name === trimmed) return asLine(old);
    getDb().prepare("UPDATE lines SET name = ?, updated_at = ? WHERE book_id = ? AND id = ?")
      .run(trimmed, now(), bookId, lineId);
    const line = asLine(activeRow(bookId, lineId));
    publish(bookId, "line", { action: "renamed", line, lineId }, { type: "book" });
    return line;
  });
}

function bodyPath(chapterId: string): string {
  return "manuscript/" + assertChapterId(chapterId) + ".txt";
}

function chapterOfPath(file: string): string | undefined {
  return /^manuscript\/(ch_[a-z0-9]+)\.txt$/.exec(file)?.[1];
}

async function headOf(bookId: string, lineId: string): Promise<string> {
  const head = await currentHead(lineDir(bookId, lineId));
  if (!head) throw new AppError("line_archive_missing", "这条剧情线的存档读不了，请保留原稿", 500);
  return head;
}

type StoredForkObject = Omit<ForkedObject, "kind"> & { kind: ForkedObject["kind"] | "memory" | "file" };

function fileVersion(content: string | null): string | null {
  return content === null ? null : createHash("sha256").update(content).digest("hex");
}

function objectKind(file: string): StoredForkObject["kind"] {
  if (chapterOfPath(file)) return "manuscript";
  if (file.startsWith("lore/")) return "lore";
  if (file === "framework.json") return "framework";
  if (file === "book-settings.json") return "book_settings";
  if (file.startsWith("memory/")) return "memory";
  return "file";
}

function parseStored<T>(raw: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new AppError("line_recovery_corrupt", "剧情线操作记录读不了，请保留两条线的原稿", 500);
  }
}

async function describeFork(
  bookId: string, source: string, target: string, commit: string, paths: string[],
): Promise<StoredForkObject[]> {
  const snapshots = await snapshotBookPaths(bookId, target, paths);
  return Promise.all(snapshots.map(async ({ path, content }) => ({
    kind: objectKind(path), id: chapterOfPath(path) ?? path, path,
    baseVersion: fileVersion(await readArchivedPath(bookId, source, commit, path)),
    forkedVersion: fileVersion(content),
  })));
}

interface ManualFork {
  bookId: string;
  source: string;
  target: string;
  chapterId: string;
  number: number;
  commit: string;
  edited: string;
  deviceId?: string;
  editSessionId?: string;
  markDone?: boolean;
}

interface ChapterEdit {
  bookId: string;
  lineId: string;
  chapterId: string;
  deviceId?: string;
  editSessionId?: string;
}

interface ChapterEditDecision {
  action: "small" | "archive" | "fork";
  baseline: string | null;
  head: string;
  number: number;
}

async function chapterEditDecision(context: ChapterEdit, edited: string): Promise<ChapterEditDecision> {
  const { bookId, lineId, chapterId } = context;
  const framework = await readFramework(bookId, lineId);
  chapterByIdOrThrow(framework, chapterId);
  const chapters = allChapters(framework);
  const number = chapters.findIndex((chapter) => chapter.id === chapterId) + 1;
  const head = await headOf(bookId, lineId);
  const baseline = await readArchivedPath(bookId, lineId, head, bodyPath(chapterId));
  const { largeEditThreshold } = await getBookSettings(bookId, lineId);
  const large = isLargeChapterEdit(baseline ?? "", edited, largeEditThreshold);
  const action = !large ? "small" : chapters.slice(number).some(({ status }) => status === "done") ? "fork" : "archive";
  return { action, baseline, head, number };
}

async function storeSmallEdits(bookId: string, source: string, exclude: ReadonlySet<string>): Promise<string> {
  const paths = (await dirtyManuscriptPaths(bookId, source)).filter((file) => !exclude.has(file));
  const head = await headOf(bookId, source);
  const threshold = (await getBookSettings(bookId, source)).largeEditThreshold;
  const small = (await Promise.all((await snapshotBookPaths(bookId, source, paths)).map(async ({ path, content }) => {
    const old = await readArchivedPath(bookId, source, head, path);
    return old !== null && !isLargeChapterEdit(old, content ?? "", threshold) ? path : null;
  }))).filter((file): file is string => file !== null);
  if (small.length) await commitBook(bookId, small, "开线前存档", source);
  return headOf(bookId, source);
}

function registerFork(
  operation: ManualFork, objects: StoredForkObject[], version?: string,
): StoryLine {
  const { bookId, source, target, chapterId, number, commit, editSessionId } = operation;
  const at = now();
  const date = at.slice(5, 16).replace("T", " ");
  const row = rowFor(bookId, target);
  if (row) return asLine(row);
  getDb().prepare(`
    INSERT INTO lines (book_id,id,name,source_line_id,source_commit,fork_chapter_id,forked_objects_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(bookId, target, "第 " + number + " 章改写 · " + date, source, commit, chapterId, JSON.stringify(objects), at, at);
  if (editSessionId && version !== undefined) {
    getDb().prepare(`
      INSERT INTO line_session_redirects (book_id,source_line_id,chapter_id,edit_session_id,opened_line_id,target_base_version,created_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING
    `).run(bookId, source, chapterId, editSessionId, target, version, at);
  }
  return asLine(activeRow(bookId, target));
}

function emitFork(line: StoryLine): void {
  publish(line.bookId, "line", {
    action: "opened", lineId: line.id, line, chapterId: line.forkChapterId, sourceLineId: line.sourceLineId,
  }, { type: "book" });
}

function emitFiles(bookId: string, lineId: string, paths: string[]): void {
  const emitted = new Set<string>();
  for (const path of paths) {
    const kind = objectKind(path);
    const chapterId = chapterOfPath(path);
    if (kind === "manuscript") publish(bookId, "manuscript", { lineId, chapterId });
    else if (!emitted.has(kind)) {
      emitted.add(kind);
      if (kind === "framework" || kind === "lore" || kind === "memory") publish(bookId, kind, { lineId });
      if (kind === "book_settings") publish(bookId, "settings", { lineId });
    }
  }
}

async function restoreSourceChapters(bookId: string, source: string, commit: string, paths: string[]): Promise<void> {
  const chapters = paths.filter((file) => chapterOfPath(file));
  const originals = await Promise.all(chapters.map(async (path) => ({
    path, content: await readArchivedPath(bookId, source, commit, path),
  })));
  await restoreBookPaths(bookId, source, originals);
  for (const path of chapters) await refreshChapterWordCount(bookId, chapterOfPath(path)!, source);
  emitFiles(bookId, source, chapters);
}

async function forkManually(operation: ManualFork): Promise<{ line: StoryLine; archive: string | null }> {
  const { bookId, source, target, chapterId, commit, edited, markDone } = operation;
  await createLineWorktree(bookId, target, commit);
  const paths = [bodyPath(chapterId), ...(markDone ? ["framework.json"] : [])];
  const marker = "[line-open:" + target + "]";
  let archive = await findLineOperationCommit(bookId, target, marker);
  if (!archive) {
    await writeChapterBody(bookId, chapterId, edited, target);
    if (markDone) {

      await markChapterDone(bookId, chapterId, target);
    }
    archive = await commitBook(bookId, paths, "大改开线 " + marker, target);
  }
  const registered = rowFor(bookId, target);
  if (registered) {
    moveDevice(bookId, source, target, operation.deviceId, chapterId);
    finishInheritedMemory(bookId, target);
    getDb().prepare("DELETE FROM created_records WHERE request_id = ? AND kind = 'line_open_intent'").run(target);
    return { line: asLine(registered), archive };
  }
  const objects = await describeFork(bookId, source, target, commit, paths);

  if ((await readChapterBody(bookId, chapterId, source)).text === edited) {
    await restoreSourceChapters(bookId, source, commit, paths);
  }
  const excluded = (await dirtyManuscriptPaths(bookId, source)).flatMap((file) => chapterOfPath(file) ?? []);
  const line = transaction(() => {
    copyChapterWordCounts(bookId, source, target, [...excluded, chapterId]);
    const line = registerFork(operation, objects, contentVersion(edited));
    copyMemoryRunLine(bookId, source, target, [chapterId]);
    return line;
  });
  moveDevice(bookId, source, target, operation.deviceId, chapterId);
  finishInheritedMemory(bookId, target);
  getDb().prepare("DELETE FROM created_records WHERE request_id = ? AND kind = 'line_open_intent'").run(target);
  emitFork(line);
  publish(bookId, "archive", { lineId: target, archive, reason: "大改开线" });
  return { line, archive };
}

async function openManualLine(context: ChapterEdit, edited: string, number: number, markDone = false) {
  const { bookId, lineId: source, chapterId } = context;
  await ensureInitialLine(bookId);
  const db = getDb();
  const pending = db.prepare(`
    SELECT result_json FROM created_records WHERE kind = 'line_open_intent' AND book_id = ? AND line_id = ?
      AND json_extract(result_json,'$.chapterId') = ? AND json_extract(result_json,'$.edited') = ?
  `).get(bookId, source, chapterId, edited);
  if (pending) return forkManually(parseStored<ManualFork>(String(pending.result_json)));
  const target = nextLineId();
  const commit = await storeSmallEdits(bookId, source, new Set([bodyPath(chapterId)]));
  const operation: ManualFork = { ...context, source, target, number, commit, edited, markDone };
  insertCreatedRecord({
    request_id: target, book_id: bookId, line_id: source, kind: "line_open_intent",
    result_json: JSON.stringify(operation), created_at: now(),
  });
  return forkManually(operation);
}

async function archiveManualChange(context: ChapterEdit): Promise<{ lineId: string; archive: string | null; openedLine?: StoryLine }> {
  const { bookId, lineId, chapterId } = context;
  const edited = (await readChapterBody(bookId, chapterId, lineId)).text;
  const decision = await chapterEditDecision(context, edited);
  if (decision.action === "fork") {
    const { archive, line } = await openManualLine(context, edited, decision.number);
    return { lineId: line.id, archive, openedLine: line };
  }
  if (decision.action === "archive") {
    const archive = await archiveChapterBody(bookId, chapterId, "手改存档", lineId);
    scheduleChapterMemory(bookId, lineId, chapterId, { force: true });
    publish(bookId, "archive", { lineId, archive, reason: "手改存档" });
    return { lineId, archive };
  }
  return { lineId, archive: null };
}

// The caller holds the book lock. Committing the whole tree before deciding this
// would advance HEAD and erase the baseline used by automatic line creation.
export async function prepareArchiveTarget(
  bookId: string, lineId: string,
  input: { chapterId?: string; version?: string; editSessionId?: string; clientMutationId?: string },
  deviceId: string | undefined, restoring: boolean,
): Promise<string> {
  const { chapterId, version, editSessionId, clientMutationId } = input;
  const stale = () => new AppError("archive_stale", "正文或剧情线已变化，请核对后再试", 409);
  if (effectiveBookLine(bookId, deviceId) !== lineId) throw stale();
  if (chapterId) {
    const current = await readChapterBody(bookId, chapterId, lineId);
    if (!version || current.version !== version || resolveChapterSaveTarget(bookId, lineId, chapterId, editSessionId).target !== lineId) {
      throw stale();
    }
    if (clientMutationId) {
      const receipt = chapterSaveReceipt(clientMutationId);
      if (!receipt || receipt.bookId !== bookId || receipt.lineId !== lineId || receipt.editSessionId !== editSessionId ||
          receipt.chapter.chapterId !== chapterId || receipt.chapter.version !== version) throw stale();
    }
  }

  // An older client or another device may also have left a substantial change
  // on this line. Never silently absorb it into a manual archive or a safety save.
  const dirty = await dirtyManuscriptPaths(bookId, lineId);
  let fork: { text: string; number: number } | null = null;
  for (const file of dirty) {
    const id = chapterOfPath(file);
    if (!id) continue;
    const { text } = await readChapterBody(bookId, id, lineId);
    const decision = await chapterEditDecision({ bookId, lineId, chapterId: id }, text);
    if (decision.action !== "fork") continue;
    if (id !== chapterId || restoring) {
      throw new AppError("archive_fork_required", `第${decision.number}章有涉及后续完稿的大改，请先在该章手动存档并确认剧情线`, 409);
    }
    fork = { text, number: decision.number };
  }
  if (!fork || !chapterId) return lineId;
  const active = latestDeviceEdit(bookId, lineId, deviceId, chapterId);
  const { line } = await openManualLine({ bookId, lineId, chapterId, deviceId, editSessionId: editSessionId ?? active?.editSessionId }, fork.text, fork.number);
  if (active) cancelChapterActivity(active);
  return line.id;
}

export async function finishChapterOnLine(
  bookId: string, lineId: string, chapterId: string, deviceId?: string,
): Promise<{ chapter: Chapter; archive: string | null; number: number; lineId: string; openedLine?: StoryLine }> {
  return withBookLock(bookId, async () => {
    await ensureInitialLine(bookId);
    activeRow(bookId, lineId);
    const context = { bookId, lineId, chapterId, deviceId };
    const edited = (await readChapterBody(bookId, chapterId, lineId)).text;
    if (!edited.trim()) throw new AppError("empty_chapter", "这一章还没有正文，先写一点再标为写完", 400);
    const decision = await chapterEditDecision(context, edited);
    if (decision.action === "fork") {
      const activeEdit = latestDeviceEdit(bookId, lineId, deviceId, chapterId);
      const { archive, line } = await openManualLine({ ...context, editSessionId: activeEdit?.editSessionId }, edited, decision.number, true);
      const chapter = chapterByIdOrThrow(await readFramework(bookId, line.id), chapterId);
      return { chapter, archive, number: decision.number, lineId: line.id, openedLine: line };
    }
    const result = await finishChapter(bookId, chapterId, lineId);
    scheduleChapterMemory(bookId, lineId, chapterId, { force: decision.action === "archive" });
    return { ...result, lineId };
  });
}

async function chooseTarget({ bookId, lineId, items, noFork }: Parameters<ProposalLineHooks["chooseTarget"]>[0]) {
  const chapters = new Map<string, string>();
  for (const item of items) {
    if (!["chapter_body", "chapter_draft", "chapter"].includes(item.targetKind)) continue;
    if (item.targetKind === "chapter" && item.operation !== "delete") continue;
    const before = chapters.get(item.targetId) ?? (await readChapterBody(bookId, item.targetId, lineId)).text;
    chapters.set(item.targetId, noFork ? before : previewProposalBody(before, item));
  }
  for (const [chapterId, text] of chapters) {
    if ((await chapterEditDecision({ bookId, lineId, chapterId }, text)).action === "fork") {
      return { lineId: nextLineId(), chapterId };
    }
  }
  return null;
}

function acceptancePaths(operation: ProposalAcceptOpRow): string[] {
  return parseStored<{ files: BookFileSnapshot[] }>(operation.snapshot_json).files.map(({ path }) => path);
}

async function openProposalLine(operation: ProposalAcceptOpRow): Promise<void> {
  const { book_id: bookId, line_id: source, target_line_id: target } = operation;
  await ensureInitialLine(bookId);
  const paths = acceptancePaths(operation);
  const commit = await storeSmallEdits(bookId, source, new Set(paths));
  await createLineWorktree(bookId, target, commit);
  for (const path of paths) {
    const chapterId = chapterOfPath(path);
    if (!chapterId) continue;
    const current = await readChapterBody(bookId, chapterId, source);
    const base = await readChapterBody(bookId, chapterId, target);
    if (current.version !== base.version) await writeChapterBody(bookId, chapterId, current.text, target);
  }
}

async function rollbackProposalLine(operation: ProposalAcceptOpRow): Promise<void> {
  await removeLineWorktree(operation.book_id, operation.target_line_id, false);
}

async function finishProposalLine(operation: ProposalAcceptOpRow): Promise<void> {
  const { book_id: bookId, line_id: source, target_line_id: target, device_id: deviceId } = operation;
  const existing = rowFor(bookId, target);
  if (existing) {
    if (!existing.deleted_at) {
      moveDevice(bookId, source, target, deviceId, existing.fork_chapter_id ?? undefined);
      finishInheritedMemory(bookId, target);
    }
    return;
  }
  const paths = acceptancePaths(operation);
  const chapterIds = paths.map(chapterOfPath).filter((chapterId): chapterId is string => Boolean(chapterId));
  const chapterId = parseStored<{ forkChapterId?: string }>(operation.snapshot_json).forkChapterId ?? chapterIds[0];
  if (!chapterId) throw new AppError("line_fork_chapter_missing", "找不到这次开线对应的章节", 500);
  const sourceHead = await headOf(bookId, source);
  const number = allChapters(await readFramework(bookId, source)).findIndex((entry) => entry.id === chapterId) + 1;
  const objects = await describeFork(bookId, source, target, sourceHead, paths);
  await restoreSourceChapters(bookId, source, sourceHead, paths);
  const activeEdit = latestDeviceEdit(bookId, source, deviceId ?? undefined, chapterId);
  const edited = (await readChapterBody(bookId, chapterId, target)).text;
  const descriptor: ManualFork = {
    bookId, source, target, chapterId, number, commit: sourceHead, edited,
    editSessionId: activeEdit?.editSessionId,
  };
  const excluded = (await dirtyManuscriptPaths(bookId, source)).flatMap((file) => chapterOfPath(file) ?? []);
  const line = transaction(() => {
    copyChapterWordCounts(bookId, source, target, [...excluded, ...chapterIds]);
    const line = registerFork(descriptor, objects, contentVersion(edited));
    copyMemoryRunLine(bookId, source, target, chapterIds);
    return line;
  });
  moveDevice(bookId, source, target, deviceId, chapterId);
  finishInheritedMemory(bookId, target);
  emitFork(line);
}

export function resolveChapterSaveTarget(bookId: string, lineId: string, chapterId: string, editSessionId?: string) {
  const redirect = editSessionId ? getDb().prepare(`
    SELECT * FROM line_session_redirects WHERE book_id = ? AND source_line_id = ? AND chapter_id = ? AND edit_session_id = ?
  `).get(bookId, lineId, chapterId, editSessionId) as LineSessionRedirectRow | undefined : undefined;
  const target = redirect?.opened_line_id ?? lineId;
  if (!isLineActive(bookId, target)) {
    throw new AppError("target_line_deleted", "原来的剧情线已删除，暂存正文仍留在本机", 409);
  }
  return { target, redirect };
}

export async function completeRedirectedSave(redirect: LineSessionRedirectRow, version: string): Promise<void> {
  const { book_id: bookId, opened_line_id: lineId, chapter_id: chapterId } = redirect;
  const archive = await archiveChapterBody(bookId, chapterId, "断网稿补存", lineId);
  const row = activeRow(bookId, lineId);
  const objects = parseStored<StoredForkObject[]>(row.forked_objects_json);
  const file = objects.find(({ path }) => path === bodyPath(chapterId));
  if (file) file.forkedVersion = fileVersion((await readChapterBody(bookId, chapterId, lineId)).text);
  transaction(() => {
    getDb().prepare("UPDATE lines SET forked_objects_json = ?,updated_at = ? WHERE book_id = ? AND id = ?")
      .run(JSON.stringify(objects), now(), bookId, lineId);
    getDb().prepare(`
      UPDATE line_session_redirects SET target_base_version = ?
      WHERE book_id = ? AND source_line_id = ? AND chapter_id = ? AND edit_session_id = ?
    `).run(version, bookId, redirect.source_line_id, chapterId, redirect.edit_session_id);
  });
  scheduleChapterMemory(bookId, lineId, chapterId, { force: true });
  publish(bookId, "archive", { lineId, archive, reason: "断网稿补存" });
}

function departureId(bookId: string, departure: Pick<ChapterEditDeparture, "targetLineId" | "chapterId" | "editSessionId">): string {
  const key = [bookId, departure.targetLineId, departure.chapterId, departure.editSessionId].join("/");
  return "departure_" + createHash("sha256").update(key).digest("hex");
}

export interface ChapterDepartureResult {
  lineId: string;
  archive: string | null;
  openedLine?: StoryLine;
  waitingForSave?: boolean;
}

export async function departChapter(
  bookId: string, departure: ChapterEditDeparture, deviceId?: string,
): Promise<ChapterDepartureResult> {
  const { chapterId, targetLineId: lineId, editSessionId, clientMutationId, version } = departure;
  assertChapterId(chapterId);
  assertRequestId(editSessionId);
  assertRequestId(clientMutationId);
  return withBookLock(bookId, async () => {
    const { target, redirect } = resolveChapterSaveTarget(bookId, lineId, chapterId, editSessionId);
    if (redirect) return { lineId: target, archive: null, openedLine: asLine(activeRow(bookId, target)) };
    const key = departureId(bookId, departure);
    getDb().prepare(`
      INSERT INTO created_records (request_id,book_id,line_id,kind,result_json,created_at)
      VALUES (?,?,?,'chapter_departure',?,?) ON CONFLICT(request_id) DO UPDATE SET result_json = excluded.result_json
    `).run(key, bookId, lineId, JSON.stringify({ ...departure, deviceId }), now());
    const current = await readChapterBody(bookId, chapterId, lineId);
    const receipt = chapterSaveReceipt(clientMutationId);

    if (current.version !== version || (receipt && receipt.chapter.version !== version)) {
      return { lineId, archive: null, waitingForSave: true };
    }
    const active = latestDeviceEdit(bookId, lineId, deviceId, chapterId);
    if (active?.editSessionId === editSessionId) cancelChapterActivity(active);
    return archiveManualChange({ bookId, lineId, chapterId, editSessionId, deviceId });
  });
}

export async function afterChapterSave(
  bookId: string, departure: ChapterEditDeparture, deviceId?: string,
): Promise<string> {
  const { targetLineId: lineId } = departure;
  const previous = getCreatedRecord(departureId(bookId, departure));
  if (previous) {
    const saved = parseStored<ChapterEditDeparture & { deviceId?: string }>(previous.result_json);
    if (saved.clientMutationId === departure.clientMutationId || chapterSaveReceipt(saved.clientMutationId)) {
      return (await departChapter(bookId, departure, deviceId ?? saved.deviceId)).lineId;
    }
  }
  if (deviceId) trackChapterActivity(bookId, departure, deviceId);
  return lineId;
}

function deletionFor(bookId: string, lineId: string): LineDeleteOpRow | undefined {
  return getDb().prepare("SELECT * FROM line_delete_ops WHERE book_id = ? AND line_id = ? ORDER BY rowid DESC LIMIT 1")
    .get(bookId, lineId) as LineDeleteOpRow | undefined;
}

function markDelete(operation: LineDeleteOpRow, status: LineDeleteOpRow["status"]): void {
  operation.status = status;
  getDb().prepare("UPDATE line_delete_ops SET status = ?, updated_at = ?, device_ids_json = ? WHERE op_id = ?")
    .run(status, now(), operation.device_ids_json, operation.op_id);
}

async function applyDeletion(operation: LineDeleteOpRow): Promise<string> {
  const { book_id: bookId, line_id: lineId, fallback_line_id: fallback } = operation;
  if (operation.status === "deleting") {
    const paths = await dirtyBookContentPaths(bookId, lineId);
    if (paths.length) await commitBook(bookId, paths, "删除前存档 [line-delete:" + operation.op_id + "]", lineId);
    markDelete(operation, "archived");
  }
  if (operation.status === "archived" || operation.status === "marked") {
    const positions = transaction(() => {
      getDb().prepare("UPDATE lines SET deleted_at = COALESCE(deleted_at,?) WHERE book_id = ? AND id = ?")
        .run(now(), bookId, lineId);
      expireLineProposals(bookId, lineId);
      const moves = presence?.migrateLinePositions(bookId, lineId, fallback) ?? [];
      const alreadyMoved = parseStored<string[]>(operation.device_ids_json);
      operation.device_ids_json = JSON.stringify([...new Set([...alreadyMoved, ...moves.map(({ deviceId }) => deviceId)])]);
      markDelete(operation, "marked");
      return moves;
    });
    for (const position of positions) presence?.publishDeviceLineChanged(position, lineId);
    publish(bookId, "line", { action: "deleted", lineId }, { type: "book" });
    await removeLineWorktree(bookId, lineId, true);
    markDelete(operation, "done");
  }
  return fallback;
}

async function beginDelete(bookId: string, lineId: string, forcedFallback?: string): Promise<string> {
  const existing = deletionFor(bookId, lineId);
  if (existing && (existing.status !== "done" || !isLineActive(bookId, lineId))) return applyDeletion(existing);
  activeRow(bookId, lineId);
  const fallback = forcedFallback ?? (getDb().prepare(`
    SELECT l.id FROM lines l
    WHERE l.book_id = ? AND l.id <> ? AND l.deleted_at IS NULL
    ORDER BY (SELECT MAX(p.updated_at) FROM device_presence p WHERE p.book_id = l.book_id AND p.line_id = l.id) DESC,
      l.updated_at DESC, l.created_at DESC, l.id ASC LIMIT 1
  `).get(bookId, lineId)?.id as string | undefined);
  if (!fallback) throw new AppError("last_story_line", "这本书至少要保留一条剧情线", 409);
  activeRow(bookId, fallback);
  const operation: LineDeleteOpRow = {
    op_id: "delete_" + randomBytes(10).toString("hex"), book_id: bookId, line_id: lineId,
    fallback_line_id: fallback, pre_archive_head: await headOf(bookId, lineId), status: "deleting",
    device_ids_json: "[]", created_at: now(), updated_at: now(),
  };
  getDb().prepare(`
    INSERT INTO line_delete_ops
    (op_id,book_id,line_id,fallback_line_id,pre_archive_head,status,device_ids_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)
  `).run(operation.op_id, bookId, lineId, fallback, operation.pre_archive_head, operation.status,
    operation.device_ids_json, operation.created_at, operation.updated_at);
  return applyDeletion(operation);
}

export async function deleteStoryLine(bookId: string, lineId: string, confirmed: boolean) {
  if (confirmed !== true) throw new AppError("line_delete_confirmation", "删除剧情线前请再确认一次", 409);
  return withBookLock(bookId, async () => {
    await ensureInitialLine(bookId);
    return { lineId, fallbackLineId: await beginDelete(bookId, lineId) };
  });
}

function setStay(operation: LineStayOpRow, status: LineStayOpRow["status"], conflicts?: string[]): void {
  operation.status = status;
  if (conflicts) operation.conflict_json = JSON.stringify(conflicts);
  if (status === "done") operation.conflict_json = null;
  getDb().prepare("UPDATE line_stay_ops SET status = ?, conflict_json = ?, updated_at = ? WHERE op_id = ?")
    .run(status, operation.conflict_json, now(), operation.op_id);
}

function mergeFrameworkContent(base: string, current: string, forked: string): string | null {
  const baseline = parseStored<Framework>(base);
  const source = parseStored<Framework>(current);
  const target = parseStored<Framework>(forked);
  const layout = (value: Framework) => value.parts.map(({ id, chapters }) => [id, chapters.map((chapter) => chapter.id)]);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  if (!same(layout(baseline), layout(target))) return null;
  const currentChapters = new Map(allChapters(source).map((chapter) => [chapter.id, chapter]));
  for (const [p, original] of baseline.parts.entries()) {
    const replacement = target.parts[p]!;
    const { chapters: originalChapters, ...originalPart } = original;
    const { chapters: nextChapters, ...nextPart } = replacement;
    if (!same(originalPart, nextPart)) {
      const owner = source.parts.find(({ id }) => id === originalPart.id);
      if (!owner) return null;
      const { chapters: _, ...existingPart } = owner;
      if (!same(originalPart, existingPart)) return null;
      Object.assign(owner, nextPart);
    }
    for (const [c, originalChapter] of originalChapters.entries()) {
      const nextChapter = nextChapters[c]!;
      if (same(originalChapter, nextChapter)) continue;
      const chapter = currentChapters.get(originalChapter.id);
      if (!chapter || !same(originalChapter, chapter)) return null;
      Object.assign(chapter, nextChapter);
    }
  }
  return JSON.stringify(source, null, 2) + "\n";
}

type StayPlan = {
  before: BookFileSnapshot[];
  after: BookFileSnapshot[];
  forkDigest?: string;
};

function stayDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// Include new and uncommitted files as well as those recorded when the line
// opened. Keep generated memory out unless it was an explicit proposal change.
async function forkSnapshot(operation: LineStayOpRow) {
  const { book_id: bookId, new_line_id: target } = operation;
  const branch = activeRow(bookId, target);
  const objects = parseStored<StoredForkObject[]>(operation.forked_objects_json);
  const extras = [
    ...await dirtyBookContentPaths(bookId, target),
    ...(branch.source_commit ? await pathsChangedSince(bookId, target, branch.source_commit) : []),
  ].filter(path => !path.startsWith("memory/") && !path.endsWith("/.gitkeep") && isWhitelistBookPath(path));
  const paths = [...new Set([...objects.map(o => o.path), ...extras])].sort();
  const files = await snapshotBookPaths(bookId, target, paths);
  return { objects, branch, paths, files, forkDigest: stayDigest(files) };
}

async function previewStay(operation: LineStayOpRow) {
  const { book_id: bookId, source_line_id: source, new_line_id: target } = operation;
  activeRow(bookId, source);
  const { objects, branch, paths, files, forkDigest } = await forkSnapshot(operation);
  const before = await snapshotBookPaths(bookId, source, paths);
  const after = files.map(entry => ({ ...entry }));
  const objectByPath = new Map(objects.map(object => [object.path, object]));
  const conflicts: number[] = [];
  for (const [i, path] of paths.entries()) {
    const object = objectByPath.get(path);
    const current = before[i]!.content;
    const next = files[i]!.content;
    if (object?.kind === "memory") {
      const accepted = getDb().prepare("SELECT commit_hash FROM proposal_accept_ops WHERE book_id = ? AND target_line_id = ? AND status = 'committed' ORDER BY rowid DESC LIMIT 1")
        .get(bookId, target);
      if (typeof accepted?.commit_hash === "string") {
        after[i]!.content = await readArchivedPath(bookId, target, accepted.commit_hash, path);
      }
    }
    if (current === after[i]!.content) continue;
    const base = branch.source_commit && (!object || path === "framework.json")
      ? await readArchivedPath(bookId, source, branch.source_commit, path) : null;
    if (object ? fileVersion(current) === object.baseVersion : branch.source_commit && current === base) continue;
    if (path === "framework.json" && base && current && next) {
      const merged = mergeFrameworkContent(base, current, next);
      if (merged) {
        after[i]!.content = merged;
        continue;
      }
    }
    conflicts.push(i);
  }
  const plan: StayPlan = { before, after, forkDigest };
  const digest = stayDigest({ opId: operation.op_id, conflicts, plan });
  return { plan, files, conflicts, digest };
}

function recordStayConflict(op: LineStayOpRow, paths: string[]): never {
  setStay(op, "conflict", paths);
  throw new AppError("line_stay_conflict", "相关内容在开线后已有改动，两条剧情线内容都已保留，请重新比较", 409);
}

async function applyStay(operation: LineStayOpRow): Promise<{ lineId: string }> {
  const { book_id: bookId, source_line_id: source, new_line_id: target } = operation;
  const marker = "[stay-op:" + operation.op_id + "]";
  let plan = operation.conflict_json ? parseStored<StayPlan>(operation.conflict_json) : null;
  if (operation.status === "checking") {
    const committed = await findLineOperationCommit(bookId, source, marker);
    if (!plan) {
      const preview = await previewStay(operation);
      if (preview.conflicts.length) {
        recordStayConflict(operation, preview.conflicts.map(index => preview.files[index]!.path));
      }
      plan = preview.plan;
      operation.conflict_json = JSON.stringify(plan);
      getDb().prepare("UPDATE line_stay_ops SET conflict_json = ? WHERE op_id = ?")
        .run(operation.conflict_json, operation.op_id);
    } else if (plan.forkDigest && (await forkSnapshot(operation)).forkDigest !== plan.forkDigest) {
      recordStayConflict(operation, plan.before.map(entry => entry.path));
    }
    const paths = plan.before.map(entry => entry.path);
    if (!committed) {
      activeRow(bookId, source);
      const current = await snapshotBookPaths(bookId, source, paths);
      const { before, after } = plan;
      const stale = current.filter((e, i) => e.content !== before[i]!.content && e.content !== after[i]!.content);
      if (stale.length) recordStayConflict(operation, stale.map(entry => entry.path));
      const edits = after.filter((entry, i) => entry.content !== before[i]!.content);
      try {
        await restoreBookPaths(bookId, source, after.filter((entry, i) => entry.content !== current[i]!.content));
        const changedPaths = await changedBookPaths(bookId, source, edits.map(entry => entry.path));
        if (changedPaths.length) await commitBook(bookId, changedPaths, "留在原线 " + marker, source);
      } catch (error) {
        if (!await findLineOperationCommit(bookId, source, marker)) {
          await restoreBookPaths(bookId, source, before);
        }
        throw error;
      }
    }
    emitFiles(bookId, source, paths);
    for (const path of paths) {
      const chapterId = chapterOfPath(path);
      if (chapterId) await refreshChapterWordCount(bookId, chapterId, source);
    }
    setStay(operation, "files_written");
  }
  if (operation.status === "files_written") {
    const changed = plan
      ? plan.after.filter((entry, i) => entry.content !== plan!.before[i]!.content)
      : parseStored<StoredForkObject[]>(operation.forked_objects_json);
    for (const { path } of changed) {
      const chapterId = chapterOfPath(path);
      if (chapterId) await transferChapterMemory(bookId, source, target, chapterId, operation.op_id);
    }
    setStay(operation, "memory_done");
  }
  if (operation.status === "memory_done") {
    if (plan?.forkDigest && isLineActive(bookId, target) && (await forkSnapshot(operation)).forkDigest !== plan.forkDigest) {
      recordStayConflict(operation, plan.before.map(entry => entry.path));
    }
    await beginDelete(bookId, target, source);
    setStay(operation, "done");
  }
  return { lineId: source };
}

export async function stayOnOriginalLine(bookId: string, newLineId: string, deviceId?: string) {
  return withBookLock(bookId, async () => {
    const existing = getDb().prepare(`
      SELECT * FROM line_stay_ops WHERE book_id = ? AND new_line_id = ? AND status <> 'conflict' ORDER BY rowid DESC LIMIT 1
    `).get(bookId, assertLineId(newLineId)) as LineStayOpRow | undefined;
    if (existing) return applyStay(existing);
    const line = activeRow(bookId, newLineId);
    if (!line.source_line_id) throw new AppError("line_source_missing", "这条剧情线没有可以回填的原线", 409);
    activeRow(bookId, line.source_line_id);
    const operation: LineStayOpRow = {
      op_id: "stay_" + randomBytes(10).toString("hex"), book_id: bookId, source_line_id: line.source_line_id,
      new_line_id: newLineId, device_id: deviceId ?? null, forked_objects_json: line.forked_objects_json,
      status: "checking", conflict_json: null, created_at: now(), updated_at: now(),
    };
    getDb().prepare(`
      INSERT INTO line_stay_ops (op_id,book_id,source_line_id,new_line_id,device_id,forked_objects_json,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run(operation.op_id, bookId, operation.source_line_id, newLineId, deviceId ?? null,
      operation.forked_objects_json, "checking", operation.created_at, operation.updated_at);
    return applyStay(operation);
  });
}

export async function recoverStoryLineOperations(): Promise<void> {
  const db = getDb();
  for (const row of db.prepare("SELECT result_json FROM created_records WHERE kind = 'line_open_intent' ORDER BY rowid").all()) {
    const operation = parseStored<ManualFork>(String(row.result_json));
    await withBookLock(operation.bookId, () => forkManually(operation));
  }
  for (const operation of db.prepare("SELECT * FROM line_delete_ops WHERE status <> 'done' ORDER BY rowid").all() as unknown as LineDeleteOpRow[]) {
    await withBookLock(operation.book_id, () => applyDeletion(operation));
  }
  for (const operation of db.prepare("SELECT * FROM line_stay_ops WHERE status IN ('checking','files_written','memory_done') ORDER BY rowid").all() as unknown as LineStayOpRow[]) {
    try {
      await withBookLock(operation.book_id, () => applyStay(operation));
    } catch (error) {
      if (!(error instanceof AppError && error.code === "line_stay_conflict")) throw error;
    }
  }
  recoverInheritedMemory();
}

export { isLargeChapterEdit, onChapterDeviceConnected, onChapterDeviceDisconnected } from "./manuscript.js";

export interface StayConflictFileDetail {
  path: string;
  label: string;
  sourceText: string;
  forkText: string;
  isJson: boolean;
  sourceDeleted: boolean;
  forkDeleted: boolean;
}

function latestStayConflict(bookId: string, lineId: string): LineStayOpRow {
  const op = getDb().prepare(`
    SELECT * FROM line_stay_ops WHERE book_id = ? AND new_line_id = ? ORDER BY rowid DESC LIMIT 1
  `).get(assertBookId(bookId), assertLineId(lineId)) as LineStayOpRow | undefined;
  if (!op || op.status !== "conflict") {
    throw new AppError("line_stay_conflict_not_found", "当前没有待解决的合线冲突", 404);
  }
  return op;
}

export async function getStayConflictDetail(bookId: string, newLineId: string) {
  return withBookLock(bookId, async () => {
    const op = latestStayConflict(bookId, newLineId);
    const { plan, files, conflicts, digest } = await previewStay(op);
    const detail: StayConflictFileDetail[] = conflicts.map(index => {
      const { path, content } = files[index]!;
      const original = plan.before[index]!.content;
      const label = path === "framework.json" ? "框架与章纲"
        : path === "book-settings.json" ? "本书设置"
          : path.startsWith("manuscript/") ? `正文 ${path}` : path;
      return {
        path, label, sourceText: original ?? "", forkText: content ?? "",
        sourceDeleted: original === null, forkDeleted: content === null, isJson: /\.jsonl?$/.test(path),
      };
    });
    return { opId: op.op_id, previewDigest: digest, sourceLineId: op.source_line_id, newLineId, files: detail };
  });
}

export async function resolveStayConflicts(
  bookId: string,
  newLineId: string,
  resolutions: Record<string, { choice: "keep_source" | "use_fork" | "merged"; content?: string }>,
  opId: string, previewDigest: string,
) {
  return withBookLock(bookId, async () => {
    const op = latestStayConflict(bookId, newLineId);
    const { plan, files, conflicts, digest } = await previewStay(op);
    if (opId !== op.op_id || digest !== previewDigest) {
      throw new AppError("line_stay_stale", "预览后有内容变化，请关闭并重新比较，两条线均未覆盖", 409);
    }
    if (!conflicts.length || Object.keys(resolutions).length !== conflicts.length) {
      throw new AppError("line_stay_incomplete", "请逐一确认所有冲突文件", 400);
    }
    for (const index of conflicts) {
      const { path, content } = files[index]!;
      const resolution = resolutions[path];
      const entry = plan.after[index]!;
      if (resolution?.choice === "keep_source") entry.content = plan.before[index]!.content;
      else if (resolution?.choice === "use_fork") entry.content = content;
      else if (resolution?.choice === "merged" && typeof resolution.content === "string" && chapterOfPath(path)) {
        entry.content = resolution.content;
      } else {
        throw new AppError("line_stay_incomplete", "请逐一确认所有冲突文件；结构化文件仅可整份选择", 400);
      }
    }
    const saved = JSON.stringify(plan);
    getDb().prepare("UPDATE line_stay_ops SET status = 'checking', conflict_json = ?, updated_at = ? WHERE op_id = ?")
      .run(saved, now(), op.op_id);
    return applyStay({ ...op, status: "checking", conflict_json: saved });
  });
}

export async function forkFromArchive(
  bookId: string,
  commitHash: string,
  input: { name?: string; sourceLineId?: string; deviceId?: string } = {},
): Promise<{ line: StoryLine; commitHash: string }> {
  assertBookId(bookId);
  const rawName = typeof input.name === "string" ? input.name.replace(/\s+/g, " ").trim() : "";
  if (rawName.length > 80) {
    throw new AppError("invalid_line_name", "剧情线名请填 1 到 80 个字，不能换行", 400);
  }
  const sourceLineId = input.sourceLineId ? assertLineId(input.sourceLineId) : MAIN_LINE;

  return withBookLock(bookId, async () => {
    await ensureInitialLine(bookId);
    const resolvedCommit = await resolveBookCommitRef(bookId, commitHash);
    const target = nextLineId();
    const displayName = rawName || `历史分支 · ${resolvedCommit.slice(0, 7)}`;

    await createLineWorktree(bookId, target, resolvedCommit);
    const at = now();
    const framework = await readFramework(bookId, target);
    const chapterIds = allChapters(framework).map((c) => c.id);

    transaction(() => {
      getDb().prepare(`
        INSERT INTO lines (book_id,id,name,source_line_id,source_commit,fork_chapter_id,forked_objects_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)
      `).run(bookId, target, displayName, isLineActive(bookId, sourceLineId) ? sourceLineId : null, resolvedCommit, null, "[]", at, at);
      if (isLineActive(bookId, sourceLineId)) {
        copyMemoryRunLine(bookId, sourceLineId, target, chapterIds);
      }
    });
    for (const chId of chapterIds) {
      await refreshChapterWordCount(bookId, chId, target);
    }
    const line = asLine(activeRow(bookId, target));
    if (input.deviceId) {
      moveDevice(bookId, effectiveBookLine(bookId, input.deviceId) ?? MAIN_LINE, target, input.deviceId);
    }
    finishInheritedMemory(bookId, target);
    emitFork(line);
    return { line, commitHash: resolvedCommit };
  });
}

interface SnapshotTreeData {
  label: string;
  ref: string;
  framework: Framework;
  chapters: Map<string, string>;
  lore: Map<string, LoreCard>;
}

async function readSnapshotTree(bookId: string, ref: string): Promise<SnapshotTreeData> {
  const cleanRef = ref.trim();
  if (!cleanRef) throw new AppError("invalid_compare_ref", "请提供要对比的版本或剧情线标识", 400);

  const lineKey = cleanRef.startsWith("line:") ? cleanRef.slice(5) : cleanRef;
  if (!cleanRef.startsWith("commit:") && LINE_REF_RE.test(lineKey) && isLineActive(bookId, lineKey)) {
    const dir = lineDir(bookId, lineKey);
    const row = rowFor(bookId, lineKey);
    const label = row ? `${row.name}（当前）` : lineKey;
    const fwRaw = await readFileIfExists(path.join(dir, "framework.json"));
    const framework: Framework = fwRaw ? JSON.parse(fwRaw) as Framework : { parts: [] };
    const chapters = new Map<string, string>();
    for (const ch of allChapters(framework)) {
      const body = await readFileIfExists(path.join(dir, "manuscript", `${ch.id}.txt`));
      if (body !== null) chapters.set(ch.id, body.replace(/\r\n?/g, "\n"));
    }
    const lore = new Map<string, LoreCard>();
    const cardFiles = await fs.readdir(path.join(dir, "lore", "cards"), { withFileTypes: true }).catch(() => []);
    for (const f of cardFiles) {
      if (!f.isFile() || !f.name.endsWith(".json")) continue;
      const raw = await readFileIfExists(path.join(dir, "lore", "cards", f.name));
      if (!raw) continue;
      try {
        const card = JSON.parse(raw) as LoreCard & { deletedAt?: string };
        if (!card.deletedAt && card.id && card.name) lore.set(card.id, card);
      } catch {

      }
    }
    return { label, ref: lineKey, framework, chapters, lore };
  }

  const commitRef = cleanRef.startsWith("commit:") ? cleanRef.slice(7) : cleanRef;
  const resolved = await resolveBookCommitRef(bookId, commitRef);
  const fwRaw = await readBookCommitFile(bookId, resolved, "framework.json");
  const framework: Framework = fwRaw ? JSON.parse(fwRaw) as Framework : { parts: [] };
  const files = await listCommitWhitelistFiles(bookId, resolved);
  const chapters = new Map<string, string>();
  const lore = new Map<string, LoreCard>();
  for (const rel of files) {
    const mCh = /^manuscript\/(ch_[a-z0-9]+)\.txt$/.exec(rel);
    if (mCh) {
      const content = await readBookCommitFile(bookId, resolved, rel);
      if (content !== null) chapters.set(mCh[1]!, content.replace(/\r\n?/g, "\n"));
      continue;
    }
    const mLore = /^lore\/cards\/(card_[a-z0-9]+)\.json$/.exec(rel);
    if (mLore) {
      const raw = await readBookCommitFile(bookId, resolved, rel);
      if (!raw) continue;
      try {
        const card = JSON.parse(raw) as LoreCard & { deletedAt?: string };
        if (!card.deletedAt && card.id && card.name) lore.set(card.id, card);
      } catch {

      }
    }
  }
  return { label: `存档 ${resolved.slice(0, 7)}`, ref: resolved, framework, chapters, lore };
}

const LINE_REF_RE = /^[a-z0-9_-]{1,40}$/;

function summarizeParagraphDelta(leftText: string, rightText: string): string {
  if (leftText === rightText) return "正文无差异";
  const lp = textToParagraphs(leftText);
  const rp = textToParagraphs(rightText);
  return `左版 ${lp.length} 段（${countWords(leftText)} 字） · 右版 ${rp.length} 段（${countWords(rightText)} 字）`;
}

export async function compareVersions(
  bookId: string,
  leftRef: string,
  rightRef: string,
): Promise<VersionCompareResult> {
  assertBookId(bookId);
  const [left, right] = await Promise.all([
    readSnapshotTree(bookId, leftRef),
    readSnapshotTree(bookId, rightRef),
  ]);

  const leftChs = allChapters(left.framework);
  const rightChs = allChapters(right.framework);
  const leftChMap = new Map(leftChs.map((c, idx) => [c.id, { chapter: c, order: idx + 1 }]));
  const rightChMap = new Map(rightChs.map((c, idx) => [c.id, { chapter: c, order: idx + 1 }]));

  const orderedIds: string[] = [];
  for (const c of leftChs) orderedIds.push(c.id);
  for (const c of rightChs) {
    if (!leftChMap.has(c.id)) orderedIds.push(c.id);
  }

  const chapters: CompareChapterDiff[] = [];
  const addedChapters: string[] = [];
  const deletedChapters: string[] = [];
  const changedOutlines: string[] = [];

  for (const chId of orderedIds) {
    const lMeta = leftChMap.get(chId);
    const rMeta = rightChMap.get(chId);
    const lBody = left.chapters.get(chId) ?? "";
    const rBody = right.chapters.get(chId) ?? "";
    const title = rMeta?.chapter.title ?? lMeta?.chapter.title ?? chId;
    const chapterNumber = rMeta?.order ?? lMeta?.order ?? 0;

    if (!lMeta && rMeta) {
      addedChapters.push(`第 ${rMeta.order} 章「${rMeta.chapter.title}」`);
      chapters.push({
        chapterId: chId,
        chapterNumber,
        title,
        status: "added",
        leftWordCount: 0,
        rightWordCount: countWords(rBody),
        leftText: "",
        rightText: rBody,
        summary: "右版新增章节",
      });
    } else if (lMeta && !rMeta) {
      deletedChapters.push(`第 ${lMeta.order} 章「${lMeta.chapter.title}」`);
      chapters.push({
        chapterId: chId,
        chapterNumber,
        title,
        status: "deleted",
        leftWordCount: countWords(lBody),
        rightWordCount: 0,
        leftText: lBody,
        rightText: "",
        summary: "右版未包含或已移除此章",
      });
    } else if (lMeta && rMeta) {
      if (lMeta.chapter.title !== rMeta.chapter.title || lMeta.chapter.outline !== rMeta.chapter.outline) {
        changedOutlines.push(`第 ${rMeta.order} 章「${rMeta.chapter.title}」章纲有调整`);
      }
      const modified = lBody !== rBody;
      chapters.push({
        chapterId: chId,
        chapterNumber,
        title,
        status: modified ? "modified" : "unchanged",
        leftWordCount: countWords(lBody),
        rightWordCount: countWords(rBody),
        leftText: lBody,
        rightText: rBody,
        summary: summarizeParagraphDelta(lBody, rBody),
      });
    }
  }

  const loreAdded: string[] = [];
  const loreDeleted: string[] = [];
  const loreModified: string[] = [];
  for (const [id, rCard] of right.lore.entries()) {
    const lCard = left.lore.get(id);
    if (!lCard) {
      loreAdded.push(`${rCard.name}（${rCard.category}）`);
    } else if (lCard.name !== rCard.name || lCard.summary !== rCard.summary || lCard.detail !== rCard.detail) {
      loreModified.push(`${rCard.name}（${rCard.category}）`);
    }
  }
  for (const [id, lCard] of left.lore.entries()) {
    if (!right.lore.has(id)) loreDeleted.push(`${lCard.name}（${lCard.category}）`);
  }

  return {
    leftLabel: left.label,
    rightLabel: right.label,
    leftRef: left.ref,
    rightRef: right.ref,
    chapters,
    frameworkDiff: { addedChapters, deletedChapters, changedOutlines },
    loreDiff: { added: loreAdded, deleted: loreDeleted, modified: loreModified },
  };
}
