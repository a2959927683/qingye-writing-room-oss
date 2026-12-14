import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { GIT_EXE } from "./config.js";
import { assertLineGitReady } from "./worktree-guard.js";

function batchGitEnv(): NodeJS.ProcessEnv {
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

async function resolveGitDirs(cwd: string): Promise<{ gitDir: string; commonDir: string } | null> {
  const dotGit = path.join(cwd, ".git");
  try {
    const st = await fs.stat(dotGit);
    if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
    if (!st.isFile()) return null;
    const raw = await fs.readFile(dotGit, "utf8");
    const match = /^gitdir:\s*(.+)$/im.exec(raw.trim());
    if (!match) return null;
    const rawDir = match[1]!.trim();
    const gitDir = path.isAbsolute(rawDir) ? rawDir : path.resolve(cwd, rawDir);
    let commonDir = gitDir;
    try {
      const commonRaw = (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim();
      if (commonRaw) commonDir = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(gitDir, commonRaw);
    } catch {

    }
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

const SHA40_RE = /^[0-9a-f]{40}$/i;

export async function readHeadFast(cwd: string): Promise<string | null | undefined> {
  assertLineGitReady(cwd);
  const dirs = await resolveGitDirs(cwd);
  if (!dirs) return null;
  let headRaw: string;
  try {
    headRaw = (await fs.readFile(path.join(dirs.gitDir, "HEAD"), "utf8")).trim();
  } catch {
    return undefined;
  }
  if (SHA40_RE.test(headRaw)) return headRaw.toLowerCase();
  if (!headRaw.startsWith("ref:")) return undefined;
  const ref = headRaw.slice(4).trim();
  if (!ref || ref.includes("..")) return undefined;

  for (const base of dirs.gitDir === dirs.commonDir ? [dirs.gitDir] : [dirs.gitDir, dirs.commonDir]) {
    try {
      const val = (await fs.readFile(path.join(base, ...ref.split("/")), "utf8")).trim();
      if (SHA40_RE.test(val)) return val.toLowerCase();
    } catch {

    }
  }

  try {
    const packed = await fs.readFile(path.join(dirs.commonDir, "packed-refs"), "utf8");
    const suffix = ` ${ref}`;
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      if (line.endsWith(suffix)) {
        const oid = line.slice(0, 40);
        if (SHA40_RE.test(oid)) return oid.toLowerCase();
      }
    }
  } catch {

  }
  try {
    await fs.access(path.join(dirs.commonDir, "reftable"));
    return undefined;
  } catch {
    return null;
  }
}

type BatchObject = { missing: true } | { missing: false; oid: string; type: string; data: Buffer };

class CatFileBatchClient {
  private readonly proc;
  private buf: Buffer = Buffer.alloc(0);
  private readonly waiters: Array<(obj: BatchObject) => void> = [];
  private failed: Error | null = null;
  private stderr = "";

  constructor(cwd: string) {
    assertLineGitReady(cwd);
    this.proc = spawn(GIT_EXE, ["cat-file", "--batch"], {
      cwd,
      env: batchGitEnv(),
      windowsHide: true,
    });
    this.proc.stderr.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
      this.drainBuffer();
    });
    this.proc.on("error", (err) => this.rejectAll(err));
    this.proc.on("close", (code) => {
      if (this.waiters.length > 0) {
        this.rejectAll(new Error(`git cat-file --batch 提前结束 (code=${code}): ${this.stderr.trim()}`));
      }
    });
  }

  private rejectAll(err: Error): void {
    this.failed = err;
    while (this.waiters.length > 0) this.waiters.shift()!({ missing: true });
  }

  private drainBuffer(): void {
    while (this.waiters.length > 0) {
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) return;
      const header = this.buf.subarray(0, nl).toString("utf8");
      if (header.endsWith(" missing")) {
        this.buf = this.buf.subarray(nl + 1);
        this.waiters.shift()!({ missing: true });
        continue;
      }
      const sp1 = header.indexOf(" ");
      const sp2 = header.indexOf(" ", sp1 + 1);
      if (sp1 <= 0 || sp2 <= sp1) {
        this.rejectAll(new Error(`git cat-file 响应头异常: ${header}`));
        return;
      }
      const oid = header.slice(0, sp1);
      const type = header.slice(sp1 + 1, sp2);
      const size = Number(header.slice(sp2 + 1));
      if (!Number.isSafeInteger(size) || size < 0) {
        this.rejectAll(new Error(`git cat-file 对象字节长度异常: ${header}`));
        return;
      }
      const frameEnd = nl + 1 + size + 1;
      if (this.buf.length < frameEnd) return;
      const data = this.buf.subarray(nl + 1, nl + 1 + size);
      this.buf = this.buf.subarray(frameEnd);
      this.waiters.shift()!({ missing: false, oid, type, data });
    }
  }

  queryMany(specs: readonly string[]): Promise<BatchObject[]> {
    if (specs.length === 0) return Promise.resolve([]);
    if (this.failed) return Promise.reject(this.failed);
    return new Promise((resolve, reject) => {
      const results: BatchObject[] = new Array(specs.length);
      let remaining = specs.length;
      specs.forEach((_, idx) => {
        this.waiters.push((obj) => {
          results[idx] = obj;
          remaining -= 1;
          if (remaining === 0) {
            if (this.failed) reject(this.failed);
            else resolve(results);
          }
        });
      });
      this.proc.stdin.write(`${specs.join("\n")}\n`, "utf8");
    });
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) resolve();
      else this.proc.once("close", () => resolve());
    });
  }
}

