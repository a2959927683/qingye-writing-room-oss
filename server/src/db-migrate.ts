import type { DatabaseSync } from "node:sqlite";

export const CURRENT_SCHEMA_VERSION = 2;

const LEFTOVER_REBUILD_TABLES: ReadonlyArray<{ temp: string; target: string }> = [
  { temp: "device_presence_new", target: "device_presence" },
  { temp: "trash_items_new", target: "trash_items" },
  { temp: "review_annotations_v7", target: "review_annotations" },
];

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return Boolean(row?.name);
}

export function recoverLeftoverRebuildTables(db: DatabaseSync): void {
  for (const { temp, target } of LEFTOVER_REBUILD_TABLES) {
    if (!tableExists(db, temp)) continue;
    if (tableExists(db, target)) {
      db.exec(`DROP TABLE "${temp}"`);
    } else {
      db.exec(`ALTER TABLE "${temp}" RENAME TO "${target}"`);
    }
  }
}

function readSchemaVersion(db: DatabaseSync): number {
  if (!tableExists(db, "schema_version")) return 0;
  const row = db.prepare("SELECT version FROM schema_version WHERE id = 1").get() as
    | { version?: number }
    | undefined;
  return typeof row?.version === "number" ? row.version : 0;
}

export interface MigrationRunners {
  runLegacyMigrations: () => void;
  runInsightsMigrations: () => void;
}

export function runAllMigrationsInTransaction(
  db: DatabaseSync,
  runners: MigrationRunners,
): { applied: boolean; version: number } {
  if (readSchemaVersion(db) >= CURRENT_SCHEMA_VERSION) {
    return { applied: false, version: CURRENT_SCHEMA_VERSION };
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    if (readSchemaVersion(db) >= CURRENT_SCHEMA_VERSION) {
      db.exec("COMMIT");
      return { applied: false, version: CURRENT_SCHEMA_VERSION };
    }
    recoverLeftoverRebuildTables(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    runners.runLegacyMigrations();
    runners.runInsightsMigrations();
    db.prepare(
      "INSERT OR REPLACE INTO schema_version (id, version, updated_at) VALUES (1, ?, ?)",
    ).run(CURRENT_SCHEMA_VERSION, new Date().toISOString());
    db.exec("COMMIT");
    return { applied: true, version: CURRENT_SCHEMA_VERSION };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }
}
