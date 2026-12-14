import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { promises as fs } from "node:fs";
import path from "node:path";
import { currentTenantId, tenantBooksDir, tenantScopeKey } from "../tenant.js";
import { GIT_EXE } from "../config.js";
import { getOrComputeRequestCache } from "../request-cache.js";
import { countWords } from "../../../shared/text.js";
import { createHash } from "node:crypto";
import {
  getDb,
  getCreatedRecord,
  getSetting,
  saveChapterWordCount,
} from "../db.js";
import { AppError } from "../errors.js";
import {
  commitPaths,
  commitStagedOrNoop,
  currentHead,
  initRepo,
  listCommits,
  pathExists,
  readFileIfExists,
  runGit,
  runGitRaw,
  writeFileAtomic,
  type CommitEntry,
} from "../git.js";
import { stagePathsFromStdin } from "../git-batch.js";
import { assertLineGitReady, setLineWorktreeReady } from "../worktree-guard.js";
import { recoverLineWorktrees } from "./worktree-links.js";
import { publish } from "./events.js";
import { createFileSignatureCache, invalidateFileCachePath, invalidateFileCachesInDir } from "./file-cache.js";

export const MAIN_LINE = "main";

const LINE_ID = /^[a-z0-9_-]{1,40}$/;

export interface BookFile {
  id: string;
  title: string;
  genre: "novel";
  synopsis: string;
  createdAt: string;
  lastOpenedAt: string;
  defaultLineId: string;
}

const BOOK_ID = /^book_[a-z0-9]{8,32}$/;
const CARD_ID = /^card_[a-z0-9]{8,32}$/;
const CHAPTER_ID = /^ch_[a-z0-9]{8,32}$/;
const PROPOSAL_ID = /^prop_[a-z0-9]{8,32}$/;
const TASK_ID = /^task_[a-z0-9]{8,32}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{8,80}$/;

export function assertBookId(id: string): string {
  if (!BOOK_ID.test(id)) throw new AppError("invalid_book_id", "这本书的编号不对", 400);
  return id;
}

export function assertCardId(id: string): string {
  if (!CARD_ID.test(id)) throw new AppError("invalid_card_id", "这张资料卡的编号不对", 400);
  return id;
}

export function assertChapterId(id: string): string {
  if (!CHAPTER_ID.test(id)) throw new AppError("invalid_chapter_id", "这一章的编号不对", 400);
  return id;
}

export function assertProposalId(id: string): string {
  if (!PROPOSAL_ID.test(id)) throw new AppError("invalid_proposal_id", "这张待审批卡的编号不对", 400);
  return id;
}

export function assertTaskId(id: string): string {
  if (!TASK_ID.test(id)) throw new AppError("invalid_task_id", "这次写作任务的编号不对", 400);
  return id;
}

export function assertLineId(id: string): string {
  if (!LINE_ID.test(id)) throw new AppError("invalid_line_id", "这条剧情线的编号不对", 400);
  return id;
}

export function assertRequestId(id: string): string {
  if (!REQUEST_ID.test(id)) {
    throw new AppError("invalid_request_id", "这次请求的编号不对，请刷新页面再试", 400);
  }
  return id;
}

export function bookDir(bookId: string): string {
  return path.join(tenantBooksDir(), assertBookId(bookId));
}

export function lineDir(bookId: string, lineId: string = MAIN_LINE): string {
  const root = bookDir(bookId);
  if (lineId === MAIN_LINE) return root;
  return path.join(root, ".lines", assertLineId(lineId));
}

export function bookFile(bookId: string, lineId: string = MAIN_LINE): string {
  return path.join(lineDir(bookId, lineId), "book.json");
}

export function frameworkFile(bookId: string, lineId: string = MAIN_LINE): string {
  return path.join(lineDir(bookId, lineId), "framework.json");
}

export function loreDir(bookId: string, lineId: string = MAIN_LINE): string {
  return path.join(lineDir(bookId, lineId), "lore", "cards");
}

export function loreFile(bookId: string, cardId: string, lineId: string = MAIN_LINE): string {
  return path.join(loreDir(bookId, lineId), `${assertCardId(cardId)}.json`);
}

export function manuscriptFile(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
): string {
  return path.join(lineDir(bookId, lineId), "manuscript", `${assertChapterId(chapterId)}.txt`);
}

