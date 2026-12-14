import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  Chapter,
  CorruptTrashRecord,
  TrashItemKind,
  TrashItemView,
  TrashListResponse,
} from "../../../shared/types.js";
import { countWords } from "../../../shared/text.js";
import { tenantTrashBooksDir, tenantTrashDeconstructDir } from "../tenant.js";
import {
  deleteTrashRow,
  removeBookSqlRows,
  bookRestoreTarget,
  getDb,
  getTrashRow,
  insertTrashRow,
  listExpiredTrashRows,
  listTrashRows,
  type TrashItemRow,
} from "../db.js";
import { AppError } from "../errors.js";
import { bookTrashMeta, setBookTrashPhase, interruptedBookTrash, readLegacyBookBackup, type TrashBookSqlBackup } from "./trash-book-state.js";
import { bookSqlTransaction, restoreBookSql, snapshotBookSql, verifyBookSql } from "../book-trash-sql.js";
import { pathExists, readFileIfExists, writeFileAtomic } from "../git.js";
import { getBookFile, getBookTemplate, resolveBookshelfLine, writeOfficialLineSetting } from "./books.js";
import {
  assertDeconstructWorkId,
  clearDeconstructWorkDeleted,
  deconstructWorkDir,
  getDeconstructWorkDetail,
  hasActiveDeconstructJob,
  markDeconstructWorkDeleted,
  purgeDeconstructWorkRow,
  withDeconstructLock,
} from "./deconstruct.js";
import { DECONSTRUCT_CHANNEL, publish } from "./events.js";
import { allChapters, deleteChapter, readFramework, writeFramework } from "./framework.js";
import { deleteStoryLine } from "./lines.js";
import { deleteChapterBody, readChapterBody, writeChapterBody } from "./manuscript.js";
import {
  assertBookId,
  assertChapterId,
  assertLineId,
  bookDir,
  bookExists,
  commitBook,
  getStoredOfficialLineId,
  isLineActive,
  MAIN_LINE,
  moveBookDirectoryToTrash,
  purgeDirectorySafe,
  restoreArchivedLineWorktree,
  restoreBookDirectoryFromTrash,
  withBookLock,
  withLineLock,
} from "./storage.js";
import { readFileSync } from "node:fs";

export const TRASH_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const TRASH_ID_RE = /^trash_[a-zA-Z0-9_-]{6,64}$/;

interface TrashChapterMeta {
  partId: string;
  partTitle: string;
  indexInPart: number;
  chapter: Chapter;
  hadBody: boolean;
}

interface TrashLineMeta {
  lineName: string;
  sourceLineId: string | null;
  sourceCommit: string | null;
  forkChapterId: string | null;
  wasOfficial?: boolean;
}

interface TrashDeconstructMeta {
  workId: string;
  sourceFormat: string;
  chapterCount: number;
  totalChars: number;
  analysisMode: string;
  status: string;
}

function checkedSnapshotDirectory(row: TrashItemRow): string {
  // A copied database can still name the old library. Never probe that path.
  const expected = row.kind === "deconstruct" ? trashDeconstructSnapshotDir(row.id) : trashSnapshotDir(row.id);
  if (!path.isAbsolute(row.snapshot_dir) || path.relative(expected, row.snapshot_dir) !== "") {
    throw new AppError("trash_snapshot_location", "回收快照位置与当前书库不符，记录和文件已保留。请核对数据目录。", 409);
  }
  return expected;
}

