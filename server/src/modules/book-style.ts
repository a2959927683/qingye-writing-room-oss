import type { ContextItemView } from "../../../shared/types.js";
import type { BookSettings } from "../../../shared/writing-review.js";

export const PREFERENCES_MAX_LENGTH = 4000;

export function normalizePreferenceText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/^(?:[-*•]\s*)+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function formatPreferenceEntry(raw: string): string {
  const body = normalizePreferenceText(raw);
  return body ? `- ${body}` : "";
}

export function parsePreferenceLines(preferences: string): string[] {
  return preferences
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function appendPreferenceLine(
  existingPreferences: string,
  reason: string,
): { added: boolean; preferences: string; entry: string } {
  const cleanReason = normalizePreferenceText(reason);
  const normalizedExisting = existingPreferences.replace(/\r\n?/g, "\n").trim();
  if (!cleanReason) {
    return { added: false, preferences: normalizedExisting, entry: "" };
  }
  const entry = `- ${cleanReason}`;
  const lines = parsePreferenceLines(normalizedExisting);
  const seen = new Set(lines.map((line) => normalizePreferenceText(line)).filter(Boolean));
  if (seen.has(cleanReason)) {
    return { added: false, preferences: normalizedExisting, entry };
  }
  return {
    added: true,
    preferences: [...lines, entry].join("\n"),
    entry,
  };
}

export function styleContextItems(settings: BookSettings): ContextItemView[] {
  const style = [settings.styleNotes && `风格说明：${settings.styleNotes}`,
    settings.styleSample && `范文片段（只参考写法，不照搬情节或原句）：\n${settings.styleSample}`].filter(Boolean).join("\n");
  const banned = settings.bannedWords.length
    ? `正文不得使用以下词句（逐条检查）：\n${settings.bannedWords.join("\n")}`
    : "当前没有禁用词。";
  const items = [
    { id: "book-style", title: "文风", text: style || "尚未设置范文和风格说明。", reason: "写手参考范文写法和风格说明" },
    { id: "book-banned-words", title: "禁用词", text: banned, reason: "写手避开这些词句，程序也会检查" },
    { id: "book-preferences", title: "写作偏好", text: settings.preferences || "尚未设置写作偏好。", reason: "写手遵守本书的写作要求" },
  ];
  return items.map(({ id, title, text, reason }) => ({
    id, group: "书", title, text, reason, source: "本书设置",
    summary: text.replace(/\s+/g, " ").slice(0, 80),
  }));
}

export const REVIEW_STRICTNESS: Record<BookSettings["reviewStrictness"], string> = {
  low: "只指出影响剧情理解的问题和明显的套话。",
  medium: "指出明确影响连贯性、行文质量或阅读体验的问题。",
  high: "仔细查找明确的问题，包括局部的措辞和节奏问题；证据不足的地方不作推测。",
};
