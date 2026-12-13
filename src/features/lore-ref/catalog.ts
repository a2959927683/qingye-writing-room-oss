import type { BringMode, LoreCard, LoreField } from "../../../shared/types.js";

export interface LoreReferenceCard extends LoreCard {
  exclusionWords?: readonly string[];
}

export type LoreSearchableCard = Pick<
  LoreCard,
  "id" | "category" | "name" | "summary" | "aliases" | "bring" | "version" | "createdAt" | "updatedAt"
> & {
  detail?: string;
  fields?: readonly LoreField[];
  exclusionWords?: readonly string[];
};

export interface LoreFilters {
  query?: string;
  category?: string;
  bring?: BringMode;
}

function searchable(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase("zh-CN");
}

const searchIndexCache = new WeakMap<LoreSearchableCard, string>();

function cardSearchText(card: LoreSearchableCard): string {
  let cached = searchIndexCache.get(card);
  if (cached === undefined) {
    cached = searchable([
      card.name,
      ...card.aliases,
      card.summary,
      card.detail ?? "",
      ...(card.fields ?? []).flatMap(({ label, value }) => [label, value]),
    ].join("\n"));
    searchIndexCache.set(card, cached);
  }
  return cached;
}

export function duplicateLoreNames(cards: readonly Pick<LoreCard, "id" | "name">[]): Set<string> {
  const groups = new Map<string, string[]>();
  for (const card of cards) {
    const name = searchable(card.name);
    const ids = groups.get(name) ?? [];
    ids.push(card.id);
    groups.set(name, ids);
  }
  return new Set([...groups.values()].filter((ids) => ids.length > 1).flat());
}

export function filterLoreCards<T extends LoreSearchableCard>(
  cards: readonly T[],
  filters: LoreFilters,
): T[] {
  const terms = searchable(filters.query ?? "").split(/\s+/).filter(Boolean);
  return cards.filter((card) => {
    if (filters.category && card.category !== filters.category) return false;
    if (filters.bring && card.bring !== filters.bring) return false;
    if (terms.length === 0) return true;
    const index = cardSearchText(card);
    return terms.every((term) => index.includes(term));
  });
}

export interface LoreNameMatch {
  start: number;
  end: number;
  text: string;
  cardIds: string[];
}

interface NameNode {
  children: Map<string, NameNode>;
  entries: LoreReferenceCard[];
}

function node(): NameNode {
  return { children: new Map(), entries: [] };
}

function isExcluded(text: string, start: number, end: number, card: LoreReferenceCard): boolean {
  return (card.exclusionWords ?? []).some((word) => {
    if (word.length < end - start) return false;
    const hit = text.lastIndexOf(word, start);
    return hit >= 0 && hit + word.length >= end;
  });
}

export interface LoreNameMatcher {
  find(text: string): LoreNameMatch[];
}

export function compileLoreMatcher(cards: readonly LoreReferenceCard[]): LoreNameMatcher {
  const root = node();
  for (const card of cards) {
    const names = new Set([card.name, ...card.aliases].map((name) => name.trim()).filter(Boolean));
    for (const name of names) {
      let current = root;
      for (let index = 0; index < name.length; index += 1) {
        const letter = name[index]!;
        let child = current.children.get(letter);
        if (!child) {
          child = node();
          current.children.set(letter, child);
        }
        current = child;
      }
      current.entries.push(card);
    }
  }
  return {
    find(text) {
      const results: LoreNameMatch[] = [];
      for (let start = 0; start < text.length; start += 1) {
        let current = root;
        let match: LoreNameMatch | undefined;
        for (let offset = start; offset < text.length; offset += 1) {
          const next = current.children.get(text[offset]!);
          if (!next) break;
          current = next;
          if (current.entries.length === 0) continue;
          const end = offset + 1;
          const cardIds = current.entries
            .filter((card) => !isExcluded(text, start, end, card))
            .map((card) => card.id);
          if (cardIds.length > 0) match = { start, end, text: text.slice(start, end), cardIds };
        }
        if (match) {
          results.push(match);
          start = match.end - 1;
        }
      }
      return results;
    },
  };
}
