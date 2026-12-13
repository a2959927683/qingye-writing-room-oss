import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  LORE_CATEGORIES,
  LORE_LIMITS,
  type BringMode,
  type CorruptLoreCard,
  type LoreCard,
  type LoreCategory,
  type LoreField,
} from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { publish } from "./events.js";
import { getBookTemplate } from "./book-template.js";
import { readFileIfExists, writeFileAtomic } from "../git.js";
import {
  MAIN_LINE,
  assertCardId,
  commitBook,
  loreDir,
  loreFile,
  readJsonFileResult,
  registerBookRestoreListener,
} from "./storage.js";

const BRING_MODES: BringMode[] = ["always", "mentioned", "never"];

export interface LoreCardInput {
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliases?: string[];
  exclusionWords?: string[];
  fields?: LoreField[];
  bring?: string;

  version?: number;
}

export function newCardId(): string {
  return `card_${randomBytes(8).toString("hex")}`;
}

function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").trim();
}

function overflowMessage(label: string, max: number, actual: number): string {
  return `${label}最多 ${max} 字，这次有 ${actual} 字，多出 ${actual - max} 字。你填的内容还在，删短一点再保存。`;
}

function limitText(value: string, max: number, label: string, code: string): string {
  if (value.length > max) throw new AppError(code, overflowMessage(label, max, value.length), 400);
  return value;
}

function cleanWords(value: unknown, kind: "alias" | "exclusion" = "alias"): string[] {
  const label = kind === "alias" ? "别名" : "排除词";
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const text = cleanText(item);
    if (!text) continue;
    if (text.length > LORE_LIMITS.alias) {
      throw new AppError(
        `${kind}_too_long`,
        `${label}「${text.slice(0, 12)}…」最多 ${LORE_LIMITS.alias} 字，这次有 ${text.length} 字，你填的内容还在。`,
        400,
      );
    }
    if (seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length > LORE_LIMITS.maxAliases) {
      throw new AppError(
        kind === "alias" ? "too_many_aliases" : "too_many_exclusions",
        `一张卡最多 ${LORE_LIMITS.maxAliases} 个${label}，这次有 ${out.length} 个或更多。删掉几个再保存，你填的内容还在。`,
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
    if (!item || typeof item !== "object") continue;
    const label = cleanText((item as { label?: unknown }).label);
    const content = cleanText((item as { value?: unknown }).value);
    if (!label || !content) continue;
    limitText(label, LORE_LIMITS.fieldLabel, "字段名", "field_label_too_long");
    limitText(content, LORE_LIMITS.fieldValue, `字段「${label}」的内容`, "field_value_too_long");
    out.push({ label, value: content });
    if (out.length > LORE_LIMITS.maxFields) {
      throw new AppError(
        "too_many_fields",
        `一张卡最多 ${LORE_LIMITS.maxFields} 个字段，这次更多。删掉几个再保存，你填的内容还在。`,
        400,
      );
    }
  }
  return out;
}

export interface LoreCardWithExclusions extends LoreCard {
  exclusionWords: string[];
}

export function normalizeCardInput(
  input: LoreCardInput,
  categories: readonly string[] = LORE_CATEGORIES,
): Omit<LoreCardWithExclusions, "id" | "createdAt" | "updatedAt" | "version"> {
  const category = categories.includes(input.category) ? input.category as LoreCategory : null;
  if (!category) {
    throw new AppError("invalid_category", "请选择资料卡的类别", 400);
  }
  const name = limitText(cleanText(input.name), LORE_LIMITS.name, "名字", "name_too_long");
  if (!name) throw new AppError("invalid_name", "资料卡要有一个名字", 400);
  const detail = limitText(
    cleanText(input.detail),
    LORE_LIMITS.detail,
    "具体内容",
    "detail_too_long",
  );
  const summary =
    limitText(cleanText(input.summary), LORE_LIMITS.summary, "一句摘要", "summary_too_long") ||
    detail.slice(0, 60);
  if (!summary) throw new AppError("invalid_summary", "资料卡要有一句摘要", 400);
  const bring = BRING_MODES.includes(input.bring as BringMode)
    ? (input.bring as BringMode)
    : "mentioned";
  return {
    category,
    name,
    summary,
    detail,
    aliases: cleanWords(input.aliases),
    exclusionWords: cleanWords(input.exclusionWords, "exclusion"),
    fields: cleanFields(input.fields),
    bring,
  };
}

function isTextArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

interface StoredLoreCard extends LoreCardWithExclusions {
  deletedAt?: string;
}

export interface LoreCardSummary {
  id: string;
  category: LoreCategory;
  name: string;
  summary: string;
  aliases: string[];
  bring: BringMode;
  version: number;
  createdAt: string;
  updatedAt: string;
  hasDetail: boolean;
}

export interface LoreCatalogResult {
  categories: readonly string[];
  cards: LoreCardWithExclusions[];
  corruptCards: CorruptLoreCard[];
}

export interface LoreSummaryCatalogResult {
  categories: readonly string[];
  cards: LoreCardSummary[];
  corruptCards: CorruptLoreCard[];
}

function toCardSummary(card: LoreCardWithExclusions): LoreCardSummary {
  return {
    id: card.id,
    category: card.category,
    name: card.name,
    summary: card.summary,
    aliases: card.aliases,
    bring: card.bring,
    version: card.version,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    hasDetail: card.detail.length > 0,
  };
}

function parseStoredCard(value: unknown, cardId: string): StoredLoreCard | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const card = value as Partial<StoredLoreCard>;
  if (
    card.id === cardId && typeof card.category === "string" &&
    typeof card.name === "string" && card.name.trim() &&
    typeof card.summary === "string" && typeof card.detail === "string" &&
    typeof card.createdAt === "string" && typeof card.updatedAt === "string" &&
    card.bring !== undefined && BRING_MODES.includes(card.bring) &&
    (card.deletedAt === undefined || typeof card.deletedAt === "string") &&
    isTextArray(card.aliases) &&
    (card.exclusionWords === undefined || isTextArray(card.exclusionWords)) &&
    Array.isArray(card.fields) && card.fields.every(
      (field) => field && typeof field.label === "string" && typeof field.value === "string",
    ) &&
    (card.version === undefined || (Number.isSafeInteger(card.version) && card.version > 0))
  ) {
    return { ...card, version: card.version ?? 1, exclusionWords: card.exclusionWords ?? [] } as StoredLoreCard;
  }
  return null;
}

