import type { BookSummary } from "../../shared/types";
import type { LineListEntry } from "../features/lines/lines-api";

export type CachedBook = BookSummary & { genreName?: string };

const bookCache = new Map<string, CachedBook>();
const linesCache = new Map<string, LineListEntry[]>();

export function clearBookCache(): void {
  bookCache.clear();
  linesCache.clear();
}

export function rememberBook(book: CachedBook | null | undefined): void {
  if (!book) return;
  bookCache.set(book.id, book);
}

export function rememberBooks(books: readonly CachedBook[]): void {
  for (const book of books) bookCache.set(book.id, book);
}

export function getCachedBook(bookId: string | null | undefined): CachedBook | null {
  if (!bookId) return null;
  return bookCache.get(bookId) ?? null;
}

export function rememberLines(bookId: string, lines: readonly LineListEntry[]): void {
  if (!bookId) return;
  linesCache.set(bookId, [...lines]);
}

export function getCachedLines(bookId: string | null | undefined): LineListEntry[] {
  if (!bookId) return [];
  return linesCache.get(bookId) ?? [];
}
