import { getBookSettings, getBookTemplate, type BookSettings } from "./books.js";
import { chapterOutlineLines, type ChapterWritingGenre } from "./chapter-generation.js";
import type { GenreTemplate } from "./genres.js";
import { styleContextItems } from "./book-style.js";
import type { BuildContextOptions, Chapter, ContextCardOverride, ContextItemView, ContextPackageView, Framework, LoreCard, MemoryCategory } from "../../../shared/types.js";
import { getChapterWordCountsForLine, getContextSnapshot, getDb, saveContextSnapshot } from "../db.js";
import { AppError } from "../errors.js";
import { allChapters, chapterContext, readFramework } from "./framework.js";
import { getCard, listCards } from "./lore.js";
import { asOf, knowledgeAsOf, loadMemory } from "./memory.js";
import { normalizeKnowledgeTopic } from "./memory-state.js";
import { readChapterBody } from "./manuscript.js";
import { MAIN_LINE, readBookFile, withLineLock } from "./storage.js";
import { SCALE_BUDGETS, type CoverageInfo } from "../../../shared/scale.js";
import { requestContextSelectionWithCoverage } from "./archivist.js";
import { publish } from "./events.js";
import { selectContextForeshadowing } from "./foreshadowing.js";
import { getProjectedSeriesCards } from "./series.js";
import { listSources } from "./sources.js";

interface ExcludedCard {
  id: string;
  title: string;
}

export type ContextGroup = ContextItemView["group"] | "旧章片段";

export interface TrimmedContextItem {
  id: string;
  group: ContextGroup;
  title: string;
}

interface ContextDetails {
  notes: string[];
  excludedCards: ExcludedCard[];
  trimmedItems: TrimmedContextItem[];
  selectionPending: boolean;
  coverage: CoverageInfo;
}

const EMPTY_COVERAGE: CoverageInfo = {
  totalChapters: 0,
  consideredChapters: 0,
  omitted: 0,
  truncated: false,
  stage: "chapters",
};

export interface ContextView extends Omit<ContextPackageView, "items">, ContextDetails {
  items: ContextItem[];
}

export interface ContextItem {
  id: string;
  group: ContextGroup;
  title: string;

  summary: string;
  text: string;
  source: string;
  reason: string;
}

function oneLine(value: string, max = 58): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

export interface ContextPackage extends ContextDetails {
  chapterId: string;
  chapterTitle: string;
  chapterNumber: number;
  targetWords: number;
  items: ContextItem[];
  settings: BookSettings;

  writingGenre: ChapterWritingGenre;
  writingSources: { id: string; title: string }[];

  prompt: string;
}

const MAX_CHARS = 30_000;

const ALWAYS_CARD_REASON = "核心设定，每次写章都带";

function readContextOverrides(bookId: string, lineId: string, chapterId: string): Map<string, ContextCardOverride> {
  const rows = getDb().prepare(`
    SELECT card_id, decision FROM context_overrides WHERE book_id = ? AND line_id = ? AND chapter_id = ?
  `).all(bookId, lineId, chapterId) as unknown as Array<{ card_id: string; decision: ContextCardOverride }>;
  return new Map(rows.map((row) => [row.card_id, row.decision]));
}

export function setContextCardOverride(
  bookId: string,
  lineId: string,
  chapterId: string,
  cardId: string,
  decision: unknown,
): Promise<void> {
  if (decision !== null && decision !== "include" && decision !== "exclude") {
    throw new AppError("invalid_context_override", "请选择把资料卡带上、移出或恢复默认", 400);
  }
  return withLineLock(bookId, lineId, async () => {
    chapterContext(await readFramework(bookId, lineId), chapterId);
    await getCard(bookId, cardId, lineId);
    const db = getDb();
    if (decision === null) {
      db.prepare("DELETE FROM context_overrides WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND card_id = ?")
        .run(bookId, lineId, chapterId, cardId);
    } else {
      db.prepare(`
        INSERT INTO context_overrides (book_id, line_id, chapter_id, card_id, decision) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(book_id, line_id, chapter_id, card_id) DO UPDATE SET decision = excluded.decision
      `).run(bookId, lineId, chapterId, cardId, decision);
    }
    publish(bookId, "lore", { lineId, chapterId, cardId, contextOverride: true });
  });
}

