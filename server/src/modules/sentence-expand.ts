import { randomBytes } from "node:crypto";
import type { BringMode } from "../../../shared/types.js";
import {
  getSentenceExpansion,
  insertSentenceExpansion,
  updateSentenceExpansion,
  type SentenceExpansionRow,
} from "../db.js";
import { AppError } from "../errors.js";
import { AiError, complete, isConfigured, streamComplete, type ChatMessage } from "./ai.js";
import { createBookRecord, getBookSummary } from "./books.js";
import { newId, writeFramework } from "./framework.js";
import { getTemplate, normalizeGenreSnapshot, NOVEL_TEMPLATE, type GenreTemplate } from "./genres.js";
import { createCard, loreCardPath } from "./lore.js";
import { locateQuote, normalizeChapterText, writeChapterBody } from "./manuscript.js";
import { addMemoryRecord, MEMORY_FILE } from "./memory.js";
import { commitBook, MAIN_LINE, withLineLock } from "./storage.js";
import { extractJson } from "./writing.js";

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export interface SentenceExpandCard {
  id: string;
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliases: string[];
  bring: BringMode;
}

export interface SentenceExpandMemory {
  category: string;
  subject: string;
  content: string;
  quote: string;
}

export interface SentenceExpandVersion {
  version: number;
  chapterTitle: string;
  chapterText: string;
  cards: SentenceExpandCard[];
  createdAt: string;
}

export interface SentenceExpandView {
  id: string;
  status: "streaming" | "ready" | "error" | "adopted";
  sentence: string;
  genreId: string;
  template: GenreTemplate;
  bookTitle: string;
  synopsis: string;
  chapterTitle: string;
  chapterText: string;
  cards: SentenceExpandCard[];
  versions: SentenceExpandVersion[];
  error: string | null;
  bookId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SentenceExpandStreamEvent {
  type: "snapshot" | "delta" | "done" | "error";
  data: Record<string, unknown>;
}

const META_MARKER = "---设定推断---";
type StreamListener = (event: SentenceExpandStreamEvent) => void;
const listeners = new Map<string, Set<StreamListener>>();

function emitExpansionEvent(id: string, event: SentenceExpandStreamEvent): void {
  const subs = listeners.get(id);
  if (!subs) return;
  for (const listener of subs) {
    try {
      listener(event);
    } catch {

    }
  }
}

export function subscribeSentenceExpansion(
  id: string,
  listener: StreamListener,
): { initial: SentenceExpandView; unsubscribe: () => void } {
  const initial = getSentenceExpansionView(id);
  const set = listeners.get(id) ?? new Set<StreamListener>();
  set.add(listener);
  listeners.set(id, set);
  return {
    initial,
    unsubscribe: () => {
      const current = listeners.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) listeners.delete(id);
    },
  };
}

