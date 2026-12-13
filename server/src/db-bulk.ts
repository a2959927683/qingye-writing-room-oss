import { getDb } from "./db.js";

export function listArchivistCacheByPrefix(bookId: string, kindPrefix: string): Map<string, unknown> {
  const escaped = kindPrefix.replace(/[\\%_]/g, "\\$&");
  const rows = getDb()
    .prepare(
      "SELECT kind, input_digest, payload_json FROM archivist_cache WHERE book_id = ? AND kind LIKE ? ESCAPE '\\'",
    )
    .all(bookId, `${escaped}%`) as Array<{ kind: string; input_digest: string; payload_json: string }>;
  const map = new Map<string, unknown>();
  for (const row of rows) {
    try {
      map.set(`${row.kind}\u0000${row.input_digest}`, JSON.parse(row.payload_json));
    } catch {
      console.warn("[archivist] 旧缓存读不了", row.kind);
    }
  }
  return map;
}