function chapterOutlineText(
  chapter: Chapter,
  number: number,
  reason: string,
  source: string,
  template: GenreTemplate,
): ContextItem {
  return {
    id: chapter.id,
    group: "章纲",
    title: `第 ${number} 章 ${chapter.title}`,
    summary: oneLine(chapter.outline || chapter.emotion || chapter.title),
    text: chapterOutlineLines(chapter, number, template).join("\n"),
    source,
    reason,
  };
}

function memoryText(entry: {
  subject: string;
  aspect?: string;
  content: string;
  chapterNumber: number;
  category: MemoryCategory;
}): string {
  return `${entry.subject}：${entry.content}（从第 ${entry.chapterNumber} 章起）`;
}

function olderContextItem(chapter: Chapter, number: number, text: string, reason: string): ContextItem {
  return {
    id: chapter.id,
    group: "旧章片段",
    title: `第 ${number} 章 ${chapter.title}`,
    summary: oneLine(text),
    text,
    source: `第 ${number} 章正文`,
    reason,
  };
}

async function addEarlierContext(
  bookId: string,
  lineId: string,
  chapter: Chapter,
  older: readonly Chapter[],
  items: ContextItem[],
  maxChars: number,
): Promise<{ selectionPending: boolean; coverage: CoverageInfo }> {
  const done = older.map((entry, index) => ({ chapter: entry, number: index + 1 }))
    .filter((item) => item.chapter.status === "done");
  if (done.length === 0) {
    return { selectionPending: false, coverage: { ...EMPTY_COVERAGE } };
  }

  const remaining = Math.max(0, maxChars - items.reduce((sum, item) => sum + item.text.length, 0));
  const wordCounts = getChapterWordCountsForLine(bookId, lineId);
  let estimate = 0;
  const short = done.every(({ chapter: entry }) => {
    const count = wordCounts.get(entry.id);
    if (!count && done.length > 4) return false;
    estimate += count ? count.wordCount : 3_000;
    return estimate <= remaining;
  });

  if (short) {
    const earlier = await Promise.all(done.map(async ({ chapter: entry, number }) => {
      const body = await readChapterBody(bookId, entry.id, lineId);
      return { chapter: entry, number, text: body.text };
    }));
    const total = earlier.reduce((sum, item) => sum + item.text.length, 0);
    if (total <= remaining) {
      for (const item of earlier) {
        if (item.text.trim()) items.push(olderContextItem(item.chapter, item.number, item.text, "前文较短，带上整章原文"));
      }
      return {
        selectionPending: false,
        coverage: {
          totalChapters: done.length,
          consideredChapters: done.length,
          omitted: 0,
          truncated: false,
          stage: "chapters",
        },
      };
    }
  }

  const selected = requestContextSelectionWithCoverage(bookId, lineId, chapter, done.map((item) => item.chapter));
  if (!selected) {
    const hierarchical = done.length > SCALE_BUDGETS.hierarchicalThresholdChapters;
    return {
      selectionPending: true,
      coverage: {
        totalChapters: done.length,
        consideredChapters: 0,
        ...(hierarchical ? { shards: Math.ceil(done.length / SCALE_BUDGETS.blockSummarySize) } : {}),
        omitted: done.length,
        truncated: false,
        stage: hierarchical ? "parts" : "chapters",
      },
    };
  }
  for (const excerpt of selected.selection) {
    const source = done.find((item) => item.chapter.id === excerpt.chapterId);
    if (source) items.push(olderContextItem(source.chapter, source.number, excerpt.text, excerpt.reason));
  }
  return { selectionPending: false, coverage: { ...selected.coverage } };
}

