import { randomBytes } from "node:crypto";
import {
  LORE_LIMITS,
  SCARD_ID_RE,
  SER_ID_RE,
  SERIES_LIMITS,
  type BringMode,
  type CorruptSharedLoreCard,
  type LoreField,
  type SeriesCardOrigin,
  type SeriesDetailResponse,
  type SeriesLoreRevision,
  type SeriesMember,
  type SeriesSummary,
  type SeriesView,
  type SharedLoreCardView,
} from "../../../shared/types.js";
import { getDb } from "../db.js";
import { AppError } from "../errors.js";
import { publish } from "./events.js";

const BRING_MODES: readonly BringMode[] = ["always", "mentioned", "never"];
const BOOK_ID_SAFE_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export type SeriesEventAction =
  | "series_updated"
  | "series_deleted"
  | "member_added"
  | "member_removed"
  | "member_reordered"
  | "card_created"
  | "card_updated"
  | "card_repaired"
  | "card_restored"
  | "card_deleted";

export interface CreateSeriesInput {
  name: string;
  description?: string;
  id?: string;
}

export interface UpdateSeriesInput {
  name?: string;
  description?: string;
}

export interface AddBookToSeriesOptions {
  position?: number;
  confirmTransfer?: boolean;
}

export interface CreateSeriesCardInput {
  category: string;
  name: string;
  summary?: string;
  detail?: string;
  aliases?: string[];
  fields?: LoreField[];
  bring?: string;
  visibleFromPosition?: number;
  originRef?: SeriesCardOrigin | null;
  id?: string;
}

export interface UpdateSeriesCardInput {
  version: number;
  category?: string;
  name?: string;
  summary?: string;
  detail?: string;
  aliases?: string[];
  fields?: LoreField[];
  bring?: string;
  visibleFromPosition?: number;
  originRef?: SeriesCardOrigin | null;
}

export type LocalCardNameLookup =
  | Iterable<string | { id: string; name: string }>
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string>>;

interface SeriesRow {
  id: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  book_count?: number;
  card_count?: number;
}

interface SeriesBookRow {
  book_id: string;
  series_id: string;
  position: number;
  joined_at: string;
}

interface SeriesLoreCardRow {
  id: string;
  series_id: string;
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliases_json: string;
  fields_json: string;
  bring: string;
  visible_from_position: number;
  version: number;
  origin_json: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface SeriesLoreRevisionRow {
  card_id: string;
  version: number;
  snapshot_json: string;
  saved_at: string;
}

interface CardSnapshotPayload {
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliases: string[];
  fields: LoreField[];
  bring: BringMode;
  visibleFromPosition: number;
  originRef: SeriesCardOrigin | null;
}

export function newSeriesId(): string {
  return `ser_${randomBytes(8).toString("hex")}`;
}

export function newSharedCardId(): string {
  return `scard_${randomBytes(8).toString("hex")}`;
}

export function assertSeriesId(seriesId: string): string {
  if (typeof seriesId !== "string" || !SER_ID_RE.test(seriesId)) {
    throw new AppError("invalid_series_id", "系列编号格式不正确", 400);
  }
  return seriesId;
}

export function assertSharedCardId(cardId: string): string {
  if (typeof cardId !== "string" || !SCARD_ID_RE.test(cardId)) {
    throw new AppError("invalid_shared_card_id", "共享资料卡编号格式不正确", 400);
  }
  return cardId;
}

function assertBookIdParam(bookId: string): string {
  if (typeof bookId !== "string" || !BOOK_ID_SAFE_RE.test(bookId)) {
    throw new AppError("invalid_book_id", "书籍编号格式不正确", 400);
  }
  return bookId;
}

function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").trim();
}

function limitText(value: string, max: number, label: string, code: string): string {
  if (value.length > max) {
    throw new AppError(
      code,
      `${label}最多 ${max} 字，这次有 ${value.length} 字，多出 ${value.length - max} 字。`,
      400,
    );
  }
  return value;
}

function cleanAliases(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const text = cleanText(item);
    if (!text) continue;
    if (text.length > LORE_LIMITS.alias) {
      throw new AppError(
        "alias_too_long",
        `别名「${text.slice(0, 12)}…」最多 ${LORE_LIMITS.alias} 字，这次有 ${text.length} 字。`,
        400,
      );
    }
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length > LORE_LIMITS.maxAliases) {
      throw new AppError(
        "too_many_aliases",
        `一张卡最多 ${LORE_LIMITS.maxAliases} 个别名，请删减后再保存。`,
        400,
      );
    }
  }
  return out;
}

function cleanFields(value: unknown): LoreField[] {
  if (!Array.isArray(value)) return [];
  const out: LoreField[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const label = cleanText((item as { label?: unknown }).label);
    const content = cleanText((item as { value?: unknown }).value);
    if (!label || !content) continue;
    limitText(label, LORE_LIMITS.fieldLabel, "字段名", "field_label_too_long");
    limitText(content, LORE_LIMITS.fieldValue, `字段「${label}」的内容`, "field_value_too_long");
    out.push({ label, value: content });
    if (out.length > LORE_LIMITS.maxFields) {
      throw new AppError(
        "too_many_fields",
        `一张卡最多 ${LORE_LIMITS.maxFields} 个字段，请删减后再保存。`,
        400,
      );
    }
  }
  return out;
}

