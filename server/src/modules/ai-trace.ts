import { randomBytes } from "node:crypto";
import {
  AI_TRACE_FAMILIES,
  AI_TRACE_LEXICON_VERSION,
  type AiTraceBatchItem,
  type AiTraceFamily,
  type AiTraceFamilyBreakdown,
  type AiTraceHint,
  type AiTraceHintsStatus,
  type AiTraceLevel,
  type AiTraceReport,
  type AiTraceSpan,
} from "../../../shared/ai-trace.js";
import { getDb } from "../db.js";
import { AppError, isAppError } from "../errors.js";
import { complete, type ChatMessage } from "./ai.js";
import {
  analyzeChapterAiTrace,
  classifyAiTraceLevel,
  type ExtraAiTraceSpanInput,
} from "./ai-trace-rules.js";
import { extractJson } from "./archivist.js";
import { getCachedChapterTexts } from "./book-index.js";
import { getBookSettings } from "./books.js";
import { checkOriginalityOverlap } from "./deconstruct.js";
import { publish } from "./events.js";
import { allChapters, chapterByIdOrThrow, readFrameworkCached } from "./framework.js";
import { contentVersion, locateQuote, readChapterBody } from "./manuscript.js";
import {
  createProposalChecklist,
  type NewProposalItem,
  type ProposalChecklist,
} from "./proposals.js";
import { scanChapterText } from "./scan.js";
import { MAIN_LINE, assertBookId, assertChapterId, assertLineId } from "./storage.js";

const REPORT_ID_RE = /^atr_[a-z0-9]{12,32}$/;
const HINTS_TIMEOUT_MS = 120_000;
const MAX_HINTS_SPANS = 20;

const FAMILY_SCORE_CAPS: Readonly<Record<AiTraceFamily, number>> = {
  cliche: 35,
  template: 25,
  uniformity: 25,
  tell_emotion: 25,
  edge_repeat: 20,
  ngram_repeat: 20,
  originality: 40,
};

const RECALC_FAMILY_WEIGHTS: Readonly<Record<AiTraceFamily, number>> = {
  cliche: 5,
  template: 6,
  uniformity: 12,
  tell_emotion: 7,
  edge_repeat: 10,
  ngram_repeat: 8,
  originality: 18,
};

