import type { DatabaseSync, StatementSync } from "node:sqlite";

const MAX_CACHED_SQL_LENGTH = 4096;

export function attachStatementCache(db: DatabaseSync, maxSize = 512): DatabaseSync {
  const origPrepare = db.prepare.bind(db);
  const origClose = db.close.bind(db);
  const cache = new Map<string, StatementSync>();

  (db as unknown as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    if (sql.length > MAX_CACHED_SQL_LENGTH) {
      return origPrepare(sql);
    }
    const hit = cache.get(sql);
    if (hit !== undefined) {
      cache.delete(sql);
      cache.set(sql, hit);
      return hit;
    }
    const stmt = origPrepare(sql);
    if (cache.size >= maxSize) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(sql, stmt);
    return stmt;
  };

  db.close = () => {
    cache.clear();
    return origClose();
  };

  return db;
}