function cleanPosition(value: unknown, label = "系列顺序"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new AppError("invalid_position", `${label}必须为大于等于 0 的整数`, 400);
  }
  return value;
}

function cleanBring(value: unknown): BringMode {
  if (value === undefined) return "mentioned";
  if (typeof value === "string" && BRING_MODES.includes(value as BringMode)) {
    return value as BringMode;
  }
  throw new AppError("invalid_bring_mode", "带入方式仅支持 always、mentioned 或 never", 400);
}

function cleanOriginRef(value: unknown): SeriesCardOrigin | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("invalid_origin_ref", "卡片出处格式不正确", 400);
  }
  const bookId = cleanText((value as { bookId?: unknown }).bookId);
  const cardId = cleanText((value as { cardId?: unknown }).cardId);
  if (!bookId || !cardId) {
    throw new AppError("invalid_origin_ref", "卡片出处缺少 bookId 或 cardId", 400);
  }
  return { bookId, cardId };
}

function normalizeCardPayload(input: {
  category: unknown;
  name: unknown;
  summary?: unknown;
  detail?: unknown;
  aliases?: unknown;
  fields?: unknown;
  bring?: unknown;
  visibleFromPosition?: unknown;
  originRef?: unknown;
}): CardSnapshotPayload {
  const category = limitText(
    cleanText(input.category),
    SERIES_LIMITS.category,
    "类别",
    "category_too_long",
  );
  if (!category) throw new AppError("invalid_category", "请填写共享资料卡的类别", 400);

  const name = limitText(cleanText(input.name), LORE_LIMITS.name, "名字", "name_too_long");
  if (!name) throw new AppError("invalid_name", "共享资料卡要有一个名字", 400);

  const detail = limitText(cleanText(input.detail), LORE_LIMITS.detail, "具体内容", "detail_too_long");
  const summaryInput = limitText(
    cleanText(input.summary),
    LORE_LIMITS.summary,
    "一句摘要",
    "summary_too_long",
  );
  const summary = summaryInput || detail.slice(0, 60);
  const aliases = cleanAliases(input.aliases);
  const fields = cleanFields(input.fields);
  const bring = cleanBring(input.bring);
  const visibleFromPosition =
    input.visibleFromPosition === undefined
      ? 0
      : cleanPosition(input.visibleFromPosition, "可见起始位置");
  const originRef = cleanOriginRef(input.originRef);

  return {
    category,
    name,
    summary,
    detail,
    aliases,
    fields,
    bring,
    visibleFromPosition,
    originRef,
  };
}

function toSeriesView(row: SeriesRow, books?: SeriesMember[]): SeriesView {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    bookCount: Number(row.book_count ?? books?.length ?? 0),
    cardCount: Number(row.card_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
    ...(books ? { books } : {}),
  };
}

function toSeriesMember(row: SeriesBookRow): SeriesMember {
  return {
    bookId: row.book_id,
    seriesId: row.series_id,
    position: row.position,
    joinedAt: row.joined_at,
  };
}

