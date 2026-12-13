import { randomBytes } from "node:crypto";
import type { TextAnchor } from "../../../shared/types.js";
import { BETA_DIMENSIONS, BETA_FINDING_KINDS, BETA_PERSONAS, betaDimensionLabels, type BetaFinding, type BetaFindingKind, type BetaPersona, type BetaReport, type BetaReportStatus, type BetaRunStatus, type BetaRunView, type BetaScores } from "../../../shared/beta-reader.js";
import { getDb } from "../db.js";
import { registerShutdownDrainer } from "../shutdown.js";
import { AppError, isAppError } from "../errors.js";
import { complete, configuredSettings, type ChatMessage } from "./ai.js";
import { extractJson, getChapterSummaries } from "./archivist.js";
import { getBookFile } from "./books.js";
import { publish } from "./events.js";
import { allChapters, chapterByIdOrThrow, readFramework } from "./framework.js";
import { locateQuote, readChapterBody } from "./manuscript.js";
import { asOf, loadMemory } from "./memory.js";
import { MAIN_LINE, assertBookId, assertChapterId, assertLineId } from "./storage.js";

const REPORT_ID_RE = /^brr_[a-z0-9]{12,32}$/;
const FINDING_ID_RE = /^brf_[a-z0-9]{12,32}$/;
const RUN_ID_RE = /^brun_[a-z0-9]{12,32}$/;

const BETA_TIMEOUT_MS = 120_000;
const MAX_FINDINGS = 20;
const RAW_PREVIEW_LIMIT = 1000;

const PERSONA_GUIDES: Readonly<Record<BetaPersona, { name: string; focus: string }>> = {
  casual: {
    name: "普通大众读者",
    focus: "关注阅读是否顺畅、人物与场面是否好懂、有没有代入感、哪里容易走神或弃读、哪些段落让人眼前一亮。",
  },
  genre_fan: {
    name: "资深同类型老读者",
    focus: "关注开篇钩子、叙事节奏、情绪蓄力与爽点兑现、章末拉动追更意愿，指出套路审美疲劳或节奏失衡之处。",
  },
  critical: {
    name: "挑剔深度读者",
    focus: "关注人物动机是否立得住、信息密度是否注水、冲突逻辑与情感铺垫是否扎实、是否存在廉价煽情或强行降智。",
  },
};

interface BetaReportRow {
  id: string;
  book_id: string;
  line_id: string;
  chapter_id: string;
  source_version: string;
  persona: string;
  run_id: string | null;
  status: BetaReportStatus;
  scores_json: string | null;
  verdict: string;
  summary: string;
  raw_output_preview: string | null;
  error_code: string | null;
  error_message: string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
}

interface BetaFindingRow {
  id: string;
  report_id: string;
  kind: BetaFindingKind;
  severity: number;
  anchor_json: string | null;
  reader_comment: string;
  suggestion: string | null;
  ignored: number;
  sort_order: number;
}

interface BetaRunRow {
  id: string;
  book_id: string;
  line_id: string;
  persona: string;
  chapter_ids_json: string;
  completed_json: string;
  failed_json: string;
  status: BetaRunStatus;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface StartChapterBetaReadOptions {
  lineId?: string;
  persona?: BetaPersona;
  force?: boolean;
  runId?: string | null;

  awaitCompletion?: boolean;
}

export interface GetChapterBetaReportOptions {
  lineId?: string;
  persona?: BetaPersona;
}

export interface StartBetaReaderRunInput {
  chapterIds: readonly string[];
  persona?: BetaPersona;
  force?: boolean;
  lineId?: string;
}

export interface LatestBetaScoreEntry {
  reportId: string;
  sourceVersion: string;
  persona: BetaPersona;
  scores: BetaScores;
  avgScore: number;
  updatedAt: string;
}

interface LiveRunControl {
  stopped: boolean;
  done: Promise<void>;
}

const liveRuns = new Map<string, LiveRunControl>();
const liveReportTasks = new Map<string, Promise<void>>();

function nowIso(): string {
  return new Date().toISOString();
}

function newReportId(): string {
  return `brr_${randomBytes(8).toString("hex")}`;
}

function newFindingId(): string {
  return `brf_${randomBytes(8).toString("hex")}`;
}

function newRunId(): string {
  return `brun_${randomBytes(8).toString("hex")}`;
}

function assertReportId(id: string): string {
  if (typeof id !== "string" || !REPORT_ID_RE.test(id)) {
    throw new AppError("invalid_beta_report_id", "试读报告编号格式不正确", 400);
  }
  return id;
}

function assertFindingId(id: string): string {
  if (typeof id !== "string" || !FINDING_ID_RE.test(id)) {
    throw new AppError("invalid_beta_finding_id", "试读发现编号格式不正确", 400);
  }
  return id;
}

function assertRunId(id: string): string {
  if (typeof id !== "string" || !RUN_ID_RE.test(id)) {
    throw new AppError("invalid_beta_run_id", "批量试读任务编号格式不正确", 400);
  }
  return id;
}

function normalizePersona(value?: string): BetaPersona {
  if (value === undefined || value === "") return "casual";
  if ((BETA_PERSONAS as readonly string[]).includes(value)) {
    return value as BetaPersona;
  }
  throw new AppError("invalid_beta_persona", "试读者人设仅支持 casual、genre_fan 或 critical", 400);
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function clampScore(value: unknown, fallback = 6): number {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(num)) return fallback;
  const clamped = Math.max(0, Math.min(10, num));
  return Math.round(clamped * 2) / 2;
}

function clampSeverity(value: unknown): 1 | 2 | 3 | 4 | 5 {
  const num = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(num)) return 3;
  const rounded = Math.max(1, Math.min(5, Math.round(num)));
  return rounded as 1 | 2 | 3 | 4 | 5;
}