function restoreLegacyBookSql(bookId: string, backup: TrashBookSqlBackup): void {
  const db = getDb();
  const line = db.prepare("INSERT INTO lines (book_id,id,name,source_line_id,source_commit,fork_chapter_id,forked_objects_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
  for (const l of backup.lines) line.run(bookId, l.id, l.name, l.source_line_id, l.source_commit, l.fork_chapter_id, l.forked_objects_json ?? "[]", l.created_at, l.updated_at, l.deleted_at);
  const run = db.prepare("INSERT INTO memory_runs (book_id,line_id,chapter_id,status,error_code,error_message,record_count,pending_count,input_digest,task_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  for (const r of backup.memoryRuns) run.run(bookId, r.line_id, r.chapter_id, r.status, r.error_code, r.error_message, r.record_count, r.pending_count, r.input_digest, r.task_id, r.updated_at);
  if (backup.officialLineId) writeOfficialLineSetting(bookId, backup.officialLineId);
}

function now(): string {
  return new Date().toISOString();
}

function expiresAtFrom(deletedAtIso: string): string {
  return new Date(Date.parse(deletedAtIso) + TRASH_RETENTION_DAYS * DAY_MS).toISOString();
}

function remainingDaysUntil(expiresAtIso: string): number {
  const diff = Date.parse(expiresAtIso) - Date.now();
  return Math.max(0, Math.ceil(diff / DAY_MS));
}

function newTrashId(): string {
  return `trash_${randomBytes(8).toString("hex")}`;
}

function assertTrashId(id: string): string {
  if (!TRASH_ID_RE.test(id)) {
    throw new AppError("invalid_trash_id", "回收站条目编号不对", 400);
  }
  return id;
}

function trashSnapshotDir(trashId: string): string {
  return path.join(tenantTrashBooksDir(), assertTrashId(trashId));
}

function trashDeconstructSnapshotDir(trashId: string): string {
  return path.join(tenantTrashDeconstructDir(), assertTrashId(trashId));
}

async function moveDirSafe(src: string, dest: string): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.rename(src, dest);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EACCES") {
      throw error;
    }
    await fs.cp(src, dest, { recursive: true });
    await fs.rm(src, { recursive: true, force: true });
  }
}

function describeRow(row: TrashItemRow): TrashItemView | CorruptTrashRecord {
  let meta: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.meta_json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("bad meta");
    }
    meta = parsed as Record<string, unknown>;
  } catch {
    return {
      corrupt: true,
      id: row.id,
      title: row.title || row.id,
      reason: "回收站条目元数据损坏，已隔离保护，可彻底清理该条",
    };
  }

  let summary = "";
  if (row.kind === "book") {
    const genreName = typeof meta.genreName === "string" ? meta.genreName : "";
    const chapterCount = typeof meta.chapterCount === "number" ? meta.chapterCount : 0;
    summary = `${genreName ? `${genreName} · ` : ""}整本书（共 ${chapterCount} 章）`;
  } else if (row.kind === "chapter") {
    const partTitle = typeof meta.partTitle === "string" ? meta.partTitle : "";
    const words = typeof meta.wordCount === "number" ? meta.wordCount : 0;
    summary = `${partTitle ? `${partTitle} · ` : ""}来自剧情线 ${row.line_id || MAIN_LINE}（约 ${words} 字）`;
  } else if (row.kind === "deconstruct") {
    const chapterCount = typeof meta.chapterCount === "number" ? meta.chapterCount : 0;
    const totalChars = typeof meta.totalChars === "number" ? meta.totalChars : 0;
    const sourceFormat = typeof meta.sourceFormat === "string" ? meta.sourceFormat.toUpperCase() : "";
    summary = `拆书记录（${sourceFormat ? `${sourceFormat} · ` : ""}共 ${chapterCount} 章 · 约 ${totalChars} 字）`;
  } else {
    const doneCount = typeof meta.doneChapterCount === "number" ? meta.doneChapterCount : 0;
    summary = `剧情线分支（含 ${doneCount} 个已完成章节）`;
  }

  return {
    id: row.id,
    kind: row.kind,
    bookId: row.book_id,
    lineId: row.line_id,
    targetId: row.target_id,
    title: row.title,
    summary,
    deletedAt: row.deleted_at,
    expiresAt: row.expires_at,
    remainingDays: remainingDaysUntil(row.expires_at),
  };
}

export async function purgeExpiredTrash(referenceIso: string = now()): Promise<number> {
  const expired = listExpiredTrashRows(referenceIso);
  let purged = 0;
  for (const row of expired) {
    if (row.kind === "book") {
      try { assertBookId(row.book_id); } catch { continue; }
      purged += await withBookLock(row.book_id, async () => {
        const fresh = getTrashRow(row.id);
        if (!fresh || interruptedBookTrash(fresh)) return 0;
        try { await purgeDirectorySafe(checkedSnapshotDirectory(fresh)); } catch { return 0; }
        return deleteTrashRow(fresh.id);
      });
      continue;
    }
    let snapshotDir: string;
    try { snapshotDir = checkedSnapshotDirectory(row); } catch { continue; }
    if (row.kind === "deconstruct") {
      try {
        purgeDeconstructWorkRow(row.target_id || row.book_id);
      } catch {

      }
    }
    try {
      await purgeDirectorySafe(snapshotDir);
    } catch {

    }
    purged += deleteTrashRow(row.id);
  }
  return purged;
}