export async function ensureBookRepo(bookId: string): Promise<string> {
  const dir = bookDir(bookId);
  await fs.mkdir(dir, { recursive: true });
  await initRepo(dir);
  if (process.platform === "win32") await runGit(dir, ["config", "core.longpaths", "true"]);
  const attrs = path.join(dir, ".gitattributes");
  if (!(await pathExists(attrs))) {
    await writeFileAtomic(attrs, "* text=auto eol=lf\n*.png binary\n.lines/ export-ignore\n");
  }
  return dir;
}

export type JsonFileReadResult<T> =
  | { ok: true; value: T; raw: string }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "corrupt"; raw: string; error: AppError };

export async function readJsonFileResult<T>(
  file: string,
  label: string,
): Promise<JsonFileReadResult<T>> {
  const raw = await readFileIfExists(file);
  if (raw === null) return { ok: false, reason: "missing" };
  try {
    return { ok: true, value: JSON.parse(raw) as T, raw };
  } catch {
    return {
      ok: false,
      reason: "corrupt",
      raw,
      error: new AppError("content_corrupt", `${label}的内容读不了，请检查数据目录里的原文`, 422),
    };
  }
}

export async function readJsonFile<T>(file: string, label: string): Promise<T> {
  const result = await readJsonFileResult<T>(file, label);
  if (result.ok) return result.value;
  if (result.reason === "missing") {
    throw new AppError("content_missing", `${label}不存在，可能被移动或删除了`, 404);
  }
  throw new AppError("content_corrupt", `${label}的内容读不了，请检查数据目录里的原文`, 500);
}

const bookFileCache = createFileSignatureCache<BookFile>();

export async function writeJsonFile(file: string, value: unknown): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
  invalidateFileCachePath(file);
}

export async function readBookFile(
  bookId: string,
  lineId?: string,
): Promise<BookFile> {
  const file = bookFile(bookId, lineId ?? await defaultLineOf(bookId));
  const book = await bookFileCache.getOrLoad(file, () => readJsonFile<BookFile>(file, "这本书的信息"));
  return { ...book, defaultLineId: book.defaultLineId ?? MAIN_LINE };
}

export async function writeBookFile(book: BookFile): Promise<void> {
  const file = bookFile(book.id, book.defaultLineId || MAIN_LINE);
  await writeJsonFile(file, book);
  await bookFileCache.set(file, { ...book, defaultLineId: book.defaultLineId || MAIN_LINE });
}

