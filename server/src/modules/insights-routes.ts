import type { Context, Hono } from "hono";
import type {
  BetaPersona,
  LoreField,
  MergeRequest,
  StyleCompareScope,
} from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { assertBookId, assertChapterId, assertLineId } from "./storage.js";
import { getScaleStats, initBookIndexListeners } from "./book-index.js";
import { initQualityListeners, getQualityTrend } from "./quality.js";
import {
  createLineMergeProposal,
  initLineMergeRuntime,
  listLineMergeOps,
  planLineMerge,
} from "./line-merge.js";
import {
  addBookToSeries,
  assertSeriesId,
  assertSharedCardId,
  createSeries,
  createSeriesCard,
  deleteSeries,
  deleteSeriesCard,
  getSeriesDetail,
  listSeries,
  listSeriesCardRevisions,
  removeBookFromSeries,
  restoreSeriesCardRevision,
  updateBookPosition,
  updateSeries,
  updateSeriesCard,
} from "./series.js";
import { forkSharedCardToBook, promoteLocalCardToSeries } from "./series-sync-service.js";
import {
  getBetaReaderRun,
  getChapterBetaReport,
  setBetaFindingIgnored,
  startBetaReaderRun,
  startChapterBetaRead,
  stopBetaReaderRun,
} from "./beta-reader.js";
import {
  batchScanAiTrace,
  generateAiTraceHints,
  getChapterAiTrace,
  proposeAiTraceRewrites,
  runChapterAiTrace,
  setAiTraceIgnore,
} from "./ai-trace.js";
import { getRelationshipGraph, getStoryTimeline } from "./story-graph.js";
import { listStyleComparisons, runStyleComparison } from "./style-compare.js";
import {
  createStyleBlend,
  deleteStyleBlend,
  generateStyleBlend,
  listStyleBlends,
  proposeStyleBlendToBook,
  updateStyleBlend,
} from "./style-blend.js";

type JsonObject = Record<string, unknown>;

export interface InsightsRouteDeps {
  resolveLineId: (c: Context, bookId: string) => Promise<string>;
  readJsonBody: (c: Context) => Promise<JsonObject>;
  readOptionalJsonBody: (c: Context) => Promise<JsonObject>;
}

let insightsRuntimeInitialized = false;

export function initInsightsRuntime(): void {
  if (insightsRuntimeInitialized) return;
  insightsRuntimeInitialized = true;
  initBookIndexListeners();
  initQualityListeners();
  initLineMergeRuntime();
}

function stringField(body: JsonObject, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

function optionalStringField(body: JsonObject, key: string): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new AppError("invalid_field_type", `字段 ${key} 必须是文字`, 400);
  }
  return value;
}

function optionalNumberField(body: JsonObject, key: string): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AppError("invalid_field_type", `字段 ${key} 必须是有效数字`, 400);
  }
  return value;
}

function optionalBooleanField(body: JsonObject, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new AppError("invalid_field_type", `字段 ${key} 必须是布尔值`, 400);
  }
  return value;
}

function optionalStringArray(value: unknown, key: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) {
    throw new AppError("invalid_field_type", `字段 ${key} 必须是字符串列表`, 400);
  }
  return value;
}

function optionalLoreFields(value: unknown): LoreField[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new AppError("invalid_field_type", "fields 必须是字段数组", 400);
  }
  return value.filter(
    (item): item is LoreField =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as { label?: unknown }).label === "string" &&
      typeof (item as { value?: unknown }).value === "string",
  );
}

function parseOptionalIntQuery(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new AppError("invalid_query_number", "查询参数中的数字格式不对", 400);
  }
  return Math.trunc(parsed);
}

function parseOptionalBoolQuery(raw: string | undefined): boolean | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new AppError("invalid_query_boolean", "查询参数中的布尔值格式不对", 400);
}

function parseOptionalBetaPersona(raw: unknown): BetaPersona | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (raw === "casual" || raw === "genre_fan" || raw === "critical") {
    return raw;
  }
  throw new AppError("invalid_beta_persona", "试读者人设仅支持 casual、genre_fan 或 critical", 400);
}

