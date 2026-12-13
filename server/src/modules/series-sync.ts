import type { DatabaseSync } from "node:sqlite";

export function copyLegacySeriesForks(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO series_card_forks (book_id, shared_card_id, local_card_id, shared_version, forked_at)
    SELECT book_id, shared_card_id, local_card_id, shared_version, forked_at FROM series_card_forks_v1;
  `);
}

export interface ForkRow {
  book_id: string;
  shared_card_id: string;
  local_card_id: string;
  shared_version: number;
  forked_at: string;
  latest_shared_version?: number | null;
}

export function listForkRows(db: DatabaseSync, bookId: string): ForkRow[] {
  return db.prepare(`
    SELECT f.book_id, f.shared_card_id, f.local_card_id, f.shared_version, f.forked_at,
           CASE WHEN sc.deleted_at IS NULL THEN sc.version ELSE NULL END AS latest_shared_version
    FROM series_card_forks f
    LEFT JOIN series_lore_cards sc ON sc.id = f.shared_card_id
    WHERE f.book_id = ?
    ORDER BY f.forked_at DESC, f.shared_card_id ASC
  `).all(bookId) as unknown as ForkRow[];
}

export function listForkLocalIds(db: DatabaseSync, bookId: string, sharedCardId: string): string[] {
  const rows = db.prepare("SELECT local_card_id FROM series_card_forks WHERE book_id = ? AND shared_card_id = ?")
    .all(bookId, sharedCardId) as Array<{ local_card_id: string }>;
  return rows.map((row) => row.local_card_id);
}

export function removeForkRows(db: DatabaseSync, bookId: string, sharedCardId: string): boolean {
  const result = db.prepare("DELETE FROM series_card_forks WHERE book_id = ? AND shared_card_id = ?")
    .run(bookId, sharedCardId);
  return Number(result.changes) > 0;
}

export function insertForkRow(db: DatabaseSync, row: ForkRow): void {
  db.prepare(`
    INSERT INTO series_card_forks (book_id, shared_card_id, local_card_id, shared_version, forked_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(row.book_id, row.shared_card_id, row.local_card_id, row.shared_version, row.forked_at);
}
