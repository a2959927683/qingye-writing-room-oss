import { createHash } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const owned = [
  "proposals", "proposal_accept_ops", "created_records", "tasks", "conversations",
  "reading_progress", "context_overrides", "archivist_cache", "context_snapshots",
  "memory_runs", "chapter_word_counts", "lines", "device_presence", "line_session_redirects",
  "line_stay_ops", "line_delete_ops", "chapter_reviews", "line_inherited_tasks",
  "diagnostic_reports", "chapter_sync_state", "writing_branch_sessions", "chapter_improv_notes",
  "chapter_prewrites", "batch_write_jobs", "batch_write_items", "chat_pending_plans",
  "series_books", "series_card_forks", "line_merge_ops", "chapter_text_cache", "beta_reader_runs",
  "beta_reader_reports", "ai_trace_reports", "ai_trace_ignores", "chapter_quality_metrics", "style_comparisons",
];
export const bookSqlScopes: ReadonlyArray<readonly [string, string]> = [
  ...owned.map((name): [string, string] => [name, "book_id = ?"]),
  ["settings", "key = 'book.official_line:' || ? OR key GLOB 'book.opened:' || ? || ':*'"],
  ["proposal_items", "proposal_id IN (SELECT id FROM proposals WHERE book_id = ?)"],
  ["conversation_messages", "conversation_id IN (SELECT id FROM conversations WHERE book_id = ?)"],
  ["conversation_summaries", "conversation_id IN (SELECT id FROM conversations WHERE book_id = ?)"],
  ["review_annotations", "review_id IN (SELECT id FROM chapter_reviews WHERE book_id = ?)"],
  ["beta_reader_findings", "report_id IN (SELECT id FROM beta_reader_reports WHERE book_id = ?)"],
];
export const bookSqlBindings = (table: string, bookId: string) => table === "settings" ? [bookId, bookId] : [bookId];
export const bookSqlIdent = (s: string) => '"' + s.replaceAll('"', '""') + '"';

function columns(db: DatabaseSync, table: string): string[] {
  return db.prepare("PRAGMA table_info(" + bookSqlIdent(table) + ")").all().map((r) => String(r.name));
}

export function bookSqlTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function checksum(file: string): string {
  const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(file, "r");
  try {
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n));
    return hash.digest("hex");
  } finally { closeSync(fd); }
}

class BookSnapshotWriter {
  private readonly archive: DatabaseSync;
  constructor(file: string) {
    this.archive = new DatabaseSync(file);
    this.archive.exec("PRAGMA synchronous=FULL");
  }
  transaction(work: () => void): void { bookSqlTransaction(this.archive, work); }
  close(): void { this.archive.close(); }
  table(name: string, definition: string, fieldCount: number) {
    if (name !== "manifest" && name !== "expansion_links" && !bookSqlScopes.some(([t]) => t === name)) {
      throw new Error("未知书籍快照表");
    }
    const table = bookSqlIdent(name);
    this.archive.exec("CREATE TABLE " + table + " (" + definition + ")");
    return this.archive.prepare("INSERT INTO " + table + " VALUES (" + Array(fieldCount).fill("?").join(",") + ")");
  }
}

export interface BookSqlRestoreTarget {
  rows(table: string, columns: string[]): (values: SQLInputValue[]) => void;
  relinkExpansion(id: string): void;
}

export function snapshotBookSql(db: DatabaseSync, bookId: string, file: string): string {
  const out = new BookSnapshotWriter(file);
  try {
    out.transaction(() => {
      out.table("manifest", "version INTEGER NOT NULL, book_id TEXT NOT NULL", 2).run(2, bookId);
      for (const [table, where] of bookSqlScopes) {
        const cols = columns(db, table);
        const fields = cols.map(bookSqlIdent).join(",");
        const add = out.table(table, fields, cols.length);
        for (const row of db.prepare(`SELECT ${fields} FROM ${bookSqlIdent(table)} WHERE ${where}`).iterate(...bookSqlBindings(table, bookId))) {
          add.run(...cols.map((key) => row[key]));
        }
      }

      const link = out.table("expansion_links", "id TEXT PRIMARY KEY", 1);
      for (const row of db.prepare("SELECT id FROM sentence_expansions WHERE book_id = ?").iterate(bookId)) link.run(row.id);
    });
  } finally {
    out.close();
  }
  return checksum(file);
}

export function verifyBookSql(file: string, digest: unknown): void {
  if (typeof digest !== "string" || checksum(file) !== digest) throw new Error("书籍数据库快照完整性校验失败");
}

export function restoreBookSql(db: DatabaseSync, bookId: string, file: string, digest: unknown, target: BookSqlRestoreTarget): void {
  verifyBookSql(file, digest);
  const saved = new DatabaseSync(file, { readOnly: true });
  try {
    const manifest = saved.prepare("SELECT version, book_id FROM manifest").get();
    if (manifest?.version !== 2 || manifest.book_id !== bookId) throw new Error("书籍数据库快照与本书不符");

    let shift = 0;
    const busy = db.prepare("SELECT 1 FROM conversation_messages WHERE sequence = ?");
    for (const row of saved.prepare("SELECT sequence FROM conversation_messages").iterate()) {
      if (busy.get(row.sequence)) {
        const high = db.prepare("SELECT MAX(sequence) AS n FROM conversation_messages").get()!;
        const low = saved.prepare("SELECT MIN(sequence) AS n FROM conversation_messages").get()!;
        shift = Number(high.n) + 1 - Number(low.n);
        break;
      }
    }
    for (const [table, where] of bookSqlScopes) {
      const source = bookSqlIdent(table);
      if (saved.prepare(`SELECT 1 FROM ${source} WHERE NOT (${where}) LIMIT 1`).get(...bookSqlBindings(table, bookId))) {
        throw new Error("书籍数据库快照包含不属于本书的行");
      }
      const cols = columns(saved, table);
      const current = new Set(columns(db, table));
      if (!cols.length || cols.some((k) => !current.has(k))) throw new Error("书籍快照列与当前数据库不兼容：" + table);
      const fields = cols.map(bookSqlIdent).join(",");
      const add = target.rows(table, cols);
      for (const row of saved.prepare(`SELECT ${fields} FROM ${source}`).iterate()) {
        if (table === "series_books" && !db.prepare("SELECT 1 FROM series WHERE id = ? AND deleted_at IS NULL").get(row.series_id)) {
          continue;
        }
        if (shift && table === "conversation_messages") row.sequence = Number(row.sequence) + shift;
        if (shift && table === "conversation_summaries" && Number(row.through_sequence) > 0) {
          row.through_sequence = Number(row.through_sequence) + shift;
        }
        add(cols.map((key) => row[key]));
      }
    }
    for (const row of saved.prepare("SELECT id FROM expansion_links").iterate()) target.relinkExpansion(String(row.id));
  } finally {
    saved.close();
  }
}
