import type { AsOfEntry } from "../../../shared/types.js";
import type {
  GraphEdge,
  GraphNode,
  RelationshipGraph,
  StoryTimeline,
  TimelineChapterNode,
  TimelineForeshadowingArc,
  TimelineLineBranch,
  TimelineTrack,
} from "../../../shared/graph.js";
import { getDb } from "../db.js";
import { AppError } from "../errors.js";
import { getBookTemplate } from "./books.js";
import { listForeshadowing } from "./foreshadowing.js";
import { allChapters, readFramework, readFrameworkCached } from "./framework.js";
import { listStoryLines } from "./lines.js";
import { listCards } from "./lore.js";
import { asOf, loadMemory } from "./memory.js";
import { lifeKind } from "./memory-state.js";
import { getProjectedSeriesCards } from "./series.js";
import { MAIN_LINE, assertBookId, assertChapterId, assertLineId } from "./storage.js";

const DEFAULT_MAX_NODES = 50;
const MIN_CO_APPEARANCE = 2;
const RELATION_SPLIT_RE = /^(.{1,24}?)\s*(?:与|和|、|跟|对|\/|—|-)\s*(.{1,24})$/;
const CHARACTER_STATE_ASPECTS = new Set(["生死", "伤情", "身份", "职位", "住处", "别名"]);

export interface RelationshipGraphOptions {
  asOfChapterId?: string;
  includeCoAppearance?: boolean;
  maxNodes?: number;
}

export interface StoryTimelineOptions {
  partId?: string;
}

interface InternalNode {
  id: string;
  name: string;
  category: string;
  origin: "local" | "series" | "memory";
  cardId: string | null;
  seriesId: string | null;
  unregistered: boolean;
  aliases: string[];
  states: string[];
  deceased: boolean;
  appearances: number;
  degree: number;
}

function originPriority(origin: "local" | "series" | "memory"): number {
  if (origin === "local") return 0;
  if (origin === "series") return 1;
  return 2;
}

function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function parseRelationshipPair(subject: string): [string, string] | null {
  const cleaned = subject.trim();
  if (!cleaned) return null;
  const match = RELATION_SPLIT_RE.exec(cleaned);
  if (!match) return null;
  const left = match[1]!.trim();
  const right = match[2]!.trim();
  if (!left || !right || left === right) return null;
  return [left, right];
}

function shortRelationLabel(content: string): string {
  const cleaned = content.trim().replace(/[。！？!?\s]+$/g, "");
  if (cleaned.length <= 16) return cleaned;
  return `${cleaned.slice(0, 15)}…`;
}

function isCharacterCardCategory(category: string, characterCategory: string | null): boolean {
  const trimmed = category.trim();
  if (!trimmed) return false;
  if (characterCategory && trimmed === characterCategory) return true;
  return trimmed === "人物" || trimmed === "角色" || trimmed.includes("人物");
}

function isRelationEntry(entry: AsOfEntry): boolean {
  return entry.category === "人物关系" || entry.aspect === "关系";
}

function isCharacterStateEntry(entry: AsOfEntry): boolean {
  return entry.category === "人物状态" || CHARACTER_STATE_ASPECTS.has(entry.aspect);
}

