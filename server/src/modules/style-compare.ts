import { createHash, randomBytes } from "node:crypto";
import type { DeconstructStyleStats } from "../../../shared/deconstruct.js";
import type { TextAnchor } from "../../../shared/types.js";
import type {
  RhythmPoint,
  RhythmSeries,
  StyleCompareScope,
  StyleCompareSuggestion,
  StyleComparisonReport,
  StyleGapRow,
} from "../../../shared/style.js";
import { getDb } from "../db.js";
import { AppError, isAppError } from "../errors.js";
import { complete, type ChatMessage } from "./ai.js";
import { extractJson } from "./archivist.js";
import { getLatestBetaScoresMap } from "./beta-reader.js";
import { getCachedChapterTexts } from "./book-index.js";
import { getBookFile } from "./books.js";
import {
  assertDeconstructWorkId,
  getDeconstructBookMap,
  getDeconstructStyleProfile,
  getDeconstructWorkDetail,
} from "./deconstruct.js";
import { computeTextStyleStats } from "./deconstruct-stats.js";
import { publish } from "./events.js";
import { readFramework } from "./framework.js";
import { contentVersion, locateQuote } from "./manuscript.js";
import { MAIN_LINE, assertBookId, assertChapterId, assertLineId } from "./storage.js";

const COMPARE_ID_RE = /^scmp_[a-z0-9]{12,32}$/;
const MAX_WORKS = 3;
const MAX_CHAPTERS = 20;
const USER_EXCERPT_BUDGET = 12_000;
const AI_TIMEOUT_MS = 120_000;
const RAW_PREVIEW_LIMIT = 1200;
const RULE_VERSION = 1;

interface StyleComparisonRow {
  id: string;
  book_id: string;
  line_id: string;
  work_ids_json: string;
  scope_json: string;
  fingerprint: string;
  status: "complete" | "failed";
  report_json: string | null;
  raw_output_preview: string | null;
  error_message: string | null;
  created_at: string;
}

export interface RunStyleCompareInput {
  workIds: readonly string[];
  scope: StyleCompareScope;
  skipAi?: boolean;
}

interface ResolvedUserChapter {
  chapterId: string;
  chapterNumber: number;
  title: string;
  text: string;
  sourceVersion: string;
}

interface MetricSpec {
  metric: string;
  label: string;
  unit?: string;
  digits: number;
  alignedTolerance: number;
  extract: (stats: DeconstructStyleStats) => number;
}

const GAP_METRIC_SPECS: readonly MetricSpec[] = [
  {
    metric: "avgSentenceLength",
    label: "平均句长",
    unit: "字",
    digits: 1,
    alignedTolerance: 2.5,
    extract: (s) => s.avgSentenceLength,
  },
  {
    metric: "medianSentenceLength",
    label: "句长中位数",
    unit: "字",
    digits: 1,
    alignedTolerance: 2.5,
    extract: (s) => s.medianSentenceLength,
  },
  {
    metric: "shortSentenceRatio",
    label: "短句占比",
    digits: 4,
    alignedTolerance: 0.04,
    extract: (s) => s.shortSentenceRatio,
  },
  {
    metric: "longSentenceRatio",
    label: "长句占比",
    digits: 4,
    alignedTolerance: 0.03,
    extract: (s) => s.longSentenceRatio,
  },
  {
    metric: "dialogueRatio",
    label: "对话占比",
    digits: 4,
    alignedTolerance: 0.04,
    extract: (s) => s.dialogueRatio,
  },
  {
    metric: "avgParagraphLength",
    label: "平均段长",
    unit: "字",
    digits: 1,
    alignedTolerance: 10,
    extract: (s) => s.avgParagraphLength,
  },
  {
    metric: "shortParagraphRatio",
    label: "短段占比",
    digits: 4,
    alignedTolerance: 0.05,
    extract: (s) => s.shortParagraphRatio,
  },
  {
    metric: "vocabRichness",
    label: "词汇丰富度（TTR）",
    digits: 4,
    alignedTolerance: 0.03,
    extract: (s) => s.vocabRichness,
  },
  {
    metric: "punctuationExclamationPer1k",
    label: "感叹号密度",
    unit: "/千字",
    digits: 2,
    alignedTolerance: 1.5,
    extract: (s) => s.punctuationPer1k.exclamation,
  },
  {
    metric: "punctuationQuestionPer1k",
    label: "问号密度",
    unit: "/千字",
    digits: 2,
    alignedTolerance: 1.5,
    extract: (s) => s.punctuationPer1k.question,
  },
  {
    metric: "punctuationCommaPer1k",
    label: "逗号密度",
    unit: "/千字",
    digits: 2,
    alignedTolerance: 5,
    extract: (s) => s.punctuationPer1k.comma,
  },
];

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function newComparisonId(): string {
  return `scmp_${randomBytes(8).toString("hex")}`;
}

