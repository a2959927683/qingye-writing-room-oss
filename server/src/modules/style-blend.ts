import { randomBytes } from "node:crypto";
import type { DeconstructStyleStats } from "../../../shared/deconstruct.js";
import type { BlendItem, BlendedStyle, StyleBlendView } from "../../../shared/style.js";
import { getDb } from "../db.js";
import { AppError } from "../errors.js";
import { complete, type ChatMessage } from "./ai.js";
import { extractJson } from "./archivist.js";
import { getBookSettings } from "./books.js";
import {
  assertDeconstructWorkId,
  checkOriginalityOverlap,
  getDeconstructBookMap,
  getDeconstructChapterCards,
  getDeconstructStyleProfile,
  getDeconstructWorkDetail,
} from "./deconstruct.js";
import {
  collectSensitiveEntities,
  maskEntityNames,
  verifyExcerptAnonymized,
} from "./deconstruct-guard.js";
import { DECONSTRUCT_CHANNEL, publish } from "./events.js";
import {
  createProposalChecklist,
  type ProposalChecklist,
} from "./proposals.js";
import { MAIN_LINE, assertBookId, assertLineId } from "./storage.js";

const BLEND_ID_RE = /^sbl_[a-z0-9]{12,32}$/;
const MIN_BLEND_ITEMS = 2;
const MAX_BLEND_ITEMS = 5;
const MAX_EXCERPTS_PER_WORK = 2;
const MAX_STYLE_NOTES_LEN = 4000;
const MAX_STYLE_SAMPLE_LEN = 12000;
const AI_TIMEOUT_MS = 120_000;

interface StyleBlendRow {
  id: string;
  name: string;
  items_json: string;
  result_json: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateStyleBlendInput {
  name: string;
  items: ReadonlyArray<{ workId: string; weight: number }>;
}

export interface UpdateStyleBlendInput {
  name?: string;
  items?: ReadonlyArray<{ workId: string; weight: number }>;
}

export interface GenerateStyleBlendOptions {
  focusNote?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function newBlendId(): string {
  return `sbl_${randomBytes(8).toString("hex")}`;
}

function assertBlendId(id: string): string {
  if (typeof id !== "string" || !BLEND_ID_RE.test(id)) {
    throw new AppError("invalid_style_blend_id", "混合文风配方编号格式不正确", 400);
  }
  return id;
}

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function safeJsonParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeName(raw: string): string {
  const clean = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  if (!clean) {
    throw new AppError("invalid_blend_name", "混合文风名称不能为空", 400);
  }
  if (clean.length > 80) {
    throw new AppError("invalid_blend_name", "混合文风名称最多 80 字", 400);
  }
  return clean;
}

export function normalizeBlendItems(
  rawItems: ReadonlyArray<{ workId: string; weight: number }>,
): BlendItem[] {
  if (!Array.isArray(rawItems) || rawItems.length < MIN_BLEND_ITEMS || rawItems.length > MAX_BLEND_ITEMS) {
    throw new AppError(
      "invalid_blend_items",
      `混合文风需要选择 ${MIN_BLEND_ITEMS} 到 ${MAX_BLEND_ITEMS} 本拆书作品`,
      400,
    );
  }

  const seen = new Set<string>();
  const validated: Array<{ workId: string; weight: number; workTitle: string }> = [];

  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") {
      throw new AppError("invalid_blend_items", "配方项格式不对", 400);
    }
    const workId = assertDeconstructWorkId(raw.workId);
    if (seen.has(workId)) {
      throw new AppError("duplicate_blend_work", "同一本拆书作品不能重复加入混合配方", 400);
    }
    seen.add(workId);

    const weight = Number(raw.weight);
    if (!Number.isFinite(weight) || weight <= 0) {
      throw new AppError("invalid_blend_weight", "每本作品的权重必须是大于 0 的数字", 400);
    }

    const detail = getDeconstructWorkDetail(workId);
    const profile = getDeconstructStyleProfile(workId);
    if (!profile || profile.status === "corrupt") {
      throw new AppError(
        "deconstruct_style_missing",
        `拆书作品《${detail.work.title}》缺少可用的文风档案，请先完成快速或完整拆书`,
        400,
      );
    }

    validated.push({ workId, weight, workTitle: detail.work.title });
  }