function getActiveSeriesRow(seriesId: string): SeriesRow {
  const cleanId = assertSeriesId(seriesId);
  const row = getDb()
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM series_books sb WHERE sb.series_id = s.id) AS book_count,
              (SELECT COUNT(*) FROM series_lore_cards sc WHERE sc.series_id = s.id AND sc.deleted_at IS NULL) AS card_count
       FROM series s
       WHERE s.id = ? AND s.deleted_at IS NULL`,
    )
    .get(cleanId) as SeriesRow | undefined;
  if (!row) {
    throw new AppError("series_not_found", "这个系列不存在或已删除", 404);
  }
  return row;
}

function getMemberBookIds(seriesId: string): string[] {
  const rows = getDb()
    .prepare("SELECT book_id FROM series_books WHERE series_id = ? ORDER BY position ASC, joined_at ASC, book_id ASC")
    .all(seriesId) as Array<{ book_id: string }>;
  return rows.map((row) => row.book_id);
}

function broadcastSeriesEvent(
  memberBookIds: Iterable<string>,
  seriesId: string,
  action: SeriesEventAction,
  extra?: Record<string, unknown>,
): void {
  const notified = new Set<string>();
  for (const bookId of memberBookIds) {
    if (!bookId || notified.has(bookId)) continue;
    notified.add(bookId);
    publish(bookId, "series", { seriesId, action, ...(extra ?? {}) }, { type: "book" });
  }
}

function parseCardRow(
  row: SeriesLoreCardRow,
  seriesName: string,
): SharedLoreCardView | CorruptSharedLoreCard {
  const rawParts: Record<string, unknown> = {
    aliases_json: row.aliases_json,
    fields_json: row.fields_json,
    origin_json: row.origin_json,
  };
  let aliases: unknown;
  let fields: unknown;
  let originRef: SeriesCardOrigin | null = null;

  try {
    aliases = JSON.parse(row.aliases_json);
  } catch {
    return {
      id: row.id,
      seriesId: row.series_id,
      corrupt: true,
      reason: "共享资料卡的 aliases_json 无法解析",
      raw: JSON.stringify(rawParts),
    };
  }
  if (!Array.isArray(aliases) || !aliases.every((item) => typeof item === "string")) {
    return {
      id: row.id,
      seriesId: row.series_id,
      corrupt: true,
      reason: "共享资料卡的 aliases_json 格式不是字符串数组",
      raw: JSON.stringify(rawParts),
    };
  }

  try {
    fields = JSON.parse(row.fields_json);
  } catch {
    return {
      id: row.id,
      seriesId: row.series_id,
      corrupt: true,
      reason: "共享资料卡的 fields_json 无法解析",
      raw: JSON.stringify(rawParts),
    };
  }
  if (
    !Array.isArray(fields) ||
    !fields.every(
      (item) =>
        item &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof (item as { label?: unknown }).label === "string" &&
        typeof (item as { value?: unknown }).value === "string",
    )
  ) {
    return {
      id: row.id,
      seriesId: row.series_id,
      corrupt: true,
      reason: "共享资料卡的 fields_json 格式不正确",
      raw: JSON.stringify(rawParts),
    };
  }

  if (row.origin_json !== null && row.origin_json !== "") {
    let parsedOrigin: unknown;
    try {
      parsedOrigin = JSON.parse(row.origin_json);
    } catch {
      return {
        id: row.id,
        seriesId: row.series_id,
        corrupt: true,
        reason: "共享资料卡的 origin_json 无法解析",
        raw: JSON.stringify(rawParts),
      };
    }
    if (
      !parsedOrigin ||
      typeof parsedOrigin !== "object" ||
      Array.isArray(parsedOrigin) ||
      typeof (parsedOrigin as { bookId?: unknown }).bookId !== "string" ||
      typeof (parsedOrigin as { cardId?: unknown }).cardId !== "string"
    ) {
      return {
        id: row.id,
        seriesId: row.series_id,
        corrupt: true,
        reason: "共享资料卡的 origin_json 字段格式不正确",
        raw: JSON.stringify(rawParts),
      };
    }
    originRef = {
      bookId: (parsedOrigin as { bookId: string }).bookId,
      cardId: (parsedOrigin as { cardId: string }).cardId,
    };
  }

  if (!BRING_MODES.includes(row.bring as BringMode)) {
    return {
      id: row.id,
      seriesId: row.series_id,
      corrupt: true,
      reason: "共享资料卡的 bring 字段非法",
      raw: JSON.stringify({ bring: row.bring }),
    };
  }

  return {
    id: row.id,
    seriesId: row.series_id,
    seriesName,
    origin: "series",
    readOnly: true,
    category: row.category,
    name: row.name,
    summary: row.summary,
    detail: row.detail,
    aliases,
    fields: fields as LoreField[],
    bring: row.bring as BringMode,
    visibleFromPosition: row.visible_from_position,
    version: row.version,
    originRef,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function isCorruptSharedLoreCard(
  entry: SharedLoreCardView | CorruptSharedLoreCard,
): entry is CorruptSharedLoreCard {
  return "corrupt" in entry && entry.corrupt === true;
}

function saveRevisionSnapshot(
  cardId: string,
  version: number,
  snapshot: CardSnapshotPayload,
  savedAt: string,
): void {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO series_lore_revisions (card_id, version, snapshot_json, saved_at)
     VALUES (?, ?, ?, ?)`,
  ).run(cardId, version, JSON.stringify(snapshot), savedAt);
  db.prepare(
    `DELETE FROM series_lore_revisions
     WHERE card_id = ?
       AND version NOT IN (
         SELECT version FROM series_lore_revisions
         WHERE card_id = ?
         ORDER BY version DESC
         LIMIT ?
       )`,
  ).run(cardId, cardId, SERIES_LIMITS.maxRevisions);
}

function assertUniqueCardName(seriesId: string, name: string, excludeCardId?: string): void {
  const row = excludeCardId
    ? (getDb()
        .prepare(
          `SELECT id FROM series_lore_cards
           WHERE series_id = ? AND lower(name) = lower(?) AND deleted_at IS NULL AND id != ?`,
        )
        .get(seriesId, name, excludeCardId) as { id: string } | undefined)
    : (getDb()
        .prepare(
          `SELECT id FROM series_lore_cards
           WHERE series_id = ? AND lower(name) = lower(?) AND deleted_at IS NULL`,
        )
        .get(seriesId, name) as { id: string } | undefined);
  if (row) {
    throw new AppError("duplicate_card_name", `该系列中已存在名为「${name}」的共享资料卡`, 409);
  }
}

export function listSeries(): SeriesView[] {
  const rows = getDb()
    .prepare(
      `SELECT s.*,
              (SELECT COUNT(*) FROM series_books sb WHERE sb.series_id = s.id) AS book_count,
              (SELECT COUNT(*) FROM series_lore_cards sc WHERE sc.series_id = s.id AND sc.deleted_at IS NULL) AS card_count
       FROM series s
       WHERE s.deleted_at IS NULL
       ORDER BY s.updated_at DESC, s.created_at DESC, s.id ASC`,
    )
    .all() as unknown as SeriesRow[];
  return rows.map((row) => toSeriesView(row));
}

