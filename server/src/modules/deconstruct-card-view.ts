import type { DeconstructChapterCard, DeconstructQuoteRef } from "../../../shared/deconstruct.js";
import type { DeconstructChapterCardRow } from "../db.js";

export function safeJsonParse<T>(raw: string, fallback: T): { value: T; corrupt: boolean } {
  try {
    const parsed = JSON.parse(raw) as T;
    if (parsed === null || parsed === undefined) {
      return { value: fallback, corrupt: true };
    }
    return { value: parsed, corrupt: false };
  } catch {
    return { value: fallback, corrupt: true };
  }
}

export function toChapterCardView(
  row: DeconstructChapterCardRow,
  currentContentHash?: string,
): DeconstructChapterCard {
  const foreshadowing = safeJsonParse<{ planted: string[]; paidOff: string[] }>(
    row.foreshadowing_json,
    { planted: [], paidOff: [] },
  );
  const cast = safeJsonParse<string[]>(row.cast_json, []);
  const genreFields = safeJsonParse<Record<string, string>>(row.genre_fields_json, {});
  const quotes = safeJsonParse<DeconstructQuoteRef[]>(row.quotes_json, []);
  const anyCorrupt =
    row.status === "corrupt" ||
    foreshadowing.corrupt ||
    cast.corrupt ||
    genreFields.corrupt ||
    quotes.corrupt;

  return {
    id: row.id,
    workId: row.work_id,
    chapterId: row.chapter_id,
    genreId: row.genre_id,
    sourceContentHash: row.source_content_hash,
    stale: Boolean(currentContentHash && row.source_content_hash !== currentContentHash),
    summary: row.summary,
    narrativeFunction: row.narrative_function,
    dominantMood: row.dominant_mood,
    moodIntensity: row.mood_intensity,
    payoffType: row.payoff_type,
    payoffScore: row.payoff_score,
    cliffhangerHook: row.cliffhanger_hook,
    foreshadowing: {
      planted: Array.isArray(foreshadowing.value.planted) ? foreshadowing.value.planted : [],
      paidOff: Array.isArray(foreshadowing.value.paidOff) ? foreshadowing.value.paidOff : [],
    },
    cast: Array.isArray(cast.value) ? cast.value : [],
    genreFields: genreFields.value && typeof genreFields.value === "object" ? genreFields.value : {},
    quotes: Array.isArray(quotes.value) ? quotes.value : [],
    userEdited: row.user_edited === 1,
    status: anyCorrupt ? "corrupt" : row.status,
    rawOutputPreview: row.raw_output_preview,
    errorMessage: anyCorrupt && !row.error_message ? "章节卡数据已损坏，可重拆或手工编辑修复" : row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