export async function listTrashItems(filter?: {
  bookId?: string;
  kind?: TrashItemKind;
}): Promise<TrashListResponse> {
  await purgeExpiredTrash();
  const rows = listTrashRows(filter);
  const items: TrashItemView[] = [];
  const corrupt: CorruptTrashRecord[] = [];
  for (const row of rows) {
    const view = describeRow(row);
    if ("corrupt" in view) corrupt.push(view);
    else items.push(view);
  }
  return { retentionDays: TRASH_RETENTION_DAYS, items, corrupt };
}

export async function trashBook(bookId: string, confirmed: boolean): Promise<TrashItemView> {
  assertBookId(bookId);
  if (confirmed !== true) {
    throw new AppError("book_delete_confirmation", "删除整本书前请再确认一次（可在回收站保留 30 天）", 409);
  }
  return withBookLock(bookId, async () => {
    if (!(await bookExists(bookId))) {
      throw new AppError("book_not_found", "这本书不存在或已被移出书架", 404);
    }
    const activeTask = getDb()
      .prepare("SELECT id FROM tasks WHERE book_id = ? AND status IN ('queued', 'running') LIMIT 1")
      .get(bookId);
    if (activeTask) {
      throw new AppError("book_has_active_task", "这本书当前还有正在进行的生成或分析任务，请先停止任务再删除", 409);
    }
    let lineId = getStoredOfficialLineId(bookId);
    if (!lineId || !isLineActive(bookId, lineId)) {
      try {
        lineId = resolveBookshelfLine(bookId);
      } catch {
        lineId = MAIN_LINE;
      }
    }
    let title = bookId;
    let genreName = "";
    let chapterCount = 0;
    try {
      const book = await getBookFile(bookId, lineId);
      title = book.title;
      const tpl = await getBookTemplate(bookId, lineId);
      genreName = tpl.name;
      const fw = await readFramework(bookId, lineId);
      chapterCount = allChapters(fw).length;
    } catch {

    }

    const db = getDb();
    if (listTrashRows({ bookId, kind: "book" }).length) {
      throw new AppError("book_trash_pending", "这本书还有未完成的回收记录，请先还原该记录", 409);
    }
    const trashId = newTrashId();
    const snapshotDir = trashSnapshotDir(trashId);
    const repoTarget = path.join(snapshotDir, "repo");
    const deletedAt = now();
    const row: TrashItemRow = {
      id: trashId, kind: "book", book_id: bookId, line_id: null, target_id: bookId, title,
      meta_json: JSON.stringify({ genreName, chapterCount, bookSqlVersion: 2, bookSqlPhase: "moving" }),
      snapshot_dir: snapshotDir, deleted_at: deletedAt, expires_at: expiresAtFrom(deletedAt),
    };
    await fs.mkdir(snapshotDir, { recursive: true });

    insertTrashRow(row);
    try {
      await moveBookDirectoryToTrash(bookId, repoTarget);
      bookSqlTransaction(db, () => {
        if (db.prepare("SELECT 1 FROM tasks WHERE book_id = ? AND status IN ('queued','running') LIMIT 1").get(bookId)) {
          throw new AppError("book_has_active_task", "这本书有运行中的任务，不能删除", 409);
        }
        const hash = snapshotBookSql(db, bookId, path.join(snapshotDir, "book-state.sqlite"));
        removeBookSqlRows(db, bookId);
        setBookTrashPhase(row, "ready", hash);
      });
    } catch (error) {

      try {
        if (!(await pathExists(bookDir(bookId))) && await pathExists(repoTarget)) {
          await restoreBookDirectoryFromTrash(repoTarget, bookId);
        }
        if (await pathExists(bookDir(bookId)) && !(await pathExists(repoTarget))) {
          deleteTrashRow(trashId);
          await purgeDirectorySafe(snapshotDir);
        }
      } catch {   }
      throw error;
    }
    publish(bookId, "trash", { action: "trashed", kind: "book", trashId, bookId }, { type: "book" });
    return describeRow(row) as TrashItemView;
  });
}