function assertComparisonId(id: string): string {
  if (typeof id !== "string" || !COMPARE_ID_RE.test(id)) {
    throw new AppError("invalid_style_comparison_id", "对比诊断报告编号格式不正确", 400);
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

function buildGapRows(
  userStats: DeconstructStyleStats,
  refs: ReadonlyArray<{ workId: string; workTitle: string; stats: DeconstructStyleStats }>,
): StyleGapRow[] {
  return GAP_METRIC_SPECS.map((spec) => {
    const userValue = roundTo(spec.extract(userStats), spec.digits);
    const referenceValues = refs.map((ref) => ({
      workId: ref.workId,
      workTitle: ref.workTitle,
      value: roundTo(spec.extract(ref.stats), spec.digits),
    }));
    const referenceAvg =
      referenceValues.length > 0
        ? roundTo(
            referenceValues.reduce((sum, item) => sum + item.value, 0) / referenceValues.length,
            spec.digits,
          )
        : 0;
    const delta = roundTo(userValue - referenceAvg, spec.digits);
    const direction: StyleGapRow["direction"] =
      Math.abs(delta) <= spec.alignedTolerance ? "aligned" : delta > 0 ? "higher" : "lower";

    return {
      metric: spec.metric,
      label: spec.label,
      ...(spec.unit ? { unit: spec.unit } : {}),
      userValue,
      referenceValues,
      referenceAvg,
      delta,
      direction,
    };
  });
}

function computeChapterRhythmIntensity(text: string): number {
  const stats = computeTextStyleStats([{ id: "ch", text }]);

  const punctDensity = stats.punctuationPer1k.exclamation + stats.punctuationPer1k.question;
  const raw =
    3.5 +
    stats.shortSentenceRatio * 3.0 +
    stats.dialogueRatio * 2.5 +
    Math.min(1, punctDensity / 18) * 1.5;
  return roundTo(Math.max(1, Math.min(10, raw)), 1);
}

function buildRhythmSeries(
  bookId: string,
  lineId: string,
  userChapters: readonly ResolvedUserChapter[],
  refs: ReadonlyArray<{ workId: string; workTitle: string }>,
): RhythmSeries[] {
  const series: RhythmSeries[] = [];
  const betaMap = getLatestBetaScoresMap(bookId, lineId);

  const userPoints: RhythmPoint[] = userChapters.map((ch, index) => {
    const progressPct =
      userChapters.length <= 1 ? 100 : Math.round((index / (userChapters.length - 1)) * 100);
    const beta = betaMap.get(ch.chapterId);
    const value = beta ? beta.avgScore : computeChapterRhythmIntensity(ch.text);
    return {
      progressPct,
      label: `第 ${ch.chapterNumber} 章 ${ch.title}`.trim(),
      value,
      chapterId: ch.chapterId,
    };
  });

  series.push({
    id: "user",
    label: "本书所选章节",
    source: "user",
    points: userPoints,
  });

  for (const ref of refs) {
    const bookMap = getDeconstructBookMap(ref.workId);
    if (!bookMap || bookMap.status === "corrupt" || bookMap.emotionCurve.length === 0) {
      continue;
    }
    const curve = bookMap.emotionCurve;
    const points: RhythmPoint[] = curve.map((pt, index) => {
      const progressPct =
        curve.length <= 1 ? 100 : Math.round((index / (curve.length - 1)) * 100);
      return {
        progressPct,
        label: `第 ${pt.chapterNumber} 章${pt.mood ? ` · ${pt.mood}` : ""}`,
        value: roundTo(Math.max(0, Math.min(10, Number(pt.intensity) || 0)), 1),
      };
    });
    series.push({
      id: `ref_${ref.workId}`,
      label: `参考《${ref.workTitle}》`,
      source: "reference",
      workId: ref.workId,
      points,
    });
  }

  return series;
}

function buildUserExcerptsForPrompt(chapters: readonly ResolvedUserChapter[]): string {
  if (chapters.length === 0) return "";
  const perChapterBudget = Math.max(300, Math.floor(USER_EXCERPT_BUDGET / chapters.length));
  const blocks: string[] = [];
  let total = 0;

  for (const ch of chapters) {
    if (total >= USER_EXCERPT_BUDGET) break;
    const remaining = USER_EXCERPT_BUDGET - total;
    const limit = Math.min(perChapterBudget, remaining);
    const trimmed = ch.text.trim();
    let snippet: string;
    if (trimmed.length <= limit) {
      snippet = trimmed;
    } else {
      const headLen = Math.floor(limit * 0.65);
      const tailLen = Math.max(80, limit - headLen - 6);
      snippet = `${trimmed.slice(0, headLen)}\n……\n${trimmed.slice(-tailLen)}`;
    }
    const block = `### 第 ${ch.chapterNumber} 章（${ch.chapterId}）《${ch.title}》\n${snippet}`;
    blocks.push(block);
    total += block.length;
  }

  return blocks.join("\n\n");
}

function summarizeDeterministicGaps(gaps: readonly StyleGapRow[], statsOnlyWorks: readonly string[]): string {
  const notable = gaps
    .filter((row) => row.direction !== "aligned")
    .slice(0, 3)
    .map((row) => `${row.label}${row.direction === "higher" ? "偏高" : "偏低"}（差值 ${row.delta > 0 ? `+${row.delta}` : row.delta}${row.unit ?? ""}）`);
  const base =
    notable.length > 0
      ? `已完成量化风格对比，主要差异集中在：${notable.join("、")}。`
      : "已完成量化风格对比，当前所选章节与参考作品核心统计指标整体接近。";
  if (statsOnlyWorks.length > 0) {
    return `${base}（注：部分参考作品尚未完成 AI 拆书，仅基于程序统计指标对比。）`;
  }
  return base;
}

function parseCompareAiOutput(
  rawText: string,
  userChapters: readonly ResolvedUserChapter[],
): { summary: string; suggestions: StyleCompareSuggestion[] } {
  const parsed = extractJson(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError("style_compare_parse_failed", "对比诊断返回的格式不是有效 JSON", 502);
  }
  const root = parsed as Record<string, unknown>;
  const summary = typeof root.summary === "string" ? root.summary.trim().slice(0, 1200) : "";
  const rawList = Array.isArray(root.suggestions) ? root.suggestions : [];
  const chapterById = new Map(userChapters.map((c) => [c.chapterId, c]));

  const suggestions: StyleCompareSuggestion[] = [];
  for (let i = 0; i < rawList.length && suggestions.length < 12; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const dimension = typeof obj.dimension === "string" ? obj.dimension.trim().slice(0, 120) : "";
    const reason = typeof obj.reason === "string" ? obj.reason.trim().slice(0, 600) : "";
    const action = typeof obj.action === "string" ? obj.action.trim().slice(0, 800) : "";
    if (!dimension && !action) continue;

    let anchor: TextAnchor | null = null;
    let anchorMissing = false;
    const quote = typeof obj.quote === "string" ? obj.quote.trim() : "";
    const rawChapterId = typeof obj.chapterId === "string" ? obj.chapterId.trim() : "";

    if (quote) {
      const targetChapter = rawChapterId
        ? chapterById.get(rawChapterId)
        : userChapters.find((ch) => locateQuote(ch.text, quote) !== null);
      if (targetChapter) {
        const located = locateQuote(targetChapter.text, quote);
        if (located) {
          anchor = { ...located, chapterId: targetChapter.chapterId };
        } else {
          anchorMissing = true;
        }
      } else {
        anchorMissing = true;
      }
    }

    suggestions.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim().slice(0, 40) : `scsug_${i + 1}`,
      dimension: dimension || "综合文风",
      reason: reason || "量化指标与参考作品存在差距。",
      action: action || "结合量化差距表调整相应段落节奏与表达方式。",
      ...(anchor ? { anchor } : {}),
      ...(anchorMissing ? { anchorMissing: true } : {}),
    });
  }

  return { summary, suggestions };
}

