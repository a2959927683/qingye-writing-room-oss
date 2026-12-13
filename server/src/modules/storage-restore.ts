import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { countWords } from "../../../shared/text.js";
import { deleteMemoryRunsForLine, replaceChapterWordCountsForLine } from "../db.js";
import { AppError } from "../errors.js";
import { readFileIfExists, runGit, writeFileAtomic } from "../git.js";
import { readCommitSnapshotBatch } from "../git-batch.js";
import { publish } from "./events.js";
import { invalidateFileCachesInDir } from "./file-cache.js";
import { isPidAlive } from "../instance-lock.js";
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

async function syncRestoredWordCounts(
  bookId: string,
  lineId: string,
  cwd: string,
  preloadedFiles?: ReadonlyMap<string, string>,
): Promise<void> {
  const rawFramework = preloadedFiles?.get("framework.json") ?? (await readFileIfExists(path.join(cwd, "framework.json")));
  const entries: Array<{ chapterId: string; version: string; wordCount: number }> = [];
  if (rawFramework) {
    try {
      const parsed = JSON.parse(rawFramework) as { parts?: Array<{ chapters?: Array<{ id?: string }> }> };
      if (Array.isArray(parsed.parts)) {
        for (const part of parsed.parts) {
          if (!Array.isArray(part?.chapters)) continue;
          for (const chapter of part.chapters) {
            if (typeof chapter?.id !== "string" || !CHAPTER_ID.test(chapter.id)) continue;
            const rel = `manuscript/${chapter.id}.txt`;
            const body = (preloadedFiles ? preloadedFiles.get(rel) : await readFileIfExists(path.join(cwd, rel))) ?? "";
            const version = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 16);
            entries.push({ chapterId: chapter.id, version, wordCount: countWords(body) });
          }
        }
      }
    } catch {

    }
  }
  replaceChapterWordCountsForLine(bookId, lineId, entries);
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
    const safety = await commitWhitelistState(cwd, `恢复前（还原 ${shortTarget} 前自动保存）`, true, snapshot.headTrackedPaths);

    const { targetPaths, files: targetFiles } = snapshot;

    const currentDiskPaths = await collectDiskWhitelistPaths(cwd);
    const touchedPaths = [...new Set([...currentDiskPaths, ...targetPaths])];
    const previousDisk = new Map<string, string | null>();
    for (const rel of touchedPaths) {
      previousDisk.set(rel, await readFileIfExists(path.join(cwd, ...rel.split("/"))));
    }

    const restoreMessage = `恢复到：${targetSubject} (${shortTarget})`;
    let committed: { hash: string; hadChanges: boolean };
    try {
      for (const rel of currentDiskPaths) {
        if (!targetFiles.has(rel)) {
          await fs.rm(path.join(cwd, ...rel.split("/")), { force: true });
        }
      }

      for (const [rel, content] of targetFiles.entries()) {
        const filePath = path.join(cwd, ...rel.split("/"));
        const existing = previousDisk.get(rel) ?? null;
        if (existing !== content) {
          await writeFileAtomic(filePath, content);
        }
      }

      committed = await commitWhitelistState(cwd, restoreMessage, true, targetPaths);
    } catch (error) {
      for (const [rel, original] of previousDisk.entries()) {
        const filePath = path.join(cwd, ...rel.split("/"));
        if (original === null) {
          await fs.rm(filePath, { force: true }).catch(() => undefined);
        } else {
          await writeFileAtomic(filePath, original).catch(() =>
            fs.writeFile(filePath, original, "utf8").catch(() => undefined),
          );
        }
      }
      await runGit(cwd, ["reset", "HEAD"]).catch(() => undefined);
      throw error;
    }

    for (const listener of restoreListeners) {
      try {
        listener(bookId, lineId);
      } catch (error) {
        console.error("[storage] 恢复钩子执行失败", error);
      }
    }
    invalidateFileCachesInDir(cwd);
    await syncRestoredWordCounts(bookId, lineId, cwd, targetFiles);
    deleteMemoryRunsForLine(bookId, lineId);

    publish(bookId, "manuscript", { lineId, restored: true, archive: committed.hash });
    publish(bookId, "framework", { lineId, restored: true, archive: committed.hash });
    publish(bookId, "lore", { lineId, restored: true, archive: committed.hash });
    publish(bookId, "memory", { lineId, restored: true, archive: committed.hash });
    publish(bookId, "foreshadowing", { lineId, restored: true, archive: committed.hash });
    publish(bookId, "archive", { lineId, restored: true, archive: committed.hash });

    return {
      archive: committed.hash,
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