function parseLeadingChapterNumber(title: string): number {
  const match = /^第\s*(\d+)\s*章/.exec(title.trim());
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

function isUnsetStylePlaceholder(item: ContextItem): boolean {
  const text = item.text.trim();
  if (!text) return true;
  return (
    text === "尚未设置范文和风格说明。" ||
    text === "当前没有禁用词。" ||
    text === "尚未设置写作偏好。"
  );
}

export interface WriterPromptInput {
  items: readonly ContextItem[];
  notes?: readonly string[];
  chapterCharacters?: readonly string[];
  previousChapterId?: string;
  genreId?: string;
}

export function formatWriterPrompt(input: WriterPromptInput): string {
  const { items, notes = [], chapterCharacters = [], previousChapterId, genreId = "novel" } = input;
  const novel = genreId === "novel";
  const styleIds = new Set(["book-style", "book-banned-words", "book-preferences"]);
  const styleItems: ContextItem[] = [];
  const overviewItems: ContextItem[] = [];
  const loreItems: ContextItem[] = [];
  const memoryItems: ContextItem[] = [];
  const earlierItems: ContextItem[] = [];
  const lookaheadItems: ContextItem[] = [];
  const previousItems: ContextItem[] = [];
  const currentTaskItems: ContextItem[] = [];

  for (const item of items) {
    if (item.group === "书") {
      if (styleIds.has(item.id)) {
        if (!isUnsetStylePlaceholder(item)) styleItems.push(item);
      } else {
        overviewItems.push(item);
      }
      continue;
    }
    if (item.group === "资料卡") {
      loreItems.push(item);
      continue;
    }
    if (item.group === "记忆本") {
      memoryItems.push(item);
      continue;
    }
    if (item.group === "旧章片段") {
      if (previousChapterId && item.id === previousChapterId) continue;
      earlierItems.push(item);
      continue;
    }
    if (item.group === "上一章") {
      previousItems.push(item);
      continue;
    }
    if (item.group === "章纲") {
      if (item.reason === "本章章纲") {
        currentTaskItems.push(item);
      } else {
        lookaheadItems.push(item);
      }
    }
  }

  const sections: string[] = [];
  const uniqueNotes = [...new Set(notes.filter((note) => note.trim().length > 0))];
  const headerLines = [
    "以下是这一章写作要用到的材料。只依据这些材料写，不要编造材料以外的人名和设定。",
    ...uniqueNotes.map((note) => `（${note}）`),
  ];
  sections.push(headerLines.join("\n"));

  if (styleItems.length > 0) {
    sections.push(
      [
        "## 一、文风与表达习惯",
        ...styleItems.map((item) => `【${item.title}】\n${item.text}`),
      ].join("\n\n"),
    );
  }

  const alwaysLore = loreItems.filter((item) => item.reason === ALWAYS_CARD_REASON);
  const foreshadowingItems = loreItems.filter((item) => item.id.startsWith("fsh_"));
  const otherLore = loreItems.filter((item) => item.reason !== ALWAYS_CARD_REASON && !item.id.startsWith("fsh_"));
  const backgroundBlocks = [
    ...overviewItems.map((item) => `【全书概览 · ${item.title}】\n${item.text}`),
    ...[...alwaysLore, ...otherLore].map((item) => `【资料卡 · ${item.title}】\n${item.text}`),
    ...foreshadowingItems.map((item) => `【${item.source} · ${item.title}（${item.reason}）】\n${item.text}`),
  ];
  if (backgroundBlocks.length > 0) {
    sections.push([novel ? "## 二、故事背景与核心设定" : "## 二、全书背景与参考材料", ...backgroundBlocks].join("\n\n"));
  }

  if (memoryItems.length > 0) {
    const appearing = new Set(chapterCharacters.filter(Boolean));
    const grouped = new Map<string, ContextItem[]>();
    for (const item of memoryItems) {
      const list = grouped.get(item.title) ?? [];
      list.push(item);
      grouped.set(item.title, list);
    }
    const isAppearingSubject = (subject: string) =>
      appearing.has(subject) || subject.split(/[与和]/).some((part) => appearing.has(part));
    const subjectPriority = (subject: string) => {
      if (subject === "人物认知边界（防提前知情）") return 3;
      if (subject.startsWith("出场角色已知信息")) return 2;
      return isAppearingSubject(subject) ? 0 : 1;
    };
    const subjects = [...grouped.keys()].sort((a, b) => subjectPriority(a) - subjectPriority(b));
    const memoryBlocks = subjects.map((subject) => {
      const lines = grouped.get(subject)!.map((item) =>
        isKnowledgeContextItem(item) ? item.text : `- ${item.text}`,
      );
      return `【${subject}】\n${lines.join("\n")}`;
    });
    sections.push(
      [
        novel ? "## 三、前情记忆与人物现状" : "## 三、前文记录与现状",
        novel ? "以下是到上一章为止仍然成立的状态、关系与物品归属；只在本章剧情自然推进到相关人物或物件时体现，不要生硬罗列或剧透。" : "只在本节相关处使用仍然成立的记录，不重复罗列。",
        ...memoryBlocks,
      ].join("\n\n"),
    );
  }

  if (earlierItems.length > 0) {
    const sortedEarlier = [...earlierItems].sort(
      (a, b) => parseLeadingChapterNumber(a.title) - parseLeadingChapterNumber(b.title),
    );
    sections.push(
      [
        "## 四、相关前文回顾",
        ...sortedEarlier.map((item) => `【${item.title}】（${item.reason}）\n${item.text}`),
      ].join("\n\n"),
    );
  }

  if (lookaheadItems.length > 0) {
    const sortedLookahead = [...lookaheadItems].sort(
      (a, b) => parseLeadingChapterNumber(a.title) - parseLeadingChapterNumber(b.title),
    );
    sections.push(
      [
        "## 五、后续走向参考（防剧透隔离）",
        novel ? "以下仅用于把握后续铺垫与伏笔方向；本章绝对不要提前写出、也不要挑明后面章节才会发生的情节：" : "以下只用于保持结构连贯，不要在本节抢写后文的材料或结论：",
        ...sortedLookahead.map((item) => `【${item.title}】\n${item.text}`),
      ].join("\n\n"),
    );
  }

  if (previousItems.length > 0) {
    sections.push(
      [
        "## 六、上一章正文",
        novel ? "紧接着上一章末尾的场景、情绪与时间线往下写：" : "承接上文未尽的线索，不重复上一节的内容：",
        ...previousItems.map((item) => `【${item.title}】\n${item.text}`),
      ].join("\n\n"),
    );
  }

  if (currentTaskItems.length > 0) {
    sections.push(
      [
        "## 七、本章写作任务（核心焦点）",
        ...currentTaskItems.map((item) => item.text),
      ].join("\n\n"),
    );
  }

  return sections.join("\n\n");
}

function isKnowledgeContextItem(item: ContextItem): boolean {
  return item.id === "knowledge-known" || item.id === "knowledge-boundary";
}

function resolveAppearingCharacters(
  chapter: Chapter,
  cards: readonly LoreCard[],
  characterCategory: string | null,
): {
  displayNames: string[];
  canonicals: Set<string>;
  allNames: Set<string>;
  canonicalOf: (name: string) => string;
} {
  const charCards = characterCategory
    ? cards.filter((card) => card.category === characterCategory)
    : [];
  const aliasToCanonical = new Map<string, string>();
  for (const card of charCards) {
    aliasToCanonical.set(card.name, card.name);
    for (const alias of card.aliases) {
      if (alias.trim()) aliasToCanonical.set(alias.trim(), card.name);
    }
  }
  const canonicalOf = (name: string) => aliasToCanonical.get(name.trim()) ?? name.trim();

  const outlineBlob = `${chapter.outline}\n${chapter.emotion}`;
  const displayNames: string[] = [];
  const canonicals = new Set<string>();
  const allNames = new Set<string>();
  const seenDisplay = new Set<string>();

  const addName = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    allNames.add(clean);
    const canon = canonicalOf(clean);
    canonicals.add(canon);
    allNames.add(canon);
    if (!seenDisplay.has(canon)) {
      seenDisplay.add(canon);
      displayNames.push(canon);
    }
  };

  for (const name of chapter.characters) addName(name);

  for (const card of charCards) {
    const names = [card.name, ...card.aliases.map((a) => a.trim()).filter(Boolean)];
    const hitInCharacters = names.some((n) => chapter.characters.includes(n));
    const hitInOutline = names.some((n) => outlineBlob.includes(n));
    if (hitInCharacters || hitInOutline) {
      addName(card.name);
      for (const alias of names) allNames.add(alias);
    }
  }

  return { displayNames, canonicals, allNames, canonicalOf };
}