export async function snapshotDeletedChapterToTrash(input: {
  bookId: string;
  lineId: string;
  partId: string;
  partTitle: string;
  indexInPart: number;
  chapter: Chapter;
  bodyText: string;
}): Promise<TrashItemView> {
  const { bookId, lineId, partId, partTitle, indexInPart, chapter, bodyText } = input;
  const trashId = newTrashId();
  const snapshotDir = trashSnapshotDir(trashId);
  const deletedAt = now();
  const expiresAt = expiresAtFrom(deletedAt);
  const wordCount = countWords(bodyText);
  const meta: TrashChapterMeta & { wordCount: number } = {
    partId,
    partTitle,
    indexInPart,
    chapter,
    hadBody: bodyText.length > 0,
    wordCount,
  };
  await fs.mkdir(snapshotDir, { recursive: true });
  await writeFileAtomic(path.join(snapshotDir, "chapter.json"), JSON.stringify(meta, null, 2) + "\n");
  await writeFileAtomic(path.join(snapshotDir, "body.txt"), bodyText);
  const row: TrashItemRow = {
    id: trashId,
    kind: "chapter",
    book_id: bookId,
    line_id: lineId,
    target_id: chapter.id,
    title: chapter.title,
    meta_json: JSON.stringify(meta),
    snapshot_dir: snapshotDir,
    deleted_at: deletedAt,
    expires_at: expiresAt,
  };
  insertTrashRow(row);
  publish(bookId, "trash", { action: "trashed", kind: "chapter", trashId, bookId, lineId, chapterId: chapter.id }, { type: "book" });
  return describeRow(row) as TrashItemView;
}

export async function trashChapter(
  bookId: string,
  chapterId: string,
  options: { confirmed: boolean; lineId?: string; version?: string },
): Promise<TrashItemView> {
  assertBookId(bookId);
  assertChapterId(chapterId);
  if (options.confirmed !== true) {
    throw new AppError("needs_confirmation", "删除这一章前请确认（移入回收站保留 30 天）", 409);
  }
  const lineId = assertLineId(options.lineId ?? MAIN_LINE);
  return withLineLock(bookId, lineId, async () => {
    const framework = await readFramework(bookId, lineId);
    const part = framework.parts.find((p) => p.chapters.some((c) => c.id === chapterId));
    if (!part) throw new AppError("chapter_not_found", "这一章不在框架里", 404);
    const indexInPart = part.chapters.findIndex((c) => c.id === chapterId);
    const chapter = part.chapters[indexInPart]!;
    const body = await readChapterBody(bookId, chapterId, lineId);

    const view = await snapshotDeletedChapterToTrash({
      bookId,
      lineId,
      partId: part.id,
      partTitle: part.title,
      indexInPart,
      chapter,
      bodyText: body.text,
    });

    try {

      if (body.text.length > 0) {
        await commitBook(bookId, [`manuscript/${chapterId}.txt`], `删除前存档：${chapter.title}`, lineId);
      }
      await deleteChapter(bookId, chapterId, { confirmed: true, version: options.version }, lineId, { commit: false });
      await deleteChapterBody(bookId, chapterId, lineId);
      await commitBook(bookId, ["framework.json", `manuscript/${chapterId}.txt`], `移入回收站：${chapter.title}`, lineId);
      publish(bookId, "framework", { lineId, chapterId, deleted: true });
      publish(bookId, "manuscript", { lineId, chapterId, deleted: true });
    } catch (error) {
      deleteTrashRow(view.id);
      await purgeDirectorySafe(trashSnapshotDir(view.id)).catch(() => undefined);
      throw error;
    }
    return view;
  });
}

export async function trashStoryLine(
  bookId: string,
  lineId: string,
  confirmed: boolean,
): Promise<{ trashItem: TrashItemView; fallbackLineId: string }> {
  assertBookId(bookId);
  assertLineId(lineId);
  if (confirmed !== true) {
    throw new AppError("line_delete_confirmation", "删除剧情线前请再确认一次（移入回收站保留 30 天）", 409);
  }
  return withBookLock(bookId, () => trashActiveLine(bookId, lineId));
}

