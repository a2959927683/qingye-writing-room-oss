import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readHeadFast, stagePathsFromStdin } from "./git-batch.js";
import { GIT_EXE } from "./config.js";
import { assertLineGitReady, lineWorktreeError } from "./worktree-guard.js";

const execFileAsync = promisify(execFile);

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/i.test(key)) delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_AUTHOR_NAME = "青野写作室";
  env.GIT_AUTHOR_EMAIL = "qingye@localhost";
  env.GIT_COMMITTER_NAME = "青野写作室";
  env.GIT_COMMITTER_EMAIL = "qingye@localhost";
  return env;
}

export async function runGitRaw(cwd: string, args: string[]): Promise<string> {
  assertLineGitReady(cwd);
  try {
    const { stdout } = await execFileAsync(GIT_EXE, args, {
      cwd,
      env: cleanGitEnv(),
      windowsHide: true,
      maxBuffer: 20 * 1024 * 1024,
      encoding: "utf8",
    });
    return stdout;
  } catch (error) {
    const err = error as { stderr?: string; stdout?: string; message?: string };
    const detail = (err.stderr || err.stdout || err.message || "").trim();
    throw new Error(`git ${args[0] ?? ""} 失败：${detail}`);
  }
}

export async function runGit(cwd: string, args: string[]): Promise<string> {
  return (await runGitRaw(cwd, args)).trim();
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export async function initRepo(cwd: string): Promise<void> {
  await fs.mkdir(cwd, { recursive: true });
  if (!(await pathExists(path.join(cwd, ".git")))) {
    await runGit(cwd, ["init", "-b", "main"]);
  }
  await runGit(cwd, ["config", "user.name", "青野写作室"]);
  await runGit(cwd, ["config", "user.email", "qingye@localhost"]);
  await runGit(cwd, ["config", "core.autocrlf", "false"]);
  await runGit(cwd, ["config", "core.safecrlf", "false"]);
  await runGit(cwd, ["config", "commit.gpgsign", "false"]);
}

export async function writeFileAtomic(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  await fs.writeFile(tmp, content, "utf8");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rename(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        await fs.rm(tmp, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  await fs.rm(tmp, { force: true });
  throw new Error(`写入文件失败：${path.basename(file)} 正被占用，请稍后重试`);
}

export async function readFileIfExists(file: string): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await fs.readFile(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if ((code !== "EPERM" && code !== "EBUSY") || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return null;
}

class UnknownCommitPath extends Error {}

let lastMaintenanceCheck: { cwd: string; at: number } | undefined;

export async function commitStagedOrNoop(
  cwd: string,
  message: string,
  allowEmpty: boolean,
  paths?: readonly string[],
): Promise<{ hash: string | null; hadChanges: boolean }> {
  assertLineGitReady(cwd);
  const checkMaintenance = lastMaintenanceCheck?.cwd !== cwd || Date.now() - lastMaintenanceCheck.at >= 60_000;
  const args = checkMaintenance ? [] : ["-c", "maintenance.auto=false"];
  args.push("commit", "--quiet");
  if (allowEmpty) args.push("--allow-empty");
  args.push("-m", message);
  const hasPaths = Boolean(paths && paths.length > 0);
  if (hasPaths) args.push("--pathspec-from-file=-", "--pathspec-file-nul");
  const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const proc = spawn(GIT_EXE, args, { cwd, env: { ...cleanGitEnv(), LC_ALL: "C" }, windowsHide: true });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    proc.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout, stderr }));
    if (hasPaths) proc.stdin.end(Buffer.from(paths!.map((p) => p.replaceAll("\\", "/")).join("\0"), "utf8"));
    else proc.stdin.end();
  });
  if (res.code === 0) {
    if (checkMaintenance) lastMaintenanceCheck = { cwd, at: Date.now() };
    return { hash: await currentHead(cwd), hadChanges: true };
  }
  const output = `${res.stdout}\n${res.stderr}`.trim();
  if (!allowEmpty && /nothing to commit|nothing added to commit|no changes added/i.test(output)) {
    return { hash: await currentHead(cwd), hadChanges: false };
  }
  if (hasPaths && res.code === 1 && /^error: pathspec .* did not match any file\(s\) known to git/m.test(res.stderr)) {
    throw new UnknownCommitPath(output);
  }
  throw new Error(`git commit 失败：${output}`);
}

export async function commitPaths(cwd: string, relativePaths: string[], message: string): Promise<string | null> {
  const paths = relativePaths.map((p) => p.replaceAll("\\", "/"));
  if (paths.length === 0) return currentHead(cwd);

  if (paths.length === 1 && (await fs.lstat(path.join(cwd, paths[0]!)).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  }))?.isFile()) {
    try {
      return (await commitStagedOrNoop(cwd, message, false, paths)).hash;
    } catch (error) {
      if (!(error instanceof UnknownCommitPath)) throw error;
    }
  }
  await stagePathsFromStdin(cwd, paths);
  const { hash } = await commitStagedOrNoop(cwd, message, false, paths);
  return hash;
}

export async function currentHead(cwd: string): Promise<string | null> {
  const fast = await readHeadFast(cwd);
  if (fast !== undefined) return fast;
  try {
    return await runGit(cwd, ["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
}

export async function hasUncommittedPaths(cwd: string, relativePaths: string[]): Promise<boolean> {
  if (relativePaths.length === 0) return false;
  const paths = relativePaths.map((p) => p.replaceAll("\\", "/"));
  const status = await runGit(cwd, ["status", "--porcelain", "--", ...paths]);
  return status.length > 0;
}

export interface CommitEntry {
  hash: string;
  message: string;
  at: string;
}

export async function listCommits(cwd: string, limit = 80, ref?: string): Promise<CommitEntry[]> {
  try {
    const args = ref
      ? ["log", ref, `-n${limit}`, "--pretty=format:%H%x1f%cI%x1f%s"]
      : ["log", `-n${limit}`, "--pretty=format:%H%x1f%cI%x1f%s"];
    const out = await runGit(cwd, args);
    if (!out) return [];
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [hash = "", at = "", message = ""] = line.split("\u001f");
        return { hash, at, message };
      });
  } catch {
    if (path.basename(path.dirname(cwd)) === ".lines") throw lineWorktreeError(cwd);
    return [];
  }
}