export async function buildContext(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
  wordsOverride?: number,
  options?: BuildContextOptions,
): Promise<ContextPackage> {
  const book = await readBookFile(bookId, lineId);
  const settings = await getBookSettings(bookId, lineId);
  const template = await getBookTemplate(bookId, lineId);
  const targetWords = wordsOverride ?? settings.targetWords;
  const framework: Framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework);
  const index = chapters.findIndex((item) => item.id === chapterId);
  const found = chapterContext(framework, chapterId);
  if (index < 0) {
    throw new AppError("chapter_not_found", "这一章不在框架里", 404);
  }
  const chapter = found.chapter;
  const items: ContextItem[] = styleContextItems(settings);
  const notes: string[] = [];
  const excludedCards: ExcludedCard[] = [];

  items.push({
    id: book.id,
    group: "书",
    title: book.title,
    summary: oneLine(book.synopsis),
    text: `书名：${book.title}\n一句梗概：${book.synopsis}\n文体：${template.name}\n目标字数：约 ${targetWords} 字`,
    source: "书的资料",
    reason: "这本书的基本信息与本章目标字数",
  });

  const cards: LoreCard[] = await listCards(bookId, lineId);
  const sharedCards = getProjectedSeriesCards(bookId, cards).filter(
    (card) => !card.overriddenByLocalCardId,
  );
  const allLoreForCharacters: LoreCard[] = [...cards, ...sharedCards];

  if (index > 0) {
    try {
      const memory = await loadMemory(bookId, framework, lineId);
      if (memory.corruptLines.length > 0) {
        notes.push(`记忆本有 ${memory.corruptLines.length} 行记录格式损坏已跳过，其余有效记忆继续生效`);
      }
      const latest = asOf(framework, memory.all, index);
      for (const entry of latest) {
        items.push({
          id: entry.recordId,
          group: "记忆本",
          title: entry.subject,
          summary: oneLine(entry.content),
          text: memoryText(entry),
          source: `第 ${entry.chapterNumber} 章原文`,
          reason: `${entry.category}（${entry.aspect}），到上一章为止的最新状态`,
        });
      }

      if (template.knowledgeTrackingEnabled) {
        const knowledgeEntries = knowledgeAsOf(framework, memory.all, index);
        if (knowledgeEntries.length > 0) {
          const appearing = resolveAppearingCharacters(chapter, allLoreForCharacters, template.characterCategory);
          const isAppearing = (subject: string) =>
            appearing.allNames.has(subject.trim()) ||
            appearing.canonicals.has(appearing.canonicalOf(subject));
          const topicKey = (entry: (typeof knowledgeEntries)[number]) =>
            normalizeKnowledgeTopic(entry.knowledgeTopic ?? entry.content);

          const knownToAppearing = knowledgeEntries.filter((entry) => isAppearing(entry.subject));
          const appearingTopics = new Set(knownToAppearing.map(topicKey));

          if (knownToAppearing.length > 0) {
            const knownLines = knownToAppearing.map(
              (entry) => `- ${entry.subject}（自第 ${entry.chapterNumber} 章起）：${entry.content}`,
            );
            items.push({
              id: "knowledge-known",
              group: "记忆本",
              title: `出场角色已知信息（第 ${index + 1} 章前）`,
              summary: oneLine(knownLines.join("；")),
              text: knownLines.join("\n"),
              source: "记忆本 · 知情记录",
              reason: "本章出场角色此前已确认得知的事实，写作时需保持认知连贯",
            });
          }

          const secretCandidates = knowledgeEntries
            .filter((entry) => !isAppearing(entry.subject) && !appearingTopics.has(topicKey(entry)))
            .sort(
              (a, b) =>
                b.chapterNumber - a.chapterNumber ||
                b.createdAt.localeCompare(a.createdAt) ||
                b.id.localeCompare(a.id),
            )
            .slice(0, 6);

          if (secretCandidates.length > 0) {
            const holders = [...new Set(secretCandidates.map((entry) => entry.subject))].join("、");
            const uninformed = appearing.displayNames.length > 0
              ? appearing.displayNames.join("、")
              : "其他未获知情记录的角色";
            const boundaryLines = [
              `以下信息目前仅有【${holders}】知情，本章出场角色【${uninformed}】尚未得知，严禁在对话或心理中提前显露：`,
              ...secretCandidates.map(
                (entry) => `- ${entry.subject}（自第 ${entry.chapterNumber} 章起得知）：${entry.content}`,
              ),
            ];
            items.push({
              id: "knowledge-boundary",
              group: "记忆本",
              title: "人物认知边界（防提前知情）",
              summary: oneLine(`仅【${holders}】知情，【${uninformed}】尚未得知`),
              text: boundaryLines.join("\n"),
              source: "记忆本 · 知情记录",
              reason: "防止未得知秘密的出场角色提前显露未知信息",
            });
          }
        }
      }
    } catch (error) {
      notes.push(
        error instanceof AppError
          ? `记忆本不可用：${error.message}`
          : "记忆本不可用：读取时出错了，这一章只按资料卡和上一章原文写",
      );
    }
  }

  const overrides = readContextOverrides(bookId, lineId, chapterId);
  for (const card of cards) {
    const decision = overrides.get(card.id);
    const title = `${card.name}（${card.category}）`;
    if (decision === "exclude") {
      excludedCards.push({ id: card.id, title });
      continue;
    }
    const named =
      chapter.characters.some((name) => name === card.name || card.aliases.includes(name)) ||
      [card.name, ...card.aliases].some((name) => name && (chapter.outline + chapter.emotion).includes(name));
    const always = card.bring === "always";
    if (decision !== "include" && (card.bring === "never" || (!always && !named))) continue;
    items.push({
      id: card.id,
      group: "资料卡",
      title,
      summary: oneLine(card.summary),
      text: `${card.name}：${card.summary}\n${card.detail}`,
      source: `资料库 · ${card.category}`,
      reason: always ? ALWAYS_CARD_REASON : decision === "include" ? "你为本章手动添加" : "本章章纲提到了它",
    });
  }

  for (const card of sharedCards) {
    const decision = overrides.get(card.id);
    const title = `${card.name}（${card.category}）〔系列共享〕`;
    if (decision === "exclude") {
      excludedCards.push({ id: card.id, title });
      continue;
    }
    const named =
      chapter.characters.some((name) => name === card.name || card.aliases.includes(name)) ||
      [card.name, ...card.aliases].some((name) => name && (chapter.outline + chapter.emotion).includes(name));
    const always = card.bring === "always";
    if (decision !== "include" && (card.bring === "never" || (!always && !named))) continue;
    items.push({
      id: card.id,
      group: "资料卡",
      title,
      summary: oneLine(card.summary),
      text: `${card.name}：${card.summary}\n${card.detail}`,
      source: `系列共享 · ${card.seriesName} · ${card.category}`,
      reason: always ? ALWAYS_CARD_REASON : decision === "include" ? "你为本章手动添加" : "本章章纲提到了它",
    });
  }

  const fshContext = await selectContextForeshadowing(bookId, lineId, framework, chapterId, settings.lookahead);
  for (const entry of fshContext.items) {
    const fshLines = [
      `${entry.label}：${entry.title}`,
      entry.plantedChapterNumber ? `埋设于：第 ${entry.plantedChapterNumber} 章` : "埋设章已从目录移除",
      ...(entry.plannedPayoffChapterNumber ? [`计划回收于：第 ${entry.plannedPayoffChapterNumber} 章`] : []),
      ...(entry.overdue ? [`提醒：已超期 ${entry.overdueChapters} 章未回收`] : []),
      ...(entry.content ? [`说明：${entry.content}`] : []),
    ];
    items.push({
      id: entry.id,
      group: "资料卡",
      title: `${entry.label} · ${entry.title}`,
      summary: oneLine(entry.content || entry.title),
      text: fshLines.join("\n"),
      source: `未回收${entry.label}`,
      reason: entry.overdue
        ? `已超期 ${entry.overdueChapters} 章`
        : entry.withinPayoffWindow
          ? "即将到达回收窗口"
          : "已埋设待呼应",
    });
  }

  const sourceList = template.sourceTrackingEnabled ? await listSources(bookId, lineId) : undefined;
  const sources = sourceList?.enabled ? sourceList.sources.slice(0, 12) : [];
  if (sources.length) {
    for (const src of sources) {
      const textParts = [
        `信源标题：${src.title}`,
        `来源/渠道：${src.origin || "未填写"}`,
        src.occurredAt ? `发生时间：${src.occurredAt}` : "",
        src.summary ? `摘要：${src.summary}` : "",
        src.content ? `详情：\n${src.content.slice(0, 1000)}` : "",
      ].filter(Boolean);
      items.push({
        id: src.id,
        group: "资料卡",
        title: `信源 · ${src.title}`,
        summary: oneLine(src.summary || src.content || src.title),
        text: textParts.join("\n"),
        source: "纪实信源台账",
        reason: "纪实依据与访谈记录，写作需优先对齐，无依据处请标明推测",
      });
    }
  }

  const lookahead = chapters.slice(index, index + settings.lookahead + 1);
  lookahead.forEach((item, offset) => {
    const number = index + offset + 1;
    items.push(
      chapterOutlineText(
        item,
        number,
        offset === 0 ? "本章章纲" : `后续第 ${number} 章的章纲（防剧透，只看这么多）`,
        "框架",
        template,
      ),
    );
  });

  if (index > 0) {
    const previous = chapters[index - 1]!;
    const content = await readChapterBody(bookId, previous.id, lineId);
    if (content.text.trim()) {
      items.push({
        id: previous.id,
        group: "上一章",
        title: `第 ${index} 章 ${previous.title}（原文）`,
        summary: oneLine(content.text),
        text: content.text,
        source: `第 ${index} 章正文`,
        reason: "上一章原文，接着它的结尾写",
      });
    } else if (
      options?.pendingPreviousChapterDraft &&
      options.pendingPreviousChapterDraft.text.trim() &&
      (!options.pendingPreviousChapterDraft.chapterId ||
        options.pendingPreviousChapterDraft.chapterId === previous.id)
    ) {
      const draft = options.pendingPreviousChapterDraft;
      const draftNumber = draft.chapterNumber || index;
      const label = `上一章（第 ${draftNumber} 章未采纳连写草稿，待你采纳）`;
      items.push({
        id: draft.chapterId || previous.id,
        group: "上一章",
        title: label,
        summary: oneLine(draft.text),
        text: draft.text,
        source: label,
        reason: "上一章正文尚空，先引用本批连写刚生成的未采纳草稿作衔接上文，待你最终采纳",
      });
    }
  }

  const earlierResult = await addEarlierContext(bookId, lineId, chapter, chapters.slice(0, Math.max(0, index - 1)), items, settings.contextLimit);
  const selectionPending = earlierResult.selectionPending;
  if (selectionPending) notes.push("精选未完成");
  const topNotes = [...notes];
  const trimmedItems = trimContextToBudget(items, notes, settings.contextLimit);
  const trimmedEarlier = trimmedItems.filter((item) => item.group === "旧章片段").length;
  const coverage: CoverageInfo = {
    ...earlierResult.coverage,
    ...(trimmedEarlier > 0 ? { truncated: true } : {}),
  };
  const overflow = notes.find((note) => note.startsWith("必带内容已超过上限"));
  if (overflow) topNotes.unshift(overflow);

  const prompt = formatWriterPrompt({
    items,
    notes: topNotes,
    genreId: template.id,
    chapterCharacters: chapter.characters,
    previousChapterId: index > 0 ? chapters[index - 1]?.id : undefined,
  });

  return {
    chapterId: chapter.id,
    chapterTitle: chapter.title,
    chapterNumber: index + 1,
    targetWords,
    items,
    settings,
    writingGenre: { id: template.id, name: template.name, sourceTrackingEnabled: template.sourceTrackingEnabled },
    writingSources: sources.filter(src => items.some(item => item.group === "资料卡" && item.id === src.id)).map(({ id, title }) => ({ id, title })),
    prompt,
    notes,
    excludedCards,
    trimmedItems,
    selectionPending,
    coverage,
  };
}