export function createSeries(input: CreateSeriesInput): SeriesView {
  const name = limitText(cleanText(input.name), SERIES_LIMITS.name, "系列名称", "series_name_too_long");
  if (!name) throw new AppError("invalid_series_name", "请填写系列名称", 400);
  const description = limitText(
    cleanText(input.description),
    SERIES_LIMITS.description,
    "系列简介",
    "series_description_too_long",
  );
  const id = input.id ? assertSeriesId(input.id) : newSeriesId();
  const now = new Date().toISOString();

  const existing = getDb().prepare("SELECT id FROM series WHERE id = ?").get(id) as { id: string } | undefined;
  if (existing) {
    throw new AppError("series_already_exists", "该系列编号已存在", 409);
  }

  getDb()
    .prepare(
      `INSERT INTO series (id, name, description, created_at, updated_at, deleted_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
    .run(id, name, description, now, now);

  return {
    id,
    name,
    description,
    bookCount: 0,
    cardCount: 0,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

export function getSeriesDetail(seriesId: string): SeriesDetailResponse {
  const seriesRow = getActiveSeriesRow(seriesId);
  const bookRows = getDb()
    .prepare(
      `SELECT book_id, series_id, position, joined_at
       FROM series_books
       WHERE series_id = ?
       ORDER BY position ASC, joined_at ASC, book_id ASC`,
    )
    .all(seriesRow.id) as unknown as SeriesBookRow[];
  const books = bookRows.map(toSeriesMember);

  const cardRows = getDb()
    .prepare(
      `SELECT * FROM series_lore_cards
       WHERE series_id = ? AND deleted_at IS NULL
       ORDER BY visible_from_position ASC, created_at ASC, name ASC, id ASC`,
    )
    .all(seriesRow.id) as unknown as SeriesLoreCardRow[];

  const cards: SharedLoreCardView[] = [];
  const corruptCards: CorruptSharedLoreCard[] = [];
  for (const row of cardRows) {
    const parsed = parseCardRow(row, seriesRow.name);
    if (isCorruptSharedLoreCard(parsed)) corruptCards.push(parsed);
    else cards.push(parsed);
  }

  return {
    series: toSeriesView(seriesRow, books),
    books,
    cards,
    corruptCards,
  };
}

export function updateSeries(seriesId: string, input: UpdateSeriesInput): SeriesView {
  const current = getActiveSeriesRow(seriesId);
  const name =
    input.name !== undefined
      ? limitText(cleanText(input.name), SERIES_LIMITS.name, "系列名称", "series_name_too_long")
      : current.name;
  if (!name) throw new AppError("invalid_series_name", "系列名称不能为空", 400);

  const description =
    input.description !== undefined
      ? limitText(
          cleanText(input.description),
          SERIES_LIMITS.description,
          "系列简介",
          "series_description_too_long",
        )
      : current.description;

  const now = new Date().toISOString();
  getDb()
    .prepare("UPDATE series SET name = ?, description = ?, updated_at = ? WHERE id = ?")
    .run(name, description, now, current.id);

  const memberIds = getMemberBookIds(current.id);
  broadcastSeriesEvent(memberIds, current.id, "series_updated");

  return toSeriesView({ ...current, name, description, updated_at: now });
}

export function deleteSeries(seriesId: string): { id: string; deletedAt: string } {
  const current = getActiveSeriesRow(seriesId);
  const memberIds = getMemberBookIds(current.id);
  const now = new Date().toISOString();
  const db = getDb();

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE series SET deleted_at = ?, updated_at = ? WHERE id = ?").run(now, now, current.id);

    db.prepare("DELETE FROM series_books WHERE series_id = ?").run(current.id);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  broadcastSeriesEvent(memberIds, current.id, "series_deleted");
  return { id: current.id, deletedAt: now };
}

export function listSeriesBooks(seriesId: string): SeriesMember[] {
  const current = getActiveSeriesRow(seriesId);
  const rows = getDb()
    .prepare(
      `SELECT book_id, series_id, position, joined_at
       FROM series_books
       WHERE series_id = ?
       ORDER BY position ASC, joined_at ASC, book_id ASC`,
    )
    .all(current.id) as unknown as SeriesBookRow[];
  return rows.map(toSeriesMember);
}

export function addBookToSeries(
  seriesId: string,
  bookId: string,
  options: AddBookToSeriesOptions = {},
): SeriesMember[] {
  const target = getActiveSeriesRow(seriesId);
  const cleanBookId = assertBookIdParam(bookId);
  const db = getDb();

  const existing = db
    .prepare(
      `SELECT sb.book_id, sb.series_id, sb.position, sb.joined_at, s.deleted_at AS series_deleted_at
       FROM series_books sb
       LEFT JOIN series s ON s.id = sb.series_id
       WHERE sb.book_id = ?`,
    )
    .get(cleanBookId) as (SeriesBookRow & { series_deleted_at: string | null }) | undefined;

  if (existing && existing.series_id === target.id) {
    if (options.position !== undefined) {
      return updateBookPosition(target.id, cleanBookId, options.position);
    }
    return listSeriesBooks(target.id);
  }

  let previousSeriesId: string | null = null;
  let previousMemberIds: string[] = [];

  if (existing) {
    if (!existing.series_deleted_at) {
      if (options.confirmTransfer !== true) {
        throw new AppError(
          "book_already_in_series",
          "这本书已归属其他系列；一本书至多归属一个系列，请明确确认转移后再操作",
          409,
        );
      }
      previousSeriesId = existing.series_id;
      previousMemberIds = getMemberBookIds(existing.series_id);
    }
  }

  const nextPosRow = db
    .prepare("SELECT MAX(position) AS max_pos, COUNT(*) AS cnt FROM series_books WHERE series_id = ?")
    .get(target.id) as { max_pos: number | null; cnt: number };
  const defaultPosition = nextPosRow.cnt === 0 ? 0 : Number(nextPosRow.max_pos ?? 0) + 1;
  const position =
    options.position !== undefined ? cleanPosition(options.position) : defaultPosition;
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    if (existing) {
      db.prepare("DELETE FROM series_books WHERE book_id = ?").run(cleanBookId);
    }
    db.prepare(
      `INSERT INTO series_books (book_id, series_id, position, joined_at)
       VALUES (?, ?, ?, ?)`,
    ).run(cleanBookId, target.id, position, now);
    db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, target.id);
    if (previousSeriesId) {
      db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, previousSeriesId);
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  if (previousSeriesId) {
    broadcastSeriesEvent(previousMemberIds, previousSeriesId, "member_removed", { bookId: cleanBookId });
  }
  const targetMemberIds = getMemberBookIds(target.id);
  broadcastSeriesEvent(targetMemberIds, target.id, "member_added", { bookId: cleanBookId });
  return listSeriesBooks(target.id);
}

export function removeBookFromSeries(seriesId: string, bookId: string): SeriesMember[] {
  const target = getActiveSeriesRow(seriesId);
  const cleanBookId = assertBookIdParam(bookId);
  const db = getDb();

  const existing = db
    .prepare("SELECT book_id FROM series_books WHERE series_id = ? AND book_id = ?")
    .get(target.id, cleanBookId) as { book_id: string } | undefined;
  if (!existing) {
    throw new AppError("series_member_not_found", "这本书不在该系列中", 404);
  }

  const memberIdsBefore = getMemberBookIds(target.id);
  const now = new Date().toISOString();
  db.prepare("DELETE FROM series_books WHERE series_id = ? AND book_id = ?").run(target.id, cleanBookId);
  db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, target.id);

  broadcastSeriesEvent(memberIdsBefore, target.id, "member_removed", { bookId: cleanBookId });
  return listSeriesBooks(target.id);
}

export function updateBookPosition(
  seriesId: string,
  bookId: string,
  position: number,
): SeriesMember[] {
  const target = getActiveSeriesRow(seriesId);
  const cleanBookId = assertBookIdParam(bookId);
  const cleanPos = cleanPosition(position);
  const db = getDb();

  const existing = db
    .prepare("SELECT book_id FROM series_books WHERE series_id = ? AND book_id = ?")
    .get(target.id, cleanBookId) as { book_id: string } | undefined;
  if (!existing) {
    throw new AppError("series_member_not_found", "这本书不在该系列中", 404);
  }

  const now = new Date().toISOString();
  db.prepare("UPDATE series_books SET position = ? WHERE series_id = ? AND book_id = ?").run(
    cleanPos,
    target.id,
    cleanBookId,
  );
  db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, target.id);

  broadcastSeriesEvent(getMemberBookIds(target.id), target.id, "member_reordered", {
    bookId: cleanBookId,
    position: cleanPos,
  });
  return listSeriesBooks(target.id);
}

export function getSeriesCardEntry(
  seriesId: string,
  cardId: string,
): SharedLoreCardView | CorruptSharedLoreCard {
  const seriesRow = getActiveSeriesRow(seriesId);
  const cleanCardId = assertSharedCardId(cardId);
  const row = getDb()
    .prepare("SELECT * FROM series_lore_cards WHERE id = ? AND series_id = ? AND deleted_at IS NULL")
    .get(cleanCardId, seriesRow.id) as SeriesLoreCardRow | undefined;
  if (!row) {
    throw new AppError("shared_card_not_found", "这张共享资料卡不存在或已删除", 404);
  }
  return parseCardRow(row, seriesRow.name);
}

export function getSeriesCard(seriesId: string, cardId: string): SharedLoreCardView {
  const entry = getSeriesCardEntry(seriesId, cardId);
  if (isCorruptSharedLoreCard(entry)) {
    throw new AppError("shared_card_corrupt", entry.reason, 422, {
      rawOutputPreview: entry.raw,
    });
  }
  return entry;
}

export function createSeriesCard(
  seriesId: string,
  input: CreateSeriesCardInput,
): SharedLoreCardView {
  const seriesRow = getActiveSeriesRow(seriesId);
  const clean = normalizeCardPayload(input);
  const id = input.id ? assertSharedCardId(input.id) : newSharedCardId();
  assertUniqueCardName(seriesRow.id, clean.name);

  const db = getDb();
  const existingId = db.prepare("SELECT id FROM series_lore_cards WHERE id = ?").get(id) as
    | { id: string }
    | undefined;
  if (existingId) {
    throw new AppError("shared_card_already_exists", "该共享资料卡编号已存在", 409);
  }

  const now = new Date().toISOString();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `INSERT INTO series_lore_cards (
         id, series_id, category, name, summary, detail,
         aliases_json, fields_json, bring, visible_from_position,
         version, origin_json, created_at, updated_at, deleted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
    ).run(
      id,
      seriesRow.id,
      clean.category,
      clean.name,
      clean.summary,
      clean.detail,
      JSON.stringify(clean.aliases),
      JSON.stringify(clean.fields),
      clean.bring,
      clean.visibleFromPosition,
      clean.originRef ? JSON.stringify(clean.originRef) : null,
      now,
      now,
    );
    saveRevisionSnapshot(id, 1, clean, now);
    db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, seriesRow.id);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  broadcastSeriesEvent(getMemberBookIds(seriesRow.id), seriesRow.id, "card_created", { cardId: id });
  return {
    id,
    seriesId: seriesRow.id,
    seriesName: seriesRow.name,
    origin: "series",
    readOnly: true,
    category: clean.category,
    name: clean.name,
    summary: clean.summary,
    detail: clean.detail,
    aliases: clean.aliases,
    fields: clean.fields,
    bring: clean.bring,
    visibleFromPosition: clean.visibleFromPosition,
    version: 1,
    originRef: clean.originRef,
    createdAt: now,
    updatedAt: now,
  };
}