export async function withCommitBlobReader<T>(
  cwd: string,
  commit: string,
  work: (read: (paths: readonly string[]) => Promise<Array<string | null>>) => Promise<T>,
): Promise<T> {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(commit)) throw new Error("Expected a full Git object ID");
  const client = new CatFileBatchClient(cwd);
  try {
    return await work(async (paths) => {
      if (paths.some((rel) => rel.includes("\r") || rel.includes("\n") || rel.includes("\0"))) throw new Error("Invalid Git batch path");
      const objects = await client.queryMany(paths.map((rel) => `${commit}:${rel}`));
      return objects.map((obj) => !obj.missing && obj.type === "blob" ? obj.data.toString("utf8") : null);
    });
  } finally {
    await client.close();
  }
}

const WHITELIST_TREE_DIRS = new Set(["lore", "lore/cards", "manuscript", "memory", "sources"]);

function parseRawTreeEntries(buf: Buffer): Array<{ mode: string; name: string; oid: string }> {
  const entries: Array<{ mode: string; name: string; oid: string }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) throw new Error("Invalid archive tree");
    const mode = buf.subarray(pos, sp).toString("ascii");
    const nul = buf.indexOf(0x00, sp + 1);
    if (nul < 0 || nul + 21 > buf.length) throw new Error("Truncated archive tree");
    const name = buf.subarray(sp + 1, nul).toString("utf8");
    const oid = buf.subarray(nul + 1, nul + 21).toString("hex");
    entries.push({ mode, name, oid });
    pos = nul + 21;
  }
  return entries;
}

function parseCommitObject(raw: string): { treeOid: string; subject: string } {
  const sep = raw.indexOf("\n\n");
  const header = sep >= 0 ? raw.slice(0, sep) : raw;
  const body = sep >= 0 ? raw.slice(sep + 2) : "";
  const treeMatch = /^tree ([0-9a-f]{40})$/m.exec(header);
  const firstPara = body.trimStart().split(/\n\s*\n/, 1)[0] ?? "";
  const subject = firstPara.replace(/\r?\n/g, " ").trim();
  return { treeOid: treeMatch?.[1] ?? "", subject };
}

export interface CommitSnapshotBatchResult {
  resolvedHash: string;
  subject: string;
  targetPaths: string[];
  files: Map<string, string>;
  headTrackedPaths: string[];
}

export async function readCommitSnapshotBatch(
  cwd: string,
  commitRef: string,
  isAllowedPath: (rel: string) => boolean,
): Promise<CommitSnapshotBatchResult | null> {
  const client = new CatFileBatchClient(cwd);
  try {
    const [targetObj, headTreeObj] = await client.queryMany([`${commitRef}^{commit}`, "HEAD^{tree}"]);
    if (!targetObj || targetObj.missing || targetObj.type !== "commit") return null;

    const { treeOid, subject } = parseCommitObject(targetObj.data.toString("utf8"));
    if (!treeOid) return null;

    const collectTree = async (rootTreeOid: string, captureBlobs: boolean) => {
      const paths: string[] = [];
      const blobs: Array<{ rel: string; oid: string }> = [];
      let queue: Array<{ oid: string; prefix: string }> = [{ oid: rootTreeOid, prefix: "" }];
      while (queue.length > 0) {
        const objs = await client.queryMany(queue.map((q) => q.oid));
        const nextQueue: Array<{ oid: string; prefix: string }> = [];
        objs.forEach((obj, idx) => {
          if (obj.missing || obj.type !== "tree") throw new Error("Missing archive tree");
          const { prefix } = queue[idx]!;
          for (const entry of parseRawTreeEntries(obj.data)) {
            const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.mode === "40000" || entry.mode === "040000") {
              if (WHITELIST_TREE_DIRS.has(rel)) nextQueue.push({ oid: entry.oid, prefix: rel });
            } else if (isAllowedPath(rel)) {
              if (!/^100(644|755)$/.test(entry.mode) || /[\\/]/.test(entry.name)) throw new Error("Invalid archive entry");
              paths.push(rel);
              if (captureBlobs) blobs.push({ rel, oid: entry.oid });
            }
          }
        });
        queue = nextQueue;
      }
      return { paths: paths.sort(), blobs };
    };

    const targetCollected = await collectTree(treeOid, true);
    if (!headTreeObj || headTreeObj.missing || headTreeObj.type !== "tree") throw new Error("Missing HEAD tree");
    const headTrackedPaths = (await collectTree(headTreeObj.oid, false)).paths;

    const blobObjs = await client.queryMany(targetCollected.blobs.map((b) => b.oid));
    const files = new Map<string, string>();
    blobObjs.forEach((obj, idx) => {
      if (obj.missing || obj.type !== "blob") throw new Error("Missing archive file");
      files.set(targetCollected.blobs[idx]!.rel, new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(obj.data));
    });

    return {
      resolvedHash: targetObj.oid,
      subject,
      targetPaths: targetCollected.paths,
      files,
      headTrackedPaths,
    };
  } finally {
    await client.close().catch(() => undefined);
  }
}

export async function stagePathsFromStdin(cwd: string, paths: readonly string[]): Promise<void> {
  assertLineGitReady(cwd);
  if (paths.length === 0) return;
  const normalized = paths.map((p) => p.replaceAll("\\", "/"));
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(GIT_EXE, ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      cwd,
      env: batchGitEnv(),
      windowsHide: true,
    });
    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git add 失败：${stderr.trim()}`));
    });
    proc.stdin.end(Buffer.from(normalized.join("\0"), "utf8"));
  });
}