type UnsiggedCachedLoreEntry =
  | {
      kind: "active";
      card: LoreCardWithExclusions;
      summary: LoreCardSummary;
    }
  | {
      kind: "deleted";
      deletedCard: StoredLoreCard;
    }
  | {
      kind: "corrupt";
      corrupt: CorruptLoreCard;
    };

type CachedLoreEntry = UnsiggedCachedLoreEntry & { sig: string };

const loreDirCache = new Map<string, Map<string, CachedLoreEntry>>();

export function clearLoreCache(bookId: string, lineId: string = MAIN_LINE): void {
  loreDirCache.delete(loreDir(bookId, lineId));
}

registerBookRestoreListener((bookId, lineId) => {
  clearLoreCache(bookId, lineId);
});

function isCorruptLoreCard(entry: LoreCardWithExclusions | CorruptLoreCard): entry is CorruptLoreCard {
  return "corrupt" in entry && entry.corrupt === true;
}

function statSignature(stat: { ino: number; mtimeMs: number; ctimeMs: number; size: number }): string {
  return `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
}

async function parseLoreFileEntry(filePath: string, cardId: string, sig: string): Promise<CachedLoreEntry | null> {
  const read = await readJsonFileResult<unknown>(filePath, `资料卡 ${cardId}`);
  if (!read.ok) {
    if (read.reason === "missing") return null;
    return {
      sig,
      kind: "corrupt",
      corrupt: {
        id: cardId,
        corrupt: true,
        reason: "这张资料卡的 JSON 格式损坏，无法解析",
        raw: read.raw,
      },
    };
  }
  const parsed = parseStoredCard(read.value, cardId);
  if (!parsed) {
    return {
      sig,
      kind: "corrupt",
      corrupt: {
        id: cardId,
        corrupt: true,
        reason: "这张资料卡的字段格式不对或缺少必填项",
        raw: read.raw,
      },
    };
  }
  if (parsed.deletedAt !== undefined) {
    return { sig, kind: "deleted", deletedCard: parsed };
  }
  return { sig, kind: "active", card: parsed, summary: toCardSummary(parsed) };
}

async function syncLoreCache(bookId: string, lineId: string): Promise<Map<string, CachedLoreEntry>> {
  const dir = loreDir(bookId, lineId);
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      loreDirCache.delete(dir);
      return new Map();
    }
    throw error;
  }
  const cardFiles = files.filter((file) => /^card_[a-z0-9]{8,32}\.json$/.test(file));
  if (cardFiles.length === 0) {
    loreDirCache.delete(dir);
    return new Map();
  }
  const previous = loreDirCache.get(dir);
  const resolved = await Promise.all(cardFiles.map(async (file): Promise<[string, CachedLoreEntry] | null> => {
    const filePath = path.join(dir, file);
    let stat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const sig = statSignature(stat);
    const cached = previous?.get(file);
    if (cached && cached.sig === sig) return [file, cached];
    const parsed = await parseLoreFileEntry(filePath, file.slice(0, -5), sig);
    return parsed ? [file, parsed] : null;
  }));
  const next = new Map<string, CachedLoreEntry>();
  for (const item of resolved) {
    if (item) next.set(item[0], item[1]);
  }
  loreDirCache.set(dir, next);
  return next;
}

async function updateCachedCard(
  bookId: string,
  lineId: string,
  cardId: string,
  entry: UnsiggedCachedLoreEntry,
): Promise<void> {
  const dir = loreDir(bookId, lineId);
  const file = `${cardId}.json`;
  const filePath = path.join(dir, file);
  try {
    const stat = await fs.stat(filePath);
    const map = loreDirCache.get(dir) ?? new Map<string, CachedLoreEntry>();
    map.set(file, { ...entry, sig: statSignature(stat) });
    loreDirCache.set(dir, map);
  } catch {
    loreDirCache.get(dir)?.delete(file);
  }
}

export async function initializeLore(bookId: string, lineId: string = MAIN_LINE): Promise<void> {
  await writeFileAtomic(path.join(loreDir(bookId, lineId), ".gitkeep"), "");
}

const compareCardNames = new Intl.Collator("zh-CN").compare;

function compareCardMeta(
  order: Map<string, number>,
  a: { category: string; createdAt: string; name: string; id: string },
  b: { category: string; createdAt: string; name: string; id: string },
): number {
  return (
    (order.get(a.category) ?? 99) - (order.get(b.category) ?? 99) ||
    a.createdAt.localeCompare(b.createdAt) ||
    compareCardNames(a.name, b.name) ||
    a.id.localeCompare(b.id)
  );
}

export async function listCardsWithCorrupt(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<LoreCatalogResult> {
  const [{ loreCategories }, cache] = await Promise.all([
    getBookTemplate(bookId, lineId),
    syncLoreCache(bookId, lineId),
  ]);
  const order = new Map(loreCategories.map((category, index) => [category, index]));
  const cards: LoreCardWithExclusions[] = [];
  const corruptCards: CorruptLoreCard[] = [];
  for (const entry of cache.values()) {
    if (entry.kind === "active") cards.push(entry.card);
    else if (entry.kind === "corrupt") corruptCards.push(entry.corrupt);
  }
  cards.sort((a, b) => compareCardMeta(order, a, b));
  corruptCards.sort((a, b) => a.id.localeCompare(b.id));
  return { categories: loreCategories, cards, corruptCards };
}

export async function listCardSummaries(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<LoreSummaryCatalogResult> {
  const [{ loreCategories }, cache] = await Promise.all([
    getBookTemplate(bookId, lineId),
    syncLoreCache(bookId, lineId),
  ]);
  const order = new Map(loreCategories.map((category, index) => [category, index]));
  const cards: LoreCardSummary[] = [];
  const corruptCards: CorruptLoreCard[] = [];
  for (const entry of cache.values()) {
    if (entry.kind === "active") cards.push(entry.summary);
    else if (entry.kind === "corrupt") corruptCards.push(entry.corrupt);
  }
  cards.sort((a, b) => compareCardMeta(order, a, b));
  corruptCards.sort((a, b) => a.id.localeCompare(b.id));
  return { categories: loreCategories, cards, corruptCards };
}

export async function listCards(bookId: string, lineId: string = MAIN_LINE): Promise<LoreCardWithExclusions[]> {
  return (await listCardsWithCorrupt(bookId, lineId)).cards;
}

export async function getCardEntry(
  bookId: string,
  cardId: string,
  lineId: string = MAIN_LINE,
): Promise<LoreCardWithExclusions | CorruptLoreCard> {
  const file = loreFile(bookId, cardId, lineId);
  const read = await readJsonFileResult<unknown>(file, `资料卡 ${cardId}`);
  if (!read.ok) {
    if (read.reason === "missing") throw new AppError("card_not_found", "这张资料卡不存在", 404);
    return {
      id: cardId,
      corrupt: true,
      reason: "这张资料卡的 JSON 格式损坏，无法解析",
      raw: read.raw,
    };
  }
  const card = parseStoredCard(read.value, cardId);
  if (!card) {
    return {
      id: cardId,
      corrupt: true,
      reason: "这张资料卡的字段格式不对或缺少必填项",
      raw: read.raw,
    };
  }
  if (card.deletedAt !== undefined) {
    throw new AppError("card_not_found", "这张资料卡已删除", 404);
  }
  return card;
}

export async function getCard(
  bookId: string,
  cardId: string,
  lineId: string = MAIN_LINE,
): Promise<LoreCardWithExclusions> {
  const entry = await getCardEntry(bookId, cardId, lineId);
  if (isCorruptLoreCard(entry)) {
    throw new AppError("card_corrupt", "这张资料卡的内容读不了，请检查原文", 422, {
      rawOutputPreview: entry.raw,
    });
  }
  return entry;
}

interface LoreWriteOptions {
  commit?: boolean;
}

export function loreCardPath(cardId: string): string {
  return `lore/cards/${assertCardId(cardId)}.json`;
}

async function archiveCardChange(
  bookId: string,
  lineId: string,
  card: LoreCard,
  change: "created" | "updated" | "deleted",
  message: string,
  options: LoreWriteOptions,
): Promise<void> {
  if (options.commit === false) return;
  await commitBook(bookId, [loreCardPath(card.id)], `${message}：${card.name}`, lineId);
  publish(bookId, "lore", { lineId, cardId: card.id, change });
}

export async function createCard(
  bookId: string,
  input: LoreCardInput,
  lineId: string = MAIN_LINE,
  options: LoreWriteOptions & { id?: string } = {},
): Promise<LoreCardWithExclusions> {
  const { loreCategories } = await getBookTemplate(bookId, lineId);
  const clean = normalizeCardInput(input, loreCategories);
  const now = new Date().toISOString();
  const card: LoreCardWithExclusions = {
    id: options.id ?? newCardId(),
    ...clean,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  const target = loreFile(bookId, card.id, lineId);
  if (options.id && await readFileIfExists(target) !== null) {
    throw new AppError("card_already_exists", "这个编号的资料卡已存在", 409);
  }
  await writeFileAtomic(target, `${JSON.stringify(card, null, 2)}\n`);
  await updateCachedCard(bookId, lineId, card.id, { kind: "active", card, summary: toCardSummary(card) });
  await archiveCardChange(bookId, lineId, card, "created", "新建资料卡", options);
  return card;
}

export async function createCardFromProposal(
  bookId: string,
  card: LoreCard & { exclusionWords?: string[] },
  lineId: string = MAIN_LINE,
  options: LoreWriteOptions = {},
): Promise<LoreCardWithExclusions> {
  const target = loreFile(bookId, card.id, lineId);
  if (await readFileIfExists(target) !== null) return getCard(bookId, card.id, lineId);
  const { loreCategories } = await getBookTemplate(bookId, lineId);
  const stored = { ...card, ...normalizeCardInput(card, loreCategories), version: 1 };
  await writeFileAtomic(target, `${JSON.stringify(stored, null, 2)}\n`);
  await updateCachedCard(bookId, lineId, stored.id, { kind: "active", card: stored, summary: toCardSummary(stored) });
  await archiveCardChange(bookId, lineId, stored, "created", "采纳资料卡", options);
  return stored;
}

function assertCardVersion(card: LoreCard, version: number): void {
  if (card.version !== version) {
    throw new AppError(
      "version_conflict",
      "这张卡在别处改过了。请重新打开这张卡再操作，你刚填的内容还在。",
      409,
    );
  }
}

export async function updateCard(
  bookId: string,
  cardId: string,
  input: LoreCardInput,
  lineId: string = MAIN_LINE,
  options: LoreWriteOptions = {},
): Promise<LoreCardWithExclusions> {
  const existing = await getCard(bookId, cardId, lineId);
  if (input.version !== undefined) assertCardVersion(existing, input.version);
  const { loreCategories } = await getBookTemplate(bookId, lineId);
  const clean = normalizeCardInput({
    ...input,
    exclusionWords: input.exclusionWords ?? existing.exclusionWords,
  }, loreCategories);
  const card: LoreCardWithExclusions = {
    ...existing,
    ...clean,
    version: existing.version + 1,
    updatedAt: new Date().toISOString(),
  };
  await writeFileAtomic(loreFile(bookId, card.id, lineId), `${JSON.stringify(card, null, 2)}\n`);
  await updateCachedCard(bookId, lineId, card.id, { kind: "active", card, summary: toCardSummary(card) });
  await archiveCardChange(bookId, lineId, card, "updated", "修改资料卡", options);
  return card;
}

export async function repairCard(
  bookId: string,
  cardId: string,
  input: LoreCardInput,
  lineId: string = MAIN_LINE,
  options: LoreWriteOptions = {},
): Promise<LoreCardWithExclusions> {
  const existing = await getCardEntry(bookId, cardId, lineId);
  if (!isCorruptLoreCard(existing)) {
    return updateCard(bookId, cardId, input, lineId, options);
  }
  const { loreCategories } = await getBookTemplate(bookId, lineId);
  const clean = normalizeCardInput(input, loreCategories);
  const now = new Date().toISOString();
  const card: LoreCardWithExclusions = {
    id: assertCardId(cardId),
    ...clean,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  await writeFileAtomic(loreFile(bookId, card.id, lineId), `${JSON.stringify(card, null, 2)}\n`);
  await updateCachedCard(bookId, lineId, card.id, { kind: "active", card, summary: toCardSummary(card) });
  await archiveCardChange(bookId, lineId, card, "updated", "修复资料卡", options);
  return card;
}

export async function setCardBringMode(
  bookId: string,
  cardId: string,
  input: { bring: string; version: number },
  lineId: string = MAIN_LINE,
): Promise<LoreCardWithExclusions> {
  if (!BRING_MODES.includes(input.bring as BringMode)) {
    throw new AppError("invalid_bring_mode", "请选择总是带、点名才带或不带", 400);
  }
  const current = await getCard(bookId, cardId, lineId);
  assertCardVersion(current, input.version);
  if (input.bring === current.bring) return current;
  return updateCard(bookId, cardId, { ...current, ...input }, lineId);
}

export async function deleteCard(
  bookId: string,
  cardId: string,
  input: { version: number; confirmed: boolean },
  lineId: string = MAIN_LINE,
  options: LoreWriteOptions = {},
): Promise<LoreCardWithExclusions> {
  if (input.confirmed !== true) throw new AppError("needs_confirmation", "请先确认删除这张资料卡", 400);
  const card = await getCard(bookId, cardId, lineId);
  assertCardVersion(card, input.version);

  const deleted: StoredLoreCard = { ...card, deletedAt: new Date().toISOString() };
  await writeFileAtomic(loreFile(bookId, cardId, lineId), `${JSON.stringify(deleted, null, 2)}\n`);
  await updateCachedCard(bookId, lineId, cardId, { kind: "deleted", deletedCard: deleted });
  await archiveCardChange(bookId, lineId, card, "deleted", "删除资料卡", options);
  return card;
}

export async function deleteCorruptCard(
  bookId: string,
  cardId: string,
  input: { confirmed: boolean },
  lineId: string = MAIN_LINE,
  options: LoreWriteOptions = {},
): Promise<{ id: string }> {
  if (input.confirmed !== true) throw new AppError("needs_confirmation", "请先确认删除这张资料卡", 400);
  const existing = await getCardEntry(bookId, cardId, lineId);
  if (!isCorruptLoreCard(existing)) {
    await deleteCard(bookId, cardId, { version: existing.version, confirmed: true }, lineId, options);
    return { id: cardId };
  }
  const now = new Date().toISOString();
  const deleted: StoredLoreCard = {
    id: assertCardId(cardId),
    category: "" as LoreCategory,
    name: cardId,
    summary: "",
    detail: "",
    aliases: [],
    exclusionWords: [],
    fields: [],
    bring: "never",
    version: 1,
    createdAt: now,
    updatedAt: now,
    deletedAt: now,
  };
  await writeFileAtomic(loreFile(bookId, cardId, lineId), `${JSON.stringify(deleted, null, 2)}\n`);
  await updateCachedCard(bookId, lineId, cardId, { kind: "deleted", deletedCard: deleted });
  await archiveCardChange(bookId, lineId, deleted, "deleted", "删除损坏资料卡", options);
  return { id: cardId };
}

export async function countCards(bookId: string, lineId: string = MAIN_LINE): Promise<number> {
  const cache = await syncLoreCache(bookId, lineId);
  let total = 0;
  for (const entry of cache.values()) {
    if (entry.kind === "active") total += 1;
  }
  return total;
}

type LegacyMemoryReference = {
  subject: string;
  loreCardId?: string;
  loreCardIds?: readonly string[];
};

export async function annotateDeletedLoreReferences<T extends LegacyMemoryReference>(
  bookId: string,
  records: readonly T[],
  lineId: string = MAIN_LINE,
): Promise<Array<T & { loreCardDeleted: boolean }>> {
  if (records.length === 0) return [];
  const cache = await syncLoreCache(bookId, lineId);
  const activeNames = new Set<string>();
  const deletedNames = new Set<string>();
  const deletedIds = new Set<string>();
  for (const entry of cache.values()) {
    if (entry.kind === "active") {
      for (const name of [entry.card.name, ...entry.card.aliases]) activeNames.add(name);
    } else if (entry.kind === "deleted") {
      const card = entry.deletedCard;
      for (const name of [card.name, ...card.aliases]) deletedNames.add(name);
      deletedIds.add(card.id);
    }
  }
  return records.map((record) => {
    const ids = record.loreCardIds ?? (record.loreCardId ? [record.loreCardId] : []);
    const subject = record.subject.trim();
    const loreCardDeleted = ids.length > 0
      ? ids.some((id) => deletedIds.has(id))
      : deletedNames.has(subject) && !activeNames.has(subject);
    return { ...record, loreCardDeleted };
  });
}