async function trashActiveLine(bookId: string, lineId: string): Promise<{ trashItem: TrashItemView; fallbackLineId: string }> {
  const lineRow = getDb()
    .prepare("SELECT * FROM lines WHERE book_id = ? AND id = ? AND deleted_at IS NULL")
    .get(bookId, lineId) as
    | { id: string; name: string; source_line_id: string | null; source_commit: string | null; fork_chapter_id: string | null }
    | undefined;
  if (!lineRow) {
    throw new AppError("target_line_deleted", "这条剧情线不存在或已被删除", 404);
  }
  let doneChapterCount = 0;
  try {
    const fw = await readFramework(bookId, lineId);
    doneChapterCount = allChapters(fw).filter((c) => c.status === "done").length;
  } catch {
    doneChapterCount = 0;
  }
  const wasOfficial = getStoredOfficialLineId(bookId) === lineId;
  const trashId = newTrashId();
  const snapshotDir = trashSnapshotDir(trashId);
  const deletedAt = now();
  const expiresAt = expiresAtFrom(deletedAt);

  const meta: TrashLineMeta & { doneChapterCount: number } = {
    lineName: lineRow.name,
    sourceLineId: lineRow.source_line_id,
    sourceCommit: lineRow.source_commit,
    forkChapterId: lineRow.fork_chapter_id,
    wasOfficial,
    doneChapterCount,
  };

  const activeTask = getDb()
    .prepare("SELECT id FROM tasks WHERE book_id = ? AND line_id = ? AND status IN ('queued', 'running') LIMIT 1")
    .get(bookId, lineId);
  if (activeTask) {
    throw new AppError("line_has_active_task", "这条剧情线当前有正在进行的生成任务，请先停止任务再删除", 409);
  }
  let fallbackLineId: string;
  try {
    await fs.mkdir(snapshotDir, { recursive: true });
    await writeFileAtomic(path.join(snapshotDir, "line.json"), JSON.stringify(meta, null, 2) + "\n");
    ({ fallbackLineId } = await deleteStoryLine(bookId, lineId, true));
  } catch (error) {
    if (isLineActive(bookId, lineId)) await purgeDirectorySafe(snapshotDir).catch(() => undefined);
    throw error;
  }
  if (wasOfficial) {
    writeOfficialLineSetting(bookId, null);
  }

  const row: TrashItemRow = {
    id: trashId,
    kind: "line",
    book_id: bookId,
    line_id: lineId,
    target_id: lineId,
    title: lineRow.name,
    meta_json: JSON.stringify(meta),
    snapshot_dir: snapshotDir,
    deleted_at: deletedAt,
    expires_at: expiresAt,
  };
  insertTrashRow(row);
  publish(bookId, "trash", { action: "trashed", kind: "line", trashId, bookId, lineId }, { type: "book" });
  return { trashItem: describeRow(row) as TrashItemView, fallbackLineId };
}

export async function trashDeconstructWork(
  workId: string,
  confirmed = true,
): Promise<TrashItemView> {
  const id = assertDeconstructWorkId(workId);
  if (confirmed !== true) {
    throw new AppError("deconstruct_delete_confirmation", "删除拆书记录前请再确认一次（可在回收站保留 30 天）", 409);
  }
  return withDeconstructLock(id, async () => {
    const detail = getDeconstructWorkDetail(id);
    if (hasActiveDeconstructJob(id)) {
      throw new AppError("deconstruct_busy", "这本书正在拆书中，请先暂停或停止后再移入回收站", 409);
    }

    const trashId = newTrashId();
    const snapshotDir = trashDeconstructSnapshotDir(trashId);
    const workBackupDir = path.join(snapshotDir, "work");
    const srcDir = deconstructWorkDir(id);
    const deletedAt = now();
    const expiresAt = expiresAtFrom(deletedAt);

    let movedDir = false;
    if (await pathExists(srcDir)) {
      await moveDirSafe(srcDir, workBackupDir);
      movedDir = true;
    } else {
      await fs.mkdir(snapshotDir, { recursive: true });
    }

    const meta: TrashDeconstructMeta = {
      workId: id,
      sourceFormat: detail.work.sourceFormat,
      chapterCount: detail.work.chapterCount,
      totalChars: detail.work.totalChars,
      analysisMode: detail.work.analysisMode,
      status: detail.work.status,
    };

    try {
      markDeconstructWorkDeleted(id, deletedAt);
      const row: TrashItemRow = {
        id: trashId,
        kind: "deconstruct",
        book_id: id,
        line_id: null,
        target_id: id,
        title: detail.work.title,
        meta_json: JSON.stringify(meta),
        snapshot_dir: snapshotDir,
        deleted_at: deletedAt,
        expires_at: expiresAt,
      };
      insertTrashRow(row);
      publish(DECONSTRUCT_CHANNEL, "deconstruct", { action: "work_trashed", workId: id, trashId }, { type: "global" });
      publish(id, "trash", { action: "trashed", kind: "deconstruct", trashId, workId: id }, { type: "book" });
      return describeRow(row) as TrashItemView;
    } catch (error) {
      if (movedDir && (await pathExists(workBackupDir)) && !(await pathExists(srcDir))) {
        await moveDirSafe(workBackupDir, srcDir).catch(() => undefined);
      }
      await purgeDirectorySafe(snapshotDir).catch(() => undefined);
      throw error;
    }
  });
}