  const weightSum = validated.reduce((sum, item) => sum + item.weight, 0);
  const normalizedPcts = validated.map((item) => roundTo((item.weight / weightSum) * 100, 2));
  const pctSum = roundTo(
    normalizedPcts.reduce((sum, v) => sum + v, 0),
    2,
  );
  const diff = roundTo(100 - pctSum, 2);
  if (diff !== 0 && normalizedPcts.length > 0) {
    let maxIdx = 0;
    for (let i = 1; i < normalizedPcts.length; i += 1) {
      if (normalizedPcts[i]! > normalizedPcts[maxIdx]!) maxIdx = i;
    }
    normalizedPcts[maxIdx] = roundTo(normalizedPcts[maxIdx]! + diff, 2);
  }

  return validated.map((item, idx) => ({
    workId: item.workId,
    weight: item.weight,
    normalizedWeight: normalizedPcts[idx]!,
    workTitle: item.workTitle,
  }));
}

function rowToBlendView(row: StyleBlendRow): StyleBlendView {
  const rawItems = safeJsonParse<unknown>(row.items_json, []);
  const items: BlendItem[] = Array.isArray(rawItems)
    ? (rawItems as BlendItem[]).filter((item) => item && typeof item.workId === "string")
    : [];
  const rawResult = row.result_json ? safeJsonParse<BlendedStyle | null>(row.result_json, null) : null;
  const result = rawResult && typeof rawResult === "object" ? rawResult : null;

  return {
    id: row.id,
    name: row.name,
    items,
    result,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function getActiveBlendRowOrThrow(blendId: string): StyleBlendRow {
  const id = assertBlendId(blendId);
  const row = getDb()
    .prepare("SELECT * FROM style_blends WHERE id = ? AND deleted_at IS NULL")
    .get(id) as StyleBlendRow | undefined;
  if (!row) {
    throw new AppError("style_blend_not_found", "找不到这个混合文风配方", 404);
  }
  return row;
}

export function listStyleBlends(): StyleBlendView[] {
  const rows = getDb()
    .prepare("SELECT * FROM style_blends WHERE deleted_at IS NULL ORDER BY updated_at DESC, id DESC")
    .all() as unknown as StyleBlendRow[];
  return rows.map(rowToBlendView);
}

export function getStyleBlend(blendId: string): StyleBlendView {
  return rowToBlendView(getActiveBlendRowOrThrow(blendId));
}

export function createStyleBlend(input: CreateStyleBlendInput): StyleBlendView {
  const name = normalizeName(input.name);
  const items = normalizeBlendItems(input.items);
  const id = newBlendId();
  const now = nowIso();

  getDb()
    .prepare(
      `INSERT INTO style_blends (id, name, items_json, result_json, deleted_at, created_at, updated_at)
       VALUES (?, ?, ?, NULL, NULL, ?, ?)`,
    )
    .run(id, name, JSON.stringify(items), now, now);

  publish(
    DECONSTRUCT_CHANNEL,
    "deconstruct",
    { action: "style_blend_created", blendId: id },
    { type: "global" },
  );

  return getStyleBlend(id);
}

export function updateStyleBlend(blendId: string, input: UpdateStyleBlendInput): StyleBlendView {
  const existing = getActiveBlendRowOrThrow(blendId);
  const nextName = input.name !== undefined ? normalizeName(input.name) : existing.name;
  const itemsChanged = input.items !== undefined;
  const nextItemsJson = itemsChanged
    ? JSON.stringify(normalizeBlendItems(input.items!))
    : existing.items_json;
  const nextResultJson = itemsChanged ? null : existing.result_json;
  const now = nowIso();

  getDb()
    .prepare(
      `UPDATE style_blends
       SET name = ?, items_json = ?, result_json = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(nextName, nextItemsJson, nextResultJson, now, existing.id);

  publish(
    DECONSTRUCT_CHANNEL,
    "deconstruct",
    { action: "style_blend_updated", blendId: existing.id },
    { type: "global" },
  );

  return getStyleBlend(existing.id);
}

export function deleteStyleBlend(blendId: string): { ok: true; id: string } {
  const existing = getActiveBlendRowOrThrow(blendId);
  const now = nowIso();
  getDb()
    .prepare("UPDATE style_blends SET deleted_at = ?, updated_at = ? WHERE id = ?")
    .run(now, now, existing.id);

  publish(
    DECONSTRUCT_CHANNEL,
    "deconstruct",
    { action: "style_blend_deleted", blendId: existing.id },
    { type: "global" },
  );

  return { ok: true, id: existing.id };
}

function computeWeightedTargetMetrics(
  entries: ReadonlyArray<{ stats: DeconstructStyleStats; ratio: number }>,
): BlendedStyle["targetMetrics"] {
  const weighted = (pick: (s: DeconstructStyleStats) => number, digits: number): number => {
    const sum = entries.reduce((acc, entry) => acc + pick(entry.stats) * entry.ratio, 0);
    return roundTo(sum, digits);
  };
  return {
    avgSentenceLength: weighted((s) => s.avgSentenceLength, 1),
    shortSentenceRatio: weighted((s) => s.shortSentenceRatio, 4),
    longSentenceRatio: weighted((s) => s.longSentenceRatio, 4),
    dialogueRatio: weighted((s) => s.dialogueRatio, 4),
    avgParagraphLength: weighted((s) => s.avgParagraphLength, 1),
    shortParagraphRatio: weighted((s) => s.shortParagraphRatio, 4),
    vocabRichness: weighted((s) => s.vocabRichness, 4),
  };
}

function stripOverlapFragments(text: string, quotes: readonly string[]): string {
  let cleaned = text;
  const sortedQuotes = [...new Set(quotes.filter((q) => q.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  for (const quote of sortedQuotes) {
    if (!cleaned.includes(quote)) continue;
    cleaned = cleaned.split(quote).join("……");
  }
  return cleaned.replace(/(……){2,}/g, "……").trim();
}

export async function generateStyleBlend(
  blendId: string,
  options: GenerateStyleBlendOptions = {},
): Promise<StyleBlendView> {
  const existing = getActiveBlendRowOrThrow(blendId);
  const currentView = rowToBlendView(existing);
  const normalizedItems = normalizeBlendItems(currentView.items);

  const workMaterials: Array<{
    workId: string;
    workTitle: string;
    normalizedWeight: number;
    ratio: number;
    stats: DeconstructStyleStats;
    aiSummary: string;
    styleNotesDraft: string;
    excerpts: Array<{ label: string; text: string }>;
  }> = [];
  const allSensitiveEntities = new Set<string>();

  for (const item of normalizedItems) {
    const detail = getDeconstructWorkDetail(item.workId);
    const profile = getDeconstructStyleProfile(item.workId);
    if (!profile || profile.status === "corrupt") {
      throw new AppError(
        "deconstruct_style_missing",
        `拆书作品《${detail.work.title}》缺少可用的文风档案，请先完成快速或完整拆书`,
        400,
      );
    }

    const bookMap = getDeconstructBookMap(item.workId);
    const cards = getDeconstructChapterCards(item.workId);
    const entities = collectSensitiveEntities({
      title: detail.work.title,
      characters: bookMap?.characters.nodes.map((n) => n.name) ?? [],
      cast: cards.flatMap((c) => c.cast),
    });
    for (const entity of entities) allSensitiveEntities.add(entity);

    const excerpts = profile.anonymizedExcerpts
      .slice(0, MAX_EXCERPTS_PER_WORK)
      .map((ex) => ({
        label: ex.label,
        text: maskEntityNames(ex.text, entities).text.slice(0, 600),
      }));

    workMaterials.push({
      workId: item.workId,
      workTitle: detail.work.title,
      normalizedWeight: item.normalizedWeight ?? 0,
      ratio: (item.normalizedWeight ?? 0) / 100,
      stats: profile.stats,
      aiSummary: maskEntityNames(profile.aiSummary, entities).text,
      styleNotesDraft: maskEntityNames(profile.styleNotesDraft, entities).text,
      excerpts,
    });
  }

  const targetMetrics = computeWeightedTargetMetrics(workMaterials);
  const focusNote = typeof options.focusNote === "string" ? options.focusNote.trim().slice(0, 400) : "";

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: `【混合文风合成】
你是中文长篇小说文风指导顾问。根据多本参考作品的权重、抽象文风总结、加权目标统计指标与脱敏短样例，合成一份融合后的原创风格说明（styleNotes，不超过 4000 字）和 2–3 段全新原创演示句段（styleSample，不超过 12000 字）。
严格要求：
1. 严禁出现任何参考书的书名、人名、地名或专有名词。
2. styleSample 必须是全新原创场景与句段，严禁拼接或改写参考书原句。
3. 只输出一个 JSON 对象，不要附加额外文字：
{
  "styleNotes": "分条清晰的风格说明（4000字以内）",
  "styleSample": "2-3段全新原创演示句段（用双换行分隔）"
}`,
    },
    {
      role: "user",
      content: [
        `配方名称：${currentView.name}`,
        focusNote ? `作者补充侧重：${focusNote}` : null,
        `【加权目标指标】\n${JSON.stringify(targetMetrics, null, 2)}`,
        `【各参考作品抽象文风与脱敏短样例（每本至多 2 段，不含原书全文）】\n${JSON.stringify(
          workMaterials.map((m) => ({
            weightPct: m.normalizedWeight,
            aiSummary: m.aiSummary || "（无 AI 摘要，参考目标统计指标）",
            styleNotesDraft: m.styleNotesDraft.slice(0, 1200),
            anonymizedExcerpts: m.excerpts,
          })),
          null,
          2,
        )}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
  ];

  const aiRes = await complete({
    taskType: "book-analysis",
    messages,
    temperature: 0.5,
    timeoutMs: AI_TIMEOUT_MS,
  });

  const parsed = extractJson(aiRes.text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppError("style_blend_parse_failed", "混合文风合成返回的结果不是有效的 JSON 对象", 502);
  }
  const root = parsed as Record<string, unknown>;
  let styleNotes = typeof root.styleNotes === "string" ? root.styleNotes.trim() : "";
  let styleSample = typeof root.styleSample === "string" ? root.styleSample.trim() : "";

  if (!styleNotes && !styleSample) {
    throw new AppError("style_blend_empty", "混合文风合成未返回风格说明或示例片段", 502);
  }

  const guardWarnings: string[] = [];
  const entityList = [...allSensitiveEntities];

  const notesVerify = verifyExcerptAnonymized(styleNotes, entityList);
  if (!notesVerify.clean) {
    styleNotes = maskEntityNames(styleNotes, entityList).text;
    guardWarnings.push(
      `风格说明中检测到参考作品专名残留（${notesVerify.leakedEntities.slice(0, 5).join("、")}），已自动脱敏处理。`,
    );
  }

  const sampleVerify = verifyExcerptAnonymized(styleSample, entityList);
  if (!sampleVerify.clean) {
    styleSample = maskEntityNames(styleSample, entityList).text;
    guardWarnings.push(
      `演示句段中检测到参考作品专名残留（${sampleVerify.leakedEntities.slice(0, 5).join("、")}），已自动脱敏处理。`,
    );
  }

  const workIds = normalizedItems.map((item) => item.workId);
  if (styleSample) {
    const overlap = await checkOriginalityOverlap(styleSample, { workIds });
    if (overlap.hits.length > 0) {
      styleSample = stripOverlapFragments(
        styleSample,
        overlap.hits.map((h) => h.anchor.quote),
      );
      guardWarnings.push(
        `演示句段命中 ${overlap.hits.length} 处与拆书原文 ≥13 字连续重叠，已自动剔除雷同片段。`,
      );
    }
  }

  styleNotes = styleNotes.slice(0, MAX_STYLE_NOTES_LEN);
  styleSample = styleSample.slice(0, MAX_STYLE_SAMPLE_LEN);

  const generatedAt = nowIso();
  const blendedResult: BlendedStyle = {
    targetMetrics,
    styleNotes,
    styleSample,
    guardWarnings,
    generatedAt,
  };

  getDb()
    .prepare(
      `UPDATE style_blends
       SET items_json = ?, result_json = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(JSON.stringify(normalizedItems), JSON.stringify(blendedResult), generatedAt, existing.id);

  publish(
    DECONSTRUCT_CHANNEL,
    "deconstruct",
    { action: "style_blend_generated", blendId: existing.id },
    { type: "global" },
  );

  return getStyleBlend(existing.id);
}

export async function proposeStyleBlendToBook(
  bookId: string,
  lineId: string = MAIN_LINE,
  blendId: string,
): Promise<ProposalChecklist> {
  assertBookId(bookId);
  assertLineId(lineId);
  const blend = getStyleBlend(blendId);

  if (!blend.result) {
    throw new AppError(
      "style_blend_not_generated",
      "该混合文风配方尚未生成预览结果，请先点击生成混合文风",
      400,
    );
  }

  const currentSettings = await getBookSettings(bookId, lineId);
  const nextStyleNotes = blend.result.styleNotes.slice(0, MAX_STYLE_NOTES_LEN);
  const nextStyleSample = blend.result.styleSample.slice(0, MAX_STYLE_SAMPLE_LEN);

  return createProposalChecklist(
    bookId,
    lineId,
    [
      {
        targetKind: "book_settings",
        targetId: bookId,
        operation: "update",
        before: currentSettings,
        after: {
          ...currentSettings,
          styleNotes: nextStyleNotes,
          styleSample: nextStyleSample,
        },
        baseVersion: currentSettings.version,
      },
    ],
    {
      source: "writing",
      issue: `应用混合文风「${blend.name}」`,
    },
  );
}
