import path from "node:path";
import { AppError } from "./errors.js";

// Only trust lines checked in this data directory, or just created here by Git.
// A missing .git file must never make Git walk up to the main book repository.
const books = new Map<string, Map<string, { name?: string; ready: boolean }>>();

export function resetLineWorktrees(root: string, lines: { id: string; name: string }[]): void {
  const parent = path.join(root, ".lines");
  if (!lines.length) books.delete(parent);
  else books.set(parent, new Map(lines.map(({ id, name }) => [id, { name, ready: false }])));
}

export function setLineWorktreeReady(cwd: string, ready: boolean): void {
  const parent = path.dirname(cwd);
  const id = path.basename(cwd);
  const lines = books.get(parent) ?? new Map();
  lines.set(id, { name: lines.get(id)?.name, ready });
  books.set(parent, lines);
}

export function lineWorktreeError(cwd: string): AppError {
  const id = path.basename(cwd);
  const name = books.get(path.dirname(cwd))?.get(id)?.name ?? id;
  return new AppError("line_worktree_needs_repair",
    "剧情线「" + name + "」的存档无法与当前书库核对，已暂停读写存档。请退出后保留副本，从完整备份恢复这本书（包括 .git 和 .lines），再重新打开。", 409);
}

export function assertLineGitReady(cwd: string): void {
  const parent = path.dirname(cwd);
  if (path.basename(parent) === ".lines" && !books.get(parent)?.get(path.basename(cwd))?.ready) {
    throw lineWorktreeError(cwd);
  }
}
