import type { ChapterQuotes, TextAnchor } from "./quote-matcher.js";

export interface CheckedMemory {
  supported: boolean;
  anchor: TextAnchor | null;
  content: string;
  note?: string;
  comparedRevokedIds?: string[];
  equivalentRevokedIds?: string[];
}

export function isTruthyBool(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === "string") return value.trim().toLowerCase() === "true";
  return false;
}

function isExplicitFalse(value: unknown): boolean {
  if (value === false) return true;
  if (typeof value === "string") return value.trim().toLowerCase() === "false";
  return false;
}

function exactText(value: string): string {
  return value.trim().replace(/\s/g, "").replace(/[。！？；]$/, "");
}

const VERIFY_ANCHOR_CONTEXT = 40;

function truncateClaimsAtSentence(claims: string[], max = 200): string {
  const full = claims.join("；");
  if (full.length <= max) return full;
  let acc = "";
  for (const claim of claims) {
    const next = acc ? `${acc}；${claim}` : claim;
    if (next.length > max) break;
    acc = next;
  }
  if (acc) return acc;
  const clipped = full.slice(0, max);
  const boundary = Math.max(
    clipped.lastIndexOf("。"),
    clipped.lastIndexOf("；"),
    clipped.lastIndexOf("！"),
    clipped.lastIndexOf("？"),
    clipped.lastIndexOf("，"),
  );
  return boundary >= Math.floor(max * 0.5) ? clipped.slice(0, boundary + 1) : clipped;
}

export function applyMemoryJudgment(quotes: ChapterQuotes, checked: CheckedMemory, row: Record<string, unknown>): void {
  const rowNote = typeof row.note === "string" ? row.note.trim().slice(0, 200) : "";
  if (rowNote) checked.note = rowNote;

  if (!Array.isArray(row.assertions) || row.assertions.length === 0) {

    const original = checked.anchor?.quote ?? "";
    checked.supported = isTruthyBool(row.supported) &&
      exactText(original).startsWith(exactText(checked.content));
    return;
  }

  const assertions = row.assertions.map((part: unknown) => {
    if (!part || typeof part !== "object") return null;
    const { claim, evidence, supported } = part as Record<string, unknown>;
    if (typeof claim !== "string" || !claim.trim() || claim.length > 200) return null;
    if (!isTruthyBool(supported)) return null;
    const hasExplicitEvidence = evidence !== undefined && evidence !== null &&
      (typeof evidence !== "string" || evidence.trim().length > 0);
    let match: { start: number; end: number } | null = null;
    if (hasExplicitEvidence) {
      if (typeof evidence !== "string" || evidence.length > 600) return null;
      match = quotes.match(evidence);
    } else if (!isExplicitFalse(row.supported) && checked.anchor) {
      match = quotes.match(checked.anchor.quote);
    }
    if (!match) return null;
    return {
      claim: claim.trim().replace(/[。！？；]$/, ""),
      start: match.start,
      end: match.end,
    };
  });

  const supported = assertions.filter((assertion): assertion is NonNullable<typeof assertion> => assertion !== null);
  if (supported.length === 0) return;
  if (isExplicitFalse(row.supported) && supported.length === assertions.length) return;

  const minStart = Math.min(...supported.map((item) => item.start));
  const maxEnd = Math.max(...supported.map((item) => item.end));
  const content = truncateClaimsAtSentence([...new Set(supported.map((assertion) => assertion.claim))], 200);
  if (!content) return;

  const text = quotes.text;
  checked.content = content;
  checked.anchor = {
    quote: text.slice(minStart, maxEnd),
    before: text.slice(Math.max(0, minStart - VERIFY_ANCHOR_CONTEXT), minStart),
    after: text.slice(maxEnd, maxEnd + VERIFY_ANCHOR_CONTEXT),
  };
  checked.supported = true;
}