export function trimContextToBudget(
  items: ContextItem[],
  notes: string[],
  maxChars = MAX_CHARS,
): TrimmedContextItem[] {
  let total = items.reduce((sum, item) => sum + item.text.length, 0);
  const removed = new Set<ContextItem>();
  const trimmed: TrimmedContextItem[] = [];
  const passes: Array<{
    group: ContextGroup;
    match: (item: ContextItem) => boolean;
    label: string;
  }> = [
    { group: "旧章片段", match: (item) => item.group === "旧章片段", label: "旧章片段" },
    {
      group: "记忆本",
      match: (item) => item.group === "记忆本" && item.id === "knowledge-boundary",
      label: "记忆本知情边界",
    },
    {
      group: "记忆本",
      match: (item) => item.group === "记忆本" && item.id === "knowledge-known",
      label: "记忆本已知信息",
    },
    {
      group: "记忆本",
      match: (item) => item.group === "记忆本" && !isKnowledgeContextItem(item),
      label: "记忆本里较早的记录",
    },
    {
      group: "资料卡",
      match: (item) => item.group === "资料卡" && item.reason !== ALWAYS_CARD_REASON,
      label: "资料卡",
    },
  ];
  for (const pass of passes) {
    for (const item of items) {
      if (total <= maxChars) break;
      if (removed.has(item) || !pass.match(item)) continue;
      total -= item.text.length;
      removed.add(item);
      trimmed.push({ id: item.id, group: pass.group, title: item.title });
      notes.push(`${pass.label}被裁掉了：${item.title}`);
    }
  }
  if (removed.size > 0) {
    const retained = items.filter((item) => !removed.has(item));
    items.splice(0, items.length, ...retained);
  }
  if (total > maxChars) notes.push("必带内容已超过上限，其他材料都被裁掉了");
  return trimmed;
}