interface AiTraceReportRow {
  id: string;
  book_id: string;
  line_id: string;
  chapter_id: string;
  source_version: string;
  lexicon_version: number;
  score: number;
  level: AiTraceLevel;
  breakdown_json: string;
  spans_json: string;
  hints_json: string | null;
  hints_status: AiTraceHintsStatus;
  hints_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface RunChapterAiTraceOptions {
  lineId?: string;
  force?: boolean;
  includeOriginality?: boolean;
}

export interface GetChapterAiTraceOptions {
  lineId?: string;
}

export interface GenerateAiTraceHintsOptions {
  lineId?: string;
  spanIds?: readonly string[];
}

export interface ProposeAiTraceRewritesInput {
  items: ReadonlyArray<{ spanId: string; replacement: string }>;
  lineId?: string;
}

export interface BatchScanAiTraceInput {
  lineId?: string;
  chapterIds?: readonly string[];
  partId?: string;
  includeOriginality?: boolean;
}

export interface LatestAiTraceScoreEntry {
  reportId: string;
  sourceVersion: string;
  score: number;
  level: AiTraceLevel;
  activeSpanCount: number;
  updatedAt: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newReportId(): string {
  return `atr_${randomBytes(8).toString("hex")}`;
}

function assertTraceReportId(id: string): string {
  if (typeof id !== "string" || !REPORT_ID_RE.test(id)) {
    throw new AppError("invalid_ai_trace_report_id", "AI 痕迹自查报告编号格式不正确", 400);
  }
  return id;
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function loadIgnoredFingerprints(bookId: string): Set<string> {
  const rows = getDb()
    .prepare("SELECT fingerprint FROM ai_trace_ignores WHERE book_id = ?")
    .all(bookId) as Array<{ fingerprint: string }>;
  return new Set(rows.map((r) => r.fingerprint));
}

function recomputeBreakdownFromSpans(
  spans: readonly AiTraceSpan[],
): { score: number; level: AiTraceLevel; breakdown: AiTraceFamilyBreakdown[] } {
  const stats = new Map<AiTraceFamily, { rawScore: number; hitCount: number; activeHitCount: number }>();
  for (const family of AI_TRACE_FAMILIES) {
    stats.set(family, { rawScore: 0, hitCount: 0, activeHitCount: 0 });
  }
  for (const span of spans) {
    const stat = stats.get(span.family);
    if (!stat) continue;
    stat.hitCount += 1;
    if (!span.ignored) {
      stat.activeHitCount += 1;
      stat.rawScore += RECALC_FAMILY_WEIGHTS[span.family];
    }
  }
  const breakdown: AiTraceFamilyBreakdown[] = AI_TRACE_FAMILIES.map((family) => {
    const stat = stats.get(family)!;
    return {
      family,
      score: Math.min(FAMILY_SCORE_CAPS[family], Math.round(stat.rawScore)),
      hitCount: stat.hitCount,
      activeHitCount: stat.activeHitCount,
    };
  });
  const score = Math.min(
    100,
    breakdown.reduce((sum, item) => sum + item.score, 0),
  );
  return { score, level: classifyAiTraceLevel(score), breakdown };
}

function hydrateReportRow(
  row: AiTraceReportRow,
  ignoredSet: ReadonlySet<string>,
  currentVersion?: string,
  currentText?: string,
): AiTraceReport {
  const rawSpans = safeJsonParse<unknown>(row.spans_json, []);
  const parsedSpans = Array.isArray(rawSpans) ? (rawSpans as AiTraceSpan[]) : [];
  let ignoresChanged = false;

  const spans: AiTraceSpan[] = parsedSpans.map((span) => {
    const shouldIgnore = ignoredSet.has(span.fingerprint);
    if (shouldIgnore !== Boolean(span.ignored)) {
      ignoresChanged = true;
    }
    const next: AiTraceSpan = {
      ...span,
      ignored: shouldIgnore,
    };
    if (currentText !== undefined && span.anchor?.quote) {
      if (locateQuote(currentText, span.anchor.quote) === null) {
        next.anchorMissing = true;
      } else if ("anchorMissing" in next) {
        delete next.anchorMissing;
      }
    }
    return next;
  });

  let score = row.score;
  let level = row.level;
  let breakdown = safeJsonParse<AiTraceFamilyBreakdown[]>(row.breakdown_json, []);

  if (ignoresChanged || !Array.isArray(breakdown) || breakdown.length === 0) {
    const recomputed = recomputeBreakdownFromSpans(spans);
    score = recomputed.score;
    level = recomputed.level;
    breakdown = recomputed.breakdown;
  }

  const parsedHints = row.hints_json ? safeJsonParse<unknown>(row.hints_json, null) : null;
  const hints = Array.isArray(parsedHints) ? (parsedHints as AiTraceHint[]) : null;

  return {
    id: row.id,
    bookId: row.book_id,
    lineId: row.line_id,
    chapterId: row.chapter_id,
    sourceVersion: row.source_version,
    lexiconVersion: row.lexicon_version,
    ...(currentVersion !== undefined ? { stale: row.source_version !== currentVersion } : {}),
    score,
    level,
    breakdown,
    spans,
    hints,
    hintsStatus: row.hints_status,
    hintsError: row.hints_error ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function scanIssuesToExtraSpans(
  chapterId: string,
  text: string,
  previous: ReadonlyArray<{ chapterId: string; text: string }>,
): ExtraAiTraceSpanInput[] {
  if (previous.length === 0 || !text.trim()) return [];
  const issues = scanChapterText({ chapterId, text }, previous, []);
  const extras: ExtraAiTraceSpanInput[] = [];
  for (const issue of issues) {
    if (issue.kind === "similar_opening") {
      extras.push({
        ruleId: "edge_repeat.similar_opening",
        family: "edge_repeat",
        anchor: { ...issue.anchor, chapterId },
        message: issue.message,
        weight: 10,
      });
    } else if (issue.kind === "similar_ending") {
      extras.push({
        ruleId: "edge_repeat.similar_ending",
        family: "edge_repeat",
        anchor: { ...issue.anchor, chapterId },
        message: issue.message,
        weight: 10,
      });
    } else if (issue.kind === "repetition") {
      extras.push({
        ruleId: "ngram_repeat.cross_chapter",
        family: "ngram_repeat",
        anchor: { ...issue.anchor, chapterId },
        message: issue.message,
        weight: 8,
      });
    }
  }
  return extras;
}

async function originalityExtraSpans(chapterId: string, text: string): Promise<ExtraAiTraceSpanInput[]> {
  if (!text.trim()) return [];
  try {
    const res = await checkOriginalityOverlap(text, { chapterId });
    return res.hits.map((hit) => ({
      ruleId: "originality.deconstruct_overlap",
      family: "originality",
      anchor: { ...hit.anchor, chapterId },
      message: `与拆书库《${hit.matchedWorkTitle}》第 ${hit.matchedChapterNumber} 章存在 ${hit.overlapLength} 字连续重叠，请改用自己的措辞重写。`,
      weight: 18,
    }));
  } catch {
    return [];
  }
}

export async function runChapterAiTrace(
  bookId: string,
  chapterId: string,
  options: RunChapterAiTraceOptions = {},
): Promise<AiTraceReport> {
  assertBookId(bookId);
  assertChapterId(chapterId);
  const lineId = assertLineId(options.lineId ?? MAIN_LINE);
  const force = Boolean(options.force);
  const includeOriginality = options.includeOriginality !== false;

  const [framework, settings, body] = await Promise.all([
    readFrameworkCached(bookId, lineId),
    getBookSettings(bookId, lineId),
    readChapterBody(bookId, chapterId, lineId),
  ]);
  chapterByIdOrThrow(framework, chapterId);

  const ignoredSet = loadIgnoredFingerprints(bookId);
  const db = getDb();

  if (!force) {
    const cached = db
      .prepare(
        `SELECT * FROM ai_trace_reports
         WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND source_version = ? AND lexicon_version = ?
         LIMIT 1`,
      )
      .get(bookId, lineId, chapterId, body.version, AI_TRACE_LEXICON_VERSION) as AiTraceReportRow | undefined;
    if (cached) {
      return hydrateReportRow(cached, ignoredSet, body.version, body.text);
    }
  }

  const chapters = allChapters(framework);
  const currentIndex = chapters.findIndex((ch) => ch.id === chapterId);
  const repeatWindow = Math.max(0, settings.repeatWindow ?? 5);
  const prevChapterIds =
    currentIndex > 0 && repeatWindow > 0
      ? chapters.slice(Math.max(0, currentIndex - repeatWindow), currentIndex).map((ch) => ch.id)
      : [];

  const previous: Array<{ chapterId: string; text: string }> = [];
  if (prevChapterIds.length > 0) {
    const cachedTexts = await getCachedChapterTexts(bookId, lineId, prevChapterIds);
    for (const prevId of prevChapterIds) {
      const hit = cachedTexts.get(prevId);
      if (hit && hit.text) {
        previous.push({ chapterId: prevId, text: hit.text });
      }
    }
  }

  const extraSpans: ExtraAiTraceSpanInput[] = [
    ...scanIssuesToExtraSpans(chapterId, body.text, previous),
    ...(includeOriginality ? await originalityExtraSpans(chapterId, body.text) : []),
  ];

  const analysis = analyzeChapterAiTrace({
    chapterId,
    text: body.text,
    bannedWords: settings.bannedWords,
    ignoredFingerprints: ignoredSet,
    extraSpans,
  });

  const now = nowIso();
  const existingRow = db
    .prepare(
      `SELECT id, created_at FROM ai_trace_reports
       WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND source_version = ? AND lexicon_version = ?
       LIMIT 1`,
    )
    .get(bookId, lineId, chapterId, body.version, AI_TRACE_LEXICON_VERSION) as
    | { id: string; created_at: string }
    | undefined;

  const reportId = existingRow?.id ?? newReportId();
  const createdAt = existingRow?.created_at ?? now;

  db.prepare(
    `INSERT INTO ai_trace_reports (
       id, book_id, line_id, chapter_id, source_version, lexicon_version,
       score, level, breakdown_json, spans_json,
       hints_json, hints_status, hints_error, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'none', NULL, ?, ?)
     ON CONFLICT(book_id, line_id, chapter_id, source_version, lexicon_version) DO UPDATE SET
       score = excluded.score,
       level = excluded.level,
       breakdown_json = excluded.breakdown_json,
       spans_json = excluded.spans_json,
       updated_at = excluded.updated_at`,
  ).run(
    reportId,
    bookId,
    lineId,
    chapterId,
    body.version,
    AI_TRACE_LEXICON_VERSION,
    analysis.score,
    analysis.level,
    JSON.stringify(analysis.breakdown),
    JSON.stringify(analysis.spans),
    createdAt,
    now,
  );

  const saved = db
    .prepare("SELECT * FROM ai_trace_reports WHERE id = ?")
    .get(reportId) as unknown as AiTraceReportRow;
  return hydrateReportRow(saved, ignoredSet, body.version, body.text);
}

export async function getChapterAiTrace(
  bookId: string,
  chapterId: string,
  options: GetChapterAiTraceOptions = {},
): Promise<AiTraceReport | null> {
  assertBookId(bookId);
  assertChapterId(chapterId);
  const lineId = assertLineId(options.lineId ?? MAIN_LINE);

  const row = getDb()
    .prepare(
      `SELECT * FROM ai_trace_reports
       WHERE book_id = ? AND line_id = ? AND chapter_id = ?
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
    )
    .get(bookId, lineId, chapterId) as AiTraceReportRow | undefined;

  if (!row) return null;

  const ignoredSet = loadIgnoredFingerprints(bookId);
  let currentVersion = row.source_version;
  let currentText: string | undefined;
  try {
    const body = await readChapterBody(bookId, chapterId, lineId);
    currentVersion = body.version;
    currentText = body.text;
  } catch {

  }
  return hydrateReportRow(row, ignoredSet, currentVersion, currentText);
}

export function setAiTraceIgnore(
  bookId: string,
  fingerprint: string,
  ignored: boolean,
): { ok: true; fingerprint: string; ignored: boolean } {
  assertBookId(bookId);
  const cleanFp = typeof fingerprint === "string" ? fingerprint.trim() : "";
  if (!cleanFp || cleanFp.length > 64) {
    throw new AppError("invalid_fingerprint", "无效的痕迹指纹", 400);
  }

  const db = getDb();
  if (ignored) {
    db.prepare(
      "INSERT OR IGNORE INTO ai_trace_ignores (book_id, fingerprint, created_at) VALUES (?, ?, ?)",
    ).run(bookId, cleanFp, nowIso());
  } else {
    db.prepare("DELETE FROM ai_trace_ignores WHERE book_id = ? AND fingerprint = ?").run(bookId, cleanFp);
  }
  return { ok: true, fingerprint: cleanFp, ignored };
}

function parseHintsOutput(
  rawText: string,
  targetSpans: readonly AiTraceSpan[],
): AiTraceHint[] {
  const parsed = extractJson(rawText);
  if (!parsed || typeof parsed !== "object") {
    throw new AppError("ai_trace_hints_parse_failed", "改写提示返回格式无效", 502);
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { hints?: unknown }).hints)
      ? ((parsed as { hints: unknown[] }).hints)
      : null;
  if (!list) {
    throw new AppError("ai_trace_hints_parse_failed", "改写提示缺少 hints 数组", 502);
  }

  const spanById = new Map(targetSpans.map((s) => [s.id, s]));
  const hints: AiTraceHint[] = [];
  const seen = new Set<string>();

  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const spanId = typeof obj.spanId === "string" ? obj.spanId.trim() : "";
    if (!spanId || seen.has(spanId)) continue;
    const span = spanById.get(spanId);
    if (!span) continue;

    const hint = typeof obj.hint === "string" ? obj.hint.trim().slice(0, 400) : "";
    if (!hint) continue;

    let rewriteSample: string | null = null;
    if (typeof obj.rewriteSample === "string" && obj.rewriteSample.trim()) {
      const maxLen = Math.max(40, Math.ceil(span.anchor.quote.length * 1.3));
      rewriteSample = obj.rewriteSample.trim().slice(0, maxLen);
    }

    seen.add(spanId);
    hints.push({ spanId, hint, rewriteSample });
  }

  return hints;
}

export async function generateAiTraceHints(
  bookId: string,
  chapterId: string,
  reportId: string,
  options: GenerateAiTraceHintsOptions = {},
): Promise<AiTraceReport> {
  assertBookId(bookId);
  assertChapterId(chapterId);
  assertTraceReportId(reportId);
  const lineId = assertLineId(options.lineId ?? MAIN_LINE);

  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM ai_trace_reports
       WHERE id = ? AND book_id = ? AND line_id = ? AND chapter_id = ?`,
    )
    .get(reportId, bookId, lineId, chapterId) as AiTraceReportRow | undefined;
  if (!row) {
    throw new AppError("ai_trace_report_not_found", "找不到对应的 AI 痕迹自查报告", 404);
  }

  const ignoredSet = loadIgnoredFingerprints(bookId);
  const body = await readChapterBody(bookId, chapterId, lineId);
  const hydrated = hydrateReportRow(row, ignoredSet, body.version, body.text);

  const requestedIds = options.spanIds?.length ? new Set(options.spanIds) : null;
  const targetSpans = hydrated.spans
    .filter((span) => !span.ignored && (!requestedIds || requestedIds.has(span.id)))
    .slice(0, MAX_HINTS_SPANS);

  if (targetSpans.length === 0) {
    const updatedAt = nowIso();
    db.prepare(
      `UPDATE ai_trace_reports
       SET hints_json = '[]', hints_status = 'complete', hints_error = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(updatedAt, reportId);
    const updated = db.prepare("SELECT * FROM ai_trace_reports WHERE id = ?").get(reportId) as unknown as AiTraceReportRow;
    return hydrateReportRow(updated, ignoredSet, body.version, body.text);
  }

  db.prepare(
    `UPDATE ai_trace_reports
     SET hints_status = 'running', hints_error = NULL, updated_at = ?
     WHERE id = ?`,
  ).run(nowIso(), reportId);

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `【AI痕迹改写提示】
你是中文长篇小说文字润色顾问。针对给出的高 AI 味或套话片段，为每条给出简短具体的改写方向（hint）和一句自然克制的改写示例（rewriteSample，长度不超过原引文的 1.3 倍，若只需删减可为 null）。
只输出一个 JSON 对象，不要附加解释：
{"hints":[{"spanId":"ats_xxx","hint":"改写方向","rewriteSample":"自然改写示例或null"}]}`,
    },
    {
      role: "user",
      content: JSON.stringify(
        {
          chapterId,
          spans: targetSpans.map((span) => ({
            spanId: span.id,
            ruleId: span.ruleId,
            family: span.family,
            message: span.message,
            before: span.anchor.before,
            quote: span.anchor.quote,
            after: span.anchor.after,
          })),
        },
        null,
        2,
      ),
    },
  ];

  try {
    const result = await complete({
      taskType: "review",
      messages,
      temperature: 0.4,
      timeoutMs: HINTS_TIMEOUT_MS,
    });
    const hints = parseHintsOutput(result.text, targetSpans);
    db.prepare(
      `UPDATE ai_trace_reports
       SET hints_json = ?, hints_status = 'complete', hints_error = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(JSON.stringify(hints), nowIso(), reportId);

    publish(
      bookId,
      "diagnostics",
      { kind: "ai_trace_hints", reportId, chapterId, status: "complete", lineId },
      { type: "line", lineId },
    );
  } catch (error) {
    const message = isAppError(error) || error instanceof Error ? error.message : "生成改写提示失败";
    db.prepare(
      `UPDATE ai_trace_reports
       SET hints_status = 'failed', hints_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(message.slice(0, 500), nowIso(), reportId);
  }

  const updated = db.prepare("SELECT * FROM ai_trace_reports WHERE id = ?").get(reportId) as unknown as AiTraceReportRow;
  return hydrateReportRow(updated, ignoredSet, body.version, body.text);
}

export async function proposeAiTraceRewrites(
  bookId: string,
  chapterId: string,
  reportId: string,
  input: ProposeAiTraceRewritesInput,
): Promise<ProposalChecklist> {
  assertBookId(bookId);
  assertChapterId(chapterId);
  assertTraceReportId(reportId);
  const lineId = assertLineId(input.lineId ?? MAIN_LINE);

  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw new AppError("invalid_rewrite_items", "请至少勾选一条要改写的片段", 400);
  }

  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM ai_trace_reports
       WHERE id = ? AND book_id = ? AND line_id = ? AND chapter_id = ?`,
    )
    .get(reportId, bookId, lineId, chapterId) as AiTraceReportRow | undefined;
  if (!row) {
    throw new AppError("ai_trace_report_not_found", "找不到对应的 AI 痕迹自查报告", 404);
  }

  const ignoredSet = loadIgnoredFingerprints(bookId);
  const body = await readChapterBody(bookId, chapterId, lineId);
  const report = hydrateReportRow(row, ignoredSet, body.version, body.text);
  const spanById = new Map(report.spans.map((s) => [s.id, s]));

  const proposalItems: NewProposalItem[] = [];
  const seenSpanIds = new Set<string>();

  for (const selection of input.items) {
    const spanId = typeof selection.spanId === "string" ? selection.spanId.trim() : "";
    if (!spanId || seenSpanIds.has(spanId)) continue;
    const span = spanById.get(spanId);
    if (!span) {
      throw new AppError("ai_trace_span_not_found", `找不到待改写的痕迹条目 ${spanId}`, 404);
    }
    if (typeof selection.replacement !== "string") {
      throw new AppError("invalid_rewrite_replacement", "改写后的文字格式不对", 400);
    }
    seenSpanIds.add(spanId);
    proposalItems.push({
      targetKind: "chapter_body",
      targetId: chapterId,
      operation: "update",
      anchor: {
        chapterId,
        quote: span.anchor.quote,
        before: span.anchor.before,
        after: span.anchor.after,
        ...(span.anchor.paragraphIndex !== undefined ? { paragraphIndex: span.anchor.paragraphIndex } : {}),
      },
      before: span.anchor.quote,
      after: selection.replacement,
      baseVersion: body.version,
    });
  }

  if (proposalItems.length === 0) {
    throw new AppError("invalid_rewrite_items", "请至少勾选一条有效的改写片段", 400);
  }

  return createProposalChecklist(bookId, lineId, proposalItems, {
    source: "review",
    issue: "AI 痕迹自查改写建议",
  });
}

export async function batchScanAiTrace(
  bookId: string,
  input: BatchScanAiTraceInput = {},
): Promise<AiTraceBatchItem[]> {
  assertBookId(bookId);
  const lineId = assertLineId(input.lineId ?? MAIN_LINE);
  const includeOriginality = input.includeOriginality === true;

  const [framework, settings] = await Promise.all([
    readFrameworkCached(bookId, lineId),
    getBookSettings(bookId, lineId),
  ]);

  const chapterFilter = input.chapterIds?.length ? new Set(input.chapterIds.map((id) => assertChapterId(id))) : null;
  const targets: Array<{ chapterId: string; chapterNumber: number; chapterTitle: string }> = [];
  let order = 0;
  for (const part of framework.parts) {
    for (const ch of part.chapters) {
      order += 1;
      if (input.partId && part.id !== input.partId) continue;
      if (chapterFilter && !chapterFilter.has(ch.id)) continue;
      targets.push({ chapterId: ch.id, chapterNumber: order, chapterTitle: ch.title });
    }
  }

  if (targets.length === 0) return [];

  const cachedTexts = await getCachedChapterTexts(
    bookId,
    lineId,
    targets.map((t) => t.chapterId),
  );
  const ignoredSet = loadIgnoredFingerprints(bookId);
  const db = getDb();
  const now = nowIso();

  const existingRows = db
    .prepare(
      `SELECT id, chapter_id, source_version, created_at
       FROM ai_trace_reports
       WHERE book_id = ? AND line_id = ? AND lexicon_version = ?`,
    )
    .all(bookId, lineId, AI_TRACE_LEXICON_VERSION) as Array<{
    id: string;
    chapter_id: string;
    source_version: string;
    created_at: string;
  }>;
  const existingKeyMap = new Map<string, { id: string; createdAt: string }>();
  for (const row of existingRows) {
    existingKeyMap.set(`${row.chapter_id}\0${row.source_version}`, {
      id: row.id,
      createdAt: row.created_at,
    });
  }

  const toUpsert: Array<{
    reportId: string;
    chapterId: string;
    sourceVersion: string;
    score: number;
    level: AiTraceLevel;
    breakdownJson: string;
    spansJson: string;
    createdAt: string;
  }> = [];
  const items: AiTraceBatchItem[] = [];

  for (const target of targets) {
    const cached = cachedTexts.get(target.chapterId);
    const text = cached?.text ?? "";
    const version = contentVersion(text);
    const extraSpans = includeOriginality ? await originalityExtraSpans(target.chapterId, text) : [];
    const analysis = analyzeChapterAiTrace({
      chapterId: target.chapterId,
      text,
      bannedWords: settings.bannedWords,
      ignoredFingerprints: ignoredSet,
      extraSpans,
    });

    const existing = existingKeyMap.get(`${target.chapterId}\0${version}`);
    const reportId = existing?.id ?? newReportId();
    const createdAt = existing?.createdAt ?? now;
    const activeSpanCount = analysis.spans.filter((s) => !s.ignored).length;

    toUpsert.push({
      reportId,
      chapterId: target.chapterId,
      sourceVersion: version,
      score: analysis.score,
      level: analysis.level,
      breakdownJson: JSON.stringify(analysis.breakdown),
      spansJson: JSON.stringify(analysis.spans),
      createdAt,
    });

    items.push({
      chapterId: target.chapterId,
      chapterNumber: target.chapterNumber,
      chapterTitle: target.chapterTitle,
      score: analysis.score,
      level: analysis.level,
      activeSpanCount,
      reportId,
    });
  }

  const upsertStmt = db.prepare(
    `INSERT INTO ai_trace_reports (
       id, book_id, line_id, chapter_id, source_version, lexicon_version,
       score, level, breakdown_json, spans_json,
       hints_json, hints_status, hints_error, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'none', NULL, ?, ?)
     ON CONFLICT(book_id, line_id, chapter_id, source_version, lexicon_version) DO UPDATE SET
       score = excluded.score,
       level = excluded.level,
       breakdown_json = excluded.breakdown_json,
       spans_json = excluded.spans_json,
       updated_at = excluded.updated_at`,
  );

  db.exec("BEGIN IMMEDIATE");
  try {
    for (const entry of toUpsert) {
      upsertStmt.run(
        entry.reportId,
        bookId,
        lineId,
        entry.chapterId,
        entry.sourceVersion,
        AI_TRACE_LEXICON_VERSION,
        entry.score,
        entry.level,
        entry.breakdownJson,
        entry.spansJson,
        entry.createdAt,
        now,
      );
    }
    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  items.sort(
    (a, b) =>
      b.score - a.score ||
      b.activeSpanCount - a.activeSpanCount ||
      a.chapterNumber - b.chapterNumber,
  );
  return items;
}

export function getLatestAiTraceScoresMap(
  bookId: string,
  lineId: string = MAIN_LINE,
): Map<string, LatestAiTraceScoreEntry> {
  assertBookId(bookId);
  assertLineId(lineId);

  const ignoredSet = loadIgnoredFingerprints(bookId);
  const rows = getDb()
    .prepare(
      `SELECT id, book_id, line_id, chapter_id, source_version, lexicon_version,
              score, level, breakdown_json, spans_json, hints_json, hints_status, hints_error,
              created_at, updated_at
       FROM ai_trace_reports
       WHERE book_id = ? AND line_id = ?
       ORDER BY updated_at DESC, created_at DESC`,
    )
    .all(bookId, lineId) as unknown as AiTraceReportRow[];

  const map = new Map<string, LatestAiTraceScoreEntry>();
  for (const row of rows) {
    if (map.has(row.chapter_id)) continue;
    const hydrated = hydrateReportRow(row, ignoredSet);
    const activeSpanCount = hydrated.spans.filter((s) => !s.ignored).length;
    map.set(row.chapter_id, {
      reportId: hydrated.id,
      sourceVersion: hydrated.sourceVersion,
      score: hydrated.score,
      level: hydrated.level,
      activeSpanCount,
      updatedAt: hydrated.updatedAt,
    });
  }
  return map;
}