export async function getRelationshipGraph(
  bookId: string,
  lineId: string = MAIN_LINE,
  options: RelationshipGraphOptions = {},
): Promise<RelationshipGraph> {
  assertBookId(bookId);
  assertLineId(lineId);

  const includeCoAppearance = options.includeCoAppearance !== false;
  const maxNodes = Math.max(1, Math.min(500, Math.floor(options.maxNodes ?? DEFAULT_MAX_NODES)));

  const [framework, template, localCards] = await Promise.all([
    readFrameworkCached(bookId, lineId),
    getBookTemplate(bookId, lineId),
    listCards(bookId, lineId),
  ]);
  const mem = await loadMemory(bookId, framework, lineId);

  const chapters = allChapters(framework);
  const totalChapters = chapters.length;

  let asOfChapterId: string | null = null;
  let asOfChapterNumber: number | null = null;

  if (options.asOfChapterId) {
    const cleanChId = assertChapterId(options.asOfChapterId);
    const idx = chapters.findIndex((ch) => ch.id === cleanChId);
    if (idx < 0) {
      throw new AppError("chapter_not_found", "指定的时间切片章节不在当前剧情线框架中", 404);
    }
    asOfChapterId = cleanChId;
    asOfChapterNumber = idx + 1;
  } else if (totalChapters > 0) {
    asOfChapterId = chapters[totalChapters - 1]!.id;
    asOfChapterNumber = totalChapters;
  }

  const nodesById = new Map<string, InternalNode>();
  const nameToNodeId = new Map<string, string>();

  const registerAliases = (nodeId: string, names: readonly string[]): void => {
    for (const raw of names) {
      const key = normalizeNameKey(raw);
      if (key && !nameToNodeId.has(key)) {
        nameToNodeId.set(key, nodeId);
      }
    }
  };

  for (const card of localCards) {
    if (!isCharacterCardCategory(card.category, template.characterCategory)) continue;
    const nodeId = `local:${card.id}`;
    const node: InternalNode = {
      id: nodeId,
      name: card.name,
      category: card.category,
      origin: "local",
      cardId: card.id,
      seriesId: null,
      unregistered: false,
      aliases: card.aliases ?? [],
      states: [],
      deceased: false,
      appearances: 0,
      degree: 0,
    };
    nodesById.set(nodeId, node);
    registerAliases(nodeId, [card.name, ...(card.aliases ?? [])]);
  }

  const sharedCards = getProjectedSeriesCards(bookId, localCards);
  for (const card of sharedCards) {
    if (card.overriddenByLocalCardId) continue;
    if (!isCharacterCardCategory(card.category, template.characterCategory)) continue;
    const nodeId = `series:${card.id}`;
    const node: InternalNode = {
      id: nodeId,
      name: card.name,
      category: card.category,
      origin: "series",
      cardId: card.id,
      seriesId: card.seriesId,
      unregistered: false,
      aliases: card.aliases ?? [],
      states: [],
      deceased: false,
      appearances: 0,
      degree: 0,
    };
    nodesById.set(nodeId, node);
    registerAliases(nodeId, [card.name, ...(card.aliases ?? [])]);
  }

  const ensureMemoryNode = (rawName: string): InternalNode => {
    const clean = rawName.trim();
    const key = normalizeNameKey(clean);
    const existingId = nameToNodeId.get(key);
    if (existingId) {
      return nodesById.get(existingId)!;
    }
    const nodeId = `memory:${clean}`;
    const node: InternalNode = {
      id: nodeId,
      name: clean,
      category: template.characterCategory ?? "人物",
      origin: "memory",
      cardId: null,
      seriesId: null,
      unregistered: true,
      aliases: [],
      states: [],
      deceased: false,
      appearances: 0,
      degree: 0,
    };
    nodesById.set(nodeId, node);
    registerAliases(nodeId, [clean]);
    return node;
  };

  const edges: GraphEdge[] = [];
  const asOfEntries =
    asOfChapterNumber !== null && asOfChapterNumber > 0
      ? asOf(framework, mem.all, asOfChapterNumber)
      : [];

  for (const entry of asOfEntries) {
    if (isRelationEntry(entry)) {
      const pair = parseRelationshipPair(entry.subject);
      if (!pair) continue;
      const [leftName, rightName] = pair;
      const leftNode = ensureMemoryNode(leftName);
      const rightNode = ensureMemoryNode(rightName);
      if (leftNode.id === rightNode.id) continue;

      const fromChapter =
        entry.chapterNumber > 0 && entry.chapterNumber <= chapters.length
          ? chapters[entry.chapterNumber - 1]!
          : null;

      edges.push({
        id: `mem:${entry.recordId}`,
        source: leftNode.id,
        target: rightNode.id,
        kind: "memory",
        label: shortRelationLabel(entry.content),
        content: entry.content,
        weight: 1,
        fromChapterId: fromChapter?.id ?? null,
        fromChapterNumber: entry.chapterNumber > 0 ? entry.chapterNumber : null,
        quote: entry.quote || null,
        recordId: entry.recordId,
      });
      continue;
    }

    if (isCharacterStateEntry(entry)) {
      const node = ensureMemoryNode(entry.subject);
      if (entry.aspect === "生死" && lifeKind(entry.content) === "dead") {
        node.deceased = true;
      }
      if (entry.content && !node.states.includes(entry.content)) {
        node.states.push(entry.content);
      }
    }
  }

  const activeChapters =
    asOfChapterNumber !== null && asOfChapterNumber > 0
      ? chapters.slice(0, asOfChapterNumber)
      : [];

  const coAppearanceMap = new Map<
    string,
    { source: string; target: string; count: number; firstChapterId: string; firstChapterNumber: number }
  >();

  activeChapters.forEach((chapter, idx) => {
    const chNo = idx + 1;
    const presentIds = new Set<string>();
    for (const rawName of chapter.characters ?? []) {
      const key = normalizeNameKey(rawName);
      const nodeId = nameToNodeId.get(key);
      if (nodeId) presentIds.add(nodeId);
    }
    for (const nodeId of presentIds) {
      const node = nodesById.get(nodeId);
      if (node) node.appearances += 1;
    }

    if (includeCoAppearance && presentIds.size >= 2) {
      const sortedIds = [...presentIds].sort();
      for (let i = 0; i < sortedIds.length; i += 1) {
        for (let j = i + 1; j < sortedIds.length; j += 1) {
          const a = sortedIds[i]!;
          const b = sortedIds[j]!;
          const pairKey = `${a}\0${b}`;
          const existing = coAppearanceMap.get(pairKey);
          if (existing) {
            existing.count += 1;
          } else {
            coAppearanceMap.set(pairKey, {
              source: a,
              target: b,
              count: 1,
              firstChapterId: chapter.id,
              firstChapterNumber: chNo,
            });
          }
        }
      }
    }
  });

  if (includeCoAppearance) {

    const minCoAppearance = totalChapters < 2 ? 1 : MIN_CO_APPEARANCE;
    for (const item of coAppearanceMap.values()) {
      if (item.count < minCoAppearance) continue;
      edges.push({
        id: `co:${item.source}::${item.target}`,
        source: item.source,
        target: item.target,
        kind: "co_appearance",
        label: `共现 ${item.count} 章`,
        content: `截至第 ${asOfChapterNumber ?? 0} 章共同出场 ${item.count} 章`,
        weight: item.count,
        fromChapterId: item.firstChapterId,
        fromChapterNumber: item.firstChapterNumber,
        quote: null,
        recordId: null,
      });
    }
  }

  for (const edge of edges) {
    const s = nodesById.get(edge.source);
    const t = nodesById.get(edge.target);
    if (s) s.degree += 1;
    if (t) t.degree += 1;
  }

  const allNodes = [...nodesById.values()].sort(
    (a, b) =>
      b.degree - a.degree ||
      b.appearances - a.appearances ||
      originPriority(a.origin) - originPriority(b.origin) ||
      a.name.localeCompare(b.name, "zh-CN"),
  );

  const keptNodes = allNodes.slice(0, maxNodes);
  const hiddenNodeCount = Math.max(0, allNodes.length - keptNodes.length);
  const keptIdSet = new Set(keptNodes.map((n) => n.id));
  const keptEdges = edges.filter((e) => keptIdSet.has(e.source) && keptIdSet.has(e.target));

  const graphNodes: GraphNode[] = keptNodes.map((n) => ({
    id: n.id,
    name: n.name,
    category: n.category,
    origin: n.origin,
    cardId: n.cardId,
    ...(n.seriesId ? { seriesId: n.seriesId } : {}),
    ...(n.unregistered ? { unregistered: true } : {}),
    statusSummary: n.states.slice(0, 3).join("；"),
    deceased: n.deceased,
    appearances: n.appearances,
    degree: n.degree,
  }));

  return {
    bookId,
    lineId,
    asOfChapterId,
    asOfChapterNumber,
    totalChapters,
    includeCoAppearance,
    maxNodes,
    hiddenNodeCount,
    nodes: graphNodes,
    edges: keptEdges,
  };
}