export interface ContextSnapshot extends Partial<ContextDetails> {
  chapterId: string;
  chapterTitle: string;
  chapterNumber: number;
  targetWords: number;
  items: ContextItem[];
  createdAt: string;
  reviewSettings?: Pick<BookSettings, "reviewStrictness" | "repeatWindow" | "bannedWords">;
}

export async function saveSnapshot(
  bookId: string,
  lineId: string,
  proposalId: string,
  packageOf: ContextPackage,
): Promise<void> {
  saveSnapshotSync(bookId, lineId, proposalId, packageOf);
}

export function saveSnapshotSync(
  bookId: string,
  lineId: string,
  proposalId: string,
  packageOf: ContextPackage,
): void {
  const snapshot: ContextSnapshot = {
    chapterId: packageOf.chapterId,
    chapterTitle: packageOf.chapterTitle,
    chapterNumber: packageOf.chapterNumber,
    targetWords: packageOf.targetWords,
    items: packageOf.items,
    reviewSettings: {
      reviewStrictness: packageOf.settings.reviewStrictness,
      repeatWindow: packageOf.settings.repeatWindow,
      bannedWords: packageOf.settings.bannedWords,
    },
    notes: packageOf.notes,
    excludedCards: packageOf.excludedCards,
    trimmedItems: packageOf.trimmedItems,
    selectionPending: packageOf.selectionPending,
    coverage: packageOf.coverage,
    createdAt: new Date().toISOString(),
  };
  saveContextSnapshot({
    proposalId,
    bookId,
    lineId,
    chapterId: packageOf.chapterId,
    payloadJson: JSON.stringify(snapshot),
  });
}

