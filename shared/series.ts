import type { BringMode, LoreField } from "./types.js";

export const SER_ID_RE = /^ser_[a-z0-9]{8,32}$/;
export const SCARD_ID_RE = /^scard_[a-z0-9]{8,32}$/;

export const SERIES_LIMITS = {
  name: 60,
  description: 500,
  category: 30,
  maxRevisions: 20,
} as const;

export interface SeriesSummary {
  id: string;
  name: string;
  description: string;
  position?: number;
  bookCount?: number;
  cardCount?: number;
}

export interface SeriesMember {
  bookId: string;
  seriesId: string;
  position: number;
  joinedAt: string;
  bookTitle?: string;
  bookGenre?: string;
}

export interface SeriesView {
  id: string;
  name: string;
  description: string;
  bookCount: number;
  cardCount: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
  books?: SeriesMember[];
}

export interface SeriesCardOrigin {
  bookId: string;
  cardId: string;
}

export interface SharedLoreCardView {
  id: string;
  seriesId: string;
  seriesName: string;
  origin: "series";
  readOnly: true;
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliases: string[];
  fields: LoreField[];
  bring: BringMode;
  visibleFromPosition: number;
  version: number;
  originRef?: SeriesCardOrigin | null;
  overriddenByLocalCardId?: string | null;
  forkedLocalCardId?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CorruptSharedLoreCard {
  id: string;
  seriesId: string;
  corrupt: true;
  reason: string;
  raw?: string;
}

export interface SeriesLoreRevision {
  cardId: string;
  version: number;
  snapshot: Record<string, unknown>;
  savedAt: string;
}

export interface SeriesCardFork {
  bookId: string;
  sharedCardId: string;
  localCardId: string;
  sharedVersion: number;
  latestSharedVersion?: number;
  hasUpdate?: boolean;
  forkedAt: string;
}

export interface SeriesDetailResponse {
  series: SeriesView;
  books: SeriesMember[];
  cards: SharedLoreCardView[];
  corruptCards?: CorruptSharedLoreCard[];
}