export async function restoreTrashItem(trashId: string): Promise<{ kind: TrashItemKind; bookId: string; lineId: string | null; targetId: string }> {
  assertTrashId(trashId);
  await purgeExpiredTrash();
  const row = getTrashRow(trashId);
  if (!row) {
    throw new AppError("trash_item_not_found", "回收站里找不到这条记录，可能已过期或被彻底清理", 404);
  }
  if (Date.parse(row.expires_at) <= Date.now() && !interruptedBookTrash(row)) {
    await purgeTrashItem(trashId);
    throw new AppError("trash_item_expired", "这条记录已超过 30 天保留期并已清理", 410);
  }

  if (row.kind === "book") {
    return withBookLock(row.book_id, async () => {
      const fresh = getTrashRow(trashId);
      if (!fresh) throw new AppError("trash_item_not_found", "回收记录已被处理", 404);
      const db = getDb();
      const meta = bookTrashMeta(fresh);
      const snapshotDir = checkedSnapshotDirectory(fresh);
      if (meta.bookSqlVersion !== undefined && meta.bookSqlVersion !== 2) {
        throw new AppError("trash_book_restore_failed", "不支持此书的快照版本，数据已保留", 409);
      }
      const repoDir = path.join(snapshotDir, "repo");
      const inTrash = await pathExists(repoDir);
      const live = await pathExists(bookDir(fresh.book_id));
      if (live && inTrash) throw new AppError("book_already_exists", "同编号的书已存在，不会覆盖；回收记录仍保留", 409);
      if (!live && !inTrash) throw new AppError("trash_snapshot_missing", "找不到书稿目录；回收记录仍保留", 410);
      if (meta.bookSqlPhase === "moving") {

        if (inTrash) await restoreBookDirectoryFromTrash(repoDir, fresh.book_id);
        deleteTrashRow(trashId);
      } else {
        if (live && meta.bookSqlPhase !== "restoring") {
          throw new AppError("book_already_exists", "同编号的书已存在，不会覆盖", 409);
        }
        const v2 = meta.bookSqlVersion === 2;
        if (v2) {
          try { verifyBookSql(path.join(snapshotDir, "book-state.sqlite"), meta.bookSqlHash); }
          catch { throw new AppError("trash_book_restore_failed", "书籍数据库快照缺失或已损坏，未移动书稿，回收记录已保留", 409); }
        }
        const legacy = v2 ? null : await readLegacyBookBackup(fresh);
        setBookTrashPhase(fresh, "restoring");
        if (inTrash) await restoreBookDirectoryFromTrash(repoDir, fresh.book_id);
        try {
          bookSqlTransaction(db, () => {
            if (legacy) restoreLegacyBookSql(fresh.book_id, legacy);
            else restoreBookSql(db, fresh.book_id, path.join(snapshotDir, "book-state.sqlite"), meta.bookSqlHash, bookRestoreTarget(db, fresh.book_id));
            deleteTrashRow(trashId);
          });
        } catch (error) {

          try {
            await moveBookDirectoryToTrash(fresh.book_id, repoDir);
            setBookTrashPhase(fresh, "ready");
          } catch {   }
          throw new AppError("trash_book_restore_failed", "书籍数据库未能完整还原，回收快照已保留，可修复后重试", 409, { cause: error instanceof Error ? error.message : "sqlite" });
        }
      }
      await purgeDirectorySafe(snapshotDir).catch(() => undefined);
      publish(fresh.book_id, "trash", { action: "restored", kind: "book", trashId, bookId: fresh.book_id }, { type: "book" });
      return { kind: "book", bookId: fresh.book_id, lineId: null, targetId: fresh.target_id };
    });
  }

  const snapshotDir = checkedSnapshotDirectory(row);
  if (row.kind === "chapter") {
    const lineId = assertLineId(row.line_id ?? MAIN_LINE);
    if (!(await bookExists(row.book_id))) {
      throw new AppError("book_not_found", "原书已不在书架上，请先恢复原书再恢复章节", 409);
    }
    if (!isLineActive(row.book_id, lineId)) {
      throw new AppError("target_line_deleted", "原剧情线已删除，请先恢复该剧情线后再恢复章节", 409);
    }
    const metaRaw = await readFileIfExists(path.join(snapshotDir, "chapter.json"));
    if (!metaRaw) {
      throw new AppError("trash_snapshot_missing", "章节备份文件已丢失，无法恢复", 410);
    }
    const meta = JSON.parse(metaRaw) as TrashChapterMeta;
    const bodyText = (await readFileIfExists(path.join(snapshotDir, "body.txt"))) ?? "";

    return withLineLock(row.book_id, lineId, async () => {
      const framework = await readFramework(row.book_id, lineId);
      if (allChapters(framework).some((c) => c.id === meta.chapter.id)) {
        throw new AppError("chapter_already_exists", "该章节已经在目录中，无需重复恢复", 409);
      }
      let targetPart = framework.parts.find((p) => p.id === meta.partId);
      if (!targetPart) {
        if (framework.parts.length === 0) {
          framework.parts.push({ id: meta.partId || `part_${randomBytes(6).toString("hex")}`, title: meta.partTitle || "第一部", summary: "", climax: "", chapters: [] });
        }
        targetPart = framework.parts.at(-1)!;
      }
      const insertAt = Math.min(Math.max(0, meta.indexInPart), targetPart.chapters.length);
      targetPart.chapters.splice(insertAt, 0, { ...meta.chapter, updatedAt: now() });
      await writeFramework(row.book_id, framework, lineId);
      if (meta.hadBody || bodyText.length > 0) {
        await writeChapterBody(row.book_id, meta.chapter.id, bodyText, lineId);
      }
      await commitBook(row.book_id, ["framework.json", `manuscript/${meta.chapter.id}.txt`], `从回收站恢复章节：${meta.chapter.title}`, lineId);
      deleteTrashRow(trashId);
      await purgeDirectorySafe(snapshotDir).catch(() => undefined);
      publish(row.book_id, "framework", { lineId, chapterId: meta.chapter.id, restored: true });
      publish(row.book_id, "manuscript", { lineId, chapterId: meta.chapter.id, restored: true });
      publish(row.book_id, "trash", { action: "restored", kind: "chapter", trashId, bookId: row.book_id, lineId }, { type: "book" });
      return { kind: "chapter", bookId: row.book_id, lineId, targetId: meta.chapter.id };
    });
  }

  if (row.kind === "deconstruct") {
    const workId = assertDeconstructWorkId(row.target_id || row.book_id);
    const workBackupDir = path.join(snapshotDir, "work");
    return withDeconstructLock(workId, async () => {
      const destDir = deconstructWorkDir(workId);
      if (await pathExists(destDir)) {
        throw new AppError("deconstruct_work_already_exists", "目标拆书作品目录已存在，无法直接还原覆盖", 409);
      }
      if (await pathExists(workBackupDir)) {
        await moveDirSafe(workBackupDir, destDir);
      }
      clearDeconstructWorkDeleted(workId);
      deleteTrashRow(trashId);
      await purgeDirectorySafe(snapshotDir).catch(() => undefined);
      publish(DECONSTRUCT_CHANNEL, "deconstruct", { action: "work_restored", workId, trashId }, { type: "global" });
      publish(workId, "trash", { action: "restored", kind: "deconstruct", trashId, workId }, { type: "book" });
      return { kind: "deconstruct", bookId: workId, lineId: null, targetId: workId };
    });
  }

  const targetLineId = assertLineId(row.line_id ?? row.target_id);
  if (!(await bookExists(row.book_id))) {
    throw new AppError("book_not_found", "原书已不在书架上，请先恢复原书", 409);
  }
  return withBookLock(row.book_id, async () => {
    if (isLineActive(row.book_id, targetLineId)) {
      throw new AppError("line_already_active", "这条剧情线已经处于活跃状态", 409);
    }

    const parseMeta = (raw: string | null): TrashLineMeta | null => {
      try {
        const m = JSON.parse(raw ?? "null") as TrashLineMeta | null;
        return m && typeof m.lineName === "string" ? m : null;
      } catch { return null; }
    };
    const meta = parseMeta(row.meta_json) ?? parseMeta(await readFileIfExists(path.join(snapshotDir, "line.json")));
    if (!meta) throw new AppError("trash_line_restore_failed", "剧情线描述缺失或已损坏，存档已保留", 409);
    await restoreArchivedLineWorktree(row.book_id, targetLineId);
    const db = getDb();
    db.prepare("UPDATE lines SET deleted_at = NULL, updated_at = ? WHERE book_id = ? AND id = ?").run(now(), row.book_id, targetLineId);
    if (meta.wasOfficial === true && !getStoredOfficialLineId(row.book_id)) {
      writeOfficialLineSetting(row.book_id, targetLineId);
    }

    deleteTrashRow(trashId);
    await purgeDirectorySafe(snapshotDir).catch(() => undefined);
    const restoredLine = db.prepare("SELECT * FROM lines WHERE book_id = ? AND id = ?").get(row.book_id, targetLineId);
    publish(row.book_id, "line", { action: "opened", line: restoredLine, lineId: targetLineId }, { type: "book" });
    publish(row.book_id, "trash", { action: "restored", kind: "line", trashId, bookId: row.book_id, lineId: targetLineId }, { type: "book" });
    return { kind: "line", bookId: row.book_id, lineId: targetLineId, targetId: targetLineId };
  });
}