export function updateSeriesCard(
  seriesId: string,
  cardId: string,
  input: UpdateSeriesCardInput,
): SharedLoreCardView {
  if (typeof input.version !== "number" || !Number.isSafeInteger(input.version) || input.version < 1) {
    throw new AppError("version_required", "修改共享资料卡必须带上当前版本号", 400);
  }
  const existing = getSeriesCard(seriesId, cardId);
  if (existing.version !== input.version) {
    throw new AppError(
      "version_conflict",
      "这张共享资料卡在别处改过了，请刷新后再保存",
      409,
    );
  }

  const merged = normalizeCardPayload({
    category: input.category ?? existing.category,
    name: input.name ?? existing.name,
    summary: input.summary !== undefined ? input.summary : existing.summary,
    detail: input.detail !== undefined ? input.detail : existing.detail,
    aliases: input.aliases !== undefined ? input.aliases : existing.aliases,
    fields: input.fields !== undefined ? input.fields : existing.fields,
    bring: input.bring !== undefined ? input.bring : existing.bring,
    visibleFromPosition:
      input.visibleFromPosition !== undefined
        ? input.visibleFromPosition
        : existing.visibleFromPosition,
    originRef: input.originRef !== undefined ? input.originRef : existing.originRef,
  });

  if (merged.name.toLowerCase() !== existing.name.toLowerCase()) {
    assertUniqueCardName(existing.seriesId, merged.name, existing.id);
  }

  const nextVersion = existing.version + 1;
  const now = new Date().toISOString();
  const db = getDb();

  db.exec("BEGIN IMMEDIATE");
  try {

    db.prepare(
      `INSERT OR IGNORE INTO series_lore_revisions (card_id, version, snapshot_json, saved_at)
       VALUES (?, ?, ?, ?)`,
    ).run(
      existing.id,
      existing.version,
      JSON.stringify({
        category: existing.category,
        name: existing.name,
        summary: existing.summary,
        detail: existing.detail,
        aliases: existing.aliases,
        fields: existing.fields,
        bring: existing.bring,
        visibleFromPosition: existing.visibleFromPosition,
        originRef: existing.originRef ?? null,
      } satisfies CardSnapshotPayload),
      existing.updatedAt,
    );

    const updated = db
      .prepare(
        `UPDATE series_lore_cards
         SET category = ?, name = ?, summary = ?, detail = ?,
             aliases_json = ?, fields_json = ?, bring = ?, visible_from_position = ?,
             version = ?, origin_json = ?, updated_at = ?
         WHERE id = ? AND series_id = ? AND version = ? AND deleted_at IS NULL`,
      )
      .run(
        merged.category,
        merged.name,
        merged.summary,
        merged.detail,
        JSON.stringify(merged.aliases),
        JSON.stringify(merged.fields),
        merged.bring,
        merged.visibleFromPosition,
        nextVersion,
        merged.originRef ? JSON.stringify(merged.originRef) : null,
        now,
        existing.id,
        existing.seriesId,
        existing.version,
      );
    if (Number(updated.changes) === 0) {
      throw new AppError("version_conflict", "这张共享资料卡在别处改过了，请刷新后再保存", 409);
    }

    saveRevisionSnapshot(existing.id, nextVersion, merged, now);
    db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, existing.seriesId);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  broadcastSeriesEvent(getMemberBookIds(existing.seriesId), existing.seriesId, "card_updated", {
    cardId: existing.id,
    version: nextVersion,
  });

  return {
    ...existing,
    category: merged.category,
    name: merged.name,
    summary: merged.summary,
    detail: merged.detail,
    aliases: merged.aliases,
    fields: merged.fields,
    bring: merged.bring,
    visibleFromPosition: merged.visibleFromPosition,
    originRef: merged.originRef,
    version: nextVersion,
    updatedAt: now,
  };
}