function normalizeFindingKind(value: unknown): BetaFindingKind {
  if (typeof value === "string" && (BETA_FINDING_KINDS as readonly string[]).includes(value)) {
    return value as BetaFindingKind;
  }
  return "confusing";
}

function normalizeScores(raw: unknown): BetaScores | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const hasAny = BETA_DIMENSIONS.some((dim) => {
    const val = obj[dim];
    const num = typeof val === "number" ? val : typeof val === "string" ? Number(val) : NaN;
    return Number.isFinite(num);
  });
  if (!hasAny) return null;
  return {
    hook: clampScore(obj.hook),
    pacing: clampScore(obj.pacing),
    clarity: clampScore(obj.clarity),
    emotion: clampScore(obj.emotion),
    payoff: clampScore(obj.payoff),
    ending: clampScore(obj.ending),
  };
}

function computeAvgScore(scores: BetaScores): number {
  const sum = BETA_DIMENSIONS.reduce((acc, dim) => acc + scores[dim], 0);
  return Math.round((sum / BETA_DIMENSIONS.length) * 100) / 100;
}

function parseAnchorJson(raw: string | null): TextAnchor | null {
  if (!raw) return null;
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.quote !== "string" || !obj.quote) return null;
  const anchor: TextAnchor = {
    chapterId: typeof obj.chapterId === "string" ? obj.chapterId : "",
    quote: obj.quote,
    before: typeof obj.before === "string" ? obj.before : "",
    after: typeof obj.after === "string" ? obj.after : "",
  };
  if (typeof obj.paragraphIndex === "number") anchor.paragraphIndex = obj.paragraphIndex;
  return anchor;
}

function rowToFinding(row: BetaFindingRow, currentText?: string): BetaFinding {
  const anchor = parseAnchorJson(row.anchor_json);
  let anchorMissing: boolean | undefined;
  if (anchor && currentText !== undefined) {
    anchorMissing = locateQuote(currentText, anchor.quote) === null;
  }
  return {
    id: row.id,
    kind: normalizeFindingKind(row.kind),
    severity: clampSeverity(row.severity),
    anchor,
    ...(anchorMissing ? { anchorMissing: true } : {}),
    readerComment: row.reader_comment,
    suggestion: row.suggestion ?? null,
    ignored: row.ignored === 1,
  };
}

function loadFindingsForReport(reportId: string, currentText?: string): BetaFinding[] {
  const rows = getDb()
    .prepare(
      `SELECT id, report_id, kind, severity, anchor_json, reader_comment, suggestion, ignored, sort_order
       FROM beta_reader_findings
       WHERE report_id = ?
       ORDER BY sort_order ASC, id ASC`,
    )
    .all(reportId) as unknown as BetaFindingRow[];
  return rows.map((row) => rowToFinding(row, currentText));
}

