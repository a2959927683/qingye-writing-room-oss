import path from "node:path";
import { updateTrashMeta, type TrashItemRow } from "../db.js";
import { AppError } from "../errors.js";
import { readFileIfExists } from "../git.js";

export interface TrashBookSqlBackup {
  officialLineId: string | null;
  lines: Array<{
    book_id: string;
    id: string;
    name: string;
    source_line_id: string | null;
    source_commit: string | null;
    fork_chapter_id: string | null;
    forked_objects_json: string;
    created_at: string;
    updated_at: string;
    deleted_at: string | null;
  }>;
  memoryRuns: Array<{
    book_id: string;
    line_id: string;
    chapter_id: string;
    status: string;
    error_code: string | null;
    error_message: string | null;
    record_count: number;
    pending_count: number;
    input_digest: string | null;
    task_id: string | null;
    updated_at: string;
  }>;
}

export function bookTrashMeta(row: TrashItemRow): Record<string, unknown> {
  try {
    const meta: unknown = JSON.parse(row.meta_json);
    if (meta && typeof meta === "object" && !Array.isArray(meta)) return meta as Record<string, unknown>;
  } catch {   }
  throw new AppError("trash_corrupt_meta", "回收记录元数据损坏，快照已保留", 409);
}

export function setBookTrashPhase(row: TrashItemRow, phase: "ready" | "restoring", hash?: string): void {
  const meta = { ...bookTrashMeta(row), bookSqlPhase: phase, ...(hash ? { bookSqlHash: hash } : {}) };
  updateTrashMeta(row.id, JSON.stringify(meta));
}

export function interruptedBookTrash(row: TrashItemRow): boolean {
  if (row.kind !== "book") return false;
  try {
    const { bookSqlPhase } = bookTrashMeta(row);
    return bookSqlPhase === "moving" || bookSqlPhase === "restoring";
  } catch { return false; }
}

export async function readLegacyBookBackup(row: TrashItemRow): Promise<TrashBookSqlBackup> {
  try {
    const raw = await readFileIfExists(path.join(row.snapshot_dir, "sqlite-backup.json"));
    const data = JSON.parse(raw ?? "") as TrashBookSqlBackup;
    if (!Array.isArray(data.lines) || !Array.isArray(data.memoryRuns) ||
        ![...data.lines, ...data.memoryRuns].every((r) => r.book_id === row.book_id)) throw new Error("bad book");
    return data;
  } catch {
    throw new AppError("trash_book_restore_failed", "旧书数据库快照缺失或损坏，未移动书稿，回收记录已保留", 409);
  }
}