function parseJsonSafe<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toView(row: SentenceExpansionRow): SentenceExpandView {
  const parsedTemplate = normalizeGenreSnapshot(parseJsonSafe(row.template_json, null));
  const template = parsedTemplate ?? getTemplate(row.genre_id || NOVEL_TEMPLATE.id);
  const cards = parseJsonSafe<SentenceExpandCard[]>(row.cards_json, []);
  const versions = parseJsonSafe<SentenceExpandVersion[]>(row.versions_json, []);
  return {
    id: row.id,
    status: (row.status as SentenceExpandView["status"]) || "ready",
    sentence: row.sentence,
    genreId: row.genre_id,
    template,
    bookTitle: row.book_title,
    synopsis: row.synopsis,
    chapterTitle: row.chapter_title,
    chapterText: row.chapter_text,
    cards: Array.isArray(cards) ? cards : [],
    versions: Array.isArray(versions) ? versions : [],
    error: row.error,
    bookId: row.book_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getSentenceExpansionView(id: string): SentenceExpandView {
  if (!/^sexp_[a-z0-9]{6,32}$/.test(id)) {
    throw new AppError("expansion_not_found", "找不到这次随句扩写记录", 404);
  }
  const row = getSentenceExpansion(id);
  if (!row) throw new AppError("expansion_not_found", "找不到这次随句扩写记录", 404);
  return toView(row);
}

function splitStreamPreview(rawText: string): {
  bookTitle?: string;
  chapterTitle?: string;
  chapterBody: string;
  markerReached: boolean;
} {
  const normalized = rawText.replace(/\r\n?/g, "\n");
  const markerIndex = normalized.indexOf(META_MARKER);
  const markerReached = markerIndex >= 0;
  let bodyPart = markerReached ? normalized.slice(0, markerIndex) : normalized;

  if (!markerReached) {
    for (let len = Math.min(META_MARKER.length - 1, bodyPart.length); len >= 2; len -= 1) {
      if (META_MARKER.startsWith(bodyPart.slice(-len))) {
        bodyPart = bodyPart.slice(0, -len);
        break;
      }
    }
  }

  let bookTitle: string | undefined;
  let chapterTitle: string | undefined;
  const lines = bodyPart.split("\n");
  let skip = 0;
  for (let i = 0; i < Math.min(4, lines.length); i += 1) {
    const line = lines[i]!.trim();
    if (!line && skip === i) {
      skip += 1;
      continue;
    }
    const bookMatch = /^书名[：:]\s*(.+)$/.exec(line);
    if (bookMatch) {
      bookTitle = bookMatch[1]!.replace(/[《》]/g, "").trim().slice(0, 60);
      skip = i + 1;
      continue;
    }
    const chapMatch = /^(?:章名|第\s*1\s*[章篇则节]标题|标题)[：:]\s*(.+)$/.exec(line);
    if (chapMatch) {
      chapterTitle = chapMatch[1]!.trim().slice(0, 60);
      skip = i + 1;
      continue;
    }
    break;
  }

  const chapterBody = lines.slice(skip).join("\n").replace(/^\n+/, "");
  return { bookTitle, chapterTitle, chapterBody, markerReached };
}

function normalizeExpandedCards(
  rawCards: unknown,
  template: GenreTemplate,
): SentenceExpandCard[] {
  if (!Array.isArray(rawCards)) return [];
  const categories = template.loreCategories;
  const fallbackCat = template.characterCategory ?? categories[0] ?? "人物";
  const out: SentenceExpandCard[] = [];
  const seenNames = new Set<string>();
  for (const item of rawCards) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = cleanText(typeof obj.name === "string" ? obj.name : "").slice(0, 40);
    if (!name || seenNames.has(name)) continue;
    seenNames.add(name);
    const rawCat = typeof obj.category === "string" ? obj.category.trim() : "";
    const category = categories.includes(rawCat)
      ? rawCat
      : rawCat.includes("人") && template.characterCategory
        ? template.characterCategory
        : categories[out.length % categories.length] ?? fallbackCat;
    const summary = cleanText(typeof obj.summary === "string" ? obj.summary : "").slice(0, 120) || `${name}的初始设定`;
    const detail = cleanText(typeof obj.detail === "string" ? obj.detail : "").slice(0, 2000) || summary;
    const bring: BringMode = obj.bring === "mentioned" || obj.bring === "never" ? obj.bring : "always";
    const aliases = Array.isArray(obj.aliases)
      ? obj.aliases.map((a) => (typeof a === "string" ? a.trim().slice(0, 20) : "")).filter(Boolean).slice(0, 5)
      : [];
    out.push({
      id: typeof obj.id === "string" && obj.id ? obj.id : `draft_card_${randomBytes(4).toString("hex")}`,
      category,
      name,
      summary,
      detail,
      aliases,
      bring,
    });
  }
  return out;
}

function fallbackInferredCards(sentence: string, chapterBody: string, template: GenreTemplate): SentenceExpandCard[] {
  const charCat = template.characterCategory ?? template.loreCategories[0] ?? "人物";
  const bgCat = template.loreCategories.find((c) => c !== charCat) ?? charCat;
  const conflictCat = template.loreCategories.find((c) => c !== charCat && c !== bgCat) ?? bgCat;
  const firstLine = chapterBody.split(/\n+/).find((line) => line.trim())?.trim() ?? sentence;
  return [
    {
      id: `draft_card_${randomBytes(4).toString("hex")}`,
      category: charCat,
      name: "主角",
      summary: "从开篇场景中走出的核心人物。",
      detail: `由开篇句子「${sentence.slice(0, 60)}」引出的主角与核心动机，可在下方或采纳前直接修改姓名与设定。`,
      aliases: [],
      bring: "always",
    },
    {
      id: `draft_card_${randomBytes(4).toString("hex")}`,
      category: bgCat,
      name: "开篇背景与场域",
      summary: firstLine.slice(0, 60),
      detail: `故事起步时的时间、空间与环境前提：${sentence.slice(0, 120)}`,
      aliases: [],
      bring: "always",
    },
    {
      id: `draft_card_${randomBytes(4).toString("hex")}`,
      category: conflictCat,
      name: "初始核心动机",
      summary: "推动第 1 章展开的核心驱动力与冲突起点。",
      detail: `围绕「${sentence.slice(0, 80)}」展开的初始悬念与行动动因。`,
      aliases: [],
      bring: "mentioned",
    },
  ];
}

function buildExpansionPrompt(
  sentence: string,
  template: GenreTemplate,
  edited?: { bookTitle?: string; chapterTitle?: string; cards?: SentenceExpandCard[] },
): ChatMessage[] {
  const memCats = template.memoryRecords.map((m) => m.category).join("、");
  const isRewrite = Boolean(edited?.cards?.length);
  const system = `你是擅长开篇创作的中文作者（随句扩写任务）。请根据用户的一句话灵感直接写出流畅自然的第 1 章正文，并在正文末尾附上推断的初始设定卡与记忆。
输出格式必须严格按以下顺序：
书名：<简短中文书名>
章名：<第 1 ${template.chapterLabel ?? "章"}标题>

<直接输出第 1 ${template.chapterLabel ?? "章"}完整正文，每段之间空一行，不要写“第几章”或创作说明，约 500-1000 字>

${META_MARKER}
{"bookTitle":"书名","chapterTitle":"章名","synopsis":"80字内一句话梗概","cards":[{"category":"类别","name":"名称","summary":"一句话摘要","detail":"包含身份/背景/动机的具体描写","bring":"always"}],"memories":[{"category":"记忆类别","subject":"对象名","content":"事实内容","quote":"第1章正文中一字不差的原文句子"}]}

可用资料卡类别：${template.loreCategories.join("、")}
人物主类别：${template.characterCategory ?? template.loreCategories[0] ?? "无"}
可用记忆类别：${memCats}`;

  const userLines = [
    isRewrite ? "请按新设定重写第 1 章，充分体现下面修改后的书名与设定卡。" : "按以下一句灵感直接写出第 1 章。",
    `文体：${template.name}`,
    `一句灵感：${sentence}`,
  ];
  if (edited?.bookTitle) userLines.push(`书名偏好：${edited.bookTitle}`);
  if (edited?.chapterTitle) userLines.push(`章名偏好：${edited.chapterTitle}`);
  if (edited?.cards?.length) {
    const cardsSummary = edited.cards.map((c) => `【${c.category}】${c.name}（${c.summary}：${c.detail.slice(0, 120)}）`).join("；");
    userLines.push(`修订后的资料卡：${cardsSummary}`);
  }
  return [
    { role: "system", content: system },
    { role: "user", content: userLines.join("\n") },
  ];
}

async function runExpansionStream(
  id: string,
  sentence: string,
  template: GenreTemplate,
  edited?: { bookTitle?: string; chapterTitle?: string; cards?: SentenceExpandCard[] },
): Promise<void> {
  let emittedLength = 0;
  try {
    const result = await streamComplete({
      taskType: "write",
      timeoutMs: 180_000,
      temperature: 0.75,
      messages: buildExpansionPrompt(sentence, template, edited),
      onDelta: (_delta, fullText) => {
        const preview = splitStreamPreview(fullText);
        if (preview.chapterBody.length > emittedLength) {
          const chunk = preview.chapterBody.slice(emittedLength);
          emittedLength = preview.chapterBody.length;
          updateSentenceExpansion(id, {
            ...(preview.bookTitle ? { book_title: preview.bookTitle } : {}),
            ...(preview.chapterTitle ? { chapter_title: preview.chapterTitle } : {}),
            chapter_text: preview.chapterBody,
            updated_at: new Date().toISOString(),
          });
          emitExpansionEvent(id, {
            type: "delta",
            data: {
              delta: chunk,
              chapterText: preview.chapterBody,
              ...(preview.bookTitle ? { bookTitle: preview.bookTitle } : {}),
              ...(preview.chapterTitle ? { chapterTitle: preview.chapterTitle } : {}),
            },
          });
        }
      },
    });

    const parsedPreview = splitStreamPreview(result.text);
    const chapterBody = normalizeChapterText(parsedPreview.chapterBody);
    if (!chapterBody.trim()) {
      throw new AppError("sentence_expand_empty", "AI 没有写出第 1 章正文，请修改灵感句子后重试", 502);
    }

    const markerIdx = result.text.indexOf(META_MARKER);
    let parsedMeta: Record<string, unknown> | null = null;
    if (markerIdx >= 0) {
      try {
        const extracted = extractJson(result.text.slice(markerIdx + META_MARKER.length));
        if (extracted && typeof extracted === "object" && !Array.isArray(extracted)) {
          parsedMeta = extracted as Record<string, unknown>;
        }
      } catch {
        parsedMeta = null;
      }
    }

    let cards = parsedMeta ? normalizeExpandedCards(parsedMeta.cards, template) : [];
    if (cards.length === 0 && !edited?.cards?.length) {

      try {
        const fallbackRes = await complete({
          taskType: "write",
          timeoutMs: 45_000,
          temperature: 0.4,
          messages: [
            {
              role: "system",
              content: `根据开篇第1章提炼初始设定卡，只返回 JSON：{"cards":[{"category":"${template.loreCategories[0]}","name":"名称","summary":"一句话摘要","detail":"设定详情","bring":"always"}]}，类别必须属于：${template.loreCategories.join("、")}`,
            },
            { role: "user", content: `灵感：${sentence}\n\n第1章正文：\n${chapterBody.slice(0, 1500)}` },
          ],
        });
        const fallbackJson = extractJson(fallbackRes.text) as Record<string, unknown>;
        cards = normalizeExpandedCards(fallbackJson?.cards, template);
      } catch {
        cards = [];
      }
    }
    const finalCards = edited?.cards?.length
      ? edited.cards
      : cards.length > 0
        ? cards
        : fallbackInferredCards(sentence, chapterBody, template);

    const bookTitle =
      edited?.bookTitle?.trim() ||
      (typeof parsedMeta?.bookTitle === "string" && parsedMeta.bookTitle.replace(/[《》]/g, "").trim()) ||
      parsedPreview.bookTitle ||
      sentence.slice(0, 12);
    const chapterTitle =
      edited?.chapterTitle?.trim() ||
      (typeof parsedMeta?.chapterTitle === "string" && parsedMeta.chapterTitle.trim()) ||
      parsedPreview.chapterTitle ||
      `第 1 ${template.chapterLabel ?? "章"}`;
    const synopsis =
      (typeof parsedMeta?.synopsis === "string" && parsedMeta.synopsis.trim().slice(0, 400)) ||
      sentence.slice(0, 400);

    const existing = getSentenceExpansion(id);
    const existingVersions = existing ? parseJsonSafe<SentenceExpandVersion[]>(existing.versions_json, []) : [];
    const nextVersions: SentenceExpandVersion[] = [
      ...existingVersions,
      {
        version: existingVersions.length + 1,
        chapterTitle,
        chapterText: chapterBody,
        cards: finalCards,
        createdAt: new Date().toISOString(),
      },
    ];

    updateSentenceExpansion(id, {
      status: "ready",
      book_title: bookTitle,
      synopsis,
      chapter_title: chapterTitle,
      chapter_text: chapterBody,
      cards_json: JSON.stringify(finalCards),
      versions_json: JSON.stringify(nextVersions),
      error: null,
      updated_at: new Date().toISOString(),
    });
    emitExpansionEvent(id, {
      type: "done",
      data: { expansion: getSentenceExpansionView(id) },
    });
  } catch (error) {
    const message = error instanceof AiError || error instanceof AppError
      ? error.message
      : error instanceof Error
        ? error.message
        : "随句扩写没有顺利完成，请稍后重试";
    updateSentenceExpansion(id, {
      status: "error",
      error: message,
      updated_at: new Date().toISOString(),
    });
    emitExpansionEvent(id, { type: "error", data: { error: message } });
  }
}

export function startSentenceExpansion(input: { sentence: unknown; genre?: unknown }): SentenceExpandView {
  const sentence = typeof input.sentence === "string" ? input.sentence.trim().slice(0, 500) : "";
  if (!sentence) {
    throw new AppError("empty_sentence", "请先写一句话，再发起随句扩写", 400);
  }
  if (!isConfigured()) {
    throw new AiError("not_configured");
  }
  const genreId = typeof input.genre === "string" && input.genre.trim() ? input.genre.trim() : NOVEL_TEMPLATE.id;
  const template = getTemplate(genreId);
  const id = `sexp_${randomBytes(6).toString("hex")}`;
  const now = new Date().toISOString();
  insertSentenceExpansion({
    id,
    status: "streaming",
    sentence,
    genre_id: template.id,
    template_json: JSON.stringify(template),
    book_title: "",
    synopsis: sentence,
    chapter_title: `第 1 ${template.chapterLabel ?? "章"}`,
    chapter_text: "",
    cards_json: "[]",
    versions_json: "[]",
    error: null,
    book_id: null,
    created_at: now,
    updated_at: now,
  });

  void runExpansionStream(id, sentence, template);
  return getSentenceExpansionView(id);
}

export function rewriteSentenceExpansion(
  id: string,
  patch: {
    sentence?: unknown;
    bookTitle?: unknown;
    synopsis?: unknown;
    chapterTitle?: unknown;
    cards?: unknown;
  },
): SentenceExpandView {
  const current = getSentenceExpansionView(id);
  if (current.status === "adopted") {
    throw new AppError("expansion_adopted", "这份扩写已经采纳建书了，请在写作室继续修改", 409);
  }
  if (current.status === "streaming") {
    throw new AppError("expansion_busy", "第 1 章正在写出中，请等这一轮结束后再按新设定重写", 409);
  }
  if (!isConfigured()) {
    throw new AiError("not_configured");
  }

  const nextSentence = typeof patch.sentence === "string" && patch.sentence.trim()
    ? patch.sentence.trim().slice(0, 500)
    : current.sentence;
  const nextTitle = typeof patch.bookTitle === "string"
    ? patch.bookTitle.replace(/[《》]/g, "").trim().slice(0, 60)
    : current.bookTitle;
  const nextChapterTitle = typeof patch.chapterTitle === "string" && patch.chapterTitle.trim()
    ? patch.chapterTitle.trim().slice(0, 60)
    : current.chapterTitle;
  const nextSynopsis = typeof patch.synopsis === "string" && patch.synopsis.trim()
    ? patch.synopsis.trim().slice(0, 400)
    : current.synopsis;
  const nextCards = patch.cards !== undefined
    ? normalizeExpandedCards(patch.cards, current.template)
    : current.cards;

  updateSentenceExpansion(id, {
    status: "streaming",
    sentence: nextSentence,
    book_title: nextTitle,
    synopsis: nextSynopsis,
    chapter_title: nextChapterTitle,
    chapter_text: "",
    cards_json: JSON.stringify(nextCards),
    error: null,
    updated_at: new Date().toISOString(),
  });

  void runExpansionStream(id, nextSentence, current.template, {
    bookTitle: nextTitle,
    chapterTitle: nextChapterTitle,
    cards: nextCards,
  });
  return getSentenceExpansionView(id);
}

export async function adoptSentenceExpansion(
  id: string,
  patch?: {
    bookTitle?: unknown;
    synopsis?: unknown;
    chapterTitle?: unknown;
    chapterText?: unknown;
    cards?: unknown;
  },
): Promise<{
  book: Awaited<ReturnType<typeof getBookSummary>>;
  chapterId: string;
  cardCount: number;
  memoryCount: number;
}> {
  const current = getSentenceExpansionView(id);
  if (current.status === "adopted" && current.bookId) {
    const book = await getBookSummary(current.bookId);
    return { book, chapterId: "", cardCount: current.cards.length, memoryCount: 0 };
  }
  if (current.status === "streaming") {
    throw new AppError("expansion_busy", "第 1 章还在生成中，请等生成完成后再采纳", 409);
  }

  const title = (typeof patch?.bookTitle === "string" ? patch.bookTitle : current.bookTitle)
    .replace(/[《》]/g, "")
    .trim()
    .slice(0, 60) || current.sentence.slice(0, 12);
  const synopsis = (typeof patch?.synopsis === "string" ? patch.synopsis : current.synopsis)
    .trim()
    .slice(0, 400) || current.sentence;
  const chapterTitle = (typeof patch?.chapterTitle === "string" ? patch.chapterTitle : current.chapterTitle)
    .trim()
    .slice(0, 60) || `第 1 ${current.template.chapterLabel ?? "章"}`;
  const rawBody = typeof patch?.chapterText === "string" ? patch.chapterText : current.chapterText;
  const chapterText = normalizeChapterText(rawBody);
  if (!chapterText.trim()) {
    throw new AppError("empty_chapter", "第 1 章还没有正文，不能采纳建书", 400);
  }

  const finalCards = patch?.cards !== undefined
    ? normalizeExpandedCards(patch.cards, current.template)
    : current.cards;
  const cardsToSave = finalCards.length > 0
    ? finalCards
    : fallbackInferredCards(current.sentence, chapterText, current.template);

  const book = await createBookRecord({
    title,
    synopsis,
    genre: current.template.id,
    template: current.template,
  });

  const partId = newId("part");
  const chapterId = newId("ch");
  const characterCategory = current.template.characterCategory;
  const characters = characterCategory
    ? cardsToSave.filter((card) => card.category === characterCategory).map((card) => card.name)
    : [];

  let savedCardCount = 0;
  let savedMemoryCount = 0;

  await withLineLock(book.id, MAIN_LINE, async () => {
    await writeFramework(book.id, {
      parts: [{
        id: partId,
        title: current.template.framework.partFields ? `第一${current.template.partLabel ?? "部"}` : "",
        summary: synopsis,
        climax: "",
        chapters: [{
          id: chapterId,
          title: chapterTitle,
          outline: current.sentence,
          emotion: "",
          characters,
          status: "done",
          updatedAt: new Date().toISOString(),
        }],
      }],
    }, MAIN_LINE);

    await writeChapterBody(book.id, chapterId, chapterText, MAIN_LINE);

    const commitTargets: string[] = ["framework.json", `manuscript/${chapterId}.txt`];
    for (const card of cardsToSave) {
      const created = await createCard(book.id, {
        category: card.category,
        name: card.name,
        summary: card.summary,
        detail: card.detail,
        aliases: card.aliases,
        bring: card.bring,
      }, MAIN_LINE, { commit: false });
      commitTargets.push(loreCardPath(created.id));
      savedCardCount += 1;
    }

    const firstParagraph = chapterText.split(/\n+/).find((line) => line.trim())?.trim() ?? chapterText.slice(0, 80);
    const memoryCat = current.template.memoryRecords[0]?.category ?? "重要事件";
    const subjectName = cardsToSave[0]?.name ?? title;
    const anchor = locateQuote(chapterText, firstParagraph.slice(0, 60));
    await addMemoryRecord(book.id, MAIN_LINE, {
      category: memoryCat,
      subject: subjectName,
      content: `${cardsToSave[0]?.summary ?? current.sentence.slice(0, 80)}`,
      fromChapterId: chapterId,
      quote: anchor?.quote ?? firstParagraph.slice(0, 60),
    }, { withinAcceptance: true });
    savedMemoryCount += 1;
    commitTargets.push(MEMORY_FILE);

    await commitBook(book.id, commitTargets, "从随句扩写创建第 1 章与初始设定", MAIN_LINE);
  });

  updateSentenceExpansion(id, {
    status: "adopted",
    book_id: book.id,
    book_title: title,
    synopsis,
    chapter_title: chapterTitle,
    chapter_text: chapterText,
    cards_json: JSON.stringify(cardsToSave),
    updated_at: new Date().toISOString(),
  });

  const summary = await getBookSummary(book.id, false, MAIN_LINE);
  return {
    book: summary,
    chapterId,
    cardCount: savedCardCount,
    memoryCount: savedMemoryCount,
  };
}
