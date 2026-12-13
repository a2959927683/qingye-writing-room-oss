import type {
  BatchReplacePreviewItem,
  BatchReplacePreviewResult,
  SearchManuscriptResult,
} from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { visitLineMatches, searchLineText } from "./book-index.js";
import { paragraphForOffset, splitParagraphSpans, withAdjacentHits } from "./text-search.js";
import { contentVersion } from "./manuscript.js";
import {
  createProposalChecklist,
  PROPOSAL_CHECKLIST_MAX_ITEMS,
  type NewProposalItem,
  type ProposalChecklist,
} from "./proposals.js";
import { assertBookId, assertLineId, MAIN_LINE } from "./storage.js";

const ANCHOR_CONTEXT = 40;
const DEFAULT_MAX_MATCHES = 500;

export interface SearchManuscriptOptions {
  caseSensitive?: boolean;
  wholeWord?: boolean;
  partId?: string;
  chapterIds?: readonly string[];
  maxMatches?: number;
}

export interface BatchReplaceInput {
  query: string;
  replacement: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  partId?: string;
  chapterIds?: readonly string[];
}

function literalScope({ caseSensitive, wholeWord, partId, chapterIds }: BatchReplaceInput): SearchManuscriptOptions {
  return { caseSensitive, wholeWord, partId, chapterIds };
}

export async function searchManuscript(
  bookId: string,
  rawQuery: string,
  options: SearchManuscriptOptions = {},
  lineId = MAIN_LINE,
): Promise<SearchManuscriptResult> {
  assertBookId(bookId);
  assertLineId(lineId);
  const query = typeof rawQuery === "string" ? rawQuery : "";
  if (!query.trim()) {
    throw new AppError("invalid_search_query", "请输入要查找的关键词", 400);
  }
  const res = await searchLineText(bookId, lineId, query, {
    caseSensitive: Boolean(options.caseSensitive),
    wholeWord: Boolean(options.wholeWord),
    partId: options.partId,
    chapterIds: options.chapterIds,
    maxMatches: Math.max(1, Math.min(2000, options.maxMatches ?? DEFAULT_MAX_MATCHES)),
  });
  return {
    query: res.query,
    totalMatches: res.totalMatches,
    matchedChapters: res.matchedChapters,
    matches: res.matches,
    truncated: res.truncated,
  };
}

export async function previewBatchReplace(
  bookId: string,
  input: BatchReplaceInput,
  lineId = MAIN_LINE,
): Promise<BatchReplacePreviewResult> {
  assertBookId(bookId);
  assertLineId(lineId);
  const query = typeof input.query === "string" ? input.query : "";
  const replacement = typeof input.replacement === "string" ? input.replacement : "";
  if (!query.trim()) {
    throw new AppError("invalid_search_query", "请输入要查找的原关键词", 400);
  }
  if (query === replacement && input.caseSensitive) {
    throw new AppError("invalid_replace_noop", "替换后的内容与原文完全相同", 400);
  }

  const items: BatchReplacePreviewItem[] = [];
  let totalMatches = 0;
  await visitLineMatches(bookId, lineId, query, literalScope(input), (ch, text, hits) => {
    let count = 0;
    const firstHits = [];
    for (const hit of hits) {
      count += 1;
      if (firstHits.length < 5) firstHits.push(hit);
    }
    if (!count) return;
    totalMatches += count;
    const spans = splitParagraphSpans(text);
    const samples: BatchReplacePreviewItem["samples"] = [];
    for (const hit of firstHits) {
      const para = paragraphForOffset(spans, hit.start);
      const before = text.slice(Math.max(0, hit.start - ANCHOR_CONTEXT), hit.start);
      const after = text.slice(hit.end, hit.end + ANCHOR_CONTEXT);
      const beforeText = para
        ? para.text
        : text.slice(Math.max(0, hit.start - 20), Math.min(text.length, hit.end + 20));
      const afterText = para
        ? para.text.slice(0, hit.start - para.start) + replacement + para.text.slice(hit.end - para.start)
        : text.slice(Math.max(0, hit.start - 20), hit.start) + replacement + text.slice(hit.end, Math.min(text.length, hit.end + 20));
      samples.push({
        paragraphIndex: para?.index ?? 0,
        before: beforeText,
        after: afterText,
        anchor: {
          chapterId: ch.chapterId,
          quote: hit.matchText,
          before,
          after,
          paragraphIndex: para?.index ?? 0,
        },
      });
    }
    items.push({
      chapterId: ch.chapterId,
      chapterNumber: ch.chapterNumber,
      chapterTitle: ch.chapterTitle,
      matchCount: count,
      baseVersion: contentVersion(text),
      samples,
    });
  });

  return {
    query,
    replacement,
    totalMatches,
    matchedChapters: items.length,
    items,
    exceedsLimit: totalMatches > PROPOSAL_CHECKLIST_MAX_ITEMS,
  };
}

export async function createBatchReplaceProposal(
  bookId: string,
  input: BatchReplaceInput,
  lineId = MAIN_LINE,
  source: "chat" | "writing" | "review" = "writing",
): Promise<ProposalChecklist> {
  assertBookId(bookId);
  assertLineId(lineId);
  const query = typeof input.query === "string" ? input.query : "";
  const replacement = typeof input.replacement === "string" ? input.replacement : "";
  if (!query.trim()) {
    throw new AppError("invalid_search_query", "请输入要替换的原关键词", 400);
  }
  if (query === replacement && input.caseSensitive) {
    throw new AppError("invalid_replace_noop", "替换后的内容与原文完全相同", 400);
  }

  const proposalItems: NewProposalItem[] = [];
  await visitLineMatches(bookId, lineId, query, literalScope(input), ({ chapterId }, text, matches) => {
    let version: string | undefined;
    let spans: ReturnType<typeof splitParagraphSpans> | undefined;
    for (const { previous: prevHit, current: hit, next: nextHit } of withAdjacentHits(matches)) {
      if (hit.matchText === replacement) continue;
      if (proposalItems.length >= PROPOSAL_CHECKLIST_MAX_ITEMS) {
        throw new AppError(
          "proposal_too_large",
          `这次共命中超过 ${PROPOSAL_CHECKLIST_MAX_ITEMS} 处，请按部或章节分批替换（每次最多 ${PROPOSAL_CHECKLIST_MAX_ITEMS} 处）`,
          400,
        );
      }
      version ??= contentVersion(text);
      spans ??= splitParagraphSpans(text);
      const beforeStart = prevHit
        ? Math.max(prevHit.end, hit.start - ANCHOR_CONTEXT)
        : Math.max(0, hit.start - ANCHOR_CONTEXT);
      const afterEnd = nextHit
        ? Math.min(nextHit.start, hit.end + ANCHOR_CONTEXT)
        : Math.min(text.length, hit.end + ANCHOR_CONTEXT);
      const para = paragraphForOffset(spans, hit.start);
      proposalItems.push({
        targetKind: "chapter_body",
        targetId: chapterId,
        operation: "update",
        before: hit.matchText,
        after: replacement,
        baseVersion: version,
        anchor: {
          chapterId,
          quote: hit.matchText,
          before: text.slice(beforeStart, hit.start),
          after: text.slice(hit.end, afterEnd),
          paragraphIndex: para?.index ?? 0,
        },
      });
    }
  });

  if (proposalItems.length === 0) {
    throw new AppError("search_no_matches", "当前范围内没有找到需要替换的匹配项", 400);
  }

  return createProposalChecklist(bookId, lineId, proposalItems, {
    source,
    issue: `全书查找替换：「${query}」→「${replacement}」（共 ${proposalItems.length} 处）`,
  });
}