export function repairSeriesCard(
  seriesId: string,
  cardId: string,
  input: CreateSeriesCardInput,
): SharedLoreCardView {
  const seriesRow = getActiveSeriesRow(seriesId);
  const cleanCardId = assertSharedCardId(cardId);
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM series_lore_cards WHERE id = ? AND series_id = ? AND deleted_at IS NULL")
    .get(cleanCardId, seriesRow.id) as SeriesLoreCardRow | undefined;
  if (!row) {
    throw new AppError("shared_card_not_found", "这张共享资料卡不存在或已删除", 404);
  }

  const clean = normalizeCardPayload(input);
  assertUniqueCardName(seriesRow.id, clean.name, cleanCardId);

  const nextVersion = (Number.isSafeInteger(row.version) && row.version > 0 ? row.version : 0) + 1;
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `UPDATE series_lore_cards
       SET category = ?, name = ?, summary = ?, detail = ?,
           aliases_json = ?, fields_json = ?, bring = ?, visible_from_position = ?,
           version = ?, origin_json = ?, updated_at = ?
       WHERE id = ? AND series_id = ? AND deleted_at IS NULL`,
    ).run(
      clean.category,
      clean.name,
      clean.summary,
      clean.detail,
      JSON.stringify(clean.aliases),
      JSON.stringify(clean.fields),
      clean.bring,
      clean.visibleFromPosition,
      nextVersion,
      clean.originRef ? JSON.stringify(clean.originRef) : null,
      now,
      cleanCardId,
      seriesRow.id,
    );
    saveRevisionSnapshot(cleanCardId, nextVersion, clean, now);
    db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, seriesRow.id);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  broadcastSeriesEvent(getMemberBookIds(seriesRow.id), seriesRow.id, "card_repaired", {
    cardId: cleanCardId,
    version: nextVersion,
  });

  return {
    id: cleanCardId,
    seriesId: seriesRow.id,
    seriesName: seriesRow.name,
    origin: "series",
    readOnly: true,
    category: clean.category,
    name: clean.name,
    summary: clean.summary,
    detail: clean.detail,
    aliases: clean.aliases,
    fields: clean.fields,
    bring: clean.bring,
    visibleFromPosition: clean.visibleFromPosition,
    version: nextVersion,
    originRef: clean.originRef,
    createdAt: row.created_at,
    updatedAt: now,
  };
}

