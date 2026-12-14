import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { countWords } from "../../../shared/text.js";
import { normalizeFramework } from "./framework.js";
import { getDb, insertCreatedRecord, deleteMemoryRunsForLine, replaceChapterWordCountsForLine } from "../db.js";
import { AppError } from "../errors.js";
import { readFileIfExists, runGit, writeFileAtomic } from "../git.js";
import { readCommitSnapshotBatch } from "../git-batch.js";
import { publish } from "./events.js";
import { invalidateFileCachesInDir } from "./file-cache.js";
import { isPidAlive } from "../instance-lock.js";
import { recoverLineWorktrees } from "./worktree-links.js";
import {
  MAIN_LINE,
  assertBookId,
  assertLineId,
  assertLineWritable,
  bookDir,
  collectDiskWhitelistPaths,
  commitWhitelistState,
  isWhitelistBookPath,
  lineDir,
  listBookIds,
  readBookFile,
  withLineLock,
} from "./storage.js";

const CHAPTER_ID = /^ch_[a-z0-9]{8,32}$/;

type RestoreListener = (bookId: string, lineId: string) => void;
const restoreListeners = new Set<RestoreListener>();

export function registerBookRestoreListener(listener: RestoreListener): () => void {
  restoreListeners.add(listener);
  return () => restoreListeners.delete(listener);
}

function restoredCounts(bookId: string, files: ReadonlyMap<string, string>) {
  try {
    const book = JSON.parse(files.get("book.json") ?? "");
    if (book.id !== bookId) throw new Error("book mismatch");
    const framework = normalizeFramework(JSON.parse(files.get("framework.json") ?? ""));
    return framework.parts.flatMap((part) => part.chapters.map(({ id: chapterId }) => {
      if (!CHAPTER_ID.test(chapterId)) throw new Error("invalid chapter");
      // Outlined chapters need not have a manuscript file yet.
      const body = files.get(`manuscript/${chapterId}.txt`) ?? "";
      const version = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
      return { chapterId, version, wordCount: countWords(body) };
    }));
  } catch {
    throw new AppError("invalid_archive", "存档中的书籍信息或框架不完整，未覆盖当前稿件", 409);
  }
}

type RestoreIntent = { safety: string; target: string; token: string };

function clearIntent(bookId: string): void {
  getDb().prepare("DELETE FROM created_records WHERE request_id = ? AND kind = 'archive_restore'")
    .run("archive_restore:" + bookId);
}

function invalidateRestoredFiles(bookId: string, lineId: string): void {
  invalidateFileCachesInDir(lineDir(bookId, lineId));
  for (const listener of restoreListeners) listener(bookId, lineId);
}

function finishRestore(bookId: string, lineId: string, archive: string, files: ReadonlyMap<string, string>): void {
  // Each step is idempotent. The journal is retired last, never between filesystem and SQLite.
  invalidateRestoredFiles(bookId, lineId);
  replaceChapterWordCountsForLine(bookId, lineId, restoredCounts(bookId, files));
  deleteMemoryRunsForLine(bookId, lineId);
  clearIntent(bookId);
  for (const topic of ["manuscript", "framework", "lore", "memory", "foreshadowing", "archive"] as const) {
    publish(bookId, topic, { lineId, restored: true, archive });
  }
}

async function applySnapshot(cwd: string, files: ReadonlyMap<string, string>, other?: ReadonlyMap<string, string>) {
  const paths = new Set([...await collectDiskWhitelistPaths(cwd), ...files.keys()]);
  const edits: Array<[string, string | undefined]> = [];
  for (const rel of paths) {
    const file = path.join(cwd, ...rel.split("/"));
    const existing = (await readFileIfExists(file)) ?? undefined;
    const desired = files.get(rel);
    if (existing === desired) continue;
    // Do not overwrite third-party edits made while the app was stopped.
    if (other && existing !== other.get(rel)) {
      throw new AppError("archive_external_change", "中断后发现额外的文件变更，已保留现场，请先备份并核对", 409);
    }
    edits.push([file, desired]);
  }
  for (const [file, content] of edits) {
    if (content === undefined) await fs.rm(file, { force: true });
    else await writeFileAtomic(file, content);
  }
  return [...paths];
}

async function verifyCommit(cwd: string, hash: string, files: ReadonlyMap<string, string>) {
  const saved = await readCommitSnapshotBatch(cwd, hash, isWhitelistBookPath);
  if (!saved || saved.files.size !== files.size || [...files].some(([p, v]) => saved.files.get(p) !== v)) {
    throw new AppError("restore_mismatch", "恢复提交与原存档不一致，已暂停后续写入", 500);
  }
}

