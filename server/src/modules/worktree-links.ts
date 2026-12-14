import { promises as fs } from "node:fs";
import path from "node:path";
import { getDb } from "../db.js";
import { runGit, writeFileAtomic } from "../git.js";
import { resetLineWorktrees, setLineWorktreeReady } from "../worktree-guard.js";

async function directory(dir: string): Promise<boolean> {
  return fs.lstat(dir).then(s => s.isDirectory(), () => false);
}

async function metadata(file: string): Promise<string | null> {
  try {
    if (!(await fs.lstat(file)).isFile()) return null;
    const text = (await fs.readFile(file, "utf8")).replace(/\r?\n$/, "");
    return text && !/[\0\r\n]/.test(text) ? text : null;
  } catch {
    return null; // Missing or unreadable metadata is never a valid link.
  }
}

function gitPath(file: string): string {
  return file.split(path.sep).join("/");
}

// Inspect *strings*, never follow a gitfile into a previous installation.
// Relative links are valid only if they already resolve to this exact local pair.
function linkedRoot(raw: string, from: string, suffix: string, root: string): string | null {
  const target = raw.replaceAll("\\", "/");
  if (!/^(?:[a-z]:)?\//i.test(target)) {
    return gitPath(path.resolve(from, raw)) === root + suffix ? root : null;
  }
  if (!target.endsWith(suffix)) return null;
  const book = target.slice(0, -suffix.length);
  if (book.split("/").some(part => part === "." || part === "..")) return null;
  return path.posix.basename(book) === path.posix.basename(root) ? book : null;
}

export async function recoverLineWorktrees(root: string): Promise<void> {
  const lines = getDb().prepare("SELECT id, name FROM lines WHERE book_id = ? AND id <> 'main' AND deleted_at IS NULL")
    .all(path.basename(root)) as { id: string; name: string }[];
  resetLineWorktrees(root, lines);
  const lineDir = path.join(root, ".lines");
  const gitDir = path.join(root, ".git");
  const worktrees = path.join(gitDir, "worktrees");
  if (!await directory(lineDir) || !await directory(gitDir) || !await directory(worktrees)) return;

  // Interrupted line creation can leave a valid worktree not yet recorded in SQLite.
  // Git may suffix its management directory, so pair by branch, not directory name.
  const owners = new Map<string, string[]>();
  for (const entry of await fs.readdir(worktrees, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const head = await metadata(path.join(worktrees, entry.name, "HEAD"));
    const id = head && /^ref: refs\/heads\/([a-z0-9_-]{1,40})$/.exec(head)?.[1];
    if (id && id !== "main") owners.set(id, [...(owners.get(id) ?? []), entry.name]);
  }
  if (!owners.size) return;
  const refs = await runGit(root, ["for-each-ref", "--format=%(refname) %(objecttype)", "refs/heads"])
    .catch(() => "");
  const branches = new Set(refs.split("\n"));
  const here = gitPath(await fs.realpath(root));
  for (const [id, matches] of owners) {
    if (matches.length !== 1 || !branches.has("refs/heads/" + id + " commit")) continue;
    const cwd = path.join(lineDir, id);
    if (!await directory(cwd)) continue;
    const admin = path.join(worktrees, matches[0]);
    const marker = path.join(cwd, ".git");
    const backlink = path.join(admin, "gitdir");
    const forward = await metadata(marker);
    const reverse = await metadata(backlink);
    const common = await metadata(path.join(admin, "commondir"));
    if (!forward?.startsWith("gitdir: ") || !reverse || !common || path.resolve(admin, common) !== gitDir) continue;
    const adminSuffix = "/.git/worktrees/" + matches[0];
    const markerSuffix = "/.lines/" + id + "/.git";
    const from = linkedRoot(forward.slice(8), cwd, adminSuffix, here);
    const to = linkedRoot(reverse, admin, markerSuffix, here);
    // Replace the backlink first. A restart between the two atomic renames
    // sees a local backlink and can finish without consulting the former root.
    if (!from || !to || (from !== to && to !== here)) continue;
    try {
      if (to !== here) await writeFileAtomic(backlink, here + markerSuffix + "\n");
      if (from !== here) await writeFileAtomic(marker, "gitdir: " + here + adminSuffix + "\n");
    } catch {
      continue; // Keep only this line blocked; retry the pair on the next start.
    }
    setLineWorktreeReady(cwd, true);
  }
}