export async function bookExists(bookId: string): Promise<boolean> {
  const lineId = effectiveBookLine(bookId);
  if (!lineId) return false;
  try {
    await fs.access(bookFile(bookId, lineId));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export async function listBookIds(): Promise<string[]> {
  try {
    const entries = await fs.readdir(tenantBooksDir(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && BOOK_ID.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function assertLineCommittable(bookId: string, lineId: string): void {
  const row = getDb().prepare("SELECT deleted_at FROM lines WHERE book_id = ? AND id = ?")
    .get(assertBookId(bookId), assertLineId(lineId)) as { deleted_at: string | null } | undefined;
  if (row && row.deleted_at !== null) {
    throw new AppError("target_line_deleted", "这条剧情线已删除", 409);
  }
}

export function assertLineWritable(bookId: string, lineId: string): void {
  if (!isLineActive(bookId, lineId)) {
    throw new AppError("target_line_deleted", "这条剧情线已删除", 409);
  }
  assertLineGitReady(lineDir(bookId, lineId));
}

export async function commitBook(
  bookId: string,
  relativePaths: string[],
  message: string,
  lineId: string = MAIN_LINE,
): Promise<string | null> {
  assertLineCommittable(bookId, lineId);
  const deferred = deferredCommits.getStore();
  if (deferred?.active && deferred.bookId === bookId && deferred.lineId === lineId) {
    for (const file of relativePaths) {
      if (!deferred.paths.has(file)) {
        throw new AppError("unexpected_proposal_write", "这条改动写到了清单之外的位置", 500);
      }
    }
    return null;
  }
  return commitPaths(lineDir(bookId, lineId), relativePaths, message);
}

export async function listArchives(
  bookId: string,
  lineId: string = MAIN_LINE,
  limit = 80,
): Promise<CommitEntry[]> {
  return listCommits(lineDir(bookId, lineId), limit);
}

export const MANUAL_ARCHIVE_PREFIX = "手动存档：";

export {
  recoverBookGitLocks,
  recoverArchiveRestores,
  registerBookRestoreListener,
  restoreBookArchive,
  type RestoreArchiveResult,
} from "./storage-restore.js";

type PurgeListener = (bookId: string, lineId?: string) => void;
const purgeListeners = new Set<PurgeListener>();

export function registerBookPurgeListener(listener: PurgeListener): () => void {
  purgeListeners.add(listener);
  return () => purgeListeners.delete(listener);
}

export function notifyBookPurged(bookId: string, lineId?: string): void {
  assertBookId(bookId);
  if (lineId !== undefined) assertLineId(lineId);
  invalidateFileCachesInDir(lineId ? lineDir(bookId, lineId) : bookDir(bookId));
  for (const listener of purgeListeners) {
    try {
      listener(bookId, lineId);
    } catch (error) {
      console.error("[storage] 清理钩子执行失败", error);
    }
  }
}

const WHITELIST_ROOT_FILES = new Set([
  "book.json",
  "book-settings.json",
  "genre-template.json",
  "framework.json",
  "foreshadowing.json",
]);

export function isWhitelistBookPath(relative: string): boolean {
  const rel = relative.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!rel || rel.includes("..") || rel.startsWith(".")) return false;
  if (WHITELIST_ROOT_FILES.has(rel)) return true;
  if (rel === "lore/order.json" || rel === "lore/cards/.gitkeep") return true;
  if (/^lore\/cards\/[a-zA-Z0-9_-]+\.json$/.test(rel)) return true;
  if (rel === "manuscript/.gitkeep" || /^manuscript\/[a-zA-Z0-9_-]+\.txt$/.test(rel)) return true;
  if (rel === "memory/.gitkeep" || /^memory\/[a-zA-Z0-9_-]+\.(?:jsonl|json)$/.test(rel)) return true;
  if (rel === "sources/.gitkeep" || /^sources\/[a-zA-Z0-9_-]+\.json$/.test(rel)) return true;
  return false;
}

export async function collectDiskWhitelistPaths(cwd: string): Promise<string[]> {
  const found: string[] = [];
  for (const rootFile of WHITELIST_ROOT_FILES) {
    if (await pathExists(path.join(cwd, rootFile))) found.push(rootFile);
  }
  const scanSubdir = async (parts: string[], prefix: string) => {
    const dir = path.join(cwd, ...parts);
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const rel = `${prefix}/${entry.name}`;
      if (isWhitelistBookPath(rel)) found.push(rel);
    }
  };
  await Promise.all([
    scanSubdir(["lore"], "lore"),
    scanSubdir(["lore", "cards"], "lore/cards"),
    scanSubdir(["manuscript"], "manuscript"),
    scanSubdir(["memory"], "memory"),
    scanSubdir(["sources"], "sources"),
  ]);
  return [...new Set(found)].sort();
}

async function listTrackedWhitelistPaths(cwd: string): Promise<string[]> {
  const raw = await runGitRaw(cwd, ["-c", "core.quotepath=false", "ls-files", "-z"]);
  return raw
    .split("\0")
    .filter(Boolean)
    .map((item) => item.replaceAll("\\", "/"))
    .filter(isWhitelistBookPath);
}

export async function commitWhitelistState(
  cwd: string,
  message: string,
  allowEmpty: boolean,
  knownTrackedPaths?: readonly string[],
): Promise<{ hash: string; hadChanges: boolean }> {
  const diskPaths = await collectDiskWhitelistPaths(cwd);
  const trackedPaths = knownTrackedPaths ?? (await listTrackedWhitelistPaths(cwd));
  const allPaths = [...new Set([...diskPaths, ...trackedPaths])];
  await stagePathsFromStdin(cwd, allPaths);
  const { hash, hadChanges } = await commitStagedOrNoop(cwd, message, allowEmpty);
  if (!hash) {
    if (!allowEmpty) throw new AppError("archive_empty", "当前书还没有存档记录", 400);
    throw new AppError("archive_failed", "保存存档点失败，请稍后再试", 500);
  }
  return { hash, hadChanges };
}

export interface ManualArchiveResult {
  archive: string;
  entry: CommitEntry;
  created: boolean;
  alreadyCurrent: boolean;
}

export async function createManualArchive(
  bookId: string,
  name: string,
  lineId: string = MAIN_LINE,
): Promise<ManualArchiveResult> {
  assertBookId(bookId);
  assertLineId(lineId);
  const cleanName = typeof name === "string" ? name.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  if (!cleanName) {
    throw new AppError("invalid_archive_name", "请填写存档点名称", 400);
  }
  const fullMessage = `${MANUAL_ARCHIVE_PREFIX}${cleanName}`;

  return withLineLock(bookId, lineId, async () => {
    assertLineWritable(bookId, lineId);
    await readBookFile(bookId, lineId);
    const cwd = lineDir(bookId, lineId);
    const latest = (await listCommits(cwd, 1))[0];
    if (latest && latest.message === fullMessage) {
      const [diskPaths, trackedPaths] = await Promise.all([
        collectDiskWhitelistPaths(cwd),
        listTrackedWhitelistPaths(cwd),
      ]);
      const allPaths = [...new Set([...diskPaths, ...trackedPaths])];
      const dirty = allPaths.length > 0
        ? (await runGit(cwd, ["status", "--porcelain", "--", ...allPaths])).length > 0
        : false;
      if (!dirty) {
        return {
          archive: latest.hash,
          entry: latest,
          created: false,
          alreadyCurrent: true,
        };
      }
    }

    const { hash } = await commitWhitelistState(cwd, fullMessage, true);
    const entry: CommitEntry = { hash, message: fullMessage, at: new Date().toISOString() };
    publish(bookId, "archive", { lineId, archive: hash, manual: true });
    return {
      archive: hash,
      entry,
      created: true,
      alreadyCurrent: false,
    };
  });
}

export async function restoreLinePathsFromCommit(
  bookId: string,
  lineId: string,
  commitHash: string,
  paths: readonly string[],
  commitMessage: string,
): Promise<{ commitHash: string; restoredPaths: string[] }> {
  assertBookId(bookId);
  assertLineId(lineId);
  const cleanHash = typeof commitHash === "string" ? commitHash.trim() : "";
  if (!/^[0-9a-f]{7,40}$/i.test(cleanHash)) {
    throw new AppError("invalid_archive_hash", "存档编号格式不对", 400);
  }
  const normalizedPaths = [...new Set(
    paths.map((item) => item.replaceAll("\\", "/").replace(/^\/+/, "")).filter(Boolean),
  )];
  for (const rel of normalizedPaths) {
    if (!isWhitelistBookPath(rel)) {
      throw new AppError("invalid_book_path", "只允许恢复书籍内容文件", 400);
    }
  }

  return withLineLock(bookId, lineId, async () => {
    assertLineWritable(bookId, lineId);
    await readBookFile(bookId, lineId);
    const cwd = lineDir(bookId, lineId);

    let resolvedCommit: string;
    try {
      resolvedCommit = await runGit(cwd, ["rev-parse", "--verify", `${cleanHash}^{commit}`]);
    } catch {
      throw new AppError("archive_not_found", "找不到对应的回退存档点", 404);
    }

    if (normalizedPaths.length === 0) {
      const head = (await currentHead(cwd)) ?? resolvedCommit;
      return { commitHash: head, restoredPaths: [] };
    }

    const treeRaw = await runGitRaw(cwd, [
      "-c",
      "core.quotepath=false",
      "ls-tree",
      "-r",
      "-z",
      "--name-only",
      resolvedCommit,
      "--",
      ...normalizedPaths,
    ]);
    const presentAtCommit = new Set(
      treeRaw.split("\0").filter(Boolean).map((item) => item.replaceAll("\\", "/")),
    );
    const targetContents = new Map<string, string>();
    for (const rel of normalizedPaths) {
      if (presentAtCommit.has(rel)) {
        targetContents.set(rel, await runGitRaw(cwd, ["show", `${resolvedCommit}:${rel}`]));
      }
    }

    const previousDisk = new Map<string, string | null>();
    for (const rel of normalizedPaths) {
      previousDisk.set(rel, await readFileIfExists(path.join(cwd, ...rel.split("/"))));
    }

    const changedOnDisk = new Set<string>();
    try {
      for (const rel of normalizedPaths) {
        const filePath = path.join(cwd, ...rel.split("/"));
        const current = previousDisk.get(rel) ?? null;
        if (targetContents.has(rel)) {
          const desired = targetContents.get(rel)!;
          if (current !== desired) {
            await writeFileAtomic(filePath, desired);
            changedOnDisk.add(rel);
          }
        } else if (current !== null) {
          await fs.rm(filePath, { force: true });
          changedOnDisk.add(rel);
        }
      }

      const toAdd: string[] = [];
      const toRemove: string[] = [];
      for (const rel of normalizedPaths) {
        if (targetContents.has(rel)) toAdd.push(rel);
        else toRemove.push(rel);
      }
      if (toAdd.length > 0) {
        await runGit(cwd, ["add", "--", ...toAdd]);
      }
      if (toRemove.length > 0) {
        await runGit(cwd, ["rm", "-f", "--cached", "--ignore-unmatch", "--", ...toRemove]);
      }

      const statusRaw = await runGitRaw(cwd, [
        "status",
        "--porcelain",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--",
        ...normalizedPaths,
      ]);
      const gitChanged = new Set(parsePorcelainPaths(statusRaw).map((item) => item.replaceAll("\\", "/")));
      let nextCommitHash = (await currentHead(cwd)) ?? resolvedCommit;
      if (gitChanged.size > 0) {
        const cleanMessage = typeof commitMessage === "string" && commitMessage.trim()
          ? commitMessage.trim()
          : "回退路径到指定存档";
        await runGit(cwd, ["commit", "-m", cleanMessage, "--", ...normalizedPaths]);
        nextCommitHash = (await currentHead(cwd)) ?? nextCommitHash;
      }

      for (const rel of normalizedPaths) {
        const chMatch = /^manuscript\/(ch_[a-z0-9]+)\.txt$/.exec(rel);
        if (!chMatch) continue;
        const chapterId = chMatch[1]!;
        if (targetContents.has(rel)) {
          const body = targetContents.get(rel)!;
          const version = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
          saveChapterWordCount(bookId, lineId, chapterId, version, countWords(body));
        } else {
          getDb()
            .prepare("DELETE FROM chapter_word_counts WHERE book_id = ? AND line_id = ? AND chapter_id = ?")
            .run(bookId, lineId, chapterId);
        }
      }

      const restoredPaths = normalizedPaths.filter((rel) => changedOnDisk.has(rel) || gitChanged.has(rel));
      return { commitHash: nextCommitHash, restoredPaths };
    } catch (error) {
      for (const [rel, original] of previousDisk.entries()) {
        const filePath = path.join(cwd, ...rel.split("/"));
        if (original === null) await fs.rm(filePath, { force: true }).catch(() => undefined);
        else await writeFileAtomic(filePath, original).catch(() => undefined);
      }
      await runGit(cwd, ["reset", "HEAD", "--", ...normalizedPaths]).catch(() => undefined);
      throw error;
    }
  });
}

interface DeferredCommits {
  bookId: string;
  lineId: string;
  paths: ReadonlySet<string>;
  active: boolean;
}

const deferredCommits = new AsyncLocalStorage<DeferredCommits>();

export async function withDeferredBookCommits<T>(
  bookId: string,
  lineId: string,
  paths: readonly string[],
  work: () => Promise<T>,
): Promise<T> {
  const context: DeferredCommits = { bookId, lineId, paths: new Set(paths), active: true };
  return deferredCommits.run(context, async () => {
    try {
      return await work();
    } finally {
      context.active = false;
    }
  });
}

function assertRelativeBookPath(relative: string): string {
  if (!/^[a-z0-9_-]+(?:\.[a-z0-9_-]+)?(?:\/[a-z0-9_-]+(?:\.[a-z0-9_-]+)?)*$/.test(relative)) {
    throw new AppError("invalid_book_path", "存档涉及的文件路径不对", 400);
  }
  return relative;
}

export interface BookFileSnapshot {
  path: string;
  content: string | null;
}

export async function snapshotBookPaths(
  bookId: string,
  lineId: string,
  paths: readonly string[],
): Promise<BookFileSnapshot[]> {
  const dir = lineDir(bookId, lineId);
  return Promise.all(paths.map(async (relative) => ({
    path: assertRelativeBookPath(relative),
    content: await readFileIfExists(path.join(dir, relative)),
  })));
}

export async function restoreBookPaths(
  bookId: string,
  lineId: string,
  snapshot: readonly BookFileSnapshot[],
): Promise<void> {
  const dir = lineDir(bookId, lineId);
  for (const entry of snapshot) {
    const file = path.join(dir, assertRelativeBookPath(entry.path));
    const current = await readFileIfExists(file);
    if (current === entry.content) continue;
    if (entry.content === null) await fs.rm(file, { force: true });
    else await writeFileAtomic(file, entry.content);
  }
  if (snapshot.length > 0) {
    await runGit(dir, ["reset", "HEAD", "--", ...snapshot.map((entry) => entry.path)]);
  }
}

function parsePorcelainPaths(status: string): string[] {
  return status
    .split("\0")
    .filter(Boolean)
    .map((row) => row.replace(/^\s*[MADRCU?!]{1,2}\s+/, ""));
}

export async function changedBookPaths(
  bookId: string, lineId: string, paths: readonly string[],
): Promise<string[]> {
  if (!paths.length) return [];
  const scoped = paths.map(assertRelativeBookPath);
  const status = await runGit(lineDir(bookId, lineId), [
    "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...scoped,
  ]);
  const changed = new Set(parsePorcelainPaths(status));
  return scoped.filter((file) => changed.has(file));
}

export async function findLineOperationCommit(
  bookId: string, lineId: string, marker: string,
): Promise<string | null> {
  return (await runGit(lineDir(bookId, lineId), [
    "log", "-1", "--format=%H", "--fixed-strings", "--grep", marker,
  ])) || null;
}

export function findAcceptCommit(bookId: string, lineId: string, operationId: string): Promise<string | null> {
  return findLineOperationCommit(bookId, lineId, "[accept-op:" + operationId + "]");
}

const gitOutput = promisify(execFile);

export async function readArchivedPath(
  bookId: string, lineId: string, commit: string, relative: string,
): Promise<string | null> {
  assertLineId(lineId);
  const cwd = bookDir(bookId);
  const file = assertRelativeBookPath(relative);
  const blob = await runGit(cwd, ["ls-tree", "-r", "--format=%(objectname)", commit, "--", file]);
  if (!blob) return null;

  const { stdout } = await gitOutput(GIT_EXE, ["cat-file", "blob", blob], {
    cwd, encoding: "utf8", windowsHide: true, maxBuffer: 20 * 1024 * 1024,
  });
  return stdout;
}

export async function pathsChangedSince(bookId: string, lineId: string, commit: string): Promise<string[]> {
  return (await runGit(lineDir(bookId, lineId), ["diff", "--name-only", "-z", "--no-renames", commit, "HEAD"]))
    .split("\0").filter(Boolean);
}

async function dirtyPaths(bookId: string, lineId: string, scope: string[]): Promise<string[]> {
  const status = await runGit(lineDir(bookId, lineId), [
    "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...scope,
  ]);
  return parsePorcelainPaths(status);
}

export async function dirtyManuscriptPaths(bookId: string, lineId: string): Promise<string[]> {
  return (await dirtyPaths(bookId, lineId, ["manuscript/"])).filter((file) => /^manuscript\/ch_[a-z0-9]+\.txt$/.test(file));
}

export async function dirtyBookContentPaths(bookId: string, lineId: string): Promise<string[]> {
  const scope = [...WHITELIST_ROOT_FILES, "lore/", "manuscript/", "memory/", "sources/"];
  return (await dirtyPaths(bookId, lineId, scope)).filter(isWhitelistBookPath);
}

export async function createLineWorktree(bookId: string, lineId: string, commit: string): Promise<void> {
  const root = bookDir(bookId);
  const safeLineId = assertLineId(lineId);
  const target = lineDir(bookId, safeLineId);
  const relTarget = `.lines/${safeLineId}`;
  if (safeLineId === MAIN_LINE) throw new AppError("invalid_line_id", "不能重建初始剧情线", 409);
  if (await pathExists(path.join(target, ".git"))) return assertLineGitReady(target);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const branch = "refs/heads/" + safeLineId;
  const existing = await runGit(root, ["for-each-ref", "--format=%(refname)", branch]);

  await runGit(root, existing
    ? ["worktree", "add", relTarget, safeLineId]
    : ["worktree", "add", "-b", safeLineId, relTarget, commit]);
  setLineWorktreeReady(target, true);
}

export async function removeLineWorktree(bookId: string, lineId: string, archive: boolean): Promise<void> {
  const root = bookDir(bookId);
  const safeLineId = assertLineId(lineId);
  const target = lineDir(bookId, safeLineId);
  if (await pathExists(target)) assertLineGitReady(target);
  const branch = "refs/heads/" + safeLineId;
  const head = await runGit(root, ["for-each-ref", "--format=%(objectname)", branch]);
  if (archive && head) await runGit(root, ["update-ref", "refs/archive/lines/" + safeLineId, head]);
  if (safeLineId === MAIN_LINE) {
    if (head) await runGit(root, ["switch", "--detach", head]);
  } else {
    const registration = await runGit(root, ["worktree", "list", "--porcelain"]);
    const registered = registration.split("\n").some((row) =>
      row.startsWith("worktree ") && path.resolve(row.slice(9)) === path.resolve(target));
    if (registered) await runGit(root, ["worktree", "remove", "--force", `.lines/${safeLineId}`]);
    setLineWorktreeReady(target, false);
  }
  if (head) await runGit(root, ["update-ref", "-d", branch, head]);
}

export async function restoreArchivedLineWorktree(bookId: string, lineId: string): Promise<string> {
  const root = bookDir(bookId);
  const safeLineId = assertLineId(lineId);
  const archiveRef = "refs/archive/lines/" + safeLineId;
  const archivedHash = (await runGit(root, ["for-each-ref", "--format=%(objectname)", archiveRef])).trim();
  if (!archivedHash) {
    throw new AppError("line_archive_missing", "找不到这条剧情线的存档记录，无法恢复", 404);
  }
  const branch = "refs/heads/" + safeLineId;
  const existingBranch = (await runGit(root, ["for-each-ref", "--format=%(objectname)", branch])).trim();
  if (safeLineId === MAIN_LINE) {
    if (!existingBranch) {
      await runGit(root, ["branch", MAIN_LINE, archivedHash]);
    }
    await runGit(root, ["switch", MAIN_LINE]);
  } else {
    await createLineWorktree(bookId, safeLineId, archivedHash);
  }
  await runGit(root, ["update-ref", "-d", archiveRef, archivedHash]).catch(() => undefined);
  return archivedHash;
}

export async function resolveBookCommitRef(bookId: string, refOrHash: string): Promise<string> {
  const root = bookDir(bookId);
  const clean = typeof refOrHash === "string" ? refOrHash.trim() : "";
  if (!clean || !/^[a-zA-Z0-9_./-]{1,80}$/.test(clean) || clean.includes("..")) {
    throw new AppError("invalid_commit_ref", "指定的版本或存档标识无效", 400);
  }
  const target = clean.includes("/") ? clean : /^[0-9a-f]{7,40}$/i.test(clean) ? `${clean}^{commit}` : `refs/heads/${clean}`;
  try {
    return (await runGit(root, ["rev-parse", "--verify", target])).trim();
  } catch {
    throw new AppError("archive_not_found", "找不到对应的版本或存档快照", 404);
  }
}

export async function readBookCommitFile(bookId: string, commitHash: string, relPath: string): Promise<string | null> {
  const rel = relPath.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!isWhitelistBookPath(rel)) {
    throw new AppError("invalid_book_path", "只允许读取书籍内容文件", 400);
  }
  const root = bookDir(bookId);
  try {
    return await runGitRaw(root, ["show", `${commitHash}:${rel}`]);
  } catch {
    return null;
  }
}

export async function listCommitWhitelistFiles(bookId: string, commitHash: string): Promise<string[]> {
  const root = bookDir(bookId);
  const raw = await runGitRaw(root, ["-c", "core.quotepath=false", "ls-tree", "-r", "-z", "--name-only", commitHash]);
  return raw
    .split("\0")
    .filter(Boolean)
    .map((item) => item.replaceAll("\\", "/"))
    .filter(isWhitelistBookPath);
}

export async function listCommitLineArchives(
  bookId: string,
  refOrHash: string,
  limit = 60,
): Promise<CommitEntry[]> {
  const hash = await resolveBookCommitRef(bookId, refOrHash);
  return listCommits(bookDir(bookId), limit, hash);
}

export function getStoredOfficialLineId(bookId: string): string | null {
  const raw = getSetting(`book.official_line:${assertBookId(bookId)}`);
  if (!raw) return null;
  try {
    const lineId = assertLineId(raw);
    return isLineActive(bookId, lineId) ? lineId : null;
  } catch {
    return null;
  }
}

export function isLineActive(bookId: string, lineId: string): boolean {
  const row = getDb().prepare("SELECT deleted_at FROM lines WHERE book_id = ? AND id = ?")
    .get(assertBookId(bookId), assertLineId(lineId));
  if (row) return row.deleted_at === null;
  return lineId === MAIN_LINE && !getDb().prepare("SELECT 1 FROM lines WHERE book_id = ? LIMIT 1").get(bookId);
}

export function effectiveBookLine(bookId: string, deviceId?: string): string | null {
  assertBookId(bookId);
  return getOrComputeRequestCache(`effLine:${currentTenantId()}:${bookId}:${deviceId ?? ""}`, () => {
    const db = getDb();
    if (deviceId) {
      const devicePos = db.prepare(`
        SELECT p.line_id FROM device_presence p
        JOIN lines l ON l.book_id = p.book_id AND l.id = p.line_id AND l.deleted_at IS NULL
        WHERE p.book_id = ? AND p.device_id = ? LIMIT 1
      `).get(bookId, deviceId);
      if (devicePos) return String(devicePos.line_id);
    }
    const officialLineId = getStoredOfficialLineId(bookId);
    if (officialLineId) return officialLineId;
    const recentPosition = db.prepare(`
      SELECT p.line_id FROM device_presence p
      JOIN lines l ON l.book_id = p.book_id AND l.id = p.line_id AND l.deleted_at IS NULL
      WHERE p.book_id = ? ORDER BY p.updated_at DESC, p.device_id ASC LIMIT 1
    `).get(bookId);
    if (recentPosition) return String(recentPosition.line_id);
    const recentLine = db.prepare(`
      SELECT id FROM lines WHERE book_id = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT 1
    `).get(bookId);
    return recentLine ? String(recentLine.id) : isLineActive(bookId, MAIN_LINE) ? MAIN_LINE : null;
  });
}

async function moveDirectorySafe(src: string, dest: string): Promise<void> {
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

export async function moveBookDirectoryToTrash(bookId: string, trashDir: string): Promise<void> {
  const src = bookDir(bookId);
  await moveDirectorySafe(src, trashDir);
}

export async function restoreBookDirectoryFromTrash(trashDir: string, bookId: string): Promise<void> {
  const dest = bookDir(bookId);
  if (await pathExists(dest)) {
    throw new AppError("book_already_exists", "同名/同编号书籍已存在，无法直接还原覆盖", 409);
  }
  await moveDirectorySafe(trashDir, dest);
  await recoverLineWorktrees(dest);
}

export async function purgeDirectorySafe(dirPath: string): Promise<void> {
  await fs.rm(dirPath, { recursive: true, force: true });
}

const tails = new Map<string, Promise<void>>();

export async function drainBookOperations(): Promise<void> {
  while (tails.size) await Promise.all([...tails.values()]);
}

const activeLock = new AsyncLocalStorage<{ lockKey: string; active: boolean }>();

export function outsideBookLock<T>(work: () => T): T {
  return activeLock.exit(work);
}

export async function withBookLock<T>(bookId: string, work: () => Promise<T>): Promise<T> {
  assertBookId(bookId);
  const lockKey = tenantScopeKey(bookId);
  const held = activeLock.getStore();
  if (held?.active && held.lockKey === lockKey) return work();
  const previous = tails.get(lockKey) ?? Promise.resolve();
  const context = { lockKey, active: true };
  const run = previous.then(() => activeLock.run(context, async () => {
    try {
      if (getCreatedRecord("archive_restore:" + bookId)?.kind === "archive_restore") {
        throw new AppError("restore_pending", "上一次恢复尚未完成，请重启后再编辑", 409);
      }
      return await work();
    } finally {
      context.active = false;
    }
  }));
  const settled = run.then(() => undefined, () => undefined);
  tails.set(lockKey, settled);
  try {
    return await run;
  } finally {
    if (tails.get(lockKey) === settled) tails.delete(lockKey);
  }
}

export function withLineLock<T>(bookId: string, lineId: string, work: () => Promise<T>): Promise<T> {
  assertLineGitReady(lineDir(bookId, lineId));
  const deferred = deferredCommits.getStore();
  if (deferred?.active && deferred.bookId === bookId && deferred.lineId === lineId) return work();
  return withBookLock(bookId, work);
}

export async function defaultLineOf(bookId: string, deviceId?: string): Promise<string> {
  const lineId = effectiveBookLine(bookId, deviceId);
  if (!lineId) throw new AppError("book_line_missing", "这本书没有可用的剧情线", 404);
  return lineId;
}

export async function withBookContext<T>(
  bookId: string,
  work: (lineId: string) => Promise<T>,
  deviceId?: string,
): Promise<T> {
  return withBookLock(bookId, async () => work(await defaultLineOf(bookId, deviceId)));
}