function rowToReport(
  row: BetaReportRow,
  currentVersion: string,
  currentText?: string,
): BetaReport {
  const scores = normalizeScores(safeJsonParse<unknown>(row.scores_json, null));
  const findings = loadFindingsForReport(row.id, currentText);
  return {
    id: row.id,
    bookId: row.book_id,
    lineId: row.line_id,
    chapterId: row.chapter_id,
    sourceVersion: row.source_version,
    stale: Boolean(currentVersion && row.source_version !== currentVersion),
    persona: normalizePersona(row.persona),
    status: row.status,
    scores,
    verdict: row.verdict ?? "",
    summary: row.summary ?? "",
    findings,
    error:
      row.error_code || row.error_message
        ? { code: row.error_code ?? "beta_reader_failed", message: row.error_message ?? "试读失败" }
        : null,
    ...(row.raw_output_preview ? { rawOutputPreview: row.raw_output_preview } : {}),
    model: row.model ?? null,
    runId: row.run_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRunView(row: BetaRunRow): BetaRunView {
  const chapterIds = safeJsonParse<unknown>(row.chapter_ids_json, []);
  const completed = safeJsonParse<unknown>(row.completed_json, []);
  const failed = safeJsonParse<unknown>(row.failed_json, []);
  return {
    id: row.id,
    bookId: row.book_id,
    lineId: row.line_id,
    persona: normalizePersona(row.persona),
    chapterIds: Array.isArray(chapterIds) ? chapterIds.filter((x): x is string => typeof x === "string") : [],
    completedChapterIds: Array.isArray(completed) ? completed.filter((x): x is string => typeof x === "string") : [],
    failedChapterIds: Array.isArray(failed) ? failed.filter((x): x is string => typeof x === "string") : [],
    status: row.status,
    error:
      row.error_code || row.error_message
        ? { code: row.error_code ?? "beta_run_failed", message: row.error_message ?? "批量试读失败" }
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ParsedBetaPayload {
  scores: BetaScores;
  verdict: string;
  summary: string;
  findings: Array<{
    kind: BetaFindingKind;
    severity: 1 | 2 | 3 | 4 | 5;
    quote: string;
    readerComment: string;
    suggestion: string | null;
  }>;
}

function parseBetaOutput(rawText: string): ParsedBetaPayload {
  const parsed = extractJson(rawText);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError("beta_parse_failed", "试读者返回的结果不是有效的 JSON 对象", 502);
  }
  const root = parsed as Record<string, unknown>;
  const scores = normalizeScores(root.scores ?? root);
  if (!scores) {
    throw new AppError("beta_parse_failed", "试读者返回缺少 6 维评分", 502);
  }

  const verdict = typeof root.verdict === "string" ? root.verdict.trim().slice(0, 300) : "";
  const summary = typeof root.summary === "string" ? root.summary.trim().slice(0, 1500) : "";
  const rawFindings = Array.isArray(root.findings) ? root.findings : [];
  const findings: ParsedBetaPayload["findings"] = [];

  for (const item of rawFindings) {
    if (findings.length >= MAX_FINDINGS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const readerComment =
      typeof obj.readerComment === "string"
        ? obj.readerComment.trim()
        : typeof obj.comment === "string"
          ? obj.comment.trim()
          : "";
    if (!readerComment) continue;
    const quote = typeof obj.quote === "string" ? obj.quote.trim() : "";
    const suggestion =
      typeof obj.suggestion === "string" && obj.suggestion.trim()
        ? obj.suggestion.trim().slice(0, 500)
        : null;
    findings.push({
      kind: normalizeFindingKind(obj.kind),
      severity: clampSeverity(obj.severity),
      quote,
      readerComment: readerComment.slice(0, 800),
      suggestion,
    });
  }

  return { scores, verdict, summary, findings };
}

async function buildBetaReaderMessages(
  bookId: string,
  lineId: string,
  chapterId: string,
  persona: BetaPersona,
  chapterText: string,
): Promise<ChatMessage[]> {
  const [book, framework] = await Promise.all([
    getBookFile(bookId, lineId),
    readFramework(bookId, lineId),
  ]);
  const chapters = allChapters(framework);
  const currentIndex = chapters.findIndex((ch) => ch.id === chapterId);
  if (currentIndex < 0) {
    throw new AppError("chapter_not_found", "找不到这一章", 404);
  }
  const currentChapter = chapters[currentIndex]!;
  const currentChapterNumber = currentIndex + 1;

  const recentPrevChapters = chapters.slice(Math.max(0, currentIndex - 2), currentIndex);
  const prevSummaries = getChapterSummaries(bookId, lineId, recentPrevChapters);
  const summaryById = new Map(prevSummaries.map((s) => [s.chapterId, s.summary]));
  const prevSummaryLines = recentPrevChapters
    .map((ch) => {
      const idx = chapters.findIndex((item) => item.id === ch.id);
      const summary = summaryById.get(ch.id);
      if (!summary) return null;
      return `第 ${idx + 1} 章《${ch.title}》：${summary}`;
    })
    .filter((line): line is string => Boolean(line));

  const characterStateLines: string[] = [];
  if (currentIndex > 0) {
    const mem = await loadMemory(bookId, framework, lineId);
    const statesBefore = asOf(framework, mem.all, currentIndex);
    const appearing = new Set(
      (currentChapter.characters ?? []).map((name) => name.trim()).filter(Boolean),
    );
    for (const entry of statesBefore) {
      const relevant =
        appearing.size > 0
          ? appearing.has(entry.subject) ||
            [...appearing].some((name) => entry.subject.includes(name) || name.includes(entry.subject))
          : chapterText.includes(entry.subject);
      if (!relevant) continue;
      characterStateLines.push(`- ${entry.subject}（${entry.aspect}）：${entry.content}`);
      if (characterStateLines.length >= 24) break;
    }
  }

  const personaGuide = PERSONA_GUIDES[persona];
  const dimLabels = betaDimensionLabels(book.genre);
  const dimDescription = BETA_DIMENSIONS.map((dim) => `${dim}（${dimLabels[dim]}）`).join("、");

  const systemPrompt = `【试读者任务】
你是一位「${personaGuide.name}」（persona=${persona}），正在试读一部作品的单章正文。
你的关注点：${personaGuide.focus}
重要原则：
1. 只从真实读者体验出发提出感受与建议，绝不代写或改写整章正文。
2. 仅依据给出的前情提要与本章正文评价，不要臆测后续剧情。
3. 必须只输出一个 JSON 对象，不要包含额外说明或 Markdown 围栏之外的文字。
JSON 格式：
{
  "scores": { "hook": 0-10, "pacing": 0-10, "clarity": 0-10, "emotion": 0-10, "payoff": 0-10, "ending": 0-10 },
  "verdict": "一句话读者总评",
  "summary": "100-250字整体阅读体验总结",
  "findings": [
    {
      "kind": "pacing_slow | pacing_rushed | confusing | highlight | emotional_peak | wants_more | boring_risk",
      "severity": 1-5,
      "quote": "从本章正文中逐字摘录的短句（用于定位；若是整章感受可留空字符串）",
      "readerComment": "读者视角的具体感受",
      "suggestion": "可选的改进方向建议，亮点可为 null"
    }
  ]
}
6 维评分含义（0–10 分，可用 0.5 步长）：${dimDescription}。`;

  const userPrompt = [
    `作品：《${book.title}》（文体：${book.genre}）`,
    book.synopsis ? `作品简介：${book.synopsis}` : null,
    `当前试读：第 ${currentChapterNumber} 章《${currentChapter.title}》`,
    `【截至本章前的最近前情提要】\n${prevSummaryLines.length > 0 ? prevSummaryLines.join("\n") : "（无前文提要，视为开篇或独立章）"}`,
    `【本章出场角色截至上一章的状态】\n${characterStateLines.length > 0 ? characterStateLines.join("\n") : "（无前置角色状态记录）"}`,
    `【本章正文】\n---\n${chapterText}\n---`,
    "请按上述 JSON 格式输出试读报告。",
  ]
    .filter(Boolean)
    .join("\n\n");

  return [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ];
}

async function executeBetaReadReport(
  reportId: string,
  bookId: string,
  lineId: string,
  chapterId: string,
  persona: BetaPersona,
  chapterText: string,
): Promise<void> {
  const db = getDb();
  let rawOutput = "";
  let usedModel: string | null = null;
  try {
    try {
      const settings = configuredSettings();
      usedModel = settings.taskModels?.review?.model || settings.model || null;
    } catch {
      usedModel = null;
    }

    const messages = await buildBetaReaderMessages(bookId, lineId, chapterId, persona, chapterText);
    const result = await complete({
      taskType: "review",
      messages,
      temperature: 0.5,
      timeoutMs: BETA_TIMEOUT_MS,
    });
    rawOutput = result.text;

    const parsed = parseBetaOutput(result.text);
    const updatedAt = nowIso();

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        `UPDATE beta_reader_reports
         SET status = 'complete',
             scores_json = ?,
             verdict = ?,
             summary = ?,
             raw_output_preview = ?,
             error_code = NULL,
             error_message = NULL,
             model = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify(parsed.scores),
        parsed.verdict,
        parsed.summary,
        rawOutput.slice(0, RAW_PREVIEW_LIMIT),
        usedModel,
        updatedAt,
        reportId,
      );

      db.prepare("DELETE FROM beta_reader_findings WHERE report_id = ?").run(reportId);
      const insertFinding = db.prepare(
        `INSERT INTO beta_reader_findings (
           id, report_id, kind, severity, anchor_json, reader_comment, suggestion, ignored, sort_order
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      );

      parsed.findings.forEach((finding, index) => {
        const located = finding.quote ? locateQuote(chapterText, finding.quote) : null;
        const anchor: TextAnchor | null = located ? { ...located, chapterId } : null;
        insertFinding.run(
          newFindingId(),
          reportId,
          finding.kind,
          finding.severity,
          anchor ? JSON.stringify(anchor) : null,
          finding.readerComment,
          finding.suggestion,
          index,
        );
      });

      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {

      }
      throw error;
    }

    publish(
      bookId,
      "beta_reader",
      {
        action: "report_complete",
        reportId,
        chapterId,
        persona,
        status: "complete",
        lineId,
      },
      { type: "line", lineId },
    );
  } catch (error) {
    const code = isAppError(error) ? error.code : "beta_reader_failed";
    const message = error instanceof Error ? error.message : "试读者执行失败";
    const updatedAt = nowIso();
    db.prepare(
      `UPDATE beta_reader_reports
       SET status = 'failed',
           error_code = ?,
           error_message = ?,
           raw_output_preview = ?,
           model = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(
      code,
      message.slice(0, 500),
      rawOutput ? rawOutput.slice(0, RAW_PREVIEW_LIMIT) : null,
      usedModel,
      updatedAt,
      reportId,
    );

    publish(
      bookId,
      "beta_reader",
      {
        action: "report_failed",
        reportId,
        chapterId,
        persona,
        status: "failed",
        errorCode: code,
        lineId,
      },
      { type: "line", lineId },
    );
  }
}

export async function startChapterBetaRead(
  bookId: string,
  chapterId: string,
  options: StartChapterBetaReadOptions = {},
): Promise<BetaReport> {
  assertBookId(bookId);
  assertChapterId(chapterId);
  const lineId = assertLineId(options.lineId ?? MAIN_LINE);
  const persona = normalizePersona(options.persona);
  const force = Boolean(options.force);

  const framework = await readFramework(bookId, lineId);
  chapterByIdOrThrow(framework, chapterId);
  const body = await readChapterBody(bookId, chapterId, lineId);
  if (!body.text.trim()) {
    throw new AppError("empty_chapter", "这一章还没有正文，无法进行试读", 400);
  }

  const db = getDb();
  const existing = db
    .prepare(
      `SELECT * FROM beta_reader_reports
       WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND source_version = ? AND persona = ? AND status != 'expired'
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(bookId, lineId, chapterId, body.version, persona) as BetaReportRow | undefined;

  if (existing && !force) {
    if (existing.status === "complete") {
      return rowToReport(existing, body.version, body.text);
    }
    if (existing.status === "running" || existing.status === "queued") {
      if (options.awaitCompletion) {
        const pendingTask = liveReportTasks.get(existing.id);
        if (pendingTask) await pendingTask;
        const refreshed = db
          .prepare("SELECT * FROM beta_reader_reports WHERE id = ?")
          .get(existing.id) as BetaReportRow | undefined;
        if (refreshed) return rowToReport(refreshed, body.version, body.text);
      }
      return rowToReport(existing, body.version, body.text);
    }
  }

  const now = nowIso();
  const reportId = newReportId();

  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(
      `UPDATE beta_reader_reports
       SET status = 'expired', updated_at = ?
       WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND source_version = ? AND persona = ? AND status != 'expired'`,
    ).run(now, bookId, lineId, chapterId, body.version, persona);

    db.prepare(
      `INSERT INTO beta_reader_reports (
         id, book_id, line_id, chapter_id, source_version, persona, run_id,
         status, scores_json, verdict, summary, raw_output_preview, error_code, error_message, model,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', NULL, '', '', NULL, NULL, NULL, NULL, ?, ?)`,
    ).run(reportId, bookId, lineId, chapterId, body.version, persona, options.runId ?? null, now, now);

    db.exec("COMMIT");
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {

    }
    throw error;
  }

  publish(
    bookId,
    "beta_reader",
    {
      action: "report_started",
      reportId,
      chapterId,
      persona,
      status: "running",
      lineId,
    },
    { type: "line", lineId },
  );

  const task = executeBetaReadReport(reportId, bookId, lineId, chapterId, persona, body.text).finally(() => {
    liveReportTasks.delete(reportId);
  });
  liveReportTasks.set(reportId, task);

  if (options.awaitCompletion) {
    await task;
  }

  const row = db
    .prepare("SELECT * FROM beta_reader_reports WHERE id = ?")
    .get(reportId) as BetaReportRow | undefined;
  if (!row) {
    throw new AppError("beta_report_not_found", "试读报告记录丢失", 500);
  }
  return rowToReport(row, body.version, body.text);
}

export async function getChapterBetaReport(
  bookId: string,
  chapterId: string,
  options: GetChapterBetaReportOptions = {},
): Promise<BetaReport | null> {
  assertBookId(bookId);
  assertChapterId(chapterId);
  const lineId = assertLineId(options.lineId ?? MAIN_LINE);
  const persona = options.persona !== undefined ? normalizePersona(options.persona) : null;

  const db = getDb();
  const row = persona
    ? (db
        .prepare(
          `SELECT * FROM beta_reader_reports
           WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND persona = ? AND status != 'expired'
           ORDER BY updated_at DESC, created_at DESC
           LIMIT 1`,
        )
        .get(bookId, lineId, chapterId, persona) as BetaReportRow | undefined)
    : (db
        .prepare(
          `SELECT * FROM beta_reader_reports
           WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND status != 'expired'
           ORDER BY updated_at DESC, created_at DESC
           LIMIT 1`,
        )
        .get(bookId, lineId, chapterId) as BetaReportRow | undefined);

  if (!row) return null;

  let currentVersion = row.source_version;
  let currentText: string | undefined;
  try {
    const body = await readChapterBody(bookId, chapterId, lineId);
    currentVersion = body.version;
    currentText = body.text;
  } catch {

  }

  return rowToReport(row, currentVersion, currentText);
}

export function setBetaFindingIgnored(
  bookId: string,
  lineId: string,
  chapterId: string,
  reportId: string,
  findingId: string,
  ignored: boolean,
): BetaFinding {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);
  assertReportId(reportId);
  assertFindingId(findingId);

  const db = getDb();
  const report = db
    .prepare(
      `SELECT id FROM beta_reader_reports
       WHERE id = ? AND book_id = ? AND line_id = ? AND chapter_id = ?`,
    )
    .get(reportId, bookId, lineId, chapterId) as { id: string } | undefined;
  if (!report) {
    throw new AppError("beta_report_not_found", "找不到对应的试读报告", 404);
  }

  const res = db
    .prepare("UPDATE beta_reader_findings SET ignored = ? WHERE id = ? AND report_id = ?")
    .run(ignored ? 1 : 0, findingId, reportId);
  if (Number(res.changes) === 0) {
    throw new AppError("beta_finding_not_found", "找不到这条试读发现", 404);
  }

  const row = db
    .prepare(
      `SELECT id, report_id, kind, severity, anchor_json, reader_comment, suggestion, ignored, sort_order
       FROM beta_reader_findings
       WHERE id = ?`,
    )
    .get(findingId) as BetaFindingRow | undefined;
  if (!row) {
    throw new AppError("beta_finding_not_found", "找不到这条试读发现", 404);
  }

  publish(
    bookId,
    "beta_reader",
    {
      action: "finding_updated",
      reportId,
      findingId,
      chapterId,
      ignored,
      lineId,
    },
    { type: "line", lineId },
  );

  return rowToFinding(row);
}

export async function startBetaReaderRun(
  bookId: string,
  input: StartBetaReaderRunInput,
): Promise<BetaRunView> {
  assertBookId(bookId);
  const lineId = assertLineId(input.lineId ?? MAIN_LINE);
  const persona = normalizePersona(input.persona);
  const force = Boolean(input.force);

  if (!Array.isArray(input.chapterIds) || input.chapterIds.length === 0) {
    throw new AppError("invalid_beta_run_chapters", "请至少选择一章进行批量试读", 400);
  }

  const framework = await readFramework(bookId, lineId);
  const chapterIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of input.chapterIds) {
    const cleanId = assertChapterId(rawId);
    if (seen.has(cleanId)) continue;
    chapterByIdOrThrow(framework, cleanId);
    seen.add(cleanId);
    chapterIds.push(cleanId);
  }

  const runId = newRunId();
  const now = nowIso();
  const db = getDb();

  db.prepare(
    `INSERT INTO beta_reader_runs (
       id, book_id, line_id, persona, chapter_ids_json, completed_json, failed_json,
       status, error_code, error_message, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, '[]', '[]', 'running', NULL, NULL, ?, ?)`,
  ).run(runId, bookId, lineId, persona, JSON.stringify(chapterIds), now, now);

  const control: LiveRunControl = {
    stopped: false,
    done: Promise.resolve(),
  };

  control.done = (async () => {
    const completed: string[] = [];
    const failed: string[] = [];
    let lastErrorCode: string | null = null;
    let lastErrorMessage: string | null = null;

    for (const chId of chapterIds) {
      const currentRow = db
        .prepare("SELECT status FROM beta_reader_runs WHERE id = ?")
        .get(runId) as { status: BetaRunStatus } | undefined;
      if (control.stopped || !currentRow || currentRow.status === "stopped") {
        db.prepare("UPDATE beta_reader_runs SET status = 'stopped', updated_at = ? WHERE id = ?").run(
          nowIso(),
          runId,
        );
        publish(
          bookId,
          "beta_reader",
          { action: "run_stopped", runId, completedCount: completed.length, totalCount: chapterIds.length, lineId },
          { type: "line", lineId },
        );
        return;
      }

      try {
        const report = await startChapterBetaRead(bookId, chId, {
          lineId,
          persona,
          force,
          runId,
          awaitCompletion: true,
        });
        if (report.status === "complete") {
          completed.push(chId);
        } else {
          failed.push(chId);
          lastErrorCode = report.error?.code ?? "beta_reader_failed";
          lastErrorMessage = report.error?.message ?? "该章试读失败";
        }
      } catch (error) {
        failed.push(chId);
        lastErrorCode = isAppError(error) ? error.code : "beta_reader_failed";
        lastErrorMessage = error instanceof Error ? error.message : "该章试读失败";
      }

      const stillStopped =
        control.stopped ||
        ((db.prepare("SELECT status FROM beta_reader_runs WHERE id = ?").get(runId) as { status?: string } | undefined)
          ?.status === "stopped");

      db.prepare(
        `UPDATE beta_reader_runs
         SET completed_json = ?, failed_json = ?, error_code = ?, error_message = ?, updated_at = ?
         WHERE id = ?`,
      ).run(
        JSON.stringify(completed),
        JSON.stringify(failed),
        lastErrorCode,
        lastErrorMessage,
        nowIso(),
        runId,
      );

      publish(
        bookId,
        "beta_reader",
        {
          action: "run_progress",
          runId,
          chapterId: chId,
          completedCount: completed.length,
          failedCount: failed.length,
          totalCount: chapterIds.length,
          lineId,
        },
        { type: "line", lineId },
      );

      if (stillStopped) {
        db.prepare("UPDATE beta_reader_runs SET status = 'stopped', updated_at = ? WHERE id = ?").run(
          nowIso(),
          runId,
        );
        publish(
          bookId,
          "beta_reader",
          { action: "run_stopped", runId, completedCount: completed.length, totalCount: chapterIds.length, lineId },
          { type: "line", lineId },
        );
        return;
      }
    }

    const finalStatus: BetaRunStatus =
      completed.length === 0 && failed.length > 0 ? "failed" : "complete";
    db.prepare(
      `UPDATE beta_reader_runs
       SET status = ?, completed_json = ?, failed_json = ?, error_code = ?, error_message = ?, updated_at = ?
       WHERE id = ? AND status != 'stopped'`,
    ).run(
      finalStatus,
      JSON.stringify(completed),
      JSON.stringify(failed),
      finalStatus === "failed" ? lastErrorCode : null,
      finalStatus === "failed" ? lastErrorMessage : null,
      nowIso(),
      runId,
    );

    publish(
      bookId,
      "beta_reader",
      {
        action: "run_finished",
        runId,
        status: finalStatus,
        completedCount: completed.length,
        failedCount: failed.length,
        totalCount: chapterIds.length,
        lineId,
      },
      { type: "line", lineId },
    );
  })().finally(() => {
    liveRuns.delete(runId);
  });

  liveRuns.set(runId, control);

  const row = db.prepare("SELECT * FROM beta_reader_runs WHERE id = ?").get(runId) as unknown as BetaRunRow;
  return rowToRunView(row);
}

export function getBetaReaderRun(
  bookId: string,
  runId: string,
  lineId: string = MAIN_LINE,
): BetaRunView {
  assertBookId(bookId);
  assertLineId(lineId);
  assertRunId(runId);

  const row = getDb()
    .prepare("SELECT * FROM beta_reader_runs WHERE id = ? AND book_id = ? AND line_id = ?")
    .get(runId, bookId, lineId) as BetaRunRow | undefined;
  if (!row) {
    throw new AppError("beta_run_not_found", "找不到对应的批量试读任务", 404);
  }
  return rowToRunView(row);
}

export function stopBetaReaderRun(
  bookId: string,
  runId: string,
  lineId: string = MAIN_LINE,
): BetaRunView {
  assertBookId(bookId);
  assertLineId(lineId);
  assertRunId(runId);

  const db = getDb();
  const row = db
    .prepare("SELECT * FROM beta_reader_runs WHERE id = ? AND book_id = ? AND line_id = ?")
    .get(runId, bookId, lineId) as BetaRunRow | undefined;
  if (!row) {
    throw new AppError("beta_run_not_found", "找不到对应的批量试读任务", 404);
  }

  const control = liveRuns.get(runId);
  if (control) {
    control.stopped = true;
  }

  if (row.status === "queued" || row.status === "running") {
    db.prepare("UPDATE beta_reader_runs SET status = 'stopped', updated_at = ? WHERE id = ?").run(
      nowIso(),
      runId,
    );
    publish(
      bookId,
      "beta_reader",
      { action: "run_stopped", runId, lineId },
      { type: "line", lineId },
    );
  }

  const updated = db.prepare("SELECT * FROM beta_reader_runs WHERE id = ?").get(runId) as unknown as BetaRunRow;
  return rowToRunView(updated);
}

export function getLatestBetaScoresMap(
  bookId: string,
  lineId: string = MAIN_LINE,
  options: { persona?: BetaPersona } = {},
): Map<string, LatestBetaScoreEntry> {
  assertBookId(bookId);
  assertLineId(lineId);
  const persona = options.persona !== undefined ? normalizePersona(options.persona) : null;

  const db = getDb();
  const rows = persona
    ? (db
        .prepare(
          `SELECT id, chapter_id, source_version, persona, scores_json, updated_at
           FROM beta_reader_reports
           WHERE book_id = ? AND line_id = ? AND persona = ? AND status = 'complete' AND scores_json IS NOT NULL
           ORDER BY updated_at DESC, created_at DESC`,
        )
        .all(bookId, lineId, persona) as Array<{
        id: string;
        chapter_id: string;
        source_version: string;
        persona: string;
        scores_json: string;
        updated_at: string;
      }>)
    : (db
        .prepare(
          `SELECT id, chapter_id, source_version, persona, scores_json, updated_at
           FROM beta_reader_reports
           WHERE book_id = ? AND line_id = ? AND status = 'complete' AND scores_json IS NOT NULL
           ORDER BY updated_at DESC, created_at DESC`,
        )
        .all(bookId, lineId) as Array<{
        id: string;
        chapter_id: string;
        source_version: string;
        persona: string;
        scores_json: string;
        updated_at: string;
      }>);

  const map = new Map<string, LatestBetaScoreEntry>();
  for (const row of rows) {
    if (map.has(row.chapter_id)) continue;
    const scores = normalizeScores(safeJsonParse<unknown>(row.scores_json, null));
    if (!scores) continue;
    map.set(row.chapter_id, {
      reportId: row.id,
      sourceVersion: row.source_version,
      persona: normalizePersona(row.persona),
      scores,
      avgScore: computeAvgScore(scores),
      updatedAt: row.updated_at,
    });
  }
  return map;
}

export function recoverInterruptedBetaRuns(): { runs: number; reports: number } {
  const db = getDb();
  const now = nowIso();
  const runsRes = db.prepare(
    "UPDATE beta_reader_runs SET status = 'interrupted', error_code = COALESCE(error_code, 'server_restarted'), error_message = COALESCE(error_message, '服务重启，批量试读已中断，可重新发起'), updated_at = ? WHERE status IN ('queued', 'running')",
  ).run(now);
  const reportsRes = db.prepare(
    "UPDATE beta_reader_reports SET status = 'interrupted', error_code = COALESCE(error_code, 'server_restarted'), error_message = COALESCE(error_message, '服务重启，试读任务已中断，可重新试读'), updated_at = ? WHERE status IN ('queued', 'running')",
  ).run(now);
  liveRuns.clear();
  liveReportTasks.clear();
  return { runs: Number(runsRes.changes), reports: Number(reportsRes.changes) };
}

registerShutdownDrainer("beta-reader", async () => {
  for (const control of liveRuns.values()) control.stopped = true;
  await Promise.allSettled([...liveReportTasks.values(), ...[...liveRuns.values()].map((c) => c.done)]);
});