function parseBlendItems(value: unknown): Array<{ workId: string; weight: number }> {
  if (!Array.isArray(value)) {
    throw new AppError("invalid_blend_items", "items 必须是包含拆书作品与权重的数组", 400);
  }
  return value.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new AppError("invalid_blend_items", "混合文风条目格式不对", 400);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.workId !== "string" || typeof obj.weight !== "number" || !Number.isFinite(obj.weight)) {
      throw new AppError("invalid_blend_items", "每条混合文风必须包含 workId 和有效数字 weight", 400);
    }
    return { workId: obj.workId.trim(), weight: obj.weight };
  });
}

function parseStyleCompareScope(value: unknown): StyleCompareScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("invalid_compare_scope", "请提供有效的对比范围 scope", 400);
  }
  const obj = value as Record<string, unknown>;
  if (obj.kind === "chapters") {
    const chapterIds = optionalStringArray(obj.chapterIds, "scope.chapterIds") ?? [];
    return { kind: "chapters", chapterIds };
  }
  if (obj.kind === "part") {
    if (typeof obj.partId !== "string" || !obj.partId.trim()) {
      throw new AppError("invalid_compare_scope", "按部对比时必须提供 partId", 400);
    }
    return { kind: "part", partId: obj.partId.trim() };
  }
  if (obj.kind === "recent") {
    if (typeof obj.count !== "number" || !Number.isFinite(obj.count)) {
      throw new AppError("invalid_compare_scope", "按最近章节对比时必须提供数字 count", 400);
    }
    return { kind: "recent", count: Math.trunc(obj.count) };
  }
  throw new AppError("invalid_compare_scope", "不支持的对比范围类型", 400);
}