export function deleteSeriesCard(
  seriesId: string,
  cardId: string,
): { id: string; deletedAt: string } {
  const seriesRow = getActiveSeriesRow(seriesId);
  const cleanCardId = assertSharedCardId(cardId);
  const db = getDb();

  const existing = db
    .prepare("SELECT id FROM series_lore_cards WHERE id = ? AND series_id = ? AND deleted_at IS NULL")
    .get(cleanCardId, seriesRow.id) as { id: string } | undefined;
  if (!existing) {
    throw new AppError("shared_card_not_found", "这张共享资料卡不存在或已删除", 404);
  }

  const now = new Date().toISOString();
  db.prepare(
    "UPDATE series_lore_cards SET deleted_at = ?, updated_at = ? WHERE id = ? AND series_id = ?",
  ).run(now, now, cleanCardId, seriesRow.id);
  db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, seriesRow.id);

  broadcastSeriesEvent(getMemberBookIds(seriesRow.id), seriesRow.id, "card_deleted", {
    cardId: cleanCardId,
  });

  return { id: cleanCardId, deletedAt: now };
}

export function listSeriesCardRevisions(
  seriesId: string,
  cardId: string,
): SeriesLoreRevision[] {
  const seriesRow = getActiveSeriesRow(seriesId);
  const cleanCardId = assertSharedCardId(cardId);
  const db = getDb();

  const cardExists = db
    .prepare("SELECT id FROM series_lore_cards WHERE id = ? AND series_id = ?")
    .get(cleanCardId, seriesRow.id) as { id: string } | undefined;
  if (!cardExists) {
    throw new AppError("shared_card_not_found", "这张共享资料卡不存在", 404);
  }

  const rows = db
    .prepare(
      `SELECT card_id, version, snapshot_json, saved_at
       FROM series_lore_revisions
       WHERE card_id = ?
       ORDER BY version DESC`,
    )
    .all(cleanCardId) as unknown as SeriesLoreRevisionRow[];

  return rows.map((row) => {
    let snapshot: Record<string, unknown>;
    try {
      const parsed = JSON.parse(row.snapshot_json);
      snapshot =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : { corrupt: true, raw: row.snapshot_json };
    } catch {
      snapshot = { corrupt: true, raw: row.snapshot_json };
    }
    return {
      cardId: row.card_id,
      version: row.version,
      snapshot,
      savedAt: row.saved_at,
    };
  });
}

