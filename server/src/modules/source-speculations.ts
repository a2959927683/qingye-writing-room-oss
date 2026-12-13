import { normalizeChapterText } from "./manuscript.js";

const SPECULATION_FULL_TAG = /<source_speculations\b[^>]*>([\s\S]*?)<\/source_speculations>/i;
const SPECULATION_OPEN_TAG = /<source_speculations\b/i;
const SPECULATION_PREFIX = "<source_speculations";

export function sourceProse(raw: string): string {
  if (!raw.includes("<")) return raw;
  const rest = raw.replace(SPECULATION_FULL_TAG, "");
  const open = rest.search(SPECULATION_OPEN_TAG);
  if (open >= 0) return rest.slice(0, open);

  const tail = rest.lastIndexOf("<");
  return tail >= 0 && SPECULATION_PREFIX.startsWith(rest.slice(tail).toLowerCase()) ? rest.slice(0, tail) : rest;
}

export function extractSpeculationsFromDraft(rawText: string): {
  text: string;
  speculations: Array<{ quote: string; note: string; sourceId?: string | null }>;
} {
  const match = SPECULATION_FULL_TAG.exec(rawText);
  const text = normalizeChapterText(sourceProse(rawText));
  if (!match?.[1]) return { text, speculations: [] };
  const speculations: Array<{ quote: string; note: string; sourceId?: string | null }> = [];
  try {
    const parsed = JSON.parse(match[1].trim()) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const rec = item as Record<string, unknown>;
        const quote = typeof rec.quote === "string" ? rec.quote.trim().slice(0, 600) : "";
        const note = typeof rec.note === "string" ? rec.note.trim().slice(0, 400) : "AI 生成阶段标注为推测 / 待核实";
        const sourceId = typeof rec.sourceId === "string" && rec.sourceId.trim() ? rec.sourceId.trim() : null;
        if (quote) speculations.push({ quote, note, ...(sourceId ? { sourceId } : {}) });
        if (speculations.length >= 20) break;
      }
    }
  } catch {

  }
  return { text, speculations };
}