export function registerInsightsRoutes(app: Hono, deps: InsightsRouteDeps): void {

  app.get("/api/series", (c) => {
    return c.json({ series: listSeries() });
  });

  app.post("/api/series", async (c) => {
    const body = await deps.readJsonBody(c);
    const created = createSeries({
      name: stringField(body, "name"),
      description: optionalStringField(body, "description"),
    });
    return c.json({ series: created }, 201);
  });

  app.get("/api/series/:seriesId", (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    return c.json(getSeriesDetail(seriesId));
  });

  app.patch("/api/series/:seriesId", async (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const body = await deps.readJsonBody(c);
    const updated = updateSeries(seriesId, {
      name: optionalStringField(body, "name"),
      description: optionalStringField(body, "description"),
    });
    return c.json({ series: updated });
  });

  app.delete("/api/series/:seriesId", (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    deleteSeries(seriesId);
    return c.json({ ok: true as const });
  });

  app.post("/api/series/:seriesId/books/:bookId", async (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const bookId = assertBookId(c.req.param("bookId"));
    const body = await deps.readOptionalJsonBody(c);
    const books = addBookToSeries(seriesId, bookId, {
      position: optionalNumberField(body, "position"),
      confirmTransfer: optionalBooleanField(body, "confirmTransfer"),
    });
    return c.json({ books });
  });

  app.patch("/api/series/:seriesId/books/:bookId", async (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const bookId = assertBookId(c.req.param("bookId"));
    const body = await deps.readJsonBody(c);
    const position = optionalNumberField(body, "position");
    if (position === undefined) {
      throw new AppError("missing_position", "请提供成员书的新序号 position", 400);
    }
    const books = updateBookPosition(seriesId, bookId, position);
    return c.json({ books });
  });

  app.delete("/api/series/:seriesId/books/:bookId", (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const bookId = assertBookId(c.req.param("bookId"));
    const books = removeBookFromSeries(seriesId, bookId);
    return c.json({ books });
  });

  app.post("/api/series/:seriesId/cards", async (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const body = await deps.readJsonBody(c);
    const card = createSeriesCard(seriesId, {
      category: stringField(body, "category"),
      name: stringField(body, "name"),
      summary: optionalStringField(body, "summary"),
      detail: optionalStringField(body, "detail"),
      aliases: optionalStringArray(body.aliases, "aliases"),
      fields: optionalLoreFields(body.fields),
      bring: optionalStringField(body, "bring"),
      visibleFromPosition: optionalNumberField(body, "visibleFromPosition"),
    });
    return c.json({ card }, 201);
  });

  app.patch("/api/series/:seriesId/cards/:cardId", async (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const cardId = assertSharedCardId(c.req.param("cardId"));
    const body = await deps.readJsonBody(c);
    const version = optionalNumberField(body, "version");
    if (version === undefined) {
      throw new AppError("missing_version", "缺少共享资料卡版本号 version，请刷新后再试", 400);
    }
    const card = updateSeriesCard(seriesId, cardId, {
      version,
      category: optionalStringField(body, "category"),
      name: optionalStringField(body, "name"),
      summary: optionalStringField(body, "summary"),
      detail: optionalStringField(body, "detail"),
      aliases: optionalStringArray(body.aliases, "aliases"),
      fields: optionalLoreFields(body.fields),
      bring: optionalStringField(body, "bring"),
      visibleFromPosition: optionalNumberField(body, "visibleFromPosition"),
    });
    return c.json({ card });
  });

  app.delete("/api/series/:seriesId/cards/:cardId", (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const cardId = assertSharedCardId(c.req.param("cardId"));
    deleteSeriesCard(seriesId, cardId);
    return c.json({ ok: true as const });
  });

  app.get("/api/series/:seriesId/cards/:cardId/revisions", (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const cardId = assertSharedCardId(c.req.param("cardId"));
    return c.json({ revisions: listSeriesCardRevisions(seriesId, cardId) });
  });

  app.post("/api/series/:seriesId/cards/:cardId/revisions/restore", async (c) => {
    const seriesId = assertSeriesId(c.req.param("seriesId"));
    const cardId = assertSharedCardId(c.req.param("cardId"));
    const body = await deps.readJsonBody(c);
    const version = optionalNumberField(body, "version");
    if (version === undefined) {
      throw new AppError("missing_version", "请指定要恢复的修订版本号 version", 400);
    }
    const expectedVersion = optionalNumberField(body, "expectedVersion");
    const card = restoreSeriesCardRevision(seriesId, cardId, version, expectedVersion);
    return c.json({ card });
  });

  app.post("/api/books/:id/series/fork-card", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readJsonBody(c);
    const sharedCardId = assertSharedCardId(stringField(body, "sharedCardId"));
    const result = await forkSharedCardToBook(bookId, lineId, sharedCardId);
    return c.json(result, 201);
  });

  app.post("/api/books/:id/series/promote-card", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readJsonBody(c);
    const localCardId = stringField(body, "localCardId");
    const seriesId = assertSeriesId(stringField(body, "seriesId"));
    const mode = stringField(body, "mode");
    if (mode !== "create" && mode !== "update") {
      throw new AppError("invalid_promote_mode", "同步模式仅支持 create 或 update", 400);
    }
    const targetSharedCardId = stringField(body, "targetSharedCardId") || undefined;
    const result = await promoteLocalCardToSeries(
      bookId,
      lineId,
      localCardId,
      seriesId,
      mode,
      targetSharedCardId,
    );
    return c.json(result);
  });

  app.post("/api/books/:id/lines/merge/plan", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await deps.readJsonBody(c);
    const sourceLineId = assertLineId(stringField(body, "sourceLineId"));
    const targetLineId = assertLineId(stringField(body, "targetLineId"));
    const plan = await planLineMerge(bookId, sourceLineId, targetLineId);
    return c.json({ plan });
  });

  app.post("/api/books/:id/lines/merge/propose", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await deps.readJsonBody(c);
    const request: MergeRequest = {
      sourceLineId: assertLineId(stringField(body, "sourceLineId")),
      targetLineId: assertLineId(stringField(body, "targetLineId")),
      chapterIds: optionalStringArray(body.chapterIds, "chapterIds") ?? [],
      loreIds: optionalStringArray(body.loreIds, "loreIds") ?? [],
      includeOutline: optionalBooleanField(body, "includeOutline"),
      targetPartIdForMissing: optionalStringField(body, "targetPartIdForMissing"),
    };
    const result = await createLineMergeProposal(bookId, request);
    return c.json(result, 201);
  });

  app.get("/api/books/:id/lines/merge/ops", (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const limit = parseOptionalIntQuery(c.req.query("limit"));
    const ops = listLineMergeOps(bookId, limit);
    return c.json({ ops });
  });

  app.get("/api/books/:id/scale/stats", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const stats = await getScaleStats(bookId, lineId);
    return c.json({ stats });
  });

  app.get("/api/books/:id/chapters/:chapterId/beta-reader", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await deps.resolveLineId(c, bookId);
    const persona = parseOptionalBetaPersona(c.req.query("persona"));
    const report = await getChapterBetaReport(bookId, chapterId, { lineId, persona });
    return c.json({ report });
  });

  app.post("/api/books/:id/chapters/:chapterId/beta-reader", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readOptionalJsonBody(c);
    const persona = parseOptionalBetaPersona(body.persona);
    const force = optionalBooleanField(body, "force");
    const report = await startChapterBetaRead(bookId, chapterId, { lineId, persona, force });
    return c.json({ report }, 202);
  });

  app.post("/api/books/:id/chapters/:chapterId/beta-reader/:reportId/findings/:findingId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const reportId = c.req.param("reportId");
    const findingId = c.req.param("findingId");
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readJsonBody(c);
    const ignored = optionalBooleanField(body, "ignored");
    if (ignored === undefined) {
      throw new AppError("missing_ignored", "请提供布尔值 ignored", 400);
    }
    const finding = setBetaFindingIgnored(bookId, lineId, chapterId, reportId, findingId, ignored);
    return c.json({ finding });
  });

  app.post("/api/books/:id/beta-reader/runs", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readJsonBody(c);
    const chapterIds = optionalStringArray(body.chapterIds, "chapterIds") ?? [];
    const persona = parseOptionalBetaPersona(body.persona);
    const force = optionalBooleanField(body, "force");
    const run = await startBetaReaderRun(bookId, { chapterIds, persona, force, lineId });
    return c.json({ run }, 202);
  });

  app.get("/api/books/:id/beta-reader/runs/:runId", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const runId = c.req.param("runId");
    const lineId = await deps.resolveLineId(c, bookId);
    const run = getBetaReaderRun(bookId, runId, lineId);
    return c.json({ run });
  });

  app.post("/api/books/:id/beta-reader/runs/:runId/stop", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const runId = c.req.param("runId");
    const lineId = await deps.resolveLineId(c, bookId);
    const run = stopBetaReaderRun(bookId, runId, lineId);
    return c.json({ run });
  });

  app.get("/api/books/:id/chapters/:chapterId/ai-trace", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await deps.resolveLineId(c, bookId);
    const report = await getChapterAiTrace(bookId, chapterId, { lineId });
    return c.json({ report });
  });

  app.post("/api/books/:id/chapters/:chapterId/ai-trace", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readOptionalJsonBody(c);
    const report = await runChapterAiTrace(bookId, chapterId, {
      lineId,
      force: optionalBooleanField(body, "force"),
      includeOriginality: optionalBooleanField(body, "includeOriginality"),
    });
    return c.json({ report });
  });

  app.post("/api/books/:id/chapters/:chapterId/ai-trace/:reportId/hints", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const reportId = c.req.param("reportId");
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readOptionalJsonBody(c);
    const spanIds = optionalStringArray(body.spanIds, "spanIds");
    const report = await generateAiTraceHints(bookId, chapterId, reportId, { lineId, spanIds });
    return c.json({ report }, 202);
  });

  app.post("/api/books/:id/chapters/:chapterId/ai-trace/:reportId/propose-rewrites", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const chapterId = assertChapterId(c.req.param("chapterId"));
    const reportId = c.req.param("reportId");
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readJsonBody(c);
    if (!Array.isArray(body.items)) {
      throw new AppError("invalid_rewrite_items", "请提供要改写的条目数组 items", 400);
    }
    const items = body.items.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new AppError("invalid_rewrite_items", "改写条目格式不对", 400);
      }
      const obj = item as Record<string, unknown>;
      if (typeof obj.spanId !== "string" || typeof obj.replacement !== "string") {
        throw new AppError("invalid_rewrite_items", "每条改写项必须包含 spanId 和 replacement", 400);
      }
      return { spanId: obj.spanId, replacement: obj.replacement };
    });
    const checklist = await proposeAiTraceRewrites(bookId, chapterId, reportId, { items, lineId });
    return c.json({ checklist }, 201);
  });

  app.post("/api/books/:id/ai-trace/ignores", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await deps.readJsonBody(c);
    const fingerprint = stringField(body, "fingerprint");
    setAiTraceIgnore(bookId, fingerprint, true);
    return c.json({ ok: true as const });
  });

  app.delete("/api/books/:id/ai-trace/ignores", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const body = await deps.readOptionalJsonBody(c);
    const fingerprint = stringField(body, "fingerprint") || (c.req.query("fingerprint") ?? "").trim();
    setAiTraceIgnore(bookId, fingerprint, false);
    return c.json({ ok: true as const });
  });

  app.post("/api/books/:id/ai-trace/batch", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readOptionalJsonBody(c);
    const items = await batchScanAiTrace(bookId, {
      lineId,
      chapterIds: optionalStringArray(body.chapterIds, "chapterIds"),
      partId: optionalStringField(body, "partId"),
      includeOriginality: optionalBooleanField(body, "includeOriginality"),
    });
    return c.json({ items });
  });

  app.get("/api/books/:id/quality/trend", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const trend = await getQualityTrend(bookId, lineId, {
      partId: c.req.query("partId") || undefined,
      from: parseOptionalIntQuery(c.req.query("from")),
      to: parseOptionalIntQuery(c.req.query("to")),
      persona: parseOptionalBetaPersona(c.req.query("persona")),
    });
    return c.json({ trend });
  });

  app.get("/api/books/:id/graphs/relationships", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const graph = await getRelationshipGraph(bookId, lineId, {
      asOfChapterId: c.req.query("asOfChapterId") || undefined,
      includeCoAppearance: parseOptionalBoolQuery(c.req.query("coAppearance")),
      maxNodes: parseOptionalIntQuery(c.req.query("maxNodes")),
    });
    return c.json({ graph });
  });

  app.get("/api/books/:id/graphs/timeline", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const timeline = await getStoryTimeline(bookId, lineId, {
      partId: c.req.query("partId") || undefined,
    });
    return c.json({ timeline });
  });

  app.post("/api/books/:id/style-compare", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const body = await deps.readJsonBody(c);
    const workIds = optionalStringArray(body.workIds, "workIds") ?? [];
    const scope = parseStyleCompareScope(body.scope);
    const skipAi = optionalBooleanField(body, "skipAi");
    const comparison = await runStyleComparison(bookId, lineId, { workIds, scope, skipAi });
    return c.json({ comparison });
  });

  app.get("/api/books/:id/style-compare", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const lineId = await deps.resolveLineId(c, bookId);
    const limit = parseOptionalIntQuery(c.req.query("limit"));
    const comparisons = listStyleComparisons(bookId, lineId, limit);
    return c.json({ comparisons });
  });

  app.get("/api/style-blends", (c) => {
    return c.json({ blends: listStyleBlends() });
  });

  app.post("/api/style-blends", async (c) => {
    const body = await deps.readJsonBody(c);
    const blend = createStyleBlend({
      name: stringField(body, "name"),
      items: parseBlendItems(body.items),
    });
    return c.json({ blend }, 201);
  });

  app.patch("/api/style-blends/:blendId", async (c) => {
    const blendId = c.req.param("blendId");
    const body = await deps.readJsonBody(c);
    const blend = updateStyleBlend(blendId, {
      name: optionalStringField(body, "name"),
      items: body.items !== undefined ? parseBlendItems(body.items) : undefined,
    });
    return c.json({ blend });
  });

  app.delete("/api/style-blends/:blendId", (c) => {
    const blendId = c.req.param("blendId");
    deleteStyleBlend(blendId);
    return c.json({ ok: true as const });
  });

  app.post("/api/style-blends/:blendId/generate", async (c) => {
    const blendId = c.req.param("blendId");
    const body = await deps.readOptionalJsonBody(c);
    const blend = await generateStyleBlend(blendId, {
      focusNote: optionalStringField(body, "focusNote"),
    });
    return c.json({ blend });
  });

  app.post("/api/books/:id/style-blends/:blendId/propose", async (c) => {
    const bookId = assertBookId(c.req.param("id"));
    const blendId = c.req.param("blendId");
    const lineId = await deps.resolveLineId(c, bookId);
    const checklist = await proposeStyleBlendToBook(bookId, lineId, blendId);
    return c.json({ checklist }, 201);
  });
}