function rowToReport(row: StyleComparisonRow): StyleComparisonReport {
  const parsed = safeJsonParse<Partial<StyleComparisonReport> | null>(row.report_json, null);
  const workIds = safeJsonParse<string[]>(row.work_ids_json, []);
  const scope = safeJsonParse<StyleCompareScope>(row.scope_json, { kind: "recent", count: 5 });

  if (!parsed || typeof parsed !== "object") {
    return {
      id: row.id,
      bookId: row.book_id,
      lineId: row.line_id,
      workIds: Array.isArray(workIds) ? workIds : [],
      scope,
      chapterIds: [],
      fingerprint: row.fingerprint,
      status: "failed",
      gaps: [],
      rhythmSeries: [],
      summary: "",
      suggestions: [],
      rawOutputPreview: row.raw_output_preview,
      errorMessage: row.error_message ?? "对比诊断记录数据损坏，可重新发起对比",
      createdAt: row.created_at,
    };
  }

  return {
    id: row.id,
    bookId: row.book_id,
    lineId: row.line_id,
    workIds: Array.isArray(parsed.workIds) ? parsed.workIds : Array.isArray(workIds) ? workIds : [],
    ...(parsed.workTitles ? { workTitles: parsed.workTitles } : {}),
    scope: parsed.scope ?? scope,
    chapterIds: Array.isArray(parsed.chapterIds) ? parsed.chapterIds : [],
    fingerprint: row.fingerprint,
    status: row.status,
    ...(Array.isArray(parsed.statsOnlyWorks) && parsed.statsOnlyWorks.length > 0
      ? { statsOnlyWorks: parsed.statsOnlyWorks }
      : {}),
    gaps: Array.isArray(parsed.gaps) ? parsed.gaps : [],
    rhythmSeries: Array.isArray(parsed.rhythmSeries) ? parsed.rhythmSeries : [],
    summary: typeof parsed.summary === "string" ? parsed.summary : "",
    suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions : [],
    rawOutputPreview: row.raw_output_preview,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

export async function runStyleComparison(
  bookId: string,
  lineId: string = MAIN_LINE,
  input: RunStyleCompareInput,
): Promise<StyleComparisonReport> {
  assertBookId(bookId);
  assertLineId(lineId);

  if (!Array.isArray(input.workIds) || input.workIds.length === 0) {
    throw new AppError("invalid_work_ids", "请至少选择 1 本拆书作品进行对比", 400);
  }
  const uniqueWorkIds = [...new Set(input.workIds.map((id) => assertDeconstructWorkId(id)))];
  if (uniqueWorkIds.length > MAX_WORKS) {
    throw new AppError("too_many_works", `单次对比最多选择 ${MAX_WORKS} 本拆书作品`, 400);
  }

  const refEntries: Array<{
    workId: string;
    workTitle: string;
    updatedAt: string;
    stats: DeconstructStyleStats;
    aiSummary: string;
    styleNotesDraft: string;
    statsOnly: boolean;
  }> = [];
  const workTitles: Record<string, string> = {};
  const statsOnlyWorks: string[] = [];

  for (const workId of uniqueWorkIds) {
    const detail = getDeconstructWorkDetail(workId);
    const profile = getDeconstructStyleProfile(workId);
    if (!profile || profile.status === "corrupt") {
      throw new AppError(
        "deconstruct_style_missing",
        `拆书作品《${detail.work.title}》缺少可用的文风统计档案`,
        400,
      );
    }
    const statsOnly = profile.status === "stats_only" || !profile.aiSummary.trim();
    if (statsOnly) statsOnlyWorks.push(workId);
    workTitles[workId] = detail.work.title;
    refEntries.push({
      workId,
      workTitle: detail.work.title,
      updatedAt: profile.updatedAt,
      stats: profile.stats,
      aiSummary: profile.aiSummary,
      styleNotesDraft: profile.styleNotesDraft,
      statsOnly,
    });
  }

  const [book, framework, cachedTexts] = await Promise.all([
    getBookFile(bookId, lineId),
    readFramework(bookId, lineId),
    getCachedChapterTexts(bookId, lineId),
  ]);

  const orderedAll: ResolvedUserChapter[] = [];
  let order = 0;
  for (const part of framework.parts) {
    for (const ch of part.chapters) {
      order += 1;
      const text = cachedTexts.get(ch.id)?.text ?? "";
      orderedAll.push({
        chapterId: ch.id,
        chapterNumber: order,
        title: ch.title,
        text,
        sourceVersion: contentVersion(text),
      });
    }
  }

  let selected: ResolvedUserChapter[];
  const scope = input.scope;
  if (!scope || typeof scope !== "object") {
    throw new AppError("invalid_scope", "请指定要对比的章节范围", 400);
  }
  if (scope.kind === "chapters") {
    if (!Array.isArray(scope.chapterIds) || scope.chapterIds.length === 0) {
      throw new AppError("invalid_scope", "请至少选择 1 章进行对比", 400);
    }
    const wanted = new Set(scope.chapterIds.map((id) => assertChapterId(id)));
    if (wanted.size > MAX_CHAPTERS) {
      throw new AppError("too_many_chapters", `单次对比最多选择 ${MAX_CHAPTERS} 章`, 400);
    }
    selected = orderedAll.filter((ch) => wanted.has(ch.chapterId));
    if (selected.length !== wanted.size) {
      throw new AppError("chapter_not_found", "部分所选章节在当前剧情线中不存在", 404);
    }
  } else if (scope.kind === "part") {
    const part = framework.parts.find((p) => p.id === scope.partId);
    if (!part) {
      throw new AppError("part_not_found", "找不到指定的卷/部", 404);
    }
    const partIds = new Set(part.chapters.map((ch) => ch.id));
    selected = orderedAll.filter((ch) => partIds.has(ch.chapterId)).slice(0, MAX_CHAPTERS);
  } else if (scope.kind === "recent") {
    const count = Math.max(1, Math.min(MAX_CHAPTERS, Math.floor(Number(scope.count) || 5)));
    const nonEmpty = orderedAll.filter((ch) => ch.text.trim().length > 0);
    selected = (nonEmpty.length > 0 ? nonEmpty : orderedAll).slice(-count);
  } else {
    throw new AppError("invalid_scope", "不支持的对比范围类型", 400);
  }

  const nonEmptySelected = selected.filter((ch) => ch.text.trim().length > 0);
  if (nonEmptySelected.length === 0) {
    throw new AppError("empty_chapters", "所选范围内没有可对比的正文内容", 400);
  }

  const userStats = computeTextStyleStats(
    nonEmptySelected.map((ch) => ({ id: ch.chapterId, text: ch.text })),
  );
  const gaps = buildGapRows(userStats, refEntries);
  const rhythmSeries = buildRhythmSeries(bookId, lineId, nonEmptySelected, refEntries);

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        ruleVersion: RULE_VERSION,
        workIds: uniqueWorkIds,
        workUpdated: refEntries.map((r) => r.updatedAt),
        chapters: nonEmptySelected.map((c) => `${c.chapterId}:${c.sourceVersion}`),
        skipAi: Boolean(input.skipAi),
      }),
      "utf8",
    )
    .digest("hex")
    .slice(0, 24);

  const id = newComparisonId();
  const createdAt = new Date().toISOString();
  let status: "complete" | "failed" = "complete";
  let summary = summarizeDeterministicGaps(gaps, statsOnlyWorks);
  let suggestions: StyleCompareSuggestion[] = [];
  let rawOutputPreview: string | null = null;
  let errorMessage: string | null = null;

  if (!input.skipAi) {
    const userExcerpts = buildUserExcerptsForPrompt(nonEmptySelected);
    const messages: ChatMessage[] = [
      {
        role: "system",
        content: `【拆书对比诊断】
你是中文长篇小说文风诊断顾问。根据给定的量化风格差距表、参考拆书作品的抽象文风总结、节奏曲线摘要与用户作品的章节摘录，给出客观、具体、可落地的改进建议。
重要原则：
1. 绝不建议抄袭或照搬参考书句子，只从句式、节奏、对话占比、信息密度、情绪推进等技法层面给建议。
2. 只输出一个 JSON 对象，不要附加额外说明：
{
  "summary": "100-250字总体差距诊断总结",
  "suggestions": [
    {
      "id": "scsug_1",
      "dimension": "差距维度名称",
      "reason": "结合量化数据说明差距原因",
      "action": "具体可操作的改写/调整方向",
      "chapterId": "可选，用户章节 ch_* 编号",
      "quote": "可选，从用户章节中逐字摘录的短句用于定位"
    }
  ]
}`,
      },
      {
        role: "user",
        content: [
          `用户作品：《${book.title}》（文体：${book.genre}）`,
          `【量化差距表】\n${JSON.stringify(gaps, null, 2)}`,
          `【参考拆书抽象文风摘要（不含任何参考书原文）】\n${JSON.stringify(
            refEntries.map((ref) => ({
              workId: ref.workId,
              title: ref.workTitle,
              statsOnly: ref.statsOnly,
              aiSummary: ref.aiSummary || "（尚未运行 AI 文风分析，仅提供统计指标）",
              styleNotesDraft: ref.styleNotesDraft.slice(0, 600),
            })),
            null,
            2,
          )}`,
          `【节奏曲线摘要】\n${JSON.stringify(
            rhythmSeries.map((s) => ({
              label: s.label,
              source: s.source,
              points: s.points.slice(0, 12).map((p) => ({ progressPct: p.progressPct, value: p.value })),
            })),
            null,
            2,
          )}`,
          `【用户所选章节摘录】\n${userExcerpts}`,
        ].join("\n\n"),
      },
    ];

    try {
      const aiRes = await complete({
        taskType: "review",
        messages,
        temperature: 0.4,
        timeoutMs: AI_TIMEOUT_MS,
      });
      rawOutputPreview = aiRes.text.slice(0, RAW_PREVIEW_LIMIT);
      const parsed = parseCompareAiOutput(aiRes.text, nonEmptySelected);
      if (parsed.summary) summary = parsed.summary;
      suggestions = parsed.suggestions;
    } catch (error) {
      status = "failed";
      errorMessage = isAppError(error) || error instanceof Error ? error.message.slice(0, 500) : "对比诊断 AI 生成失败";
    }
  }

  const report: StyleComparisonReport = {
    id,
    bookId,
    lineId,
    workIds: uniqueWorkIds,
    workTitles,
    scope,
    chapterIds: nonEmptySelected.map((c) => c.chapterId),
    fingerprint,
    status,
    ...(statsOnlyWorks.length > 0 ? { statsOnlyWorks } : {}),
    gaps,
    rhythmSeries,
    summary,
    suggestions,
    rawOutputPreview,
    errorMessage,
    createdAt,
  };

  getDb()
    .prepare(
      `INSERT INTO style_comparisons (
         id, book_id, line_id, work_ids_json, scope_json, fingerprint,
         status, report_json, raw_output_preview, error_message, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      bookId,
      lineId,
      JSON.stringify(uniqueWorkIds),
      JSON.stringify(scope),
      fingerprint,
      status,
      JSON.stringify(report),
      rawOutputPreview,
      errorMessage,
      createdAt,
    );

  publish(
    bookId,
    "diagnostics",
    { kind: "style_compare", comparisonId: id, status, lineId },
    { type: "line", lineId },
  );

  return report;
}

export function listStyleComparisons(
  bookId: string,
  lineId: string = MAIN_LINE,
  limit = 20,
): StyleComparisonReport[] {
  assertBookId(bookId);
  assertLineId(lineId);
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 20));

  const rows = getDb()
    .prepare(
      `SELECT * FROM style_comparisons
       WHERE book_id = ? AND line_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .all(bookId, lineId, safeLimit) as unknown as StyleComparisonRow[];

  return rows.map(rowToReport);
}

export function getStyleComparison(
  bookId: string,
  lineId: string = MAIN_LINE,
  comparisonId: string,
): StyleComparisonReport {
  assertBookId(bookId);
  assertLineId(lineId);
  assertComparisonId(comparisonId);

  const row = getDb()
    .prepare("SELECT * FROM style_comparisons WHERE id = ? AND book_id = ? AND line_id = ?")
    .get(comparisonId, bookId, lineId) as StyleComparisonRow | undefined;
  if (!row) {
    throw new AppError("style_comparison_not_found", "找不到对应的拆书对比诊断记录", 404);
  }
  return rowToReport(row);
}