export function restoreSeriesCardRevision(
  seriesId: string,
  cardId: string,
  targetVersion: number,
  expectedVersion?: number,
): SharedLoreCardView {
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1) {
    throw new AppError("invalid_version", "目标版本号无效", 400);
  }
  const existing = getSeriesCard(seriesId, cardId);
  if (expectedVersion !== undefined && existing.version !== expectedVersion) {
    throw new AppError(
      "version_conflict",
      "这张共享资料卡在别处改过了，请刷新后再回退",
      409,
    );
  }

  const db = getDb();
  const revRow = db
    .prepare("SELECT * FROM series_lore_revisions WHERE card_id = ? AND version = ?")
    .get(existing.id, targetVersion) as SeriesLoreRevisionRow | undefined;
  if (!revRow) {
    throw new AppError("revision_not_found", `找不到第 ${targetVersion} 版修订记录`, 404);
  }

  let parsedSnapshot: unknown;
  try {
    parsedSnapshot = JSON.parse(revRow.snapshot_json);
  } catch {
    throw new AppError("revision_corrupt", "该修订快照已损坏，无法回退", 422);
  }
  if (!parsedSnapshot || typeof parsedSnapshot !== "object" || Array.isArray(parsedSnapshot)) {
    throw new AppError("revision_corrupt", "该修订快照格式异常，无法回退", 422);
  }

  const snap = parsedSnapshot as Record<string, unknown>;
  const restored = normalizeCardPayload({
    category: snap.category,
    name: snap.name,
    summary: snap.summary,
    detail: snap.detail,
    aliases: snap.aliases,
    fields: snap.fields,
    bring: snap.bring,
    visibleFromPosition: snap.visibleFromPosition,
    originRef: snap.originRef !== undefined ? snap.originRef : existing.originRef,
  });

  if (restored.name.toLowerCase() !== existing.name.toLowerCase()) {
    assertUniqueCardName(existing.seriesId, restored.name, existing.id);
  }

  const nextVersion = existing.version + 1;
  const now = new Date().toISOString();

  db.exec("BEGIN IMMEDIATE");
  try {
    const updated = db
      .prepare(
        `UPDATE series_lore_cards
         SET category = ?, name = ?, summary = ?, detail = ?,
             aliases_json = ?, fields_json = ?, bring = ?, visible_from_position = ?,
             version = ?, origin_json = ?, updated_at = ?
         WHERE id = ? AND series_id = ? AND version = ? AND deleted_at IS NULL`,
      )
      .run(
        restored.category,
        restored.name,
        restored.summary,
        restored.detail,
        JSON.stringify(restored.aliases),
        JSON.stringify(restored.fields),
        restored.bring,
        restored.visibleFromPosition,
        nextVersion,
        restored.originRef ? JSON.stringify(restored.originRef) : null,
        now,
        existing.id,
        existing.seriesId,
        existing.version,
      );
    if (Number(updated.changes) === 0) {
      throw new AppError("version_conflict", "这张共享资料卡在别处改过了，请刷新后再回退", 409);
    }
    saveRevisionSnapshot(existing.id, nextVersion, restored, now);
    db.prepare("UPDATE series SET updated_at = ? WHERE id = ?").run(now, existing.seriesId);
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  broadcastSeriesEvent(getMemberBookIds(existing.seriesId), existing.seriesId, "card_restored", {
    cardId: existing.id,
    restoredFromVersion: targetVersion,
    version: nextVersion,
  });

  return {
    ...existing,
    category: restored.category,
    name: restored.name,
    summary: restored.summary,
    detail: restored.detail,
    aliases: restored.aliases,
    fields: restored.fields,
    bring: restored.bring,
    visibleFromPosition: restored.visibleFromPosition,
    originRef: restored.originRef,
    version: nextVersion,
    updatedAt: now,
  };
}

export function getBookSeries(bookId: string): SeriesSummary | null {
  const cleanBookId = assertBookIdParam(bookId);
  const row = getDb()
    .prepare(
      `SELECT s.id, s.name, s.description, sb.position,
              (SELECT COUNT(*) FROM series_books b2 WHERE b2.series_id = s.id) AS book_count,
              (SELECT COUNT(*) FROM series_lore_cards sc WHERE sc.series_id = s.id AND sc.deleted_at IS NULL) AS card_count
       FROM series_books sb
       JOIN series s ON s.id = sb.series_id
       WHERE sb.book_id = ? AND s.deleted_at IS NULL`,
    )
    .get(cleanBookId) as
    | {
        id: string;
        name: string;
        description: string;
        position: number;
        book_count: number;
        card_count: number;
      }
    | undefined;

  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    position: row.position,
    bookCount: Number(row.book_count),
    cardCount: Number(row.card_count),
  };
}

function indexLocalCards(localCards?: LocalCardNameLookup): {
  names: Map<string, string>;
  ids: Set<string>;
} {
  const names = new Map<string, string>();
  const ids = new Set<string>();
  const add = (name: string, cardId?: string) => {
    const key = cleanText(name).toLowerCase();
    if (key) names.set(key, cleanText(cardId) || cleanText(name));
    if (cardId) ids.add(cardId);
  };
  if (localCards instanceof Map) {
    for (const [name, id] of localCards) add(name, id);
  } else if (localCards && Symbol.iterator in localCards) {
    for (const item of localCards as Iterable<string | { id: string; name: string }>) {
      if (typeof item === "string") add(item);
      else add(item.name, item.id);
    }
  } else if (localCards) {
    for (const [name, id] of Object.entries(localCards)) add(name, id);
  }
  return { names, ids };
}

export function getProjectedSeriesCards(
  bookId: string,
  localCardNames?: LocalCardNameLookup,
): SharedLoreCardView[] {
  const cleanBookId = assertBookIdParam(bookId);
  const membership = getBookSeries(cleanBookId);
  if (!membership) return [];

  const db = getDb();
  const forkRows = db
    .prepare("SELECT shared_card_id, local_card_id FROM series_card_forks WHERE book_id = ?")
    .all(cleanBookId) as Array<{ shared_card_id: string; local_card_id: string }>;
  const local = indexLocalCards(localCardNames);
  const forkedIds = new Set(
    forkRows.filter((row) => !localCardNames || local.ids.has(row.local_card_id)).map((row) => row.shared_card_id),
  );

  const cardRows = db
    .prepare(
      `SELECT * FROM series_lore_cards
       WHERE series_id = ?
         AND deleted_at IS NULL
         AND visible_from_position <= ?
       ORDER BY visible_from_position ASC, created_at ASC, name ASC, id ASC`,
    )
    .all(membership.id, membership.position ?? 0) as unknown as SeriesLoreCardRow[];

  const projected: SharedLoreCardView[] = [];

  for (const row of cardRows) {
    if (forkedIds.has(row.id)) continue;
    const parsed = parseCardRow(row, membership.name);
    if (isCorruptSharedLoreCard(parsed)) continue;
    const overriddenBy = local.names.get(parsed.name.toLowerCase()) ?? null;
    projected.push({
      ...parsed,
      overriddenByLocalCardId: overriddenBy,
      forkedLocalCardId: null,
    });
  }

  return projected;
}
