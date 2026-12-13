import path from "node:path";
import { AppError } from "../errors.js";
import { readFileIfExists } from "../git.js";
import { createFileSignatureCache } from "./file-cache.js";
import { GENRE_TEMPLATE_PATH, NOVEL_TEMPLATE, getTemplate, normalizeGenreSnapshot, type GenreTemplate } from "./genres.js";
import { MAIN_LINE, bookFile, lineDir, readJsonFileResult, type JsonFileReadResult } from "./storage.js";

const metadataCache = createFileSignatureCache<JsonFileReadResult<unknown>>();
const snapshotCache = createFileSignatureCache<GenreTemplate | null>();

export function readStoredBookMetadata(bookId: string, lineId: string) {
  const file = bookFile(bookId, lineId);
  return metadataCache.getOrLoad(file, () => readJsonFileResult<unknown>(file, "这本书的信息"));
}

export function bookTemplateFile(bookId: string, lineId: string = MAIN_LINE): string {
  return path.join(lineDir(bookId, lineId), GENRE_TEMPLATE_PATH);
}

function cachedSnapshot(bookId: string, lineId: string): Promise<GenreTemplate | null> {
  const file = bookTemplateFile(bookId, lineId);
  return snapshotCache.getOrLoad(file, async () => {
    const raw = await readFileIfExists(file);
    if (!raw) return null;
    try { return normalizeGenreSnapshot(JSON.parse(raw)); } catch { return null; }
  });
}

export async function readBookTemplateSnapshot(bookId: string, lineId: string = MAIN_LINE): Promise<GenreTemplate | null> {
  const snapshot = await cachedSnapshot(bookId, lineId);
  return snapshot ? structuredClone(snapshot) : null;
}

type LegacyVersion = "recorded" | "latest";

function registeredTemplate(raw: unknown, policy: LegacyVersion): GenreTemplate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { genre, templateVersion } = raw as Record<string, unknown>;
  if (typeof genre !== "string" || !genre || (policy === "latest" && !genre.trim())) return null;
  const version = typeof templateVersion === "number" && Number.isInteger(templateVersion) ? templateVersion : 1;
  try { return getTemplate(genre, policy === "latest" ? undefined : version); } catch { return null; }
}

export async function readBookRecordGenre(bookId: string, lineId: string, record: Record<string, unknown>) {
  const snapshot = await cachedSnapshot(bookId, lineId);
  const template = snapshot && snapshot.id === record.genre ? snapshot : registeredTemplate(record, "recorded");
  return template ? { id: template.id, version: template.version } : null;
}

async function snapshotOrLegacy(bookId: string, lineId: string, policy: LegacyVersion): Promise<GenreTemplate | null> {
  const snapshot = await readBookTemplateSnapshot(bookId, lineId);
  if (snapshot) return snapshot;
  const read = await readStoredBookMetadata(bookId, lineId);
  if (read.ok) return registeredTemplate(read.value, policy);
  if (policy === "recorded" && read.reason === "missing") {
    throw new AppError("content_missing", "这本书的信息不存在，可能被移动或删除了", 404);
  }
  return null;
}

export async function getBookTemplate(bookId: string, lineId: string = MAIN_LINE): Promise<GenreTemplate> {
  return (await snapshotOrLegacy(bookId, lineId, "recorded")) ?? NOVEL_TEMPLATE;
}

export async function isSourceTrackingEnabled(bookId: string, lineId: string = MAIN_LINE): Promise<boolean> {
  return Boolean((await snapshotOrLegacy(bookId, lineId, "latest"))?.sourceTrackingEnabled);
}

export async function resolveTemplateForBook(book: { id: string; genre: string; templateVersion?: number }, lineId: string) {
  return (await readBookTemplateSnapshot(book.id, lineId)) ?? registeredTemplate(book, "recorded") ?? NOVEL_TEMPLATE;
}
