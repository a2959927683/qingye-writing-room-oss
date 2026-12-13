import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { ChapterScanKind, ContextCardOverride, EditorAnnotationKind, LineDeleteStatus, LineStayStatus, PresenceView, ProposalAcceptStatus, ProposalItemStatus, ProposalKind, ProposalStatus, ReadingBackground, ReviewStatus, DeconstructAnalysisMode, DeconstructBoundarySource, DeconstructJobPhase, DeconstructJobStatus, DeconstructSourceFormat, DeconstructWorkStatus, TaskStatus, TrashItemKind } from "../../shared/types.js";
import { runAllMigrationsInTransaction } from "./db-migrate.js";
import { attachStatementCache } from "./db-stmt.js";
import { bookSqlTransaction, bookSqlScopes, bookSqlBindings, bookSqlIdent, type BookSqlRestoreTarget } from "./book-trash-sql.js";
import { createInsightsTables, deleteInsightsRowsForLine } from "./db-insights.js";
import { ROOT_TENANT, currentTenantId, isTenantActive, registerTenantIdleHook, tenantDataDir, tenantDbFile } from "./tenant.js";

export type { ProposalKind, ProposalStatus, TaskStatus } from "../../shared/types.js";

export interface ProposalRow {
  id: string;
  book_id: string;
  line_id: string;
  kind: ProposalKind;
  status: ProposalStatus;
  payload_json: string;
  revision: number;
  sort_order: number;
  source?: string | null;
  auto_accepted?: number;
  rollback_commit_hash?: string | null;
  accept_commit_hash?: string | null;
  affected_paths_json?: string | null;
  stale_reason?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreatedRecordRow {
  request_id: string;
  book_id: string;
  line_id: string;
  kind: string;
  result_json: string;
  created_at: string;
}

export interface ProposalItemRow {
  id: string;
  proposal_id: string;
  target_kind: string;
  target_id: string;
  operation: "add" | "update" | "delete";
  before_json: string | null;
  after_json: string | null;
  base_version: string | null;
  anchor_json: string | null;
  status: ProposalItemStatus;
  sort_order: number;
}

export interface ProposalAcceptOpRow {
  operation_id: string;
  proposal_id: string;
  book_id: string;
  line_id: string;
  device_id: string | null;
  item_ids_json: string;
  item_decisions_json: string | null;
  target_line_id: string;
  forked_objects_json?: string | null;
  base_head: string | null;
  pre_accept_commit_hash?: string | null;
  snapshot_json: string;
  status: ProposalAcceptStatus;
  commit_hash: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationMessageRow {
  sequence: number;
  id: string;
  conversation_id: string;
  line_id: string;
  chapter_id: string | null;
  role: "user" | "assistant";
  text: string;
  status: TaskStatus;
  task_id: string | null;
  tool_calls_json: string | null;
  proposal_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReadingProgressRow {
  book_id: string;
  line_id: string;
  chapter_id: string;
  quote: string;
  before_text: string;
  after_text: string;
  updated_at: string;
}

export interface ReadingSettingsRow {
  id: 1;
  background: ReadingBackground;
  font_size: number;
  line_height: number;
}

export interface DevicePresenceRow {
  device_id: string;
  book_id: string;
  line_id: string;
  view: PresenceView;
  chapter_id: string | null;
  anchor_json: string | null;
  selected_card_id: string | null;
  unsent_chat_text: string;
  updated_at: string;
}

export interface ChapterReviewRow {
  id: string;
  book_id: string;
  line_id: string;
  chapter_id: string;
  proposal_id: string | null;
  source_version: string;
  task_id: string | null;
  status: ReviewStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export type ReviewAnnotationRow = {
  id: string;
  review_id: string;
  anchor_json: string;
  message: string;
  suggestion: string | null;
  matched_chapter_id: string | null;
  ignored: 0 | 1;
  sort_order: number;
} & (
  | { source: "editor"; kind: EditorAnnotationKind }
  | { source: "scan"; kind: ChapterScanKind }
);

export interface StoryLineRow {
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
}

export interface LineSessionRedirectRow {
  book_id: string;
  source_line_id: string;
  chapter_id: string;
  edit_session_id: string;
  opened_line_id: string;
  target_base_version: string;
  created_at: string;
}

export interface LineStayOpRow {
  op_id: string;
  book_id: string;
  source_line_id: string;
  new_line_id: string;
  device_id: string | null;
  forked_objects_json: string;
  status: LineStayStatus;
  conflict_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface LineDeleteOpRow {
  op_id: string;
  book_id: string;
  line_id: string;
  fallback_line_id: string;
  pre_archive_head: string;
  status: LineDeleteStatus;
  device_ids_json: string;
  created_at: string;
  updated_at: string;
}

export interface ContextOverrideRow {
  book_id: string;
  line_id: string;
  chapter_id: string;
  card_id: string;
  decision: ContextCardOverride;
}

export type TaskLane = "foreground" | "background";

export interface TaskRow {
  id: string;
  book_id: string;
  line_id: string;
  kind: string;
  chapter_id: string | null;
  proposal_id: string | null;
  status: TaskStatus;
  lane?: TaskLane;
  retry_count?: number;
  stop_reason?: string | null;
  input_digest?: string | null;
  error_code: string | null;
  error_message: string | null;
  first_token_ms: number | null;

  text: string;
  created_at: string;
  started_at: string | null;
  updated_at: string;
  finished_at: string | null;
}

const MAX_OPEN_TENANT_DBS = 64;
const databases = new Map<string, DatabaseSync>();

function columnsOf(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.map((item) => item.name);
}

function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  if (columnsOf(db, table).includes(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function openAndMigrateDb(tenantId: string): DatabaseSync {
  const dir = tenantDataDir(tenantId);
  const file = tenantDbFile(tenantId);
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(file);
  try {

    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;");
    runAllMigrationsInTransaction(db, {
      runLegacyMigrations: () => migrateDb(db),
      runInsightsMigrations: () => createInsightsTables(db),
    });
    db.exec("PRAGMA foreign_keys = ON;");
  } catch (error) {
    db.close();
    throw error;
  }
  return attachStatementCache(db);
}

function evictIdleTenantDbs(targetMax: number): void {
  for (const [key, handle] of databases.entries()) {
    if (databases.size <= targetMax) break;
    if (key === ROOT_TENANT || isTenantActive(key)) continue;
    try { handle.close(); } catch {   }
    databases.delete(key);
  }
}
registerTenantIdleHook(() => { if (databases.size > MAX_OPEN_TENANT_DBS) evictIdleTenantDbs(MAX_OPEN_TENANT_DBS); });

function getDbForTenant(tenantId: string): DatabaseSync {
  const cached = databases.get(tenantId);
  if (cached) {
    if (tenantId !== ROOT_TENANT) { databases.delete(tenantId); databases.set(tenantId, cached); }
    return cached;
  }
  if (databases.size >= MAX_OPEN_TENANT_DBS) evictIdleTenantDbs(MAX_OPEN_TENANT_DBS - 1);
  const db = openAndMigrateDb(tenantId);
  databases.set(tenantId, db);
  return db;
}

export function getRootDb(): DatabaseSync {
  return getDbForTenant(ROOT_TENANT);
}

export function getDb(): DatabaseSync {
  return getDbForTenant(currentTenantId());
}

function migrateDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL DEFAULT 'main',
      kind TEXT NOT NULL DEFAULT 'lore',
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proposal_items (
      id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_id TEXT NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('add', 'update', 'delete')),
      before_json TEXT,
      after_json TEXT,
      base_version TEXT,
      anchor_json TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'conflict', 'expired', 'superseded', 'skipped')),
      sort_order INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proposal_accept_ops (
      operation_id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      device_id TEXT,
      item_ids_json TEXT NOT NULL,
      item_decisions_json TEXT,
      target_line_id TEXT NOT NULL,
      forked_objects_json TEXT,
      base_head TEXT,
      snapshot_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('applying', 'committed', 'rolled_back')),
      commit_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS created_records (
      request_id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      chapter_id TEXT,
      proposal_id TEXT,
      status TEXT NOT NULL,
      lane TEXT NOT NULL DEFAULT 'foreground',
      retry_count INTEGER NOT NULL DEFAULT 0,
      stop_reason TEXT,
      input_digest TEXT,
      error_code TEXT,
      error_message TEXT,
      first_token_ms INTEGER,
      text TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      started_at TEXT,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS conversation_messages (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      conversation_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL,
      task_id TEXT,
      tool_calls_json TEXT,
      proposal_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      through_sequence INTEGER NOT NULL,
      text TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reading_progress (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      quote TEXT NOT NULL,
      before_text TEXT NOT NULL,
      after_text TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, line_id)
    );
    CREATE TABLE IF NOT EXISTS reading_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      background TEXT NOT NULL CHECK (background IN ('white', 'yellow', 'dark')),
      font_size REAL NOT NULL,
      line_height REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS context_overrides (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('include', 'exclude')),
      PRIMARY KEY (book_id, line_id, chapter_id, card_id)
    );
    CREATE TABLE IF NOT EXISTS archivist_cache (
      book_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, kind, input_digest)
    );
    CREATE TABLE IF NOT EXISTS context_snapshots (
      proposal_id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_runs (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      status TEXT NOT NULL,
      error_code TEXT,
      error_message TEXT,
      record_count INTEGER NOT NULL DEFAULT 0,
      pending_count INTEGER NOT NULL DEFAULT 0,
      input_digest TEXT,
      task_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, line_id, chapter_id)
    );
    CREATE TABLE IF NOT EXISTS chapter_word_counts (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      version TEXT NOT NULL,
      word_count INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, line_id, chapter_id)
    );
    CREATE TABLE IF NOT EXISTS custom_genre_templates (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL DEFAULT 1,
      name TEXT NOT NULL,
      template_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sentence_expansions (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      sentence TEXT NOT NULL,
      genre_id TEXT NOT NULL,
      template_json TEXT NOT NULL,
      book_title TEXT NOT NULL,
      synopsis TEXT NOT NULL,
      chapter_title TEXT NOT NULL,
      chapter_text TEXT NOT NULL,
      cards_json TEXT NOT NULL,
      versions_json TEXT NOT NULL,
      error TEXT,
      book_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  createWorkspaceTables(db);
  createContinuityTables(db);

  ensureColumn(db, "proposals", "line_id", "TEXT NOT NULL DEFAULT 'main'");
  const proposalColumns = columnsOf(db, "proposals");
  if (proposalColumns.includes("card_json") && !proposalColumns.includes("payload_json")) {
    db.exec("ALTER TABLE proposals RENAME COLUMN card_json TO payload_json");
  }
  ensureColumn(db, "proposals", "payload_json", "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, "proposals", "kind", "TEXT NOT NULL DEFAULT 'lore'");
  ensureColumn(db, "tasks", "text", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "tasks", "lane", "TEXT NOT NULL DEFAULT 'foreground'");
  ensureColumn(db, "tasks", "retry_count", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "tasks", "stop_reason", "TEXT");
  ensureColumn(db, "proposal_accept_ops", "device_id", "TEXT");
  ensureColumn(db, "proposal_accept_ops", "item_decisions_json", "TEXT");
  ensureColumn(db, "proposal_accept_ops", "forked_objects_json", "TEXT");
  ensureColumn(db, "tasks", "input_digest", "TEXT");
  ensureColumn(db, "memory_runs", "input_digest", "TEXT");
  ensureColumn(db, "memory_runs", "task_id", "TEXT");
  ensureColumn(db, "lines", "forked_objects_json", "TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, "line_delete_ops", "device_ids_json", "TEXT NOT NULL DEFAULT '[]'");
  createVersionTables(db);
  createWritingTaskTables(db);
  migrateDeconstruct(db);
  ensureColumn(db, "proposals", "source", "TEXT DEFAULT 'manual'");
  ensureColumn(db, "proposals", "auto_accepted", "INTEGER DEFAULT 0");
  ensureColumn(db, "proposals", "rollback_commit_hash", "TEXT");
  ensureColumn(db, "proposals", "accept_commit_hash", "TEXT");
  ensureColumn(db, "proposals", "affected_paths_json", "TEXT");
  ensureColumn(db, "proposals", "stale_reason", "TEXT");
  ensureColumn(db, "proposal_accept_ops", "pre_accept_commit_hash", "TEXT");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_proposals_book_line ON proposals(book_id, line_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_proposal_items_proposal ON proposal_items(proposal_id, sort_order);
    CREATE INDEX IF NOT EXISTS idx_proposal_accept_ops_status ON proposal_accept_ops(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_chapter ON tasks(book_id, line_id, chapter_id, kind);
    CREATE INDEX IF NOT EXISTS idx_tasks_lane_status ON tasks(lane, status, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_open_book
      ON conversations(book_id) WHERE closed_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_conversation_messages_sequence
      ON conversation_messages(conversation_id, sequence);
  `);
}

function createWorkspaceTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lines (
      book_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      source_line_id TEXT,
      source_commit TEXT,
      fork_chapter_id TEXT,
      forked_objects_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY (book_id, id)
    );
    CREATE INDEX IF NOT EXISTS idx_lines_active_book
      ON lines(book_id, updated_at DESC, created_at DESC, id) WHERE deleted_at IS NULL;
    CREATE TABLE IF NOT EXISTS device_presence (
      device_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      view TEXT NOT NULL CHECK (view IN ('write', 'read', 'lore', 'framework', 'approval', 'book-settings', 'memory', 'context')),
      chapter_id TEXT,
      anchor_json TEXT,
      selected_card_id TEXT,
      unsent_chat_text TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      PRIMARY KEY (device_id, book_id)
    );
    CREATE INDEX IF NOT EXISTS idx_device_presence_latest
      ON device_presence(updated_at DESC, device_id, book_id);
    CREATE INDEX IF NOT EXISTS idx_device_presence_per_device
      ON device_presence(device_id, updated_at DESC, book_id);
    CREATE INDEX IF NOT EXISTS idx_device_presence_per_book
      ON device_presence(book_id, updated_at DESC, device_id);
    CREATE INDEX IF NOT EXISTS idx_device_presence_per_line
      ON device_presence(book_id, line_id);
    CREATE TABLE IF NOT EXISTS line_session_redirects (
      book_id TEXT NOT NULL,
      source_line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      edit_session_id TEXT NOT NULL,
      opened_line_id TEXT NOT NULL,
      target_base_version TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (book_id, source_line_id, chapter_id, edit_session_id)
    );
    CREATE TABLE IF NOT EXISTS line_stay_ops (
      op_id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      source_line_id TEXT NOT NULL,
      new_line_id TEXT NOT NULL,
      device_id TEXT,
      forked_objects_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('checking', 'files_written', 'memory_done', 'done', 'conflict')),
      conflict_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_line_stay_active
      ON line_stay_ops(book_id, new_line_id) WHERE status IN ('checking', 'files_written', 'memory_done');
    CREATE TABLE IF NOT EXISTS line_delete_ops (
      op_id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      fallback_line_id TEXT NOT NULL,
      pre_archive_head TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('deleting', 'archived', 'marked', 'done')),
      device_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_line_delete_active
      ON line_delete_ops(book_id, line_id) WHERE status IN ('deleting', 'archived', 'marked');
    CREATE TABLE IF NOT EXISTS chapter_reviews (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      proposal_id TEXT,
      source_version TEXT NOT NULL,
      task_id TEXT,
      status TEXT NOT NULL,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_reviews_source
      ON chapter_reviews(book_id, line_id, chapter_id, IFNULL(proposal_id, ''), source_version)
      WHERE status != 'expired';
    CREATE INDEX IF NOT EXISTS idx_chapter_reviews_latest
      ON chapter_reviews(book_id, line_id, chapter_id, updated_at DESC, id);
    CREATE TABLE IF NOT EXISTS review_annotations (
      id TEXT PRIMARY KEY,
      review_id TEXT NOT NULL REFERENCES chapter_reviews(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('editor', 'scan', 'reader')),
      kind TEXT NOT NULL,
      anchor_json TEXT NOT NULL,
      message TEXT NOT NULL,
      suggestion TEXT,
      matched_chapter_id TEXT,
      ignored INTEGER NOT NULL DEFAULT 0 CHECK (ignored IN (0, 1)),
      sort_order INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS line_inherited_tasks (
      book_id TEXT NOT NULL,
      source_line_id TEXT NOT NULL,
      target_line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      source_task_id TEXT NOT NULL,
      expected_input_digest TEXT,
      status TEXT NOT NULL,
      PRIMARY KEY (book_id, target_line_id, chapter_id)
    );
    CREATE INDEX IF NOT EXISTS idx_inherited_source
      ON line_inherited_tasks(book_id, source_line_id, status);
    CREATE INDEX IF NOT EXISTS idx_review_annotations_order
      ON review_annotations(review_id, sort_order, id);
  `);
  const reviewIndex = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_chapter_reviews_source'",
  ).get() as { sql?: string } | undefined;
  if (reviewIndex?.sql && !reviewIndex.sql.includes("status != 'expired'")) {
    db.exec(`
      DROP INDEX IF EXISTS idx_chapter_reviews_source;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_reviews_source
        ON chapter_reviews(book_id, line_id, chapter_id, IFNULL(proposal_id, ''), source_version)
        WHERE status != 'expired';
    `);
  }
  const annotTable = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'review_annotations'",
  ).get() as { sql?: string } | undefined;
  if (annotTable?.sql && !annotTable.sql.includes("'reader'")) {

    db.exec(`
      CREATE TABLE review_annotations_v7 (
        id TEXT PRIMARY KEY,
        review_id TEXT NOT NULL REFERENCES chapter_reviews(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK (source IN ('editor', 'scan', 'reader')),
        kind TEXT NOT NULL,
        anchor_json TEXT NOT NULL,
        message TEXT NOT NULL,
        suggestion TEXT,
        matched_chapter_id TEXT,
        ignored INTEGER NOT NULL DEFAULT 0 CHECK (ignored IN (0, 1)),
        sort_order INTEGER NOT NULL
      );
      INSERT INTO review_annotations_v7
        SELECT id, review_id, source, kind, anchor_json, message, suggestion, matched_chapter_id, ignored, sort_order
        FROM review_annotations;
      DROP TABLE review_annotations;
      ALTER TABLE review_annotations_v7 RENAME TO review_annotations;
      CREATE INDEX IF NOT EXISTS idx_review_annotations_order ON review_annotations(review_id, sort_order, id);
    `);
  }
}

export function closeDb(): void {
  for (const handle of databases.values()) {
    try { handle.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch {   }
    try { handle.close(); } catch {   }
  }
  databases.clear();
}

export function getSetting(key: string): string | null {
  const row = getDb().prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  getDb()
    .prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}

export function insertProposal(row: ProposalRow): void {
  getDb()
    .prepare(
      `INSERT INTO proposals (id, book_id, line_id, kind, status, payload_json, revision, sort_order, source, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.book_id,
      row.line_id,
      row.kind,
      row.status,
      row.payload_json,
      row.revision,
      row.sort_order,
      row.source ?? "manual",
      row.created_at,
      row.updated_at,
    );
}

export function listProposalRows(
  bookId: string,
  lineId: string,
  kind?: ProposalKind,
): ProposalRow[] {
  if (kind) {
    return getDb()
      .prepare(
        "SELECT * FROM proposals WHERE book_id = ? AND line_id = ? AND kind = ? ORDER BY sort_order ASC, created_at ASC",
      )
      .all(bookId, lineId, kind) as unknown as ProposalRow[];
  }
  return getDb()
    .prepare(
      "SELECT * FROM proposals WHERE book_id = ? AND line_id = ? ORDER BY sort_order ASC, created_at ASC",
    )
    .all(bookId, lineId) as unknown as ProposalRow[];
}

export function getProposalRow(id: string): ProposalRow | null {
  const row = getDb().prepare("SELECT * FROM proposals WHERE id = ?").get(id) as
    | ProposalRow
    | undefined;
  return row ?? null;
}

export function updateProposalStatus(id: string, status: ProposalRow["status"]): void {
  getDb()
    .prepare("UPDATE proposals SET status = ?, updated_at = ? WHERE id = ?")
    .run(status, new Date().toISOString(), id);
}

export function updateProposalPayload(
  id: string,
  payloadJson: string,
  revision?: number,
): void {
  if (typeof revision === "number") {
    getDb()
      .prepare(
        "UPDATE proposals SET payload_json = ?, revision = ?, updated_at = ? WHERE id = ?",
      )
      .run(payloadJson, revision, new Date().toISOString(), id);
    return;
  }
  getDb()
    .prepare("UPDATE proposals SET payload_json = ?, updated_at = ? WHERE id = ?")
    .run(payloadJson, new Date().toISOString(), id);
}

export function countPendingProposals(
  bookId: string,
  lineId: string,
  kind: ProposalKind = "lore",
): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM proposals WHERE book_id = ? AND line_id = ? AND kind = ? AND status = 'pending'",
    )
    .get(bookId, lineId, kind) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

export function countProposals(
  bookId: string,
  lineId: string,
  kind: ProposalKind = "lore",
): number {
  const row = getDb()
    .prepare(
      "SELECT COUNT(*) AS n FROM proposals WHERE book_id = ? AND line_id = ? AND kind = ?",
    )
    .get(bookId, lineId, kind) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

export function getCreatedRecord(requestId: string): CreatedRecordRow | null {
  const row = getDb()
    .prepare("SELECT * FROM created_records WHERE request_id = ?")
    .get(requestId) as CreatedRecordRow | undefined;
  return row ?? null;
}

export function insertCreatedRecord(row: CreatedRecordRow): void {
  getDb()
    .prepare(
      `INSERT INTO created_records (request_id, book_id, line_id, kind, result_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(request_id) DO NOTHING`,
    )
    .run(row.request_id, row.book_id, row.line_id, row.kind, row.result_json, row.created_at);
}

export function insertTask(row: TaskRow): void {
  getDb()
    .prepare(
      `INSERT INTO tasks (
        id, book_id, line_id, kind, chapter_id, proposal_id, status, lane, retry_count, stop_reason,
        input_digest, error_code, error_message, first_token_ms, text, created_at, started_at, updated_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.book_id,
      row.line_id,
      row.kind,
      row.chapter_id,
      row.proposal_id,
      row.status,
      row.lane ?? "foreground",
      row.retry_count ?? 0,
      row.stop_reason ?? null,
      row.input_digest ?? null,
      row.error_code,
      row.error_message,
      row.first_token_ms,
      row.text,
      row.created_at,
      row.started_at,
      row.updated_at,
      row.finished_at,
    );
}

export function getTaskRow(id: string): TaskRow | null {
  const row = getDb().prepare("SELECT * FROM tasks WHERE id = ?").get(id) as TaskRow | undefined;
  return row ?? null;
}

export function updateTask(id: string, patch: Partial<TaskRow>): void {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return;
  const assignments = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof TaskRow] ?? null);
  getDb()
    .prepare(`UPDATE tasks SET ${assignments} WHERE id = ?`)
    .run(...(values as never[]), id);
}

export function runningTaskForChapter(
  bookId: string,
  lineId: string,
  chapterId: string,
  kind: string,
): TaskRow | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM tasks WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND kind = ? AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1",
    )
    .get(bookId, lineId, chapterId, kind) as TaskRow | undefined;
  return row ?? null;
}

export function latestTaskForChapter(
  bookId: string,
  lineId: string,
  chapterId: string,
  kind: string,
): TaskRow | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM tasks WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND kind = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(bookId, lineId, chapterId, kind) as TaskRow | undefined;
  return row ?? null;
}

export function interruptRunningTasks(): TaskRow[] {
  const rows = getDb()
    .prepare("SELECT * FROM tasks WHERE status IN ('queued','running')")
    .all() as unknown as TaskRow[];
  if (rows.length > 0) {
    getDb()
      .prepare(
        "UPDATE tasks SET status = 'interrupted', error_code = 'server_restart', error_message = ?, updated_at = ? WHERE status IN ('queued','running')",
      )
      .run("服务器重启，这次写作中断了，已写的部分保留", new Date().toISOString());
  }
  return rows;
}

export function saveContextSnapshot(row: {
  proposalId: string;
  bookId: string;
  lineId: string;
  chapterId: string;
  payloadJson: string;
}): void {
  getDb()
    .prepare(
      `INSERT INTO context_snapshots (proposal_id, book_id, line_id, chapter_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(proposal_id) DO UPDATE SET payload_json = excluded.payload_json`,
    )
    .run(
      row.proposalId,
      row.bookId,
      row.lineId,
      row.chapterId,
      row.payloadJson,
      new Date().toISOString(),
    );
}

export interface ContextSnapshotRow {
  proposalId: string;
  bookId: string;
  lineId: string;
  chapterId: string;
  payloadJson: string;
}

export function getContextSnapshot(proposalId: string): ContextSnapshotRow | null {
  const row = getDb()
    .prepare(
      "SELECT proposal_id, book_id, line_id, chapter_id, payload_json FROM context_snapshots WHERE proposal_id = ?",
    )
    .get(proposalId) as
    | {
        proposal_id: string;
        book_id: string;
        line_id: string;
        chapter_id: string;
        payload_json: string;
      }
    | undefined;
  if (!row) return null;
  return {
    proposalId: row.proposal_id,
    bookId: row.book_id,
    lineId: row.line_id,
    chapterId: row.chapter_id,
    payloadJson: row.payload_json,
  };
}

export interface ChapterWordCountRow {
  version: string;
  wordCount: number;
}

export function getChapterWordCount(bookId: string, lineId: string, chapterId: string): ChapterWordCountRow | null {
  const row = getDb()
    .prepare("SELECT version, word_count FROM chapter_word_counts WHERE book_id = ? AND line_id = ? AND chapter_id = ?")
    .get(bookId, lineId, chapterId) as { version: string; word_count: number } | undefined;
  return row ? { version: row.version, wordCount: row.word_count } : null;
}

export function getChapterWordCountUpdatedAt(bookId: string, lineId: string, chapterId: string): string | null {
  const row = getDb()
    .prepare("SELECT updated_at FROM chapter_word_counts WHERE book_id = ? AND line_id = ? AND chapter_id = ?")
    .get(bookId, lineId, chapterId) as { updated_at: string } | undefined;
  return row?.updated_at ?? null;
}

export function saveChapterWordCount(bookId: string, lineId: string, chapterId: string, version: string, wordCount: number): void {
  getDb()
    .prepare(
      `INSERT INTO chapter_word_counts (book_id, line_id, chapter_id, version, word_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(book_id, line_id, chapter_id) DO UPDATE SET version = excluded.version, word_count = excluded.word_count, updated_at = excluded.updated_at`,
    )
    .run(bookId, lineId, chapterId, version, wordCount, new Date().toISOString());
}

export function getChapterWordCountsForLine(bookId: string, lineId: string): Map<string, ChapterWordCountRow> {
  const rows = getDb()
    .prepare("SELECT chapter_id, version, word_count FROM chapter_word_counts WHERE book_id = ? AND line_id = ?")
    .all(bookId, lineId) as Array<{ chapter_id: string; version: string; word_count: number }>;
  const map = new Map<string, ChapterWordCountRow>();
  for (const row of rows) map.set(row.chapter_id, { version: row.version, wordCount: row.word_count });
  return map;
}

export function replaceChapterWordCountsForLine(
  bookId: string,
  lineId: string,
  entries: ReadonlyArray<{ chapterId: string; version: string; wordCount: number }>,
): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM chapter_word_counts WHERE book_id = ? AND line_id = ?").run(bookId, lineId);
    const stmt = db.prepare(
      "INSERT INTO chapter_word_counts (book_id, line_id, chapter_id, version, word_count, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const item of entries) stmt.run(bookId, lineId, item.chapterId, item.version, item.wordCount, now);
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch {   }
    throw error;
  }
}

export interface MemoryRunRow {
  book_id: string;
  line_id: string;
  chapter_id: string;
  status: string;
  error_code: string | null;
  error_message: string | null;
  record_count: number;
  pending_count: number;
  input_digest?: string | null;
  task_id?: string | null;
  updated_at: string;
}

export function getMemoryRun(
  bookId: string,
  lineId: string,
  chapterId: string,
): MemoryRunRow | null {
  const row = getDb()
    .prepare("SELECT * FROM memory_runs WHERE book_id = ? AND line_id = ? AND chapter_id = ?")
    .get(bookId, lineId, chapterId) as MemoryRunRow | undefined;
  return row ?? null;
}

export function upsertMemoryRun(row: MemoryRunRow): void {
  getDb()
    .prepare(
      `INSERT INTO memory_runs (
         book_id, line_id, chapter_id, status, error_code, error_message, record_count, pending_count, input_digest, task_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, line_id, chapter_id) DO UPDATE SET
         status = excluded.status,
         error_code = excluded.error_code,
         error_message = excluded.error_message,
         record_count = excluded.record_count,
         pending_count = excluded.pending_count,
         input_digest = excluded.input_digest,
         task_id = excluded.task_id,
         updated_at = excluded.updated_at`,
    )
    .run(
      row.book_id,
      row.line_id,
      row.chapter_id,
      row.status,
      row.error_code,
      row.error_message,
      row.record_count,
      row.pending_count,
      row.input_digest ?? null,
      row.task_id ?? null,
      row.updated_at,
    );
}

export function listMemoryRuns(bookId: string, lineId: string): MemoryRunRow[] {
  return getDb()
    .prepare("SELECT * FROM memory_runs WHERE book_id = ? AND line_id = ?")
    .all(bookId, lineId) as unknown as MemoryRunRow[];
}

export function interruptMemoryRuns(): number {
  const result = getDb()
    .prepare(
      "UPDATE memory_runs SET status = 'interrupted', error_code = 'server_restart', error_message = ?, updated_at = ? WHERE status IN ('queued','running')",
    )
    .run("服务器重启，这一章的记录没有跑完，点“重记”可以再跑一次", new Date().toISOString());
  return Number(result.changes ?? 0);
}

export function dataDirectory(): string {
  return path.resolve(tenantDataDir());
}

export function deleteChapterWordCountsForLine(bookId: string, lineId: string): void {
  const db = getDb();
  db.prepare("DELETE FROM chapter_word_counts WHERE book_id = ? AND line_id = ?").run(bookId, lineId);
  deleteInsightsRowsForLine(db, bookId, lineId);
}

export function deleteMemoryRunsForLine(bookId: string, lineId: string): void {
  getDb().prepare("DELETE FROM memory_runs WHERE book_id = ? AND line_id = ?").run(bookId, lineId);
}

export interface CustomGenreTemplateRow {
  id: string;
  version: number;
  name: string;
  template_json: string;
  updated_at: string;
}

export function listCustomGenreRows(): CustomGenreTemplateRow[] {
  return getDb()
    .prepare("SELECT * FROM custom_genre_templates ORDER BY updated_at ASC, id ASC")
    .all() as unknown as CustomGenreTemplateRow[];
}

export function getCustomGenreRow(id: string): CustomGenreTemplateRow | null {
  const row = getDb()
    .prepare("SELECT * FROM custom_genre_templates WHERE id = ?")
    .get(id) as CustomGenreTemplateRow | undefined;
  return row ?? null;
}

export function upsertCustomGenreRow(row: CustomGenreTemplateRow): void {
  getDb()
    .prepare(
      `INSERT INTO custom_genre_templates (id, version, name, template_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         version = excluded.version,
         name = excluded.name,
         template_json = excluded.template_json,
         updated_at = excluded.updated_at`,
    )
    .run(row.id, row.version, row.name, row.template_json, row.updated_at);
}

export function deleteCustomGenreRow(id: string): number {
  const result = getDb().prepare("DELETE FROM custom_genre_templates WHERE id = ?").run(id);
  return Number(result.changes ?? 0);
}

export interface SentenceExpansionRow {
  id: string;
  status: string;
  sentence: string;
  genre_id: string;
  template_json: string;
  book_title: string;
  synopsis: string;
  chapter_title: string;
  chapter_text: string;
  cards_json: string;
  versions_json: string;
  error: string | null;
  book_id: string | null;
  created_at: string;
  updated_at: string;
}

export function insertSentenceExpansion(row: SentenceExpansionRow): void {
  getDb()
    .prepare(
      `INSERT INTO sentence_expansions (
         id, status, sentence, genre_id, template_json, book_title, synopsis,
         chapter_title, chapter_text, cards_json, versions_json, error, book_id,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id, row.status, row.sentence, row.genre_id, row.template_json,
      row.book_title, row.synopsis, row.chapter_title, row.chapter_text,
      row.cards_json, row.versions_json, row.error, row.book_id,
      row.created_at, row.updated_at,
    );
}

export function getSentenceExpansion(id: string): SentenceExpansionRow | null {
  const row = getDb()
    .prepare("SELECT * FROM sentence_expansions WHERE id = ?")
    .get(id) as SentenceExpansionRow | undefined;
  return row ?? null;
}

export function updateSentenceExpansion(id: string, patch: Partial<SentenceExpansionRow>): void {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof SentenceExpansionRow] ?? null);
  getDb().prepare(`UPDATE sentence_expansions SET ${sets} WHERE id = ?`).run(...values, id);
}


function createContinuityTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS diagnostic_reports (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL DEFAULT 'main',
      kind TEXT NOT NULL CHECK (kind IN ('consistency', 'framework_audit', 'part_audit', 'book_audit')),
      target_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ready',
      summary TEXT NOT NULL DEFAULT '',
      sections_json TEXT NOT NULL DEFAULT '[]',
      issues_json TEXT NOT NULL DEFAULT '[]',
      raw_output_preview TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_diagnostic_reports_lookup
      ON diagnostic_reports(book_id, line_id, kind, target_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS chapter_sync_state (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL DEFAULT 'main',
      chapter_id TEXT NOT NULL,
      outline_hash TEXT NOT NULL,
      body_hash TEXT NOT NULL,
      baseline_body TEXT NOT NULL DEFAULT '',
      drifted INTEGER NOT NULL DEFAULT 0,
      drift_kind TEXT,
      dismissed_pair_hash TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, line_id, chapter_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chapter_sync_state_book_line
      ON chapter_sync_state(book_id, line_id);

    CREATE TABLE IF NOT EXISTS writing_branch_sessions (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL DEFAULT 'main',
      chapter_id TEXT NOT NULL,
      status TEXT NOT NULL,
      partial_text TEXT NOT NULL DEFAULT '',
      choices_json TEXT NOT NULL DEFAULT '[]',
      selected_choice TEXT,
      custom_direction TEXT,
      task_id TEXT,
      proposal_id TEXT,
      base_version TEXT NOT NULL DEFAULT '',
      base_text TEXT NOT NULL DEFAULT '',
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_branch_sessions_chapter
      ON writing_branch_sessions(book_id, line_id, chapter_id, updated_at DESC);
  `);
  ensureColumn(db, "diagnostic_reports", "source_hash", "TEXT");
}

export interface DiagnosticReportRow {
  id: string;
  book_id: string;
  line_id: string;
  kind: "consistency" | "framework_audit" | "part_audit" | "book_audit";
  target_id: string;
  status: string;
  summary: string;
  sections_json: string;
  issues_json: string;
  raw_output_preview: string | null;
  error_message: string | null;
  source_hash?: string | null;
  created_at: string;
  updated_at: string;
}

export function insertDiagnosticReport(row: DiagnosticReportRow): void {
  getDb()
    .prepare(
      `INSERT INTO diagnostic_reports (
         id, book_id, line_id, kind, target_id, status, summary,
         sections_json, issues_json, raw_output_preview, error_message, source_hash,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id, row.book_id, row.line_id, row.kind, row.target_id, row.status,
      row.summary, row.sections_json, row.issues_json, row.raw_output_preview,
      row.error_message, row.source_hash ?? null, row.created_at, row.updated_at,
    );
}

export function getDiagnosticReport(id: string): DiagnosticReportRow | null {
  const row = getDb()
    .prepare("SELECT * FROM diagnostic_reports WHERE id = ?")
    .get(id) as DiagnosticReportRow | undefined;
  return row ?? null;
}

export function getLatestDiagnosticReport(
  bookId: string,
  lineId: string,
  kind: DiagnosticReportRow["kind"],
  targetId = "",
): DiagnosticReportRow | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM diagnostic_reports
       WHERE book_id = ? AND line_id = ? AND kind = ? AND target_id = ?
       ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    )
    .get(bookId, lineId, kind, targetId) as DiagnosticReportRow | undefined;
  return row ?? null;
}

export function listDiagnosticReports(
  bookId: string,
  lineId: string,
  kind?: DiagnosticReportRow["kind"],
): DiagnosticReportRow[] {
  if (kind) {
    return getDb()
      .prepare(
        `SELECT * FROM diagnostic_reports
         WHERE book_id = ? AND line_id = ? AND kind = ?
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(bookId, lineId, kind) as unknown as DiagnosticReportRow[];
  }
  return getDb()
    .prepare(
      `SELECT * FROM diagnostic_reports
       WHERE book_id = ? AND line_id = ?
       ORDER BY updated_at DESC, rowid DESC`,
    )
    .all(bookId, lineId) as unknown as DiagnosticReportRow[];
}

export function updateDiagnosticReport(id: string, patch: Partial<DiagnosticReportRow>): void {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof DiagnosticReportRow] ?? null);
  getDb().prepare(`UPDATE diagnostic_reports SET ${sets} WHERE id = ?`).run(...values, id);
}

export interface ChapterSyncStateRow {
  book_id: string;
  line_id: string;
  chapter_id: string;
  outline_hash: string;
  body_hash: string;
  baseline_body: string;
  drifted: number;
  drift_kind: string | null;
  dismissed_pair_hash: string | null;
  updated_at: string;
}

export function getChapterSyncStateRow(
  bookId: string,
  lineId: string,
  chapterId: string,
): ChapterSyncStateRow | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM chapter_sync_state
       WHERE book_id = ? AND line_id = ? AND chapter_id = ?`,
    )
    .get(bookId, lineId, chapterId) as ChapterSyncStateRow | undefined;
  return row ?? null;
}

export function listChapterSyncStateRows(bookId: string, lineId: string): ChapterSyncStateRow[] {
  return getDb()
    .prepare("SELECT * FROM chapter_sync_state WHERE book_id = ? AND line_id = ?")
    .all(bookId, lineId) as unknown as ChapterSyncStateRow[];
}

export function upsertChapterSyncStateRow(row: ChapterSyncStateRow): void {
  getDb()
    .prepare(
      `INSERT INTO chapter_sync_state (
         book_id, line_id, chapter_id, outline_hash, body_hash,
         baseline_body, drifted, drift_kind, dismissed_pair_hash, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (book_id, line_id, chapter_id) DO UPDATE SET
         outline_hash = excluded.outline_hash,
         body_hash = excluded.body_hash,
         baseline_body = excluded.baseline_body,
         drifted = excluded.drifted,
         drift_kind = excluded.drift_kind,
         dismissed_pair_hash = excluded.dismissed_pair_hash,
         updated_at = excluded.updated_at`,
    )
    .run(
      row.book_id, row.line_id, row.chapter_id, row.outline_hash, row.body_hash,
      row.baseline_body, row.drifted, row.drift_kind, row.dismissed_pair_hash, row.updated_at,
    );
}

export function deleteChapterSyncStateRow(bookId: string, lineId: string, chapterId: string): void {
  getDb()
    .prepare("DELETE FROM chapter_sync_state WHERE book_id = ? AND line_id = ? AND chapter_id = ?")
    .run(bookId, lineId, chapterId);
}

export interface WritingBranchSessionRow {
  id: string;
  book_id: string;
  line_id: string;
  chapter_id: string;
  status: string;
  partial_text: string;
  choices_json: string;
  selected_choice: string | null;
  custom_direction: string | null;
  task_id: string | null;
  proposal_id: string | null;
  base_version: string;
  base_text: string;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export function insertBranchSession(row: WritingBranchSessionRow): void {
  getDb()
    .prepare(
      `INSERT INTO writing_branch_sessions (
         id, book_id, line_id, chapter_id, status, partial_text, choices_json,
         selected_choice, custom_direction, task_id, proposal_id,
         base_version, base_text, error_message, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id, row.book_id, row.line_id, row.chapter_id, row.status, row.partial_text,
      row.choices_json, row.selected_choice, row.custom_direction, row.task_id,
      row.proposal_id, row.base_version, row.base_text, row.error_message,
      row.created_at, row.updated_at,
    );
}

export function getBranchSession(id: string): WritingBranchSessionRow | null {
  const row = getDb()
    .prepare("SELECT * FROM writing_branch_sessions WHERE id = ?")
    .get(id) as WritingBranchSessionRow | undefined;
  return row ?? null;
}

export function getLatestBranchSession(
  bookId: string,
  lineId: string,
  chapterId: string,
): WritingBranchSessionRow | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM writing_branch_sessions
       WHERE book_id = ? AND line_id = ? AND chapter_id = ?
       ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    )
    .get(bookId, lineId, chapterId) as WritingBranchSessionRow | undefined;
  return row ?? null;
}

