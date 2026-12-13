import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export const PROJECT_ROOT = path.resolve(here, "../..");
export const DATA_DIR = path.resolve(PROJECT_ROOT, process.env.WRITE_DATA_DIR?.trim() || "data");
for (const name of ["dist", "public", ".git"]) {
  const relative = path.relative(path.join(PROJECT_ROOT, name), DATA_DIR);
  if (DATA_DIR === PROJECT_ROOT || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))) {
    throw new Error("请将 WRITE_DATA_DIR 指向独立数据目录，不要放在项目根目录、发布目录或 Git 元数据中");
  }
}
export const BOOKS_DIR = path.join(DATA_DIR, "books");
export const DECONSTRUCT_DIR = path.join(DATA_DIR, "deconstruct");
export const DECONSTRUCT_WORKS_DIR = path.join(DECONSTRUCT_DIR, "works");
export const TRASH_DECONSTRUCT_DIR = path.join(DATA_DIR, "trash", "deconstruct");
export const DB_FILE = path.join(DATA_DIR, "app.db");
export const PORT = Number(process.env.PORT ?? 5173);
export const HOST = process.env.HOST?.trim() || "127.0.0.1";
// The installed edition never looks for an executable inside a book or on the user's PATH.
export const GIT_EXE = process.env.QINGYE_DESKTOP_NONCE
  ? path.join(PROJECT_ROOT, "runtime", "git", "cmd", "git.exe")
  : "git";