export async function purgeTrashItem(trashId: string, confirmed = true): Promise<void> {
  assertTrashId(trashId);
  if (confirmed !== true) {
    throw new AppError("trash_purge_confirmation", "彻底清理前请再确认一次，彻底删除后将无法恢复", 409);
  }
  const row = getTrashRow(trashId);
  if (!row) {
    throw new AppError("trash_item_not_found", "回收站里找不到这条记录", 404);
  }
  if (row.kind === "book") {
    await withBookLock(row.book_id, async () => {
      const fresh = getTrashRow(trashId);
      if (!fresh) return;
      if (interruptedBookTrash(fresh)) throw new AppError("book_trash_pending", "回收或还原尚未完成，请先恢复该记录", 409);
      await purgeDirectorySafe(checkedSnapshotDirectory(fresh));
      deleteTrashRow(trashId);
      publish(row.book_id, "trash", { action: "purged", kind: "book", trashId, bookId: row.book_id }, { type: "book" });
    });
    return;
  }
  const snapshotDir = checkedSnapshotDirectory(row);
  if (row.kind === "deconstruct") {
    const workId = row.target_id || row.book_id;
    try {
      purgeDeconstructWorkRow(workId);
    } catch {

    }
    await purgeDirectorySafe(snapshotDir).catch(() => undefined);
    deleteTrashRow(trashId);
    publish(DECONSTRUCT_CHANNEL, "deconstruct", { action: "work_purged", workId, trashId }, { type: "global" });
    publish(workId, "trash", { action: "purged", kind: "deconstruct", trashId, workId }, { type: "book" });
    return;
  }
  await purgeDirectorySafe(snapshotDir).catch(() => undefined);
  deleteTrashRow(trashId);
  publish(row.book_id, "trash", { action: "purged", kind: row.kind, trashId, bookId: row.book_id }, { type: "book" });
}

export function readTrashTextSnapshotSync(trashId: string): string | null {
  try {
    return readFileSync(path.join(trashSnapshotDir(trashId), "body.txt"), "utf8");
  } catch {
    return null;
  }
}