function readWordCountMap(bookId: string, lineId: string): Map<string, number> {
  const rows = getDb()
    .prepare("SELECT chapter_id, word_count FROM chapter_word_counts WHERE book_id = ? AND line_id = ?")
    .all(bookId, lineId) as Array<{ chapter_id: string; word_count: number }>;
  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(row.chapter_id, Number(row.word_count) || 0);
  }
  return map;
}

function readRepetitionRatioMap(bookId: string, lineId: string): Map<string, number> {
  const rows = getDb()
    .prepare("SELECT chapter_id, repetition_ratio FROM chapter_quality_metrics WHERE book_id = ? AND line_id = ?")
    .all(bookId, lineId) as Array<{ chapter_id: string; repetition_ratio: number }>;
  const map = new Map<string, number>();
  for (const row of rows) {
    if (Number.isFinite(row.repetition_ratio)) {
      map.set(row.chapter_id, row.repetition_ratio);
    }
  }
  return map;
}

function readBetaAvgScoreMap(bookId: string, lineId: string): Map<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT chapter_id, scores_json
       FROM beta_reader_reports
       WHERE book_id = ? AND line_id = ? AND status = 'complete' AND scores_json IS NOT NULL
       ORDER BY updated_at DESC, created_at DESC`,
    )
    .all(bookId, lineId) as Array<{ chapter_id: string; scores_json: string }>;
  const map = new Map<string, number>();
  for (const row of rows) {
    if (map.has(row.chapter_id)) continue;
    try {
      const parsed = JSON.parse(row.scores_json) as Record<string, unknown>;
      const vals = ["hook", "pacing", "clarity", "emotion", "payoff", "ending"]
        .map((k) => Number(parsed[k]))
        .filter((v) => Number.isFinite(v));
      if (vals.length === 6) {
        const avg = vals.reduce((sum, v) => sum + v, 0) / 6;
        map.set(row.chapter_id, Math.round(avg * 100) / 100);
      }
    } catch {

    }
  }
  return map;
}

function readAiTraceScoreMap(bookId: string, lineId: string): Map<string, number> {
  const rows = getDb()
    .prepare(
      `SELECT chapter_id, score
       FROM ai_trace_reports
       WHERE book_id = ? AND line_id = ?
       ORDER BY updated_at DESC, created_at DESC`,
    )
    .all(bookId, lineId) as Array<{ chapter_id: string; score: number }>;
  const map = new Map<string, number>();
  for (const row of rows) {
    if (map.has(row.chapter_id)) continue;
    if (Number.isFinite(row.score)) {
      map.set(row.chapter_id, Number(row.score));
    }
  }
  return map;
}

export async function getStoryTimeline(
  bookId: string,
  lineId: string = MAIN_LINE,
  options: StoryTimelineOptions = {},
): Promise<StoryTimeline> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [framework, fsh, storyLines] = await Promise.all([
    readFramework(bookId, lineId),
    listForeshadowing(bookId, lineId),
    listStoryLines(bookId),
  ]);
  const mem = await loadMemory(bookId, framework, lineId);

  const wordCounts = readWordCountMap(bookId, lineId);
  const repetitionMap = readRepetitionRatioMap(bookId, lineId);
  const betaAvgMap = readBetaAvgScoreMap(bookId, lineId);
  const aiTraceMap = readAiTraceScoreMap(bookId, lineId);

  const memoryCountsByChapter = new Map<string, { counts: Record<string, number>; total: number }>();
  for (const record of mem.active) {
    const entry = memoryCountsByChapter.get(record.fromChapterId) ?? { counts: {}, total: 0 };
    entry.counts[record.category] = (entry.counts[record.category] ?? 0) + 1;
    entry.total += 1;
    memoryCountsByChapter.set(record.fromChapterId, entry);
  }

  const forkedLinesByChapter = new Map<string, string[]>();
  for (const line of storyLines) {
    if (!line.forkChapterId) continue;
    const list = forkedLinesByChapter.get(line.forkChapterId) ?? [];
    list.push(line.id);
    forkedLinesByChapter.set(line.forkChapterId, list);
  }

  const chapterOrderById = new Map<string, number>();
  const tracks: TimelineTrack[] = [];
  const visibleChapterIds = new Set<string>();
  const partFilter = options.partId?.trim() || null;

  let globalOrder = 0;
  for (const part of framework.parts) {
    const includePart = !partFilter || part.id === partFilter;
    const chapterNodes: TimelineChapterNode[] = [];

    for (const ch of part.chapters) {
      globalOrder += 1;
      chapterOrderById.set(ch.id, globalOrder);
      if (!includePart) continue;

      visibleChapterIds.add(ch.id);
      const forkedLineIds = forkedLinesByChapter.get(ch.id) ?? [];
      const memStat = memoryCountsByChapter.get(ch.id);
      chapterNodes.push({
        chapterId: ch.id,
        chapterNumber: globalOrder,
        title: ch.title,
        partId: part.id,
        partTitle: part.title,
        status: ch.status === "done" ? "done" : "draft",
        wordCount: wordCounts.get(ch.id) ?? 0,
        isForkPoint: forkedLineIds.length > 0,
        forkedLineIds,
        memoryEventCounts: memStat ? { ...memStat.counts } : {},
        memoryEventTotal: memStat?.total ?? 0,
        repetitionRatio: repetitionMap.get(ch.id) ?? null,
        betaAvgScore: betaAvgMap.get(ch.id) ?? null,
        aiTraceScore: aiTraceMap.get(ch.id) ?? null,
      });
    }

    if (includePart) {
      tracks.push({
        partId: part.id,
        partTitle: part.title,
        chapters: chapterNodes,
      });
    }
  }

  const foreshadowing: TimelineForeshadowingArc[] = fsh.items
    .filter((item) => {
      if (!partFilter) return true;
      return (
        visibleChapterIds.has(item.plantedChapterId) ||
        Boolean(item.plannedPayoffChapterId && visibleChapterIds.has(item.plannedPayoffChapterId)) ||
        Boolean(item.resolvedChapterId && visibleChapterIds.has(item.resolvedChapterId))
      );
    })
    .map((item) => ({
      id: item.id,
      title: item.title,
      plantedChapterId: item.plantedChapterId,
      plantedChapterNumber: item.plantedChapterNumber,
      plannedPayoffChapterId: item.plannedPayoffChapterId,
      plannedPayoffChapterNumber: item.plannedPayoffChapterNumber,
      resolvedChapterId: item.resolvedChapterId,
      resolvedChapterNumber: item.resolvedChapterNumber,
      status: item.status,
      overdue: item.overdue,
    }));

  const branches: TimelineLineBranch[] = storyLines.map((line) => ({
    id: line.id,
    name: line.name,
    sourceLineId: line.sourceLineId ?? null,
    forkChapterId: line.forkChapterId ?? null,
    forkChapterNumber:
      line.forkChapterId !== null && line.forkChapterId !== undefined
        ? (chapterOrderById.get(line.forkChapterId) ?? line.forkChapterNumber ?? null)
        : null,
    isCurrent: line.id === lineId,
  }));

  return {
    bookId,
    lineId,
    partId: partFilter,
    tracks,
    foreshadowing,
    branches,
  };
}