export function listRunningBranchSessions(): WritingBranchSessionRow[] {
  return getDb()
    .prepare("SELECT * FROM writing_branch_sessions WHERE status IN ('writing_stage1', 'writing_stage2')")
    .all() as unknown as WritingBranchSessionRow[];
}

export function updateBranchSession(id: string, patch: Partial<WritingBranchSessionRow>): void {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof WritingBranchSessionRow] ?? null);
  getDb().prepare(`UPDATE writing_branch_sessions SET ${sets} WHERE id = ?`).run(...values, id);
}

function createVersionTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS trash_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('book', 'chapter', 'line')),
      book_id TEXT NOT NULL,
      line_id TEXT,
      target_id TEXT NOT NULL,
      title TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      snapshot_dir TEXT NOT NULL,
      deleted_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trash_expires ON trash_items(expires_at);
    CREATE INDEX IF NOT EXISTS idx_trash_book ON trash_items(book_id, kind, deleted_at DESC);
  `);
}

export interface TrashItemRow {
  id: string;
  kind: TrashItemKind;
  book_id: string;
  line_id: string | null;
  target_id: string;
  title: string;
  meta_json: string;
  snapshot_dir: string;
  deleted_at: string;
  expires_at: string;
}

export function insertTrashRow(row: TrashItemRow): void {
  getDb()
    .prepare(
      `INSERT INTO trash_items (id, kind, book_id, line_id, target_id, title, meta_json, snapshot_dir, deleted_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.kind,
      row.book_id,
      row.line_id,
      row.target_id,
      row.title,
      row.meta_json,
      row.snapshot_dir,
      row.deleted_at,
      row.expires_at,
    );
}