// Called under the book lock after a failed write, or at startup before accepting any requests.
async function resumeRestore(bookId: string, lineId: string, intent: RestoreIntent): Promise<string | null> {
  const cwd = lineDir(assertBookId(bookId), assertLineId(lineId));
  const { safety, target, token } = intent;
  if (![safety, target].every(h => /^[a-f0-9]{40}$/.test(h)) || !/^[a-f0-9-]{36}$/.test(token)) {
    throw new Error("Invalid restore journal");
  }
  const head = await runGit(cwd, ["rev-parse", "HEAD"]);
  const original = await readCommitSnapshotBatch(cwd, safety, isWhitelistBookPath);
  const expected = await readCommitSnapshotBatch(cwd, target, isWhitelistBookPath);
  if (!original || !expected) throw new Error("Missing recovery archive");
  if (head === safety) {
    await applySnapshot(cwd, original.files, expected.files);
    await runGit(cwd, ["reset", "HEAD"]); // Only the index, not a hard reset.
    invalidateRestoredFiles(bookId, lineId);
    clearIntent(bookId);
    return null;
  }
  const message = await runGit(cwd, ["log", "-1", "--format=%P%n%B"]);
  if (!message.startsWith(safety + "\n") || !message.endsWith("Qingye-Restore: " + token)) {
    throw new AppError("restore_head_changed", "恢复中断后剧情线已改变，已保留现场，请先备份并核对", 409);
  }
  await verifyCommit(cwd, head, expected.files);
  await applySnapshot(cwd, expected.files, original.files);
  finishRestore(bookId, lineId, head, expected.files);
  return head;
}

export async function recoverArchiveRestores(): Promise<void> {
  const rows = getDb().prepare("SELECT * FROM created_records WHERE kind = 'archive_restore'").all();
  for (const row of rows) {
    try {
      await resumeRestore(String(row.book_id), String(row.line_id), JSON.parse(String(row.result_json)));
    } catch (error) {
      // Preserve the pending journal and its book-level write lock until repair.
      if (!(error instanceof AppError && error.code === "line_worktree_needs_repair")) throw error;
    }
  }
}

export interface RestoreArchiveResult {
  archive: string;
  safetyArchive: string;
  targetHash: string;
  message: string;
}

export async function restoreBookArchive(
  bookId: string,
  targetHash: string,
  lineId: string = MAIN_LINE,
): Promise<RestoreArchiveResult> {
  assertBookId(bookId);
  assertLineId(lineId);
  const cleanHash = typeof targetHash === "string" ? targetHash.trim() : "";
  if (!/^[0-9a-f]{7,40}$/i.test(cleanHash)) {
    throw new AppError("invalid_archive_hash", "存档编号格式不对", 400);
  }

  return withLineLock(bookId, lineId, async () => {
    assertLineWritable(bookId, lineId);
    await readBookFile(bookId, lineId);
    const cwd = lineDir(bookId, lineId);

    const snapshot = await readCommitSnapshotBatch(cwd, cleanHash, isWhitelistBookPath);
    if (!snapshot) {
      throw new AppError("archive_not_found", "找不到这个存档记录", 404);
    }

    const shortTarget = snapshot.resolvedHash.slice(0, 7);
    const targetSubject = snapshot.subject || shortTarget;
    const { files } = snapshot;
    restoredCounts(bookId, files); // Fail before touching the working copy.
    const safety = await commitWhitelistState(cwd, `恢复前（还原 ${shortTarget} 前自动保存）`, true, snapshot.headTrackedPaths);
    const intent: RestoreIntent = { safety: safety.hash, target: snapshot.resolvedHash, token: randomUUID() };
    const restoreMessage = `恢复到：${targetSubject} (${shortTarget})`;
    insertCreatedRecord({
      request_id: "archive_restore:" + bookId, book_id: bookId, line_id: lineId,
      kind: "archive_restore", result_json: JSON.stringify(intent), created_at: new Date().toISOString(),
    });
    let archive: string;
    try {
      const touchedPaths = await applySnapshot(cwd, files);
      // Include removals, not just paths present in the target archive.
      const message = restoreMessage + "\n\nQingye-Restore: " + intent.token;
      archive = (await commitWhitelistState(cwd, message, true, touchedPaths)).hash;
    } catch (error) {
      const recovered = await resumeRestore(bookId, lineId, intent);
      if (!recovered) throw error;
      return { archive: recovered, safetyArchive: safety.hash, targetHash: snapshot.resolvedHash, message: restoreMessage };
    }
    try {
      await verifyCommit(cwd, archive, files);
      finishRestore(bookId, lineId, archive, files);
    } catch {
      throw new AppError("restore_pending", "已写入恢复提交，核对存档和重建统计尚未完成，请重启后再编辑", 500);
    }

    return {
      archive,
      safetyArchive: safety.hash,
      targetHash: snapshot.resolvedHash,
      message: restoreMessage,
    };
  });
}

const TMP_FILE_RE = /\.tmp-(\d+)-[a-f0-9]+$/i;

async function cleanupStaleTmpFiles(dir: string): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await cleanupStaleTmpFiles(full);
      continue;
    }
    if (!entry.isFile()) continue;
    const match = TMP_FILE_RE.exec(entry.name);
    if (match && !isPidAlive(Number(match[1]))) {
      await fs.rm(full, { force: true }).catch(() => undefined);
    }
  }
}

export async function recoverBookGitLocks(): Promise<void> {
  for (const bookId of await listBookIds()) {
    const root = bookDir(bookId);
    await recoverLineWorktrees(root);
    const gitDirectory = path.join(root, ".git");
    const worktrees = path.join(gitDirectory, "worktrees");
    const entries = await fs.readdir(worktrees, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    await fs.rm(path.join(gitDirectory, "index.lock"), { force: true });
    for (const entry of entries) {
      if (entry.isDirectory()) await fs.rm(path.join(worktrees, entry.name, "index.lock"), { force: true });
    }
    await cleanupStaleTmpFiles(root);
  }
}