function snapshotView(packageJson: string): ContextSnapshot | null {
  try {
    const parsed = JSON.parse(packageJson) as ContextSnapshot;
    if (!Array.isArray(parsed.items)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getStoredContext(
  bookId: string, lineId: string, chapterId: string, proposalId: string,
): ContextSnapshot {
  const snapshot = getContextSnapshot(proposalId);
  if (!snapshot) {
    throw new AppError("snapshot_not_found", "没有找到这一版草稿的资料包", 404);
  }
  if (snapshot.bookId !== bookId || snapshot.lineId !== lineId || snapshot.chapterId !== chapterId) {
    throw new AppError(
      "snapshot_not_found",
      "这一版草稿不属于当前这本书的这一章，看不到它的资料包",
      404,
    );
  }
  const parsed = snapshotView(snapshot.payloadJson);
  if (!parsed) throw new AppError("snapshot_corrupt", "这一版草稿的资料包读不了", 500);
  return parsed;
}

export function copyContextSnapshot(
  bookId: string, lineId: string, chapterId: string, sourceProposalId: string, newProposalId: string,
): void {
  const source = getStoredContext(bookId, lineId, chapterId, sourceProposalId);
  saveContextSnapshot({
    proposalId: newProposalId,
    bookId, lineId, chapterId,
    payloadJson: JSON.stringify({ ...source, createdAt: new Date().toISOString() }),
  });
}

export async function getContextView(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
  proposalId: string | null = null,
  wordsOverride?: number,
): Promise<ContextView> {
  if (proposalId) {
    const parsed = getStoredContext(bookId, lineId, chapterId, proposalId);
    return {
      chapterId: parsed.chapterId,
      chapterTitle: parsed.chapterTitle,
      chapterNumber: parsed.chapterNumber,
      targetWords: parsed.targetWords,
      items: parsed.items,
      notes: parsed.notes ?? [],
      excludedCards: parsed.excludedCards ?? [],
      trimmedItems: parsed.trimmedItems ?? [],
      selectionPending: parsed.selectionPending ?? false,
      coverage: parsed.coverage ?? { ...EMPTY_COVERAGE },
      snapshotOf: proposalId,
      createdAt: parsed.createdAt,
      note: ["这是写这一版草稿时实际用的资料包，之后改了资料也不会变。", ...parsed.notes ?? []].join("；"),
    };
  }
  const current = await buildContext(bookId, chapterId, lineId, wordsOverride);
  return {
    chapterId: current.chapterId,
    chapterTitle: current.chapterTitle,
    chapterNumber: current.chapterNumber,
    targetWords: current.targetWords,
    items: current.items,
    notes: current.notes,
    excludedCards: current.excludedCards,
    trimmedItems: current.trimmedItems,
    selectionPending: current.selectionPending,
    coverage: current.coverage,
    snapshotOf: null,
    createdAt: null,
    note:
      current.notes.length > 0
        ? current.notes.join("；")
        : "这是下一次写这一章会带的材料。每条都写了来源和为什么带。",
  };
}