export function listTrashRows(filter?: { bookId?: string; kind?: TrashItemRow["kind"] }): TrashItemRow[] {
  const clauses: string[] = [];
  const params: Array<string> = [];
  if (filter?.bookId) {
    clauses.push("book_id = ?");
    params.push(filter.bookId);
  }
  if (filter?.kind) {
    clauses.push("kind = ?");
    params.push(filter.kind);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  return getDb()
    .prepare(`SELECT * FROM trash_items ${where} ORDER BY deleted_at DESC, rowid DESC`)
    .all(...params) as unknown as TrashItemRow[];
}

export function getTrashRow(id: string): TrashItemRow | null {
  const row = getDb().prepare("SELECT * FROM trash_items WHERE id = ?").get(id) as TrashItemRow | undefined;
  return row ?? null;
}

export function deleteTrashRow(id: string): number {
  const info = getDb().prepare("DELETE FROM trash_items WHERE id = ?").run(id);
  return Number(info.changes ?? 0);
}

export function listExpiredTrashRows(nowIso: string): TrashItemRow[] {
  return getDb()
    .prepare("SELECT * FROM trash_items WHERE expires_at <= ? ORDER BY expires_at ASC")
    .all(nowIso) as unknown as TrashItemRow[];
}

export function updateTrashMeta(id: string, metaJson: string): void {
  getDb().prepare("UPDATE trash_items SET meta_json = ? WHERE id = ?").run(metaJson, id);
}

export function removeBookSqlRows(db: DatabaseSync, bookId: string): void {
  for (const [table, where] of [...bookSqlScopes].reverse()) {
    db.prepare("DELETE FROM " + bookSqlIdent(table) + " WHERE " + where).run(...bookSqlBindings(table, bookId));
  }
  db.prepare("UPDATE sentence_expansions SET book_id = NULL WHERE book_id = ?").run(bookId);
}

export function bookRestoreTarget(db: DatabaseSync, bookId: string): BookSqlRestoreTarget {
  return {
    rows(table, cols) {
      if (!bookSqlScopes.some(([t]) => t === table)) throw new Error("未知书籍恢复表");
      const known = new Set(columnsOf(db, table));
      if (!cols.length || cols.some((k) => !known.has(k))) throw new Error("无效书籍恢复列");
      const stmt = db.prepare("INSERT INTO " + bookSqlIdent(table) + " (" + cols.map(bookSqlIdent).join(",") + ") VALUES (" + cols.map(() => "?").join(",") + ")");
      return (values) => { stmt.run(...values); };
    },
    relinkExpansion(id) {
      db.prepare("UPDATE sentence_expansions SET book_id = ? WHERE id = ? AND book_id IS NULL").run(bookId, id);
    },
  };
}

export function deleteBookRowsFromDb(bookId: string): void {
  const db = getDb();
  bookSqlTransaction(db, () => removeBookSqlRows(db, bookId));
}

function createWritingTaskTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chapter_improv_notes (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      draft_id TEXT,
      proposal_id TEXT,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      description TEXT NOT NULL,
      anchor_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_improv_chapter ON chapter_improv_notes (book_id, line_id, chapter_id, draft_id);

    CREATE TABLE IF NOT EXISTS chapter_prewrites (
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      target_chapter_id TEXT NOT NULL,
      anchor_chapter_id TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      state TEXT NOT NULL,
      task_id TEXT,
      proposal_id TEXT,
      draft_id TEXT,
      error_message TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (book_id, line_id, target_chapter_id)
    );

    CREATE TABLE IF NOT EXISTS batch_write_jobs (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      start_chapter_id TEXT NOT NULL,
      end_chapter_id TEXT NOT NULL,
      options_json TEXT NOT NULL,
      status TEXT NOT NULL,
      total_count INTEGER NOT NULL,
      completed_count INTEGER NOT NULL DEFAULT 0,
      failed_count INTEGER NOT NULL DEFAULT 0,
      current_chapter_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_batch_jobs_book ON batch_write_jobs (book_id, line_id, created_at);

    CREATE TABLE IF NOT EXISTS batch_write_items (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      chapter_id TEXT NOT NULL,
      order_index INTEGER NOT NULL,
      status TEXT NOT NULL,
      task_id TEXT,
      proposal_id TEXT,
      draft_id TEXT,
      rollback_commit_hash TEXT,
      error_message TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_batch_items_job ON batch_write_items (job_id, order_index);

    CREATE TABLE IF NOT EXISTS chat_pending_plans (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      line_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      user_message_text TEXT NOT NULL,
      plan_summary TEXT NOT NULL,
      scope_summary TEXT NOT NULL,
      affected_chapters_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      rejection_reason TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_pending_plans_conv ON chat_pending_plans (conversation_id, status);
  `);
}

export function updateProposalMetadata(
  id: string,
  patch: Partial<
    Pick<
      ProposalRow,
      | "source"
      | "auto_accepted"
      | "rollback_commit_hash"
      | "accept_commit_hash"
      | "affected_paths_json"
      | "stale_reason"
      | "status"
    >
  >,
): void {
  const fields = Object.keys(patch) as Array<keyof typeof patch>;
  if (fields.length === 0) return;
  const sets = fields.map((field) => `${field} = ?`);
  const values = fields.map((field) => patch[field] ?? null);
  sets.push("updated_at = ?");
  values.push(new Date().toISOString());
  getDb()
    .prepare(`UPDATE proposals SET ${sets.join(", ")} WHERE id = ?`)
    .run(...(values as never[]), id);
}

export interface ChapterImprovNoteRow {
  id: string;
  book_id: string;
  line_id: string;
  chapter_id: string;
  draft_id: string | null;
  proposal_id: string | null;
  kind: string;
  label: string;
  description: string;
  anchor_json: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export function insertChapterImprovNote(row: ChapterImprovNoteRow): void {
  getDb()
    .prepare(
      `INSERT INTO chapter_improv_notes (
         id, book_id, line_id, chapter_id, draft_id, proposal_id,
         kind, label, description, anchor_json, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id, row.book_id, row.line_id, row.chapter_id, row.draft_id, row.proposal_id,
      row.kind, row.label, row.description, row.anchor_json, row.status, row.created_at, row.updated_at,
    );
}

export function listChapterImprovNoteRows(
  bookId: string,
  lineId: string,
  chapterId: string,
  draftId?: string,
): ChapterImprovNoteRow[] {
  if (draftId) {
    return getDb()
      .prepare(
        `SELECT * FROM chapter_improv_notes
         WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND draft_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(bookId, lineId, chapterId, draftId) as unknown as ChapterImprovNoteRow[];
  }
  return getDb()
    .prepare(
      `SELECT * FROM chapter_improv_notes
       WHERE book_id = ? AND line_id = ? AND chapter_id = ?
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(bookId, lineId, chapterId) as unknown as ChapterImprovNoteRow[];
}

export function getChapterImprovNoteRow(id: string): ChapterImprovNoteRow | null {
  const row = getDb()
    .prepare("SELECT * FROM chapter_improv_notes WHERE id = ?")
    .get(id) as ChapterImprovNoteRow | undefined;
  return row ?? null;
}

export function updateChapterImprovNoteStatus(
  id: string,
  status: string,
  updatedAt: string = new Date().toISOString(),
): number {
  const info = getDb()
    .prepare("UPDATE chapter_improv_notes SET status = ?, updated_at = ? WHERE id = ?")
    .run(status, updatedAt, id);
  return Number(info.changes ?? 0);
}

export function deleteChapterImprovNotesForScope(bookId: string, lineId?: string): number {
  const info = lineId
    ? getDb().prepare("DELETE FROM chapter_improv_notes WHERE book_id = ? AND line_id = ?").run(bookId, lineId)
    : getDb().prepare("DELETE FROM chapter_improv_notes WHERE book_id = ?").run(bookId);
  return Number(info.changes ?? 0);
}

export interface ChapterPrewriteRow {
  book_id: string;
  line_id: string;
  target_chapter_id: string;
  anchor_chapter_id: string;
  input_digest: string;
  state: string;
  task_id: string | null;
  proposal_id: string | null;
  draft_id: string | null;
  error_message: string | null;
  updated_at: string;
}

export function getChapterPrewriteRow(
  bookId: string,
  lineId: string,
  targetChapterId: string,
): ChapterPrewriteRow | null {
  const row = getDb()
    .prepare(
      "SELECT * FROM chapter_prewrites WHERE book_id = ? AND line_id = ? AND target_chapter_id = ?",
    )
    .get(bookId, lineId, targetChapterId) as ChapterPrewriteRow | undefined;
  return row ?? null;
}

export function listChapterPrewriteRows(bookId: string, lineId?: string): ChapterPrewriteRow[] {
  if (lineId) {
    return getDb()
      .prepare("SELECT * FROM chapter_prewrites WHERE book_id = ? AND line_id = ? ORDER BY updated_at DESC")
      .all(bookId, lineId) as unknown as ChapterPrewriteRow[];
  }
  return getDb()
    .prepare("SELECT * FROM chapter_prewrites WHERE book_id = ? ORDER BY updated_at DESC")
    .all(bookId) as unknown as ChapterPrewriteRow[];
}

export function upsertChapterPrewriteRow(row: ChapterPrewriteRow): void {
  getDb()
    .prepare(
      `INSERT INTO chapter_prewrites (
         book_id, line_id, target_chapter_id, anchor_chapter_id, input_digest,
         state, task_id, proposal_id, draft_id, error_message, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(book_id, line_id, target_chapter_id) DO UPDATE SET
         anchor_chapter_id = excluded.anchor_chapter_id,
         input_digest = excluded.input_digest,
         state = excluded.state,
         task_id = excluded.task_id,
         proposal_id = excluded.proposal_id,
         draft_id = excluded.draft_id,
         error_message = excluded.error_message,
         updated_at = excluded.updated_at`,
    )
    .run(
      row.book_id, row.line_id, row.target_chapter_id, row.anchor_chapter_id, row.input_digest,
      row.state, row.task_id, row.proposal_id, row.draft_id, row.error_message, row.updated_at,
    );
}

export function deleteChapterPrewritesForScope(bookId: string, lineId?: string): number {
  const info = lineId
    ? getDb().prepare("DELETE FROM chapter_prewrites WHERE book_id = ? AND line_id = ?").run(bookId, lineId)
    : getDb().prepare("DELETE FROM chapter_prewrites WHERE book_id = ?").run(bookId);
  return Number(info.changes ?? 0);
}

export interface BatchWriteJobRow {
  id: string;
  book_id: string;
  line_id: string;
  start_chapter_id: string;
  end_chapter_id: string;
  options_json: string;
  status: string;
  total_count: number;
  completed_count: number;
  failed_count: number;
  current_chapter_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface BatchWriteItemRow {
  id: string;
  job_id: string;
  book_id: string;
  line_id: string;
  chapter_id: string;
  order_index: number;
  status: string;
  task_id: string | null;
  proposal_id: string | null;
  draft_id: string | null;
  rollback_commit_hash: string | null;
  error_message: string | null;
  updated_at: string;
}

export function insertBatchWriteJob(row: BatchWriteJobRow): void {
  getDb()
    .prepare(
      `INSERT INTO batch_write_jobs (
         id, book_id, line_id, start_chapter_id, end_chapter_id, options_json,
         status, total_count, completed_count, failed_count, current_chapter_id, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id, row.book_id, row.line_id, row.start_chapter_id, row.end_chapter_id, row.options_json,
      row.status, row.total_count, row.completed_count, row.failed_count, row.current_chapter_id,
      row.created_at, row.updated_at,
    );
}

export function getBatchWriteJob(id: string): BatchWriteJobRow | null {
  const row = getDb()
    .prepare("SELECT * FROM batch_write_jobs WHERE id = ?")
    .get(id) as BatchWriteJobRow | undefined;
  return row ?? null;
}

export function listBatchWriteJobs(bookId: string, lineId: string, limit = 20): BatchWriteJobRow[] {
  return getDb()
    .prepare(
      `SELECT * FROM batch_write_jobs
       WHERE book_id = ? AND line_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(bookId, lineId, limit) as unknown as BatchWriteJobRow[];
}

export function getActiveBatchWriteJob(bookId: string, lineId: string): BatchWriteJobRow | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM batch_write_jobs
       WHERE book_id = ? AND line_id = ? AND status IN ('queued', 'running', 'paused')
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(bookId, lineId) as BatchWriteJobRow | undefined;
  return row ?? null;
}

export function updateBatchWriteJob(id: string, patch: Partial<BatchWriteJobRow>): void {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof BatchWriteJobRow] ?? null);
  getDb().prepare(`UPDATE batch_write_jobs SET ${sets} WHERE id = ?`).run(...(values as never[]), id);
}

export function insertBatchWriteItems(rows: readonly BatchWriteItemRow[]): void {
  const stmt = getDb().prepare(
    `INSERT INTO batch_write_items (
       id, job_id, book_id, line_id, chapter_id, order_index, status,
       task_id, proposal_id, draft_id, rollback_commit_hash, error_message, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) {
    stmt.run(
      row.id, row.job_id, row.book_id, row.line_id, row.chapter_id, row.order_index, row.status,
      row.task_id, row.proposal_id, row.draft_id, row.rollback_commit_hash, row.error_message, row.updated_at,
    );
  }
}

export function listBatchWriteItems(jobId: string): BatchWriteItemRow[] {
  return getDb()
    .prepare("SELECT * FROM batch_write_items WHERE job_id = ? ORDER BY order_index ASC")
    .all(jobId) as unknown as BatchWriteItemRow[];
}

export function getBatchWriteItem(id: string): BatchWriteItemRow | null {
  const row = getDb()
    .prepare("SELECT * FROM batch_write_items WHERE id = ?")
    .get(id) as BatchWriteItemRow | undefined;
  return row ?? null;
}

export function updateBatchWriteItem(id: string, patch: Partial<BatchWriteItemRow>): void {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof BatchWriteItemRow] ?? null);
  getDb().prepare(`UPDATE batch_write_items SET ${sets} WHERE id = ?`).run(...(values as never[]), id);
}

export function deleteBatchWritesForScope(bookId: string, lineId?: string): number {
  const db = getDb();
  const itemsInfo = lineId
    ? db.prepare("DELETE FROM batch_write_items WHERE book_id = ? AND line_id = ?").run(bookId, lineId)
    : db.prepare("DELETE FROM batch_write_items WHERE book_id = ?").run(bookId);
  const jobsInfo = lineId
    ? db.prepare("DELETE FROM batch_write_jobs WHERE book_id = ? AND line_id = ?").run(bookId, lineId)
    : db.prepare("DELETE FROM batch_write_jobs WHERE book_id = ?").run(bookId);
  return Number(itemsInfo.changes ?? 0) + Number(jobsInfo.changes ?? 0);
}

export interface ChatPendingPlanRow {
  id: string;
  book_id: string;
  line_id: string;
  conversation_id: string;
  message_id: string;
  user_message_text: string;
  plan_summary: string;
  scope_summary: string;
  affected_chapters_json: string;
  status: "pending" | "approved" | "rejected" | "superseded";
  rejection_reason: string | null;
  created_at: string;
  resolved_at: string | null;
}

export function insertChatPendingPlan(row: ChatPendingPlanRow): void {
  getDb()
    .prepare(
      `INSERT INTO chat_pending_plans (
         id, book_id, line_id, conversation_id, message_id, user_message_text,
         plan_summary, scope_summary, affected_chapters_json, status, rejection_reason, created_at, resolved_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id, row.book_id, row.line_id, row.conversation_id, row.message_id, row.user_message_text,
      row.plan_summary, row.scope_summary, row.affected_chapters_json, row.status, row.rejection_reason,
      row.created_at, row.resolved_at,
    );
}

export function getChatPendingPlan(id: string): ChatPendingPlanRow | null {
  const row = getDb()
    .prepare("SELECT * FROM chat_pending_plans WHERE id = ?")
    .get(id) as ChatPendingPlanRow | undefined;
  return row ?? null;
}

export function listChatPendingPlans(conversationId: string): ChatPendingPlanRow[] {
  return getDb()
    .prepare("SELECT * FROM chat_pending_plans WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC")
    .all(conversationId) as unknown as ChatPendingPlanRow[];
}

export function getLatestPendingPlanForConversation(conversationId: string): ChatPendingPlanRow | null {
  const row = getDb()
    .prepare(
      `SELECT * FROM chat_pending_plans
       WHERE conversation_id = ? AND status = 'pending'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(conversationId) as ChatPendingPlanRow | undefined;
  return row ?? null;
}

export function updateChatPendingPlan(id: string, patch: Partial<ChatPendingPlanRow>): void {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof ChatPendingPlanRow] ?? null);
  getDb().prepare(`UPDATE chat_pending_plans SET ${sets} WHERE id = ?`).run(...(values as never[]), id);
}

export function supersedePendingPlansForConversation(
  conversationId: string,
  resolvedAt: string = new Date().toISOString(),
): number {
  const info = getDb()
    .prepare(
      "UPDATE chat_pending_plans SET status = 'superseded', resolved_at = ? WHERE conversation_id = ? AND status = 'pending'",
    )
    .run(resolvedAt, conversationId);
  return Number(info.changes ?? 0);
}

export function deleteChatPendingPlansForScope(bookId: string, lineId?: string): number {
  const info = lineId
    ? getDb().prepare("DELETE FROM chat_pending_plans WHERE book_id = ? AND line_id = ?").run(bookId, lineId)
    : getDb().prepare("DELETE FROM chat_pending_plans WHERE book_id = ?").run(bookId);
  return Number(info.changes ?? 0);
}

export function createDeconstructTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS deconstruct_works (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      genre_id TEXT NOT NULL DEFAULT 'novel',
      source_format TEXT NOT NULL CHECK (source_format IN ('txt', 'epub')),
      source_filename TEXT NOT NULL DEFAULT '',
      detected_encoding TEXT NOT NULL DEFAULT 'utf-8',
      total_chars INTEGER NOT NULL DEFAULT 0,
      chapter_count INTEGER NOT NULL DEFAULT 0,
      analysis_mode TEXT NOT NULL DEFAULT 'none' CHECK (analysis_mode IN ('none', 'fast', 'full')),
      status TEXT NOT NULL DEFAULT 'imported'
        CHECK (status IN ('imported', 'analyzing', 'paused', 'partial', 'complete', 'failed', 'corrupt')),
      analyzed_chapters INTEGER NOT NULL DEFAULT 0,
      error_message TEXT,
      deleted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deconstruct_works_active
      ON deconstruct_works(deleted_at, updated_at DESC);

    CREATE TABLE IF NOT EXISTS deconstruct_chapters (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES deconstruct_works(id) ON DELETE CASCADE,
      chapter_order INTEGER NOT NULL,
      volume_title TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      char_count INTEGER NOT NULL DEFAULT 0,
      start_offset INTEGER NOT NULL DEFAULT 0,
      end_offset INTEGER NOT NULL DEFAULT 0,
      boundary_source TEXT NOT NULL DEFAULT 'auto' CHECK (boundary_source IN ('auto', 'epub_spine', 'manual')),
      content_hash TEXT NOT NULL,
      sampled_for_fast INTEGER NOT NULL DEFAULT 0 CHECK (sampled_for_fast IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deconstruct_chapters_order
      ON deconstruct_chapters(work_id, chapter_order ASC);

    CREATE TABLE IF NOT EXISTS deconstruct_chapter_cards (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES deconstruct_works(id) ON DELETE CASCADE,
      chapter_id TEXT NOT NULL REFERENCES deconstruct_chapters(id) ON DELETE CASCADE,
      genre_id TEXT NOT NULL,
      source_content_hash TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      narrative_function TEXT NOT NULL DEFAULT '',
      dominant_mood TEXT NOT NULL DEFAULT '',
      mood_intensity INTEGER NOT NULL DEFAULT 5,
      payoff_type TEXT NOT NULL DEFAULT '',
      payoff_score INTEGER NOT NULL DEFAULT 0,
      cliffhanger_hook TEXT NOT NULL DEFAULT '',
      foreshadowing_json TEXT NOT NULL DEFAULT '{"planted":[],"paidOff":[]}',
      cast_json TEXT NOT NULL DEFAULT '[]',
      genre_fields_json TEXT NOT NULL DEFAULT '{}',
      quotes_json TEXT NOT NULL DEFAULT '[]',
      user_edited INTEGER NOT NULL DEFAULT 0 CHECK (user_edited IN (0, 1)),
      status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'failed', 'corrupt')),
      raw_output_preview TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_deconstruct_cards_chapter
      ON deconstruct_chapter_cards(work_id, chapter_id);

    CREATE TABLE IF NOT EXISTS deconstruct_book_maps (
      work_id TEXT PRIMARY KEY REFERENCES deconstruct_works(id) ON DELETE CASCADE,
      genre_id TEXT NOT NULL,
      analysis_mode TEXT NOT NULL CHECK (analysis_mode IN ('fast', 'full')),
      emotion_curve_json TEXT NOT NULL DEFAULT '[]',
      payoff_density_json TEXT NOT NULL DEFAULT '[]',
      twists_json TEXT NOT NULL DEFAULT '[]',
      volumes_json TEXT NOT NULL DEFAULT '[]',
      characters_json TEXT NOT NULL DEFAULT '[]',
      worldbuilding_pacing_json TEXT NOT NULL DEFAULT '[]',
      summary TEXT NOT NULL DEFAULT '',
      raw_output_preview TEXT,
      status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'failed', 'corrupt')),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deconstruct_style_profiles (
      work_id TEXT PRIMARY KEY REFERENCES deconstruct_works(id) ON DELETE CASCADE,
      stats_json TEXT NOT NULL,
      ai_summary TEXT NOT NULL DEFAULT '',
      style_notes_draft TEXT NOT NULL DEFAULT '',
      anonymized_excerpts_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'stats_only' CHECK (status IN ('ready', 'stats_only', 'failed', 'corrupt')),
      raw_output_preview TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deconstruct_techniques (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES deconstruct_works(id) ON DELETE CASCADE,
      genre_id TEXT NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      abstract_principle TEXT NOT NULL,
      execution_steps_json TEXT NOT NULL DEFAULT '[]',
      pitfalls TEXT NOT NULL DEFAULT '',
      applicable_scenarios TEXT NOT NULL DEFAULT '',
      source_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deconstruct_tech_work
      ON deconstruct_techniques(work_id, sort_order ASC);

    CREATE TABLE IF NOT EXISTS deconstruct_jobs (
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES deconstruct_works(id) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK (mode IN ('fast', 'full')),
      status TEXT NOT NULL
        CHECK (status IN ('queued', 'running', 'paused', 'complete', 'failed', 'interrupted', 'stopped')),
      target_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
      completed_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
      failed_chapter_ids_json TEXT NOT NULL DEFAULT '[]',
      current_phase TEXT NOT NULL DEFAULT 'chapters'
        CHECK (current_phase IN ('chapters', 'style', 'map', 'techniques', 'done')),
      total_steps INTEGER NOT NULL DEFAULT 0,
      completed_steps INTEGER NOT NULL DEFAULT 0,
      estimated_total_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_label TEXT NOT NULL DEFAULT '',
      actual_input_tokens INTEGER NOT NULL DEFAULT 0,
      actual_output_tokens INTEGER NOT NULL DEFAULT 0,
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      eta_seconds INTEGER,
      error_code TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      paused_at TEXT,
      finished_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_deconstruct_jobs_work
      ON deconstruct_jobs(work_id, created_at DESC);
  `);
}

export function migrateDeconstruct(db: DatabaseSync): void {
  db.exec("SAVEPOINT deconstruct_mig");
  try {
    const trashTable = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trash_items'")
      .get() as { sql?: string } | undefined;

    if (!trashTable?.sql) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS trash_items (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('book', 'chapter', 'line', 'deconstruct')),
          book_id TEXT NOT NULL,
          line_id TEXT,
          target_id TEXT NOT NULL,
          title TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}',
          snapshot_dir TEXT NOT NULL,
          deleted_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_trash_expires ON trash_items(expires_at);
        CREATE INDEX IF NOT EXISTS idx_trash_book ON trash_items(book_id, kind, deleted_at DESC);
      `);
    } else if (!trashTable.sql.includes("'deconstruct'")) {
      db.exec(`
        CREATE TABLE trash_items_new (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('book', 'chapter', 'line', 'deconstruct')),
          book_id TEXT NOT NULL,
          line_id TEXT,
          target_id TEXT NOT NULL,
          title TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}',
          snapshot_dir TEXT NOT NULL,
          deleted_at TEXT NOT NULL,
          expires_at TEXT NOT NULL
        );
        INSERT INTO trash_items_new (
          id, kind, book_id, line_id, target_id, title, meta_json, snapshot_dir, deleted_at, expires_at
        )
        SELECT id, kind, book_id, line_id, target_id, title, meta_json, snapshot_dir, deleted_at, expires_at
        FROM trash_items;
        DROP TABLE trash_items;
        ALTER TABLE trash_items_new RENAME TO trash_items;
        CREATE INDEX IF NOT EXISTS idx_trash_expires ON trash_items(expires_at);
        CREATE INDEX IF NOT EXISTS idx_trash_book ON trash_items(book_id, kind, deleted_at DESC);
      `);
    }

    createDeconstructTables(db);
    ensureColumn(db, "deconstruct_jobs", "pending_final_phases_json", "TEXT");
    db.exec("RELEASE SAVEPOINT deconstruct_mig");
  } catch (error) {
    try {
      db.exec("ROLLBACK TO SAVEPOINT deconstruct_mig; RELEASE SAVEPOINT deconstruct_mig");
    } catch {

    }
    throw error;
  }
}

export interface DeconstructWorkRow {
  id: string;
  title: string;
  author: string;
  genre_id: string;
  source_format: DeconstructSourceFormat;
  source_filename: string;
  detected_encoding: string;
  total_chars: number;
  chapter_count: number;
  analysis_mode: DeconstructAnalysisMode;
  status: DeconstructWorkStatus;
  analyzed_chapters: number;
  error_message: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeconstructChapterRow {
  id: string;
  work_id: string;
  chapter_order: number;
  volume_title: string;
  title: string;
  char_count: number;
  start_offset: number;
  end_offset: number;
  boundary_source: DeconstructBoundarySource;
  content_hash: string;
  sampled_for_fast: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface DeconstructChapterCardRow {
  id: string;
  work_id: string;
  chapter_id: string;
  genre_id: string;
  source_content_hash: string;
  summary: string;
  narrative_function: string;
  dominant_mood: string;
  mood_intensity: number;
  payoff_type: string;
  payoff_score: number;
  cliffhanger_hook: string;
  foreshadowing_json: string;
  cast_json: string;
  genre_fields_json: string;
  quotes_json: string;
  user_edited: 0 | 1;
  status: "ready" | "failed" | "corrupt";
  raw_output_preview: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeconstructBookMapRow {
  work_id: string;
  genre_id: string;
  analysis_mode: "fast" | "full";
  emotion_curve_json: string;
  payoff_density_json: string;
  twists_json: string;
  volumes_json: string;
  characters_json: string;
  worldbuilding_pacing_json: string;
  summary: string;
  raw_output_preview: string | null;
  status: "ready" | "failed" | "corrupt";
  updated_at: string;
}

export interface DeconstructStyleProfileRow {
  work_id: string;
  stats_json: string;
  ai_summary: string;
  style_notes_draft: string;
  anonymized_excerpts_json: string;
  status: "ready" | "stats_only" | "failed" | "corrupt";
  raw_output_preview: string | null;
  updated_at: string;
}

export interface DeconstructTechniqueRow {
  id: string;
  work_id: string;
  genre_id: string;
  category: string;
  title: string;
  abstract_principle: string;
  execution_steps_json: string;
  pitfalls: string;
  applicable_scenarios: string;
  source_chapter_ids_json: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface DeconstructJobRow {
  id: string;
  pending_final_phases_json?: string | null;
  work_id: string;
  mode: "fast" | "full";
  status: DeconstructJobStatus;
  target_chapter_ids_json: string;
  completed_chapter_ids_json: string;
  failed_chapter_ids_json: string;
  current_phase: DeconstructJobPhase;
  total_steps: number;
  completed_steps: number;
  estimated_total_tokens: number;
  estimated_cost_label: string;
  actual_input_tokens: number;
  actual_output_tokens: number;
  elapsed_ms: number;
  eta_seconds: number | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  paused_at: string | null;
  finished_at: string | null;
  updated_at: string;
}

export function insertDeconstructWorkRow(row: DeconstructWorkRow): void {
  getDb()
    .prepare(
      `INSERT INTO deconstruct_works (
         id, title, author, genre_id, source_format, source_filename, detected_encoding,
         total_chars, chapter_count, analysis_mode, status, analyzed_chapters,
         error_message, deleted_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.title,
      row.author,
      row.genre_id,
      row.source_format,
      row.source_filename,
      row.detected_encoding,
      row.total_chars,
      row.chapter_count,
      row.analysis_mode,
      row.status,
      row.analyzed_chapters,
      row.error_message,
      row.deleted_at,
      row.created_at,
      row.updated_at,
    );
}

export function getDeconstructWorkRow(id: string): DeconstructWorkRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_works WHERE id = ?")
    .get(id) as DeconstructWorkRow | undefined;
  return row ?? null;
}

export function listDeconstructWorkRows(options?: { includeDeleted?: boolean }): DeconstructWorkRow[] {
  if (options?.includeDeleted) {
    return getDb()
      .prepare("SELECT * FROM deconstruct_works ORDER BY updated_at DESC, rowid DESC")
      .all() as unknown as DeconstructWorkRow[];
  }
  return getDb()
    .prepare("SELECT * FROM deconstruct_works WHERE deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC")
    .all() as unknown as DeconstructWorkRow[];
}

export function updateDeconstructWorkRow(
  id: string,
  patch: Partial<Omit<DeconstructWorkRow, "id">>,
): number {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return 0;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof Omit<DeconstructWorkRow, "id">] ?? null);
  const info = getDb()
    .prepare(`UPDATE deconstruct_works SET ${sets} WHERE id = ?`)
    .run(...(values as never[]), id);
  return Number(info.changes ?? 0);
}

export function deleteDeconstructWorkRow(id: string): number {
  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("DELETE FROM deconstruct_chapter_cards WHERE work_id = ?").run(id);
    db.prepare("DELETE FROM deconstruct_book_maps WHERE work_id = ?").run(id);
    db.prepare("DELETE FROM deconstruct_style_profiles WHERE work_id = ?").run(id);
    db.prepare("DELETE FROM deconstruct_techniques WHERE work_id = ?").run(id);
    db.prepare("DELETE FROM deconstruct_jobs WHERE work_id = ?").run(id);
    db.prepare("DELETE FROM deconstruct_chapters WHERE work_id = ?").run(id);
    const info = db.prepare("DELETE FROM deconstruct_works WHERE id = ?").run(id);
    db.exec("COMMIT");
    return Number(info.changes ?? 0);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function insertDeconstructChapterRow(row: DeconstructChapterRow): void {
  getDb()
    .prepare(
      `INSERT INTO deconstruct_chapters (
         id, work_id, chapter_order, volume_title, title, char_count,
         start_offset, end_offset, boundary_source, content_hash,
         sampled_for_fast, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.work_id,
      row.chapter_order,
      row.volume_title,
      row.title,
      row.char_count,
      row.start_offset,
      row.end_offset,
      row.boundary_source,
      row.content_hash,
      row.sampled_for_fast,
      row.created_at,
      row.updated_at,
    );
}

export function insertDeconstructChapterRows(rows: readonly DeconstructChapterRow[]): void {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO deconstruct_chapters (
       id, work_id, chapter_order, volume_title, title, char_count,
       start_offset, end_offset, boundary_source, content_hash,
       sampled_for_fast, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      stmt.run(
        row.id,
        row.work_id,
        row.chapter_order,
        row.volume_title,
        row.title,
        row.char_count,
        row.start_offset,
        row.end_offset,
        row.boundary_source,
        row.content_hash,
        row.sampled_for_fast,
        row.created_at,
        row.updated_at,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getDeconstructChapterRow(id: string): DeconstructChapterRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_chapters WHERE id = ?")
    .get(id) as DeconstructChapterRow | undefined;
  return row ?? null;
}

export function listDeconstructChapterRows(workId: string): DeconstructChapterRow[] {
  return getDb()
    .prepare("SELECT * FROM deconstruct_chapters WHERE work_id = ? ORDER BY chapter_order ASC, rowid ASC")
    .all(workId) as unknown as DeconstructChapterRow[];
}

export function updateDeconstructChapterRow(
  id: string,
  patch: Partial<Omit<DeconstructChapterRow, "id">>,
): number {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return 0;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof Omit<DeconstructChapterRow, "id">] ?? null);
  const info = getDb()
    .prepare(`UPDATE deconstruct_chapters SET ${sets} WHERE id = ?`)
    .run(...(values as never[]), id);
  return Number(info.changes ?? 0);
}

export function deleteDeconstructChapterRow(id: string): number {
  const db = getDb();
  db.prepare("DELETE FROM deconstruct_chapter_cards WHERE chapter_id = ?").run(id);
  const info = db.prepare("DELETE FROM deconstruct_chapters WHERE id = ?").run(id);
  return Number(info.changes ?? 0);
}

export function deleteDeconstructChaptersByWork(workId: string): number {
  const db = getDb();
  db.prepare("DELETE FROM deconstruct_chapter_cards WHERE work_id = ?").run(workId);
  const info = db.prepare("DELETE FROM deconstruct_chapters WHERE work_id = ?").run(workId);
  return Number(info.changes ?? 0);
}

export function upsertDeconstructChapterCardRow(row: DeconstructChapterCardRow): void {
  getDb()
    .prepare(
      `INSERT INTO deconstruct_chapter_cards (
         id, work_id, chapter_id, genre_id, source_content_hash,
         summary, narrative_function, dominant_mood, mood_intensity,
         payoff_type, payoff_score, cliffhanger_hook, foreshadowing_json,
         cast_json, genre_fields_json, quotes_json, user_edited,
         status, raw_output_preview, error_message, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(work_id, chapter_id) DO UPDATE SET
         genre_id = excluded.genre_id,
         source_content_hash = excluded.source_content_hash,
         summary = excluded.summary,
         narrative_function = excluded.narrative_function,
         dominant_mood = excluded.dominant_mood,
         mood_intensity = excluded.mood_intensity,
         payoff_type = excluded.payoff_type,
         payoff_score = excluded.payoff_score,
         cliffhanger_hook = excluded.cliffhanger_hook,
         foreshadowing_json = excluded.foreshadowing_json,
         cast_json = excluded.cast_json,
         genre_fields_json = excluded.genre_fields_json,
         quotes_json = excluded.quotes_json,
         user_edited = excluded.user_edited,
         status = excluded.status,
         raw_output_preview = excluded.raw_output_preview,
         error_message = excluded.error_message,
         updated_at = excluded.updated_at`,
    )
    .run(
      row.id,
      row.work_id,
      row.chapter_id,
      row.genre_id,
      row.source_content_hash,
      row.summary,
      row.narrative_function,
      row.dominant_mood,
      row.mood_intensity,
      row.payoff_type,
      row.payoff_score,
      row.cliffhanger_hook,
      row.foreshadowing_json,
      row.cast_json,
      row.genre_fields_json,
      row.quotes_json,
      row.user_edited,
      row.status,
      row.raw_output_preview,
      row.error_message,
      row.created_at,
      row.updated_at,
    );
}

export function getDeconstructChapterCardRow(
  workId: string,
  chapterId: string,
): DeconstructChapterCardRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_chapter_cards WHERE work_id = ? AND chapter_id = ?")
    .get(workId, chapterId) as DeconstructChapterCardRow | undefined;
  return row ?? null;
}

export function getDeconstructChapterCardById(id: string): DeconstructChapterCardRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_chapter_cards WHERE id = ?")
    .get(id) as DeconstructChapterCardRow | undefined;
  return row ?? null;
}

export function listDeconstructChapterCardRows(workId: string): DeconstructChapterCardRow[] {
  return getDb()
    .prepare(
      `SELECT c.* FROM deconstruct_chapter_cards c
       LEFT JOIN deconstruct_chapters ch ON ch.id = c.chapter_id
       WHERE c.work_id = ?
       ORDER BY IFNULL(ch.chapter_order, 2147483647) ASC, c.created_at ASC`,
    )
    .all(workId) as unknown as DeconstructChapterCardRow[];
}

export function deleteDeconstructChapterCardRow(workId: string, chapterId: string): number {
  const info = getDb()
    .prepare("DELETE FROM deconstruct_chapter_cards WHERE work_id = ? AND chapter_id = ?")
    .run(workId, chapterId);
  return Number(info.changes ?? 0);
}

export function upsertDeconstructBookMapRow(row: DeconstructBookMapRow): void {
  getDb()
    .prepare(
      `INSERT INTO deconstruct_book_maps (
         work_id, genre_id, analysis_mode, emotion_curve_json, payoff_density_json,
         twists_json, volumes_json, characters_json, worldbuilding_pacing_json,
         summary, raw_output_preview, status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(work_id) DO UPDATE SET
         genre_id = excluded.genre_id,
         analysis_mode = excluded.analysis_mode,
         emotion_curve_json = excluded.emotion_curve_json,
         payoff_density_json = excluded.payoff_density_json,
         twists_json = excluded.twists_json,
         volumes_json = excluded.volumes_json,
         characters_json = excluded.characters_json,
         worldbuilding_pacing_json = excluded.worldbuilding_pacing_json,
         summary = excluded.summary,
         raw_output_preview = excluded.raw_output_preview,
         status = excluded.status,
         updated_at = excluded.updated_at`,
    )
    .run(
      row.work_id,
      row.genre_id,
      row.analysis_mode,
      row.emotion_curve_json,
      row.payoff_density_json,
      row.twists_json,
      row.volumes_json,
      row.characters_json,
      row.worldbuilding_pacing_json,
      row.summary,
      row.raw_output_preview,
      row.status,
      row.updated_at,
    );
}

export function getDeconstructBookMapRow(workId: string): DeconstructBookMapRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_book_maps WHERE work_id = ?")
    .get(workId) as DeconstructBookMapRow | undefined;
  return row ?? null;
}

export function deleteDeconstructBookMapRow(workId: string): number {
  const info = getDb().prepare("DELETE FROM deconstruct_book_maps WHERE work_id = ?").run(workId);
  return Number(info.changes ?? 0);
}

export function upsertDeconstructStyleProfileRow(row: DeconstructStyleProfileRow): void {
  getDb()
    .prepare(
      `INSERT INTO deconstruct_style_profiles (
         work_id, stats_json, ai_summary, style_notes_draft,
         anonymized_excerpts_json, status, raw_output_preview, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(work_id) DO UPDATE SET
         stats_json = excluded.stats_json,
         ai_summary = excluded.ai_summary,
         style_notes_draft = excluded.style_notes_draft,
         anonymized_excerpts_json = excluded.anonymized_excerpts_json,
         status = excluded.status,
         raw_output_preview = excluded.raw_output_preview,
         updated_at = excluded.updated_at`,
    )
    .run(
      row.work_id,
      row.stats_json,
      row.ai_summary,
      row.style_notes_draft,
      row.anonymized_excerpts_json,
      row.status,
      row.raw_output_preview,
      row.updated_at,
    );
}

export function getDeconstructStyleProfileRow(workId: string): DeconstructStyleProfileRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_style_profiles WHERE work_id = ?")
    .get(workId) as DeconstructStyleProfileRow | undefined;
  return row ?? null;
}

export function deleteDeconstructStyleProfileRow(workId: string): number {
  const info = getDb()
    .prepare("DELETE FROM deconstruct_style_profiles WHERE work_id = ?")
    .run(workId);
  return Number(info.changes ?? 0);
}

export function insertDeconstructTechniqueRow(row: DeconstructTechniqueRow): void {
  getDb()
    .prepare(
      `INSERT INTO deconstruct_techniques (
         id, work_id, genre_id, category, title, abstract_principle,
         execution_steps_json, pitfalls, applicable_scenarios,
         source_chapter_ids_json, sort_order, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.work_id,
      row.genre_id,
      row.category,
      row.title,
      row.abstract_principle,
      row.execution_steps_json,
      row.pitfalls,
      row.applicable_scenarios,
      row.source_chapter_ids_json,
      row.sort_order,
      row.created_at,
      row.updated_at,
    );
}

export function insertDeconstructTechniqueRows(rows: readonly DeconstructTechniqueRow[]): void {
  const db = getDb();
  const stmt = db.prepare(
    `INSERT INTO deconstruct_techniques (
       id, work_id, genre_id, category, title, abstract_principle,
       execution_steps_json, pitfalls, applicable_scenarios,
       source_chapter_ids_json, sort_order, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const row of rows) {
      stmt.run(
        row.id,
        row.work_id,
        row.genre_id,
        row.category,
        row.title,
        row.abstract_principle,
        row.execution_steps_json,
        row.pitfalls,
        row.applicable_scenarios,
        row.source_chapter_ids_json,
        row.sort_order,
        row.created_at,
        row.updated_at,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function getDeconstructTechniqueRow(id: string): DeconstructTechniqueRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_techniques WHERE id = ?")
    .get(id) as DeconstructTechniqueRow | undefined;
  return row ?? null;
}

export function listDeconstructTechniqueRows(workId: string): DeconstructTechniqueRow[] {
  return getDb()
    .prepare("SELECT * FROM deconstruct_techniques WHERE work_id = ? ORDER BY sort_order ASC, created_at ASC")
    .all(workId) as unknown as DeconstructTechniqueRow[];
}

export function listActiveDeconstructTechniqueRows(genreId?: string): DeconstructTechniqueRow[] {
  if (genreId) {
    return getDb()
      .prepare(
        `SELECT t.* FROM deconstruct_techniques t
         INNER JOIN deconstruct_works w ON w.id = t.work_id
         WHERE w.deleted_at IS NULL AND t.genre_id = ?
         ORDER BY w.updated_at DESC, t.sort_order ASC`,
      )
      .all(genreId) as unknown as DeconstructTechniqueRow[];
  }
  return getDb()
    .prepare(
      `SELECT t.* FROM deconstruct_techniques t
       INNER JOIN deconstruct_works w ON w.id = t.work_id
       WHERE w.deleted_at IS NULL
       ORDER BY w.updated_at DESC, t.sort_order ASC`,
    )
    .all() as unknown as DeconstructTechniqueRow[];
}

export function listDeconstructTechniqueRowsByIds(ids: readonly string[]): DeconstructTechniqueRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(", ");
  return getDb()
    .prepare(
      `SELECT t.* FROM deconstruct_techniques t
       INNER JOIN deconstruct_works w ON w.id = t.work_id
       WHERE w.deleted_at IS NULL AND t.id IN (${placeholders})
       ORDER BY t.sort_order ASC, t.created_at ASC`,
    )
    .all(...ids) as unknown as DeconstructTechniqueRow[];
}

export function updateDeconstructTechniqueRow(
  id: string,
  patch: Partial<Omit<DeconstructTechniqueRow, "id">>,
): number {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return 0;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof Omit<DeconstructTechniqueRow, "id">] ?? null);
  const info = getDb()
    .prepare(`UPDATE deconstruct_techniques SET ${sets} WHERE id = ?`)
    .run(...(values as never[]), id);
  return Number(info.changes ?? 0);
}

export function deleteDeconstructTechniqueRow(id: string): number {
  const info = getDb().prepare("DELETE FROM deconstruct_techniques WHERE id = ?").run(id);
  return Number(info.changes ?? 0);
}

export function deleteDeconstructTechniquesByWork(workId: string): number {
  const info = getDb().prepare("DELETE FROM deconstruct_techniques WHERE work_id = ?").run(workId);
  return Number(info.changes ?? 0);
}

export function insertDeconstructJobRow(row: DeconstructJobRow): void {
  getDb()
    .prepare(
      `INSERT INTO deconstruct_jobs (
         id, work_id, mode, status, target_chapter_ids_json,
         completed_chapter_ids_json, failed_chapter_ids_json, current_phase,
         total_steps, completed_steps, estimated_total_tokens, estimated_cost_label,
         actual_input_tokens, actual_output_tokens, elapsed_ms, eta_seconds,
         error_code, error_message, created_at, started_at, paused_at, finished_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.work_id,
      row.mode,
      row.status,
      row.target_chapter_ids_json,
      row.completed_chapter_ids_json,
      row.failed_chapter_ids_json,
      row.current_phase,
      row.total_steps,
      row.completed_steps,
      row.estimated_total_tokens,
      row.estimated_cost_label,
      row.actual_input_tokens,
      row.actual_output_tokens,
      row.elapsed_ms,
      row.eta_seconds,
      row.error_code,
      row.error_message,
      row.created_at,
      row.started_at,
      row.paused_at,
      row.finished_at,
      row.updated_at,
    );
}

export function getDeconstructJobRow(id: string): DeconstructJobRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_jobs WHERE id = ?")
    .get(id) as DeconstructJobRow | undefined;
  return row ?? null;
}

export function getLatestDeconstructJobRow(workId: string): DeconstructJobRow | null {
  const row = getDb()
    .prepare("SELECT * FROM deconstruct_jobs WHERE work_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(workId) as DeconstructJobRow | undefined;
  return row ?? null;
}

export function listDeconstructJobRows(workId: string, limit = 20): DeconstructJobRow[] {
  return getDb()
    .prepare("SELECT * FROM deconstruct_jobs WHERE work_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(workId, limit) as unknown as DeconstructJobRow[];
}

export function listActiveDeconstructJobRows(workId?: string): DeconstructJobRow[] {
  if (workId) {
    return getDb()
      .prepare(
        "SELECT * FROM deconstruct_jobs WHERE work_id = ? AND status IN ('queued', 'running') ORDER BY created_at DESC, rowid DESC",
      )
      .all(workId) as unknown as DeconstructJobRow[];
  }
  return getDb()
    .prepare(
      "SELECT * FROM deconstruct_jobs WHERE status IN ('queued', 'running') ORDER BY created_at DESC, rowid DESC",
    )
    .all() as unknown as DeconstructJobRow[];
}

export function updateDeconstructJobRow(
  id: string,
  patch: Partial<Omit<DeconstructJobRow, "id">>,
): number {
  const fields = Object.keys(patch).filter((key) => key !== "id");
  if (fields.length === 0) return 0;
  const sets = fields.map((field) => `${field} = ?`).join(", ");
  const values = fields.map((field) => patch[field as keyof Omit<DeconstructJobRow, "id">] ?? null);
  const info = getDb()
    .prepare(`UPDATE deconstruct_jobs SET ${sets} WHERE id = ?`)
    .run(...(values as never[]), id);
  return Number(info.changes ?? 0);
}
