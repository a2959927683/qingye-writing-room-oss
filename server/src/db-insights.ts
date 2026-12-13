import type { DatabaseSync } from "node:sqlite";
import { copyLegacySeriesForks } from "./modules/series-sync.js";

function columnsOf(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((item) => item.name);
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function migrateDevicePresenceForInsights(db: DatabaseSync): void {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'device_presence'")
    .get() as { sql?: string } | undefined;
  if (!row?.sql || row.sql.includes("'insights'")) return;

  db.exec("SAVEPOINT device_presence_mig");
  try {
    db.exec(`
      CREATE TABLE device_presence_new (
        device_id TEXT NOT NULL,
        book_id TEXT NOT NULL,
        line_id TEXT NOT NULL,
        view TEXT NOT NULL CHECK (view IN ('write', 'read', 'lore', 'framework', 'approval', 'book-settings', 'memory', 'context', 'insights')),
        chapter_id TEXT,
        anchor_json TEXT,
        selected_card_id TEXT,
        unsent_chat_text TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (device_id, book_id)
      );
      INSERT INTO device_presence_new (
        device_id, book_id, line_id, view, chapter_id, anchor_json, selected_card_id, unsent_chat_text, updated_at
      )
      SELECT
        device_id, book_id, line_id, view, chapter_id, anchor_json, selected_card_id, unsent_chat_text, updated_at
      FROM device_presence;
      DROP TABLE device_presence;
      ALTER TABLE device_presence_new RENAME TO device_presence;
      CREATE INDEX IF NOT EXISTS idx_device_presence_latest
        ON device_presence(updated_at DESC, device_id, book_id);
      CREATE INDEX IF NOT EXISTS idx_device_presence_per_device
        ON device_presence(device_id, updated_at DESC, book_id);
      CREATE INDEX IF NOT EXISTS idx_device_presence_per_book
        ON device_presence(book_id, updated_at DESC, device_id);
      CREATE INDEX IF NOT EXISTS idx_device_presence_per_line
        ON device_presence(book_id, line_id);
    `);
    db.exec("RELEASE SAVEPOINT device_presence_mig");
  } catch (error) {
    try {
      db.exec("ROLLBACK TO SAVEPOINT device_presence_mig");
      db.exec("RELEASE SAVEPOINT device_presence_mig");
    } catch {

    }
    throw error;
  }
}

export function createInsightsTables(db: DatabaseSync): void {

  const forkKey = db.prepare(
    "SELECT pk FROM pragma_table_info('series_card_forks') WHERE name = 'local_card_id'",
  ).get() as { pk: number } | undefined;
  if (forkKey?.pk === 0) db.exec("ALTER TABLE series_card_forks RENAME TO series_card_forks_v1");
  db.exec(`
    CREATE TABLE IF NOT EXISTS series (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS series_books (
      book_id TEXT PRIMARY KEY,
      series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
      position INTEGER NOT NULL DEFAULT 0,
      joined_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_series_books_series ON series_books(series_id, position);
    CREATE TABLE IF NOT EXISTS series_lore_cards (
      id TEXT PRIMARY KEY,
      series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      aliases_json TEXT NOT NULL DEFAULT '[]',
      fields_json TEXT NOT NULL DEFAULT '[]',
      bring TEXT NOT NULL DEFAULT 'mentioned' CHECK (bring IN ('always','mentioned','never')),
      visible_from_position INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      origin_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_series_cards_name
      ON series_lore_cards(series_id, lower(name)) WHERE deleted_at IS NULL;
    CREATE TABLE IF NOT EXISTS series_lore_revisions (
      card_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      snapshot_json TEXT NOT NULL,
      saved_at TEXT NOT NULL,
      PRIMARY KEY (card_id, version)
    );
    CREATE TABLE IF NOT EXISTS series_card_forks (
      book_id TEXT NOT NULL,
      shared_card_id TEXT NOT NULL,
      local_card_id TEXT NOT NULL,
      shared_version INTEGER NOT NULL,
      forked_at TEXT NOT NULL,
      PRIMARY KEY (book_id, shared_card_id, local_card_id)
    );

    CREATE TABLE IF NOT EXISTS line_merge_ops (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      source_line_id TEXT NOT NULL,
      target_line_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      chapter_ids_json TEXT NOT NULL DEFAULT '[]',
      lore_ids_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK (status IN ('proposed','accepted','discarded','failed')),
      consistency_status TEXT NOT NULL DEFAULT 'none'
        CHECK (consistency_status IN ('none','running','complete','partial','failed')),
      consistency_report_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_line_merge_ops_proposal ON line_merge_ops(book_id, proposal_id);

    CREATE TABLE IF NOT EXISTS chapter_text_cache (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      sig TEXT NOT NULL,
      content_version TEXT NOT NULL DEFAULT '',
      char_count INTEGER NOT NULL,
      text TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, line_id, chapter_id)
    );

    CREATE TABLE IF NOT EXISTS beta_reader_runs (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      persona TEXT NOT NULL,
      chapter_ids_json TEXT NOT NULL,
      completed_json TEXT NOT NULL DEFAULT '[]',
      failed_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK (status IN ('queued','running','complete','failed','interrupted','stopped')),
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS beta_reader_reports (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      source_version TEXT NOT NULL,
      persona TEXT NOT NULL,
      run_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('queued','running','complete','failed','interrupted','stopped','expired')),
      scores_json TEXT,
      verdict TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      raw_output_preview TEXT,
      error_code TEXT,
      error_message TEXT,
      model TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_beta_reports_source
      ON beta_reader_reports(book_id, line_id, chapter_id, source_version, persona) WHERE status != 'expired';
    CREATE INDEX IF NOT EXISTS idx_beta_reports_chapter
      ON beta_reader_reports(book_id, line_id, chapter_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS beta_reader_findings (
      id TEXT PRIMARY KEY,
      report_id TEXT NOT NULL REFERENCES beta_reader_reports(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('pacing_slow','pacing_rushed','confusing','highlight','emotional_peak','wants_more','boring_risk')),
      severity INTEGER NOT NULL DEFAULT 3 CHECK (severity BETWEEN 1 AND 5),
      anchor_json TEXT,
      reader_comment TEXT NOT NULL,
      suggestion TEXT,
      ignored INTEGER NOT NULL DEFAULT 0 CHECK (ignored IN (0,1)),
      sort_order INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_beta_findings_report ON beta_reader_findings(report_id, sort_order, id);

    CREATE TABLE IF NOT EXISTS ai_trace_reports (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      source_version TEXT NOT NULL,
      lexicon_version INTEGER NOT NULL,
      score INTEGER NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('low','medium','high')),
      breakdown_json TEXT NOT NULL,
      spans_json TEXT NOT NULL,
      hints_json TEXT,
      hints_status TEXT NOT NULL DEFAULT 'none'
        CHECK (hints_status IN ('none','running','complete','failed')),
      hints_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_trace_source
      ON ai_trace_reports(book_id, line_id, chapter_id, source_version, lexicon_version);
    CREATE TABLE IF NOT EXISTS ai_trace_ignores (
      book_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (book_id, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS chapter_quality_metrics (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      source_version TEXT NOT NULL,
      input_signature TEXT NOT NULL DEFAULT '',
      word_count INTEGER NOT NULL,
      repetition_ratio REAL NOT NULL,
      repeat_hits INTEGER NOT NULL,
      similar_open INTEGER NOT NULL,
      similar_end INTEGER NOT NULL,
      short_para_ratio REAL NOT NULL,
      banned_hits INTEGER NOT NULL,
      avg_sentence_len REAL NOT NULL,
      sentence_len_cv REAL NOT NULL,
      dialogue_ratio REAL NOT NULL,
      computed_at TEXT NOT NULL,
      PRIMARY KEY (book_id, line_id, chapter_id)
    );

    CREATE TABLE IF NOT EXISTS style_comparisons (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      work_ids_json TEXT NOT NULL,
      scope_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('complete','failed')),
      report_json TEXT,
      raw_output_preview TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_style_cmp_book ON style_comparisons(book_id, line_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS style_blends (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      items_json TEXT NOT NULL,
      result_json TEXT,
      deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  if (!columnsOf(db, "chapter_text_cache").includes("content_version")) {
    db.exec("ALTER TABLE chapter_text_cache ADD COLUMN content_version TEXT NOT NULL DEFAULT ''");
  }
  if (!columnsOf(db, "chapter_quality_metrics").includes("input_signature")) {
    db.exec("ALTER TABLE chapter_quality_metrics ADD COLUMN input_signature TEXT NOT NULL DEFAULT ''");
  }

  if (tableExists(db, "diagnostic_reports") && !columnsOf(db, "diagnostic_reports").includes("coverage_json")) {
    db.exec("ALTER TABLE diagnostic_reports ADD COLUMN coverage_json TEXT");
  }

  if (forkKey?.pk === 0) {
    copyLegacySeriesForks(db);
    db.exec("DROP TABLE series_card_forks_v1");
  }
  migrateDevicePresenceForInsights(db);
}

export function deleteInsightsRowsForBook(db: DatabaseSync, bookId: string): void {
  db.prepare(
    "DELETE FROM beta_reader_findings WHERE report_id IN (SELECT id FROM beta_reader_reports WHERE book_id = ?)",
  ).run(bookId);
  const tables = [
    "series_books",
    "series_card_forks",
    "line_merge_ops",
    "chapter_text_cache",
    "beta_reader_reports",
    "beta_reader_runs",
    "ai_trace_reports",
    "ai_trace_ignores",
    "chapter_quality_metrics",
    "style_comparisons",
  ];
  for (const table of tables) {
    db.prepare(`DELETE FROM ${table} WHERE book_id = ?`).run(bookId);
  }
}

export function deleteInsightsRowsForLine(db: DatabaseSync, bookId: string, lineId: string): void {
  db.prepare(
    "DELETE FROM beta_reader_findings WHERE report_id IN (SELECT id FROM beta_reader_reports WHERE book_id = ? AND line_id = ?)",
  ).run(bookId, lineId);
  const tables = [
    "chapter_text_cache",
    "beta_reader_reports",
    "beta_reader_runs",
    "ai_trace_reports",
    "chapter_quality_metrics",
    "style_comparisons",
  ];
  for (const table of tables) {
    db.prepare(`DELETE FROM ${table} WHERE book_id = ? AND line_id = ?`).run(bookId, lineId);
  }
}
