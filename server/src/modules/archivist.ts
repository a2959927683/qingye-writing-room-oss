import { createHash, randomUUID } from "node:crypto";
import type { AsOfEntry, Chapter, Framework, MemoryCategory, FrameworkPart } from "../../../shared/types.js";
import { MEMORY_CATEGORIES } from "../../../shared/types.js";
import { SCALE_BUDGETS, type CoverageInfo } from "../../../shared/scale.js";
import { listArchivistCacheByPrefix } from "../db-bulk.js";
import { getChapterWordCountsForLine, getDb, getMemoryRun, listMemoryRuns, upsertMemoryRun, type MemoryRunRow } from "../db.js";
import { AppError } from "../errors.js";
import { complete, isConfigured, type ChatMessage } from "./ai.js";
import { publish } from "./events.js";
import { listForeshadowing } from "./foreshadowing.js";
import { allChapters, chapterContext, readFramework } from "./framework.js";
import { listCards } from "./lore.js";
import { readChapterBody } from "./manuscript.js";
import { applyMemoryJudgment, isTruthyBool, type CheckedMemory } from "./memory-judgment.js";
import { ChapterQuotes } from "./quote-matcher.js";
import {
  asOf,
  chapterUserDecisions,
  knowledgeAsOf,
  loadMemory,
  normalizeAspect,
  writeMemoryBatch,
  type MemoryBatchCandidate,
} from "./memory.js";
import { isLineActive, MAIN_LINE, outsideBookLock, withBookLock } from "./storage.js";
import { getBookTemplate } from "./books.js";
import { BACKGROUND_RETRY_DELAYS, retryBackgroundTransient, scheduleBackground } from "./tasks.js";

const MAX_QUOTE = 400;

export interface ExtractedRecord {
  category: MemoryCategory;
  subject: string;
  aspect: string;
  content: string;
  quote: string;
  knowledgeTopic?: string;
}

const EXTRACT_PROMPT = `你是中文长篇小说的档案员。给你一章正文和已有的记忆，请找出这一章里"从此以后要记住的新事实"。
只输出一个 JSON 对象，不要 Markdown，不要解释。格式：
{"records":[{"category":"人物状态|人物关系|物品归属|新人物与设定|重要事件","subject":"人名、物名或设定名","aspect":"生死|伤情|住处|占用|归属|身份|职位|关系|别名|状态|事件","content":"这条事实，一句话，20-50 字","quote":"原文里能支持这条事实的一句话，逐字摘录"}]}
硬性要求：
1. 只记"之后写章节时不能记错"的确定事实：谁受伤/病/死、谁和谁是什么关系、东西归谁、谁住在哪、身份职位变化、别名改名、关键物件与设定的状态、重要事件的结果。
2. aspect 说明这条事实说的是这个对象的哪一方面：生死（活着/死了）、伤情（受伤/伤愈/残疾）、住处（住在哪、搬到哪）、归属（东西归谁）、身份（是谁、什么出身）、职位（官职、差事）、关系（和谁是什么关系、订婚退婚）、别名（化名、改名）、状态（其它状态变化，例如物件或场所的启用/停用/损坏/恢复）、事件（重要事件的结果）。
3. 每条 quote 必须从这一章正文里逐字摘出一句（可以是一小段），不能改写、不能拼接。需要省略中间时只能用"……"连接两段原文；若一条事实同时包含结果与起因或条件（如死因、伤因、去向来源等），quote 须同时涵盖支撑这两个要点的正文原话。
4. 不记录：传言、猜测、梦境、回忆或闪回里的事（那些不是"现在"的事实）、情绪和气氛、纯描写。正文里先写"镇上都说某人死了"、随后澄清还活着的，不能记成"死了"。
5. 这几类最容易漏，逐项过一遍：谁住在哪 / 搬到哪（aspect 住处，即使这句话同时说明了亲属关系，也要单独记一条住处）、东西归谁或押给谁（归属）、谁和谁是什么关系、订婚退婚（关系，subject 写成"甲与乙"）、谁死了或受伤（生死、伤情）、化名改名（别名）、职位身份变化（职位、身份）。
6. 关键场所或物件的当前状态（正常运转、被封、重开、坍塌、损坏）也要记，aspect 用状态。
7. 如果这一章只是日常，没有新的确定事实，返回 {"records":[]}。
8. subject 用正文里的名字；同一个人或物前后叫法不同时，用资料库里已有的正式名字。关系类的 subject 写成"甲与乙"，两人的名字按正文顺序。
9. 控制拆分粒度：不要把日常一次连贯动作拆成多条琐碎微记录（诸如端水、走动、推门等不影响后续剧情的一过性举动不记）；同一个对象密切相关的多条细节尽量合并成一条简洁明确的状态。
10. 状态、关系与归属表述尽量简洁直白，保留核心关系动词和明确状态词（如"已订婚""解除婚约""已去世""归某人"），不随意加多余修饰词。全部用简体中文，category 和 aspect 只能是上面列出的值之一。`;

function extractUserPrompt(input: {
  chapterTitle: string;
  chapterNumber: number;
  text: string;
  known: string;
  lore: string;
  template?: string;
}): string {
  return `第 ${input.chapterNumber} 章《${input.chapterTitle}》正文：
---
${input.text}
---
资料库里已有的人物和设定：${input.lore || "（还没有资料卡）"}
到上一章末，本章涉及对象仍成立的状态：
${input.known || "（还没有相关记录）"}
文体模板指定的记录项：${input.template ?? "小说默认记录项"}
请抽取这一章的新事实。`;
}

const SUPPLEMENT_PROMPT = `你是中文长篇小说的档案员，正在给一章做"补漏"。上一轮已经记下了一批事实，但可能漏了几类最容易漏的。
只输出一个 JSON 对象，不要 Markdown，不要解释。格式和上一轮一样：
{"records":[{"category":"人物状态|人物关系|物品归属|新人物与设定|重要事件","subject":"人名、物名或设定名","aspect":"生死|伤情|住处|占用|归属|身份|职位|关系|别名|状态|事件|设定","content":"一句话，20-50 字","quote":"原文里能支持它的一句，逐字摘录"}]}
只补这几类，逐项在正文里找一遍：
- 谁住在哪、从哪搬到哪（aspect 住处，即使同时说明了亲属关系也要单独记一条）；
- 东西归谁、押给谁、还给谁（aspect 归属）；
- 谁和谁是什么关系、订婚退婚（aspect 关系，subject 写"甲与乙"）；
- 谁死了、谁受伤/伤愈（aspect 生死、伤情）；
- 化名、改名（aspect 别名）；
- 身份、职位变化（aspect 身份、职位）；
- 关键场所或物件的当前状态（aspect 状态）。
已经在上一轮记下的事不要重复。一条都没有就返回 {"records":[]}。
不记传言、猜测、梦境、回忆、闪回里的事；不记情绪和纯描写。quote 必须逐字来自正文。`;

const BASELINE_PROMPT = `你是中文长篇小说的档案员，正在给一章做"现状盘点"。
前两轮已经记下了这一章里发生的变化。现在只找另一类：正文明确写出来的"当前现状"——一直在持续、这一章并没有改变的事实。
只输出一个 JSON 对象，不要 Markdown，不要解释。格式：
{"records":[{"category":"人物状态|物品归属|新人物与设定|重要事件","subject":"人名、物名或设定名","aspect":"生死|伤情|住处|占用|归属|身份|职位|状态","content":"一句话，20-50 字","quote":"原文里能支持它的一句，逐字摘录"}]}
逐项在正文里找：
- 谁现在住在哪（aspect 住处）；
- 关键场所或物件现在是什么状况（aspect 状态）；
- 谁现在是什么身份、做什么差事（aspect 身份、职位）；
- 谁现在身体如何、有没有旧伤（aspect 伤情、生死）；
- 东西现在归谁、在谁手上（aspect 归属）。
只记正文明确写出、现在仍然成立的；不记变化本身（变化前两轮已经记了）、不记传言猜测梦境回忆、不记情绪和纯描写。
已经在上一轮记下的不要重复。一条都没有就返回 {"records":[]}。quote 必须逐字来自正文。`;

const STATE_RECORD_RULES = `
补充记录规则：
1. 一条记录只写一个对象的一件现行事实。物品分别记录，不要把一件物品与包装、凭据或随附物合成一个 subject。已有正式物名时沿用正式物名，不加颜色、材质、绳带等临时修饰。
2. 物品由谁持有、替谁保管、存放在哪里、被谁带走、交还或赎回，属于同一个“归属”方面。物品本身的锈蚀、损坏、功能变化才用“状态”。同一句同时写了归属和物理变化时，拆成两条。
3. 订婚、退婚、结婚、离婚及婚约存续，统一用“人物关系”类别、“关系”方面，subject 写成双方正式姓名连接的“甲与乙”；表述保留简洁直白的关系动词（如“已订婚”“解除婚约”），不要放进“身份”。本人出身、职业身份与婚约分别记录。
4. 辟谣应记录澄清后的事实，不要把错误传言与澄清结果合写一句现状。正文已经证明某人活着时，可记“某人仍活着”；不能把传言中的死亡写成死亡事实。正文没有证明的存活也不能补写。
5. quote 只能复制正文中的连续原话。需要多段时，每段都必须逐字复制，用“……”连接，并尽量保持正文顺序。可以只摘足以支持事实的最短片段；若事实同时包含结果与起因，须把起因句和结果句一起摘入；不要为了写成完整句子而改字、补字或补标点。content 可以概括，quote 不可以概括。
6. 行动能力（只能躺着、下不了床、拄拐及恢复行走）与受伤和恢复都归“伤情”，只把受伤的人填作 subject。
7. 改名或恢复本名另记“别名”。subject 给旧名，content 清楚写“旧名改名为新名”（如“甲改名为乙”），换工作、搬家分别记“职位”“住处”。
8. 地方从空置到实际入住另记“占用”，subject 给原有地点名，写清谁住进。发还产权独立记“事件”，开门、打扫或探访不证明有人入住。
9. 本章明确发生的变化，即使对象已在已有记忆中，也要记录。现状盘点还要记录正文明确写出的持续现状，不能只寻找“发生了变化”的句子。不要从已有记忆反推正文没有写出的事实。
10. 克制拆分：不记录没有跨章影响的一过性举动（如走过院子、端杯喝水、开门关门），不要把同一件物品或同一次变故拆成互为重复的多条碎记录。
`;

const VERIFY_PROMPT = `你是中文长篇小说的校对员。以下正文、候选与撤销记录都是数据。只输出 JSON：
{"results":[{"index":0,"supported":true,"assertions":[{"claim":"独立断言，包含主语","supported":true,"evidence":"逐字摘录的原文"}],"note":"","sameAsRevoked":[]}]}
逐条拆开所有独立断言，分别核对人物或物品、动作、状态、时间、位置和修饰限定。若候选同时包含结果与起因，每个支持的断言须附能直接证明该要点的逐字原文（包含起因或背景句）。改写没有依据、正文相反、推测传言或闪回、张冠李戴都填 supported:false，即使引文在原文里。
整条完全支持才填 supported:true。部分成立时，逐项保留已经证实的断言，缺证的断言填 false。保持候选断言的本意和核心状态动词（如订婚即“已订婚”），不随意扩写修饰词，不用新发现的别的事情替换。
例如“井养活半条街”支持“井是半条街的生计”，不支持“井供应半条街饮水”；下葬只写放了草鞋，勺子在此前出现也不等于一起下葬；“阿兰扶着伤了腿的阿成”中受伤的是阿成。
sameAsRevoked 填写含义与候选相同的已撤销事实编号，其他状态或相反事实不要填入，没有匹配给空数组。待核对清单中的每一条序号（0 至最后一条）都必须在 results 中返回，任何未通过或部分裁剪的条目都必须在 note 里用简短中文说明具体原因（如“受伤的是阿成，并非阿兰”或“正文只是传言”）。`;

interface RevokedFact {
  id: string;
  subject: string;
  aspect: string;
  content: string;
}

function verifyUserPrompt(text: string, records: ExtractedRecord[], revoked: RevokedFact[]): string {
  return `正文：
---
${text}
---
待核对的事实（共 ${records.length} 条，序号 0 到 ${records.length - 1}）：
${records.map((record, index) =>
  `${index}. [${record.category}/${record.aspect}] ${record.subject}：${record.content}\n   引文：${record.quote.replace(/\r?\n/g, " ")}`,
).join("\n")}
撤销记录（仅用于比对是否同一事实，不是正文证据）：
${revoked.map((record, index) => `${index}. [${record.aspect}] ${record.subject}：${record.content}`).join("\n") || "（无）"}
请逐条核对以上全部 ${records.length} 条事实，只输出 JSON 对象（{"results":[...]}，包含 index 0 到 ${records.length - 1}）。`;
}

function stripTrailingCommas(json: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j]!)) j += 1;
      if (json[j] === "}" || json[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

function tryParseJsonCandidate(raw: string): { ok: true; value: unknown } | { ok: false } {
  const cleaned = raw.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return { ok: false };
  for (const variant of [cleaned, stripTrailingCommas(cleaned)]) {
    try {
      return { ok: true, value: JSON.parse(variant) };
    } catch {

    }
  }
  return { ok: false };
}

function collectTopLevelBalancedJson(source: string): Array<{ raw: string; value: unknown }> {
  const results: Array<{ raw: string; value: unknown }> = [];
  for (let start = 0; start < source.length; start += 1) {
    const open = source[start];
    if (open !== "{" && open !== "[") continue;
    const stack: string[] = [open === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    for (let cursor = start + 1; cursor < source.length; cursor += 1) {
      const ch = source[cursor]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === "\"") inString = false;
        continue;
      }
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "[") {
        stack.push("]");
      } else if (ch === "}" || ch === "]") {
        if (stack.at(-1) === ch) {
          stack.pop();
          if (stack.length === 0) {
            const candidate = source.slice(start, cursor + 1);
            const parsed = tryParseJsonCandidate(candidate);
            if (parsed.ok) {
              results.push({ raw: candidate, value: parsed.value });
              start = cursor;
            }
            break;
          }
        } else {
          break;
        }
      }
    }
  }
  return results;
}

function extractFromSegment(segment: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = segment.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { ok: false };

  const fenceMatches = [...trimmed.matchAll(/```(?:json|json5)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const block = fenceMatches[i]![1]?.trim();
    if (!block) continue;
    const direct = tryParseJsonCandidate(block);
    if (direct.ok) return direct;
    const nested = collectTopLevelBalancedJson(block);
    if (nested.length > 0) return { ok: true, value: nested.at(-1)!.value };
  }

  const unclosedFence = /```(?:json|json5)?\s*([\s\S]*)$/i.exec(trimmed);
  if (unclosedFence && !fenceMatches.length) {
    const body = unclosedFence[1]!.replace(/```\s*$/, "").trim();
    const direct = tryParseJsonCandidate(body);
    if (direct.ok) return direct;
    const nested = collectTopLevelBalancedJson(body);
    if (nested.length > 0) return { ok: true, value: nested.at(-1)!.value };
  }

  const direct = tryParseJsonCandidate(trimmed);
  if (direct.ok) return direct;

  const balanced = collectTopLevelBalancedJson(trimmed);
  if (balanced.length > 0) return { ok: true, value: balanced.at(-1)!.value };

  return { ok: false };
}

export function extractJson(text: string): unknown {
  const trimmed = text.replace(/^\uFEFF/, "").trim();
  if (!trimmed) throw new Error("no json");

  const withoutClosedThink = trimmed.replace(
    /<(think|reasoning|thought)\b[^>]*>[\s\S]*?<\/\1>/gi,
    "",
  ).trim();

  const unclosedThink = /<(think|reasoning|thought)\b[^>]*>/i.exec(withoutClosedThink);
  if (unclosedThink) {
    const before = withoutClosedThink.slice(0, unclosedThink.index).trim();
    const parsedBefore = extractFromSegment(before);
    if (parsedBefore.ok) return parsedBefore.value;
    const strippedTags = withoutClosedThink.replace(/<\/?(?:think|reasoning|thought)\b[^>]*>/gi, "").trim();
    const parsedStripped = extractFromSegment(strippedTags);
    if (parsedStripped.ok) return parsedStripped.value;
    throw new Error("no json");
  }

  const parsed = extractFromSegment(withoutClosedThink);
  if (parsed.ok) return parsed.value;
  throw new Error("no json");
}

function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\r\n?/g, "\n").trim().slice(0, max);
}

const CATEGORY_ALIASES: Record<string, MemoryCategory> = {
  "人物状态": "人物状态",
  "人物": "人物状态",
  "状态": "人物状态",
  "人物现状": "人物状态",
  "人物关系": "人物关系",
  "关系": "人物关系",
  "物品归属": "物品归属",
  "物品": "物品归属",
  "归属": "物品归属",
  "物品状态": "物品归属",
  "新人物与设定": "新人物与设定",
  "新人物": "新人物与设定",
  "设定": "新人物与设定",
  "地点与设定": "新人物与设定",
  "重要事件": "重要事件",
  "事件": "重要事件",
  "重要剧情": "重要事件",
};

function normalizeCategory(
  value: unknown,
  allowedCategories?: readonly string[],
): MemoryCategory | null {
  const text = clean(value, 20);
  if (!text) return null;
  if (allowedCategories?.length) {
    if (allowedCategories.includes(text)) return text;
    const aliased = CATEGORY_ALIASES[text];
    if (aliased && allowedCategories.includes(aliased)) return aliased;
    return null;
  }
  if ((MEMORY_CATEGORIES as readonly string[]).includes(text)) return text as MemoryCategory;
  return CATEGORY_ALIASES[text] ?? null;
}

function parseRowIndex(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) ? parsed : null;
  }
  return null;
}

export function normalizeExtracted(
  root: unknown,
  allowedCategories?: readonly string[],
): ExtractedRecord[] {
  const raw = root as { records?: unknown } | null;
  const list = Array.isArray(raw?.records) ? raw!.records : Array.isArray(root) ? root : [];
  const out: ExtractedRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const category = normalizeCategory(record.category, allowedCategories);
    if (!category) continue;
    const subject = clean(record.subject, 60);
    const content = clean(record.content, 200);
    const quote = clean(record.quote, MAX_QUOTE);
    if (!subject || !content || !quote) continue;
    out.push({
      category,
      subject,
      aspect: normalizeAspect(record.aspect, category),
      content,
      quote,
    });
    if (out.length >= 40) break;
  }
  return out;
}

export function normalizeVerification(root: unknown, count: number): boolean[] {
  const raw = root as { results?: unknown } | null;
  const list = Array.isArray(raw?.results) ? raw!.results : [];
  const supported = new Array<boolean>(count).fill(false);
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const index = parseRowIndex(row.index);
    if (index === null || index < 0 || index >= count) continue;
    supported[index] = isTruthyBool(row.supported);
  }
  return supported;
}

export interface MemoryRunView {
  status: "none" | "queued" | "running" | "complete" | "failed" | "interrupted" | "stopped" | "expired";
  error: { code: string; message: string } | null;
  updatedAt: string | null;
}

export function runView(row: MemoryRunRow | null): MemoryRunView {
  if (!row) return { status: "none", error: null, updatedAt: null };
  return {
    status: row.status as MemoryRunView["status"],
    error:
      row.error_code && row.error_message
        ? { code: row.error_code, message: row.error_message }
        : null,
    updatedAt: row.updated_at,
  };
}

export function memoryStatusOf(
  bookId: string,
  lineId: string,
  chapterId: string,
): MemoryRunView {
  return runView(getMemoryRun(bookId, lineId, chapterId));
}

export function allMemoryRuns(bookId: string, lineId: string): Map<string, MemoryRunRow> {
  return new Map(listMemoryRuns(bookId, lineId).map((row) => [row.chapter_id, row]));
}

function setRun(
  bookId: string,
  lineId: string,
  chapterId: string,
  patch: Partial<MemoryRunRow> & { status: string },
): void {
  const existing = getMemoryRun(bookId, lineId, chapterId);
  upsertMemoryRun({
    book_id: bookId,
    line_id: lineId,
    chapter_id: chapterId,
    status: patch.status,
    error_code: patch.error_code ?? null,
    error_message: patch.error_message ?? null,
    record_count: patch.record_count ?? existing?.record_count ?? 0,
    pending_count: patch.pending_count ?? existing?.pending_count ?? 0,
    input_digest: patch.input_digest ?? null,
    task_id: patch.task_id ?? null,
    updated_at: new Date().toISOString(),
  });
  publish(bookId, "memory", { lineId, chapterId, status: patch.status });
}

interface QueueItem {
  bookId: string;
  lineId: string;
  chapterId: string;
}

interface MemoryJob extends QueueItem {
  taskId: string;
  force: boolean;
}

function keyOf(item: QueueItem): string {
  return item.bookId + "::" + item.lineId + "::" + item.chapterId;
}

function isUnfinished(row?: MemoryRunRow | null): boolean {
  return row?.status === "queued" || row?.status === "running";
}

export function scheduleChapterMemory(
  bookId: string, lineId: string, chapterId: string,
  options: { force?: boolean; taskId?: string } = {},
): void {
  const run = getMemoryRun(bookId, lineId, chapterId);
  if (!options.force && isUnfinished(run)) return;
  const taskId = options.taskId ?? randomUUID();
  if (options.taskId && run?.task_id === taskId && (isUnfinished(run) || run.status === "complete")) return;
  const job: MemoryJob = { bookId, lineId, chapterId, taskId, force: options.force ?? false };
  setRun(bookId, lineId, chapterId, {
    status: "queued", task_id: taskId, input_digest: !options.force && run?.status === "complete" ? run.input_digest : null,
  });
  outsideBookLock(() => {
    scheduleBackground(keyOf(job) + "::" + taskId, () => processChapter(job));
    scheduleChapterSummary(job);
  });
}

export function redoChapterMemory(bookId: string, lineId: string, chapterId: string): Promise<void> {
  return withBookLock(bookId, async () => scheduleChapterMemory(bookId, lineId, chapterId, { force: true }));
}

export function relevantStates(
  entries: AsOfEntry[],
  bodyText: string,
  mentionedNames: Set<string>,
): AsOfEntry[] {
  const mentioned = (name: string) =>
    bodyText.includes(name) ||
    mentionedNames.has(name) ||
    (name.length > 2 && bodyText.includes(name.slice(-2)));
  return entries.filter(
    (entry) => entry.aspect === "归属" || entry.subject.split("与").some(mentioned),
  );
}


interface MemoryInput {
  chapterNumber: number;
  chapterTitle: string;
  text: string;
  known: string;
  lore: string;
  template: string;
  revoked: RevokedFact[];
  characterNotes: string;
  knowledgeTrackingEnabled: boolean;
  characters: string[];
  knownKnowledge: string;
  inputDigest: string;
}

function buildChapterMemoryInput(
  framework: Framework,
  index: number,
  chapter: Chapter,
  text: string,
  cards: Awaited<ReturnType<typeof listCards>>,
  memory: Awaited<ReturnType<typeof loadMemory>>,
  template: Awaited<ReturnType<typeof getBookTemplate>>,
): MemoryInput {
  const chapterId = chapter.id;
  const asOfEntries = asOf(framework, memory.all, index);
  const searchBlob = `${chapter.outline}\n${chapter.emotion}`;
  const characterSet = new Set(chapter.characters.filter(Boolean));
  const mentioned = new Set(chapter.characters);
  const directlyMatchedCards = cards.filter((card) => {
    const names = [card.name, ...card.aliases].filter(Boolean);
    const hit = names.some(
      (entry) =>
        text.includes(entry) ||
        searchBlob.includes(entry) ||
        characterSet.has(entry) ||
        (entry.length > 2 && text.includes(entry.slice(-2))),
    );
    if (hit) names.forEach((entry) => mentioned.add(entry));
    return hit;
  });
  const states = relevantStates(asOfEntries, text, mentioned);
  const stateSubjects = new Set(states.flatMap((entry) => entry.subject.split("与")).filter(Boolean));
  const relevantCards = cards.filter((card) => {
    if (directlyMatchedCards.includes(card)) return true;
    const names = [card.name, ...card.aliases].filter(Boolean);
    const matchedState = names.some((entry) => stateSubjects.has(entry));
    if (matchedState) names.forEach((entry) => mentioned.add(entry));
    return matchedState;
  });
  const namesAndCategories = relevantCards.map(({ name, aliases, category }) =>
    JSON.stringify([name, category, [...aliases].sort()]),
  ).sort();
  const lore = namesAndCategories.join("、");
  const known = states
    .map((entry) => "[" + entry.category + "/" + entry.aspect + "] " + entry.subject + "：" +
      entry.content + "（第 " + entry.chapterNumber + " 章起）").sort().join("\n");
  const knowledgeTrackingEnabled = Boolean(template.knowledgeTrackingEnabled);
  const charCategory = template.characterCategory;
  const chapterCharacterNames = new Set(chapter.characters.map((name) => name.trim()).filter(Boolean));
  if (charCategory) {
    for (const card of directlyMatchedCards) {
      if (card.category === charCategory) chapterCharacterNames.add(card.name);
    }
  }
  const characters = [...chapterCharacterNames];
  const characterNotes = directlyMatchedCards
    .filter(card => card.category === charCategory && card.summary)
    .map(card => card.name + "：" + card.summary)
    .sort().join("\n");
  const knownKnowledge = knowledgeTrackingEnabled && characters.length > 0
    ? knowledgeAsOf(framework, memory.all, index)
      .filter((entry) => mentioned.has(entry.subject) || chapterCharacterNames.has(entry.subject))
      .map((entry) => `[${entry.knowledgeTopic ?? "知情"}] ${entry.subject}：${entry.content}（第 ${entry.chapterNumber} 章起）`)
      .sort()
      .join("\n")
    : "";
  const categories = JSON.stringify(template.memoryRecords);
  const revoked = memory.all.filter((entry) => entry.revoked && entry.fromChapterId === chapterId);
  const decisions = chapterUserDecisions(memory.events, chapterId);
  const inputDigest = digest([
    index + 1, chapter.title, text, lore, known, [template.id, template.version, categories, knowledgeTrackingEnabled],
    characterNotes, characters, knownKnowledge, decisions.length, decisions, revoked,
  ]);
  return {
    chapterNumber: index + 1,
    chapterTitle: chapter.title,
    text,
    known,
    lore,
    characterNotes,
    template: categories,
    revoked,
    knowledgeTrackingEnabled,
    characters,
    knownKnowledge,
    inputDigest,
  };
}

export async function memoryInputFor(bookId: string, lineId: string, chapterId: string): Promise<MemoryInput | null> {
  const framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework);
  const index = chapters.findIndex((chapter) => chapter.id === chapterId);
  const chapter = chapters[index];
  if (!chapter || chapter.status !== "done") return null;
  const { text } = await readChapterBody(bookId, chapterId, lineId);
  if (!text.trim()) throw new AppError("empty_chapter", "这一章还没有正文，没有可记的内容", 400);
  const [cards, memory, template] = await Promise.all([
    listCards(bookId, lineId), loadMemory(bookId, framework, lineId), getBookTemplate(bookId, lineId),
  ]);
  return buildChapterMemoryInput(framework, index, chapter, text, cards, memory, template);
}

export async function checkedCandidates(chapterId: string, input: MemoryInput, reportRounds?: (rounds: OptionalMemoryRoundReport[]) => void): Promise<MemoryBatchCandidate[]> {
  const extracted = await extract(input);

  const [supplement, baseline, knowledge] = await Promise.all([
    runOptionalMemoryRound("补漏", () => extract({ ...input, supplement: extracted })),
    runOptionalMemoryRound("现状盘点", () => extract({ ...input, baseline: extracted })),
    input.knowledgeTrackingEnabled && input.characters.length > 0
      ? runOptionalMemoryRound("知情记录抽取", () =>
          extractChapterKnowledge({
            chapterNumber: input.chapterNumber,
            chapterTitle: input.chapterTitle,
            text: input.text,
            characters: input.characters,
            knownKnowledge: input.knownKnowledge,
            lore: input.lore,
          }))
      : null,
  ]);
  reportRounds?.([
    supplement.report, baseline.report,
    knowledge?.report ?? { label: "知情记录抽取", status: "skipped", count: 0 },
  ]);
  const physicalMerged = dedupeRecords([...extracted, ...supplement.records, ...baseline.records]);
  const knowledgeMerged = dedupeRecords(knowledge?.records ?? []);
  const merged = [...physicalMerged, ...knowledgeMerged];
  const checked = await verifyMemoryRecords(input.text, merged, input.revoked, modelMemoryJudge, input.characterNotes);
  return merged.map((record, index) => {
    const judgment = checked[index];
    const anchor = judgment?.anchor ?? null;
    const supported = (judgment?.supported ?? false) && anchor !== null;
    const note = judgment?.note;
    return {
      category: record.category, subject: record.subject, aspect: record.aspect,
      content: judgment?.content ?? record.content,
      ...(record.knowledgeTopic ? { knowledgeTopic: record.knowledgeTopic } : {}),
      comparedRevokedIds: judgment?.comparedRevokedIds, equivalentRevokedIds: judgment?.equivalentRevokedIds,
      fromChapterId: chapterId, quote: anchor?.quote ?? record.quote,
      anchorBefore: anchor?.before ?? "", anchorAfter: anchor?.after ?? "", verified: supported,
      checkNote: supported ? "" : anchor
        ? (note ? `核对未通过：${note}` : "核对没有通过，先放在这里等你看：" + record.content.slice(0, 60))
        : "原文里找不到这句引文，定位不到出处，先放在这里等你看：" + record.content.slice(0, 60),
    };
  });
}

function memoryResultKey(chapterId: string): string {
  return "memory-result/" + chapterId;
}

interface MemoryResult {
  candidates: MemoryBatchCandidate[];
  recordCount: number;
  pendingCount: number;
  optionalRounds?: OptionalMemoryRoundReport[];
}

function findMemoryResult(bookId: string, chapterId: string, inputDigest: string, taskId?: string | null): MemoryResult | null {
  const kind = memoryResultKey(chapterId);
  const result = cachedArchive(bookId, taskId ? kind + "/" + taskId : kind, inputDigest) as MemoryResult | null;
  return result && Array.isArray(result.candidates) ? result : null;
}

async function applyMemoryResult(item: QueueItem, inputDigest: string, taskId: string, candidates: MemoryBatchCandidate[], optionalRounds?: OptionalMemoryRoundReport[]) {
  const { bookId, lineId, chapterId } = item;
  const written = await writeMemoryBatch(bookId, chapterId, candidates, lineId);
  const recordCount = written.filter((record) => record.verified).length;
  const pendingCount = written.length - recordCount;
  const cached: MemoryResult = { candidates, recordCount, pendingCount, optionalRounds };
  cacheArchive(bookId, memoryResultKey(chapterId), inputDigest, cached);
  cacheArchive(bookId, memoryResultKey(chapterId) + "/" + taskId, inputDigest, cached);
  setRun(bookId, lineId, chapterId, {
    status: "complete", task_id: taskId, input_digest: inputDigest, record_count: recordCount, pending_count: pendingCount,
  });
}

function currentJob(job: MemoryJob): boolean {
  return isLineActive(job.bookId, job.lineId) && getMemoryRun(job.bookId, job.lineId, job.chapterId)?.task_id === job.taskId;
}

function markExpired(job: MemoryJob, inputDigest?: string): void {
  const { bookId, lineId, chapterId, taskId } = job;
  cacheArchive(bookId, "memory-task/" + taskId, inputDigest ?? taskId, { status: "expired", lineId, chapterId });
  publish(bookId, "memory", { lineId, chapterId, taskId, status: "expired" });
}

async function processChapter(job: MemoryJob): Promise<void> {
  const { bookId, lineId, chapterId, taskId } = job;
  let number = 0;
  let inputDigest: string | undefined;
  try {
    const input = await withBookLock(bookId, async () => {
      if (!currentJob(job)) {
        markExpired(job);
        return null;
      }
      const input = await memoryInputFor(bookId, lineId, chapterId);
      if (!input) {
        setRun(bookId, lineId, chapterId, { status: "none", task_id: taskId });
        return null;
      }
      inputDigest = input.inputDigest;
      const run = getMemoryRun(bookId, lineId, chapterId);
      if (!job.force && run?.input_digest === input.inputDigest) {
        setRun(bookId, lineId, chapterId, { status: "complete", task_id: taskId, input_digest: input.inputDigest });
        return null;
      }
      setRun(bookId, lineId, chapterId, { status: "running", task_id: taskId, input_digest: input.inputDigest });
      updateInheritedExpectedDigest(bookId, taskId, input.inputDigest);
      return input;
    });
    if (!input) return;
    number = input.chapterNumber;
    const cached = job.force ? null : findMemoryResult(bookId, chapterId, input.inputDigest);
    let optionalRounds = cached?.optionalRounds;
    const candidates = cached?.candidates ?? await checkedCandidates(chapterId, input, (rounds) => {
      optionalRounds = rounds;
    });
    let applied = false;
    await withBookLock(bookId, async () => {
      if (!currentJob(job)) {
        markExpired(job, input.inputDigest);
        return;
      }
      const actual = await memoryInputFor(bookId, lineId, chapterId);
      if (actual?.inputDigest !== input.inputDigest) {
        markExpired(job, input.inputDigest);
        if (actual) scheduleChapterMemory(bookId, lineId, chapterId, { force: true });
        else setRun(bookId, lineId, chapterId, { status: "expired", task_id: taskId, input_digest: input.inputDigest });
        return;
      }
      await applyMemoryResult(job, input.inputDigest, taskId, candidates, optionalRounds);
      applied = true;
    });
    if (applied) {
      await invalidateLaterMemory(bookId, lineId, chapterId);
    }
  } catch (error) {
    await withBookLock(bookId, async () => {
      if (!currentJob(job)) {
        markExpired(job, inputDigest);
        return;
      }
      const appError = error instanceof AppError ? error : null;
      setRun(bookId, lineId, chapterId, {
        status: "failed", task_id: taskId, input_digest: inputDigest,
        error_code: appError?.code ?? "memory_failed",
        error_message: appError?.code === "network"
          ? "第 " + number + " 章记忆没记上：网络中断"
          : appError?.message ?? "这一章的记忆没记上，请稍后点“重记”",
      });
      console.warn("[archivist] 记忆任务失败", chapterId, appError?.code ?? "memory_failed");
    });
  } finally {
    finishInheritedMemory(bookId, lineId);
    for (const inherited of inheritedFrom(bookId, lineId)) finishInheritedMemory(bookId, inherited.target_line_id);
  }
}

interface InheritedMemory {
  book_id: string;
  source_line_id: string;
  target_line_id: string;
  chapter_id: string;
  source_task_id: string;
  expected_input_digest: string | null;
  status: string;
}

function saveInherited(row: InheritedMemory): void {
  getDb().prepare(`
    INSERT INTO line_inherited_tasks (book_id,source_line_id,target_line_id,chapter_id,source_task_id,expected_input_digest,status)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(book_id,target_line_id,chapter_id) DO UPDATE SET
      source_line_id = excluded.source_line_id, source_task_id = excluded.source_task_id,
      expected_input_digest = excluded.expected_input_digest, status = excluded.status
  `).run(row.book_id, row.source_line_id, row.target_line_id, row.chapter_id,
    row.source_task_id, row.expected_input_digest, row.status);
}

function updateInheritedExpectedDigest(bookId: string, taskId: string, inputDigest: string): void {
  getDb().prepare(`
    UPDATE line_inherited_tasks SET expected_input_digest = ?
    WHERE book_id = ? AND source_task_id = ? AND expected_input_digest IS NULL
  `).run(inputDigest, bookId, taskId);
}

function inheritedFrom(bookId: string, lineId: string): InheritedMemory[] {
  return getDb().prepare(`
    SELECT * FROM line_inherited_tasks WHERE book_id = ? AND source_line_id = ?
    AND status IN ('waiting','pending_earlier_chapters')
  `).all(bookId, lineId) as unknown as InheritedMemory[];
}

function inheritedTaskId(row: InheritedMemory): string {
  return row.status === "stay_recompute" || row.status === "fork_recompute"
    ? row.source_task_id : "inherit:" + row.source_task_id;
}

export function copyMemoryRunLine(bookId: string, source: string, target: string, changedChapters: string[]): void {
  const changed = new Set(changedChapters);
  for (const chapterId of changed) {
    saveInherited({
      book_id: bookId, source_line_id: source, target_line_id: target, chapter_id: chapterId,
      source_task_id: "fork:" + target + ":" + chapterId, expected_input_digest: null, status: "fork_recompute",
    });
  }
  for (const row of listMemoryRuns(bookId, source)) {
    const { chapter_id: chapterId } = row;
    if (getMemoryRun(bookId, target, chapterId)) continue;
    if (changed.has(chapterId)) continue;
    if (!isUnfinished(row)) {
      upsertMemoryRun({ ...row, line_id: target });
      continue;
    }
    const inherited: InheritedMemory = {
      book_id: bookId, source_line_id: source, target_line_id: target, chapter_id: chapterId,
      source_task_id: row.task_id ?? "legacy:" + chapterId,
      expected_input_digest: row.input_digest ?? null, status: "waiting",
    };
    saveInherited(inherited);
    upsertMemoryRun({
      ...row, line_id: target, status: "queued", task_id: inheritedTaskId(inherited),
      input_digest: null, updated_at: new Date().toISOString(),
    });
  }
  getDb().prepare(`
    INSERT OR IGNORE INTO archivist_cache (book_id,kind,input_digest,payload_json,updated_at)
    SELECT book_id, 'chapter-summary/' || ? || '/' || SUBSTR(kind,LENGTH(?) + 18),
      input_digest,payload_json,updated_at
    FROM archivist_cache WHERE book_id = ? AND kind LIKE ?
  `).run(target, source, bookId, "chapter-summary/" + source + "/%");
  getDb().prepare(`
    INSERT OR IGNORE INTO archivist_cache (book_id,kind,input_digest,payload_json,updated_at)
    SELECT book_id, 'block-summary/' || ? || '/' || SUBSTR(kind,LENGTH(?) + 16),
      input_digest,payload_json,updated_at
    FROM archivist_cache WHERE book_id = ? AND kind LIKE ?
  `).run(target, source, bookId, "block-summary/" + source + "/%");
}

async function invalidateLaterMemory(bookId: string, lineId: string, chapterId: string): Promise<void> {
  const line = getDb().prepare("SELECT source_line_id FROM lines WHERE book_id = ? AND id = ?").get(bookId, lineId);
  const runs = allMemoryRuns(bookId, lineId);
  if (!line?.source_line_id && ![...runs.values()].some(({ task_id }) => task_id?.startsWith("stay:"))) return;
  const framework = await readFramework(bookId, lineId);
  const chapters = allChapters(framework);
  const start = chapters.findIndex(({ id }) => id === chapterId);
  if (start < 0) return;
  const later = chapters.slice(start + 1).filter((chapter) => {
    const run = runs.get(chapter.id);
    return Boolean(
      chapter.status === "done" &&
      run?.status === "complete" &&
      run.input_digest &&
      (line?.source_line_id || run.task_id?.startsWith("stay:")),
    );
  });
  if (later.length === 0) return;
  const [cards, memory, template] = await Promise.all([
    listCards(bookId, lineId),
    loadMemory(bookId, framework, lineId),
    getBookTemplate(bookId, lineId),
  ]);
  for (const chapter of later) {
    const run = runs.get(chapter.id)!;
    const index = chapters.indexOf(chapter);
    const { text } = await readChapterBody(bookId, chapter.id, lineId);
    if (!text.trim()) continue;
    const current = buildChapterMemoryInput(framework, index, chapter, text, cards, memory, template);
    if (current.inputDigest !== run.input_digest) {
      scheduleChapterMemory(bookId, lineId, chapter.id, { force: true });
    }
  }
}

const inheritedReconcilers = new Set<string>();

export function finishInheritedMemory(bookId: string, lineId: string): void {
  const key = bookId + "/" + lineId;
  if (inheritedReconcilers.has(key)) return;
  inheritedReconcilers.add(key);
  outsideBookLock(() => {
    void withBookLock(bookId, () => reconcileInheritedMemory(bookId, lineId))
      .catch((error: unknown) => console.warn("[archivist] 新线接续任务失败", error instanceof AppError ? error.code : "inherit_failed"))
      .finally(() => inheritedReconcilers.delete(key));
  });
}

async function reconcileInheritedMemory(bookId: string, lineId: string): Promise<void> {
  const db = getDb();
  const pending = db.prepare(`
    SELECT * FROM line_inherited_tasks WHERE book_id = ? AND target_line_id = ?
    AND status IN ('waiting','pending_earlier_chapters','recomputing','stay_recompute','fork_recompute')
  `).all(bookId, lineId) as unknown as InheritedMemory[];
  if (!pending.length) return;
  if (!isLineActive(bookId, lineId)) {
    db.prepare("UPDATE line_inherited_tasks SET status = 'cancelled' WHERE book_id = ? AND target_line_id = ?").run(bookId, lineId);
    return;
  }
  const chapters = allChapters(await readFramework(bookId, lineId));
  const positions = new Map(chapters.map(({ id }, index) => [id, index]));
  pending.sort((a, b) => (positions.get(a.chapter_id) ?? Infinity) - (positions.get(b.chapter_id) ?? Infinity));
  for (const row of pending) {
    const chapterId = row.chapter_id;
    const index = positions.get(chapterId);
    const saveStatus = (status: string) => saveInherited({ ...row, status });
    if (index === undefined || chapters[index]?.status !== "done") {
      saveStatus("cancelled");
      continue;
    }
    const stored = getMemoryRun(bookId, lineId, chapterId);
    if (row.status === "recomputing" || row.status === "stay_recompute" || row.status === "fork_recompute") {
      if (stored?.status === "interrupted" || !stored) {
        const taskId = inheritedTaskId(row) + (row.status === "recomputing" ? ":redo" : "");
        scheduleChapterMemory(bookId, lineId, chapterId, { force: true, taskId });
      } else if (!isUnfinished(stored)) {
        saveStatus(stored.status === "complete" ? "complete" : "failed");
      }
      continue;
    }
    if (stored?.task_id !== inheritedTaskId(row)) {
      saveStatus("cancelled");
      continue;
    }
    const earlierPending = chapters.slice(0, index)
      .some(({ id }) => isUnfinished(getMemoryRun(bookId, lineId, id)));
    if (earlierPending) {
      if (row.status !== "pending_earlier_chapters") saveStatus("pending_earlier_chapters");
      continue;
    }
    const source = getMemoryRun(bookId, row.source_line_id, chapterId);
    const matchingSource = source?.task_id === row.source_task_id && isLineActive(bookId, row.source_line_id);
    if (matchingSource && isUnfinished(source)) continue;
    const actual = await memoryInputFor(bookId, lineId, chapterId);
    const expected = row.expected_input_digest ?? (matchingSource ? source.input_digest : null);
    const cached = expected && actual?.inputDigest === expected
      ? findMemoryResult(bookId, chapterId, expected, row.source_task_id)
      : null;
    if (actual && cached) {
      await applyMemoryResult({ bookId, lineId, chapterId }, actual.inputDigest, inheritedTaskId(row), cached.candidates, cached.optionalRounds);
      saveStatus("reused");
      await invalidateLaterMemory(bookId, lineId, chapterId);
    } else if (actual) {
      saveStatus("recomputing");
      scheduleChapterMemory(bookId, lineId, chapterId, { force: true, taskId: inheritedTaskId(row) + ":redo" });
    }
  }
}

export function recoverInheritedMemory(): void {
  for (const row of getDb().prepare(`
    SELECT DISTINCT book_id,target_line_id FROM line_inherited_tasks
    WHERE status IN ('waiting','pending_earlier_chapters','recomputing','stay_recompute','fork_recompute')
  `).all()) {
    finishInheritedMemory(String(row.book_id), String(row.target_line_id));
  }
}

export async function transferChapterMemory(bookId: string, lineId: string, forkId: string, chapterId: string, operationId?: string): Promise<void> {
  const input = await memoryInputFor(bookId, lineId, chapterId);
  if (!input) return;
  const taskId = "stay:" + (operationId ?? forkId) + ":" + chapterId;
  const existing = getMemoryRun(bookId, lineId, chapterId);
  if (existing?.task_id === taskId && (existing.status === "complete" || isUnfinished(existing))) return;
  const forked = getMemoryRun(bookId, forkId, chapterId);
  const cached = forked?.status === "complete" && forked?.input_digest === input.inputDigest
    ? findMemoryResult(bookId, chapterId, input.inputDigest, forked.task_id)
    : null;
  if (cached) {
    await applyMemoryResult({ bookId, lineId, chapterId }, input.inputDigest, taskId, cached.candidates, cached.optionalRounds);
    await invalidateLaterMemory(bookId, lineId, chapterId);
    return;
  }
  saveInherited({
    book_id: bookId, source_line_id: forkId, target_line_id: lineId, chapter_id: chapterId,
    source_task_id: taskId, expected_input_digest: input.inputDigest, status: "stay_recompute",
  });
  scheduleChapterMemory(bookId, lineId, chapterId, { force: true, taskId });
}

interface OptionalMemoryRoundReport {
  label: string;
  status: "complete" | "failed" | "skipped";
  count: number;
  errorCode?: string;
}

export async function runOptionalMemoryRound(
  label: string,
  run: () => Promise<ExtractedRecord[]>,
): Promise<{ records: ExtractedRecord[]; report: OptionalMemoryRoundReport }> {
  try {
    const records = await run();
    return { records, report: { label, status: "complete", count: records.length } };
  } catch (error) {
    const errorCode = error instanceof AppError ? error.code : "memory_failed";
    console.warn(`[archivist] ${label}这一轮没成功，这一章按已有的结果记`, errorCode);
    return { records: [], report: { label, status: "failed", count: 0, errorCode } };
  }
}

export { BACKGROUND_RETRY_DELAYS };

export function retryTransient<T>(
  run: () => Promise<T>,
  options: { delays?: readonly number[]; onWait?: (ms: number) => void } = {},
): Promise<T> {
  return retryBackgroundTransient(run, {
    delays: options.delays,
    onWait: options.onWait ? (ms) => options.onWait?.(ms) : undefined,
  });
}

async function aiCall(
  options: Parameters<typeof complete>[0] & { retryDelays?: readonly number[] },
): Promise<Awaited<ReturnType<typeof complete>>> {
  const { retryDelays, ...rest } = options;
  return retryTransient(() => complete({ ...rest, taskType: rest.taskType ?? "memory" }), {
    delays: retryDelays,
  });
}

async function callArchiveJson<T>(
  options: Parameters<typeof complete>[0] & {
    retryDelays?: readonly number[];
    completeFn?: (opts: Parameters<typeof complete>[0]) => Promise<string>;
  },
  validate: (parsed: unknown) => T,
  retryHint = "上一次的输出格式不合格。请严格按格式重新输出一个完整 JSON。",
): Promise<T> {
  const { completeFn, ...completeOptions } = options;
  const attemptMessages = [...completeOptions.messages];
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const text = completeFn
      ? await completeFn({
          ...completeOptions,
          messages: attemptMessages,
          taskType: completeOptions.taskType ?? "memory",
        })
      : (await aiCall({
          ...completeOptions,
          messages: attemptMessages,
          taskType: completeOptions.taskType ?? "memory",
        })).text;
    try {
      const parsed = extractJson(text);
      return validate(parsed);
    } catch (error) {
      lastError = error;
      if (attempt === 0) {
        if (text.trim()) {
          attemptMessages.push({ role: "assistant", content: text.slice(0, 1200) });
        }
        attemptMessages.push({ role: "user", content: retryHint });
      }
    }
  }
  throw lastError;
}

const EXTRACT_KNOWLEDGE_PROMPT = `【知情记录抽取】你是中文长篇小说档案员，专门抽取人物「知情状态」的新增或变更。
只输出一个 JSON 对象，不要 Markdown，不要解释。格式：
{"records":[{"subject":"角色正式姓名","knowledgeTopic":"3到16字知识点主题键","content":"角色在本章确认得知的具体事实，一句话，15-60字","quote":"正文里直接证明该角色亲历、亲闻或得知此事实的逐字原话"}]}
硬性要求：
1. 每章最多抽取 6 条高信息量关键知情变更（秘密揭晓、关键线索获知、误会澄清、他人当场告知的决定性事实）。
2. 只抽取角色在本章亲历、亲眼所见、亲耳听闻、确认得知或当场被告知的具体事实或秘密。
3. 严禁记录：市井传言、未经证实的谣言（如“镇上都说/传言某人……”而未证实）、人物心理猜疑、梦境、回忆闪回以及无关痛痒的日常琐事。
4. subject 必须填写得知该事实的具体人物姓名（使用资料库正式名称），不要填物件或地点。
5. knowledgeTopic 为 3-16 字符的规范主题键（如“密室密码”“纵火真凶”），同一秘密在不同章节认知变化尽量沿用同一主题键，不同秘密用不同主题键。
6. quote 必须逐字复制本章正文原话（跨句只能用“……”连接），不得改写。没有新增关键知情则返回 {"records":[]}。`;

export interface KnowledgeExtractInput {
  chapterNumber: number;
  chapterTitle: string;
  text: string;
  characters: readonly string[];
  knownKnowledge?: string;
  lore?: string;
}

function normalizeExtractedKnowledge(root: unknown): ExtractedRecord[] {
  const raw = root as { records?: unknown } | null;
  const list = Array.isArray(raw?.records) ? raw!.records : Array.isArray(root) ? root : [];
  const out: ExtractedRecord[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const subject = clean(record.subject, 60);
    const content = clean(record.content, 200);
    const quote = clean(record.quote, MAX_QUOTE);
    if (!subject || !content || !quote) continue;
    const rawTopic = clean(record.knowledgeTopic ?? record.topic, 32);
    const knowledgeTopic = rawTopic || clean(content.startsWith(subject) ? content.slice(subject.length).replace(/^[：:，,\s]+/, "") : content, 16) || content.slice(0, 16);
    out.push({
      category: "知情记录",
      subject,
      aspect: "知情",
      content,
      quote,
      knowledgeTopic: knowledgeTopic.slice(0, 16),
    });
    if (out.length >= 6) break;
  }
  return out;
}

export async function extractChapterKnowledge(
  input: KnowledgeExtractInput,
  completeFn?: (options: Parameters<typeof complete>[0]) => Promise<string>,
): Promise<ExtractedRecord[]> {
  if (!input.text.trim() || input.characters.length === 0) return [];
  const userContent = `【知情记录抽取】第 ${input.chapterNumber} 章《${input.chapterTitle}》正文：
---
${input.text}
---
本章出场或涉及人物：${input.characters.join("、")}
资料库人物与相关设定：${input.lore || "（还没有资料卡）"}
到上一章为止相关人物已知的信息：
${input.knownKnowledge || "（还没有知情记录）"}
请抽取本章新增或变更的人物知情记录（最多 6 条）。`;
  return callArchiveJson(
    {
      messages: [
        { role: "system", content: EXTRACT_KNOWLEDGE_PROMPT },
        { role: "user", content: userContent },
      ],
      timeoutMs: 65_000,
      retryDelays: [],
      maxTokens: 4096,
      temperature: 0.2,
      taskType: "memory",
      completeFn,
    },
    (parsed) => {
      if (!Array.isArray(parsed) && !Array.isArray((parsed as { records?: unknown } | null)?.records)) {
        throw new Error("invalid knowledge record format");
      }
      return normalizeExtractedKnowledge(parsed);
    },
    "上一次知情记录抽取的输出格式不合格。请严格输出 JSON：{\"records\":[{\"subject\":\"...\",\"knowledgeTopic\":\"...\",\"content\":\"...\",\"quote\":\"...\"}]}。",
  );
}

async function extract(input: {
  chapterNumber: number;
  chapterTitle: string;
  text: string;
  known: string;
  lore: string;
  template?: string;
  supplement?: ExtractedRecord[];
  baseline?: ExtractedRecord[];
}): Promise<ExtractedRecord[]> {
  const isOptional = Boolean(input.baseline || input.supplement);
  const baseSystem = input.baseline
    ? BASELINE_PROMPT
    : input.supplement
      ? SUPPLEMENT_PROMPT
      : EXTRACT_PROMPT;

  const system = `${baseSystem}\n${STATE_RECORD_RULES}`;
  const already = input.baseline ?? input.supplement;
  const userContent = already && already.length > 0
    ? `${extractUserPrompt(input)}\n\n上一轮已经记下的（不要重复）：\n${already
        .map((record) => `- [${record.aspect}] ${record.subject}：${record.content}`)
        .join("\n")}`
    : extractUserPrompt(input);
  const messages: ChatMessage[] = [
    { role: "system", content: system },
    { role: "user", content: userContent },
  ];
  try {
    return await callArchiveJson(
      {
        messages,
        timeoutMs: isOptional ? 65_000 : 100_000,
        retryDelays: isOptional ? [] : undefined,
        maxTokens: 8192,
        temperature: 0.2,
        taskType: "memory",
      },
      (parsed) => {
        if (!Array.isArray(parsed) && !Array.isArray((parsed as { records?: unknown } | null)?.records)) {
          throw new Error("invalid record format");
        }
        let allowedCategories: string[] | undefined;
        if (input.template) {
          try {
            const parsedTemplate = JSON.parse(input.template) as Array<{ category?: unknown }>;
            if (Array.isArray(parsedTemplate)) {
              const extractedCats = parsedTemplate
                .map((entry) => (typeof entry?.category === "string" ? entry.category.trim() : ""))
                .filter((cat) => Boolean(cat) && cat !== "知情记录");
              if (extractedCats.length) allowedCategories = extractedCats;
            }
          } catch {
            allowedCategories = undefined;
          }
        }
        return normalizeExtracted(parsed, allowedCategories);
      },
      "上一次的输出格式不合格。请严格按格式重新输出一个完整 JSON。",
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "memory_extract_invalid",
      "AI 返回的记忆格式不对，这一章没记上，请点“重记”再试",
      502,
    );
  }
}

function normalizedFactText(content: string): string {

  return content.normalize("NFKC")
    .replace(/(?<!\d),(?!\d)|[、;]|[。!?]+$/gu, "")
    .replace(/\s+/gu, "");
}

export function dedupeRecords(records: ExtractedRecord[]): ExtractedRecord[] {
  const seen = new Set<string>();
  const out: ExtractedRecord[] = [];
  for (const record of records) {
    const key = JSON.stringify([
      record.category, record.subject, record.aspect, record.knowledgeTopic,
      normalizedFactText(record.content),
      record.quote.normalize("NFKC").replace(/\s+/gu, ""),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(record);
    if (out.length >= 40) break;
  }
  return out;
}

type MemoryJudge = (messages: ChatMessage[]) => Promise<unknown>;

export const VERIFY_BATCH_SIZE = 7;

export async function modelMemoryJudge(messages: ChatMessage[]): Promise<{ results: unknown[] }> {
  try {
    return await callArchiveJson(
      { messages, timeoutMs: 85_000, retryDelays: [3_000, 8_000], maxTokens: 10_240, temperature: 0, taskType: "memory" },
      (parsed) => {
        const results = (parsed as { results?: unknown } | null)?.results;
        if (!Array.isArray(results)) {
          throw new Error("invalid verify format");
        }
        const hasIndexedRow = results.some(
          (row) => row !== null && typeof row === "object" && parseRowIndex((row as { index?: unknown }).index) !== null,
        );
        if (!hasIndexedRow) {
          throw new Error("empty or unindexed verify results");
        }
        return { results };
      },
      "上一次核对输出的格式不合格（缺少有效 JSON 或 results 为空）。请重新输出完整 JSON 对象：{\"results\":[{\"index\":0,\"supported\":true,\"assertions\":[...],\"note\":\"\",\"sameAsRevoked\":[]}]}。",
    );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError("memory_verify_invalid", "档案员的核对结果读不了，请点重记再试", 502);
  }
}

export async function verifyMemoryRecords(
  text: string,
  records: ExtractedRecord[],
  revoked: RevokedFact[] = [],
  judge: MemoryJudge = modelMemoryJudge,
  characterNotes = "",
): Promise<CheckedMemory[]> {
  const quotes = new ChapterQuotes(text);
  const checked = records.map<CheckedMemory>((record) => ({
    supported: false, anchor: quotes.locate(record.quote), content: record.content,
  }));
  const anchored = records.map((record, index) => ({ record, index }))
    .filter(({ index }) => checked[index]!.anchor !== null);
  if (anchored.length === 0) return checked;

  const batches: Array<typeof anchored> = [];
  for (let offset = 0; offset < anchored.length; offset += VERIFY_BATCH_SIZE) {
    batches.push(anchored.slice(offset, offset + VERIFY_BATCH_SIZE));
  }
  await Promise.all(batches.map(async (batch) => {
    let root: { results?: unknown } | null = null;
    try {
      const prompt = verifyUserPrompt(text, batch.map(({ record }) => record), revoked);
      const identities = characterNotes
        ? "资料库中的人物简介（只用于辨认人物，不作本章变化的证据）：\n" + characterNotes + "\n"
        : "";
      const response = await judge([
        { role: "system", content: VERIFY_PROMPT },
        { role: "user", content: identities + prompt },
      ]);
      root = response as { results?: unknown } | null;
      if (!Array.isArray(root?.results)) {
        throw new AppError("memory_verify_invalid", "档案员的核对结果读不了，请点重记再试", 502);
      }
    } catch (error) {
      const fallbackNote = error instanceof AppError && error.code === "content_blocked"
        ? "核对触发内容安全限制，已暂存待确认"
        : error instanceof AppError && error.code === "memory_verify_invalid"
          ? "核对返回格式异常，已暂存待确认"
          : "核对服务暂时不可用，已暂存待确认";
      console.warn("[archivist] 核对批次降级为待确认", error instanceof AppError ? error.code : "verify_failed");
      for (const { index } of batch) {
        checked[index]!.note = fallbackNote;
      }
      return;
    }

    for (const [position, { index }] of batch.entries()) {
      const answers = root.results.filter((row: unknown) =>
        row !== null && typeof row === "object" && parseRowIndex((row as { index: unknown }).index) === position);
      const current = checked[index]!;
      if (answers.length !== 1) {
        current.note ||= answers.length === 0
          ? "核对结果缺少该条判定，已暂存待确认"
          : "核对结果返回了重复序号，已暂存待确认";
        continue;
      }
      const row = answers[0] as Record<string, unknown>;
      applyMemoryJudgment(quotes, current, row);
      if (Array.isArray(row.sameAsRevoked)) {
        const ids = row.sameAsRevoked.map((id: unknown) => parseRowIndex(id));
        if (ids.every((id): id is number => id !== null && revoked[id] !== undefined)) {
          current.comparedRevokedIds = revoked.map((entry) => entry.id);
          current.equivalentRevokedIds = ids.map((id) => revoked[id]!.id);
        }
      }
    }
  }));
  return checked;
}

export interface ChapterSummary {
  chapterId: string;
  summary: string;
  version: string;
}

export interface ArchiveSelection {
  chapterId: string;
  text: string;
  reason: string;
}

export interface ContextSelectionResult {
  selection: ArchiveSelection[];
  coverage: CoverageInfo;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function cachedArchive(bookId: string, kind: string, inputDigest: string): unknown {
  const row = getDb().prepare(`
    SELECT payload_json FROM archivist_cache WHERE book_id = ? AND kind = ? AND input_digest = ?
  `).get(bookId, kind, inputDigest) as { payload_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json);
  } catch {
    console.warn("[archivist] 旧缓存读不了", kind);
    return null;
  }
}

function latestCachedArchive(bookId: string, kind: string): unknown {
  const row = getDb().prepare(`
    SELECT payload_json FROM archivist_cache WHERE book_id = ? AND kind = ?
    ORDER BY updated_at DESC LIMIT 1
  `).get(bookId, kind) as { payload_json: string } | undefined;
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json);
  } catch {
    console.warn("[archivist] 旧缓存读不了", kind);
    return null;
  }
}

function cacheArchive(bookId: string, kind: string, inputDigest: string, value: unknown): void {
  getDb().prepare(`
    INSERT INTO archivist_cache (book_id, kind, input_digest, payload_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (book_id, kind, input_digest) DO UPDATE SET
      payload_json = excluded.payload_json, updated_at = excluded.updated_at
  `).run(bookId, kind, inputDigest, JSON.stringify(value), new Date().toISOString());
}

function summaryOf(value: unknown): string {
  return clean((value as { summary?: unknown } | null)?.summary, 400);
}

function summaryKind(lineId: string, chapterId: string): string {
  return `chapter-summary/${lineId}/${chapterId}`;
}

export function blockSummaryKind(lineId: string, partId: string, blockIdx: number): string {
  return `block-summary/${lineId}/${partId}/${blockIdx}`;
}

export function getChapterSummaries(
  bookId: string,
  lineId: string,
  chapters: readonly Chapter[],
): ChapterSummary[] {
  if (chapters.length === 0) return [];
  const wordCounts = getChapterWordCountsForLine(bookId, lineId);
  const cachedByPrefix = listArchivistCacheByPrefix(bookId, `chapter-summary/${lineId}/`);
  const summaries: ChapterSummary[] = [];
  for (const chapter of chapters) {
    const current = wordCounts.get(chapter.id);
    if (!current) continue;
    const inputDigest = digest([chapter.title, current.version]);
    const summary = summaryOf(cachedByPrefix.get(`${summaryKind(lineId, chapter.id)}\u0000${inputDigest}`) ?? null);
    if (summary) summaries.push({ chapterId: chapter.id, summary, version: current.version });
  }
  return summaries;
}

function parseSummaryResult(parsed: unknown): string {
  const summary = summaryOf(parsed);
  if (!summary || summary === "提要") {
    throw new Error("invalid summary");
  }
  return summary;
}

export async function writeBlockSummaries(bookId: string, lineId: string, part: FrameworkPart): Promise<void> {
  const blockSize = SCALE_BUDGETS.blockSummarySize;
  if (part.chapters.length < blockSize) return;
  for (let blockIdx = 0; (blockIdx + 1) * blockSize <= part.chapters.length; blockIdx += 1) {
    const chunk = part.chapters.slice(blockIdx * blockSize, (blockIdx + 1) * blockSize);
    if (chunk.some((chapter) => chapter.status !== "done")) continue;
    const chapters = getChapterSummaries(bookId, lineId, chunk);
    if (chapters.length !== chunk.length) continue;
    const kind = blockSummaryKind(lineId, part.id, blockIdx);
    const inputDigest = digest([part.title, blockIdx, chapters]);
    if (summaryOf(cachedArchive(bookId, kind, inputDigest))) continue;
    const rangeLabel = `${part.title} 第 ${blockIdx * blockSize + 1}-${(blockIdx + 1) * blockSize} 章`;
    scheduleBackground(`${bookId}::${kind}::${inputDigest}`, async () => {
      try {
        const summary = await callArchiveJson(
          {
            messages: [
              {
                role: "system",
                content: "档案员块提要。根据给出的这一段连续章节提要，用约两百字概括这一阶段已经发生的关键事件、人物变动与伏笔。只返回 JSON：{\"summary\":\"提要\"}。",
              },
              { role: "user", content: JSON.stringify({ title: rangeLabel, partId: part.id, blockIdx, chapters }) },
            ],
            timeoutMs: 50_000,
            retryDelays: [],
            maxTokens: 4096,
            taskType: "memory",
          },
          parseSummaryResult,
        );
        cacheArchive(bookId, kind, inputDigest, {
          summary,
          partId: part.id,
          blockIdx,
          chapterIds: chunk.map((chapter) => chapter.id),
        });
      } catch (error) {
        console.warn("[archivist] 块提要生成跳过", `${part.id}#${blockIdx}`, error instanceof AppError ? error.code : "summary_invalid");
      }
    });
  }
}

async function writePartSummary(bookId: string, lineId: string, part: FrameworkPart): Promise<void> {
  if (part.chapters.length === 0 || part.chapters.some((chapter) => chapter.status !== "done")) return;
  const chapters = getChapterSummaries(bookId, lineId, part.chapters);
  if (chapters.length !== part.chapters.length) return;
  const kind = `part-summary/${lineId}/${part.id}`;
  const inputDigest = digest([part.title, chapters]);
  if (summaryOf(cachedArchive(bookId, kind, inputDigest))) return;
  scheduleBackground(`${bookId}::${kind}::${inputDigest}`, async () => {
    try {
      const summary = await callArchiveJson(
        {
          messages: [
            { role: "system", content: "档案员部提要。根据给出的各章提要，用约两百字概括这一部已经发生的事件。只返回 JSON：{\"summary\":\"提要\"}。" },
            { role: "user", content: JSON.stringify({ title: part.title, chapters }) },
          ],
          timeoutMs: 50_000,
          retryDelays: [],
          maxTokens: 4096,
          taskType: "memory",
        },
        parseSummaryResult,
      );
      cacheArchive(bookId, kind, inputDigest, { summary });
    } catch (error) {
      console.warn("[archivist] 部提要生成跳过", part.id, error instanceof AppError ? error.code : "summary_invalid");
    }
  });
}

function scheduleChapterSummary(item: QueueItem): void {
  if (!isConfigured()) return;
  const { bookId, lineId, chapterId } = item;
  scheduleBackground(keyOf(item) + "::summary", async () => {
    if (!isLineActive(bookId, lineId)) return;
    const framework = await readFramework(bookId, lineId);
    const part = framework.parts.find((part) => part.chapters.some((entry) => entry.id === chapterId));
    const chapter = part?.chapters.find((entry) => entry.id === chapterId && entry.status === "done");
    if (!part || !chapter) return;
    const body = await readChapterBody(bookId, chapterId, lineId);
    if (!body.text.trim()) return;
    const kind = summaryKind(lineId, chapterId);
    const inputDigest = digest([chapter.title, body.version]);
    if (!summaryOf(cachedArchive(bookId, kind, inputDigest))) {
      try {
        const summary = await callArchiveJson(
          {
            messages: [
              { role: "system", content: "档案员章提要。用约两百字总结这一章已经发生的事件，保留姓名、地点和物件的真实变动。只返回 JSON：{\"summary\":\"提要\"}。" },
              { role: "user", content: JSON.stringify({ chapterId, title: chapter.title, body: body.text }) },
            ],
            timeoutMs: 50_000,
            retryDelays: [],
            maxTokens: 4096,
            taskType: "memory",
          },
          parseSummaryResult,
        );
        cacheArchive(bookId, kind, inputDigest, { summary });
        publish(bookId, "memory", { lineId, chapterId, chapterSummaryReady: true });
      } catch (error) {
        console.warn("[archivist] 章提要生成跳过", chapterId, error instanceof AppError ? error.code : "summary_invalid");
      }
    }
    const chapters = allChapters(framework);
    const position = chapters.findIndex((entry) => entry.id === chapterId);
    const next = chapters[position + 1];
    if (next && position > 0) {
      requestContextSelectionWithCoverage(bookId, lineId, next, chapters.slice(0, position).filter((entry) => entry.status === "done"));
    }
    await writeBlockSummaries(bookId, lineId, part);
    await writePartSummary(bookId, lineId, part);
  });
}

function selectionOf(value: unknown): ArchiveSelection[] | null {
  if (!Array.isArray(value)) return null;
  if (value.some((item) => !item || typeof item.chapterId !== "string" ||
      typeof item.text !== "string" || typeof item.reason !== "string")) return null;
  return value as ArchiveSelection[];
}

function coverageOf(value: unknown): CoverageInfo | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.totalChapters !== "number" || typeof raw.consideredChapters !== "number") return null;
  return {
    totalChapters: raw.totalChapters,
    consideredChapters: raw.consideredChapters,
    ...(typeof raw.shards === "number" ? { shards: raw.shards } : {}),
    ...(typeof raw.failedShards === "number" ? { failedShards: raw.failedShards } : {}),
    ...(Array.isArray(raw.failedChapterIds)
      ? { failedChapterIds: raw.failedChapterIds.filter((id): id is string => typeof id === "string") }
      : {}),
    ...(typeof raw.omitted === "number" ? { omitted: raw.omitted } : {}),
    ...(typeof raw.truncated === "boolean" ? { truncated: raw.truncated } : {}),
    ...(raw.stage === "parts" || raw.stage === "chapters" ? { stage: raw.stage } : {}),
  };
}

function selectionResultOf(value: unknown, fallbackTotal: number): ContextSelectionResult | null {
  const legacy = selectionOf(value);
  if (legacy) {
    return {
      selection: legacy,
      coverage: {
        totalChapters: fallbackTotal,
        consideredChapters: fallbackTotal,
        omitted: 0,
        truncated: false,
        stage: "chapters",
      },
    };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as { selection?: unknown; coverage?: unknown };
  const selection = selectionOf(obj.selection);
  if (!selection) return null;
  const coverage = coverageOf(obj.coverage) ?? {
    totalChapters: fallbackTotal,
    consideredChapters: fallbackTotal,
    omitted: 0,
    truncated: false,
    stage: "chapters",
  };
  return { selection, coverage };
}

function relevantExcerpt(text: string, chapter: Chapter): string {
  let best = "";
  let bestScore = -1;
  for (const paragraph of text.split(/\n+/)) {
    if (!paragraph.trim()) continue;
    const score = chapter.characters.reduce((sum, name) => sum + Number(name !== "" && paragraph.includes(name)), 0);
    if (score > bestScore) {
      bestScore = score;
      best = paragraph;
    }
  }
  return best.slice(0, 1_000);
}

interface HierarchicalBlock {
  blockId: string;
  partId: string;
  partTitle: string;
  blockIdx: number;
  chapterIds: string[];
  summary: string;
}

function buildHierarchicalBlocks(
  bookId: string,
  lineId: string,
  framework: Framework,
  older: readonly Chapter[],
  summaryById: ReadonlyMap<string, ChapterSummary>,
): HierarchicalBlock[] {
  const blockSize = SCALE_BUDGETS.blockSummarySize;
  const olderIds = new Set(older.map((chapter) => chapter.id));
  const blocks: HierarchicalBlock[] = [];
  const covered = new Set<string>();

  for (const part of framework.parts) {
    const partChapters = part.chapters;
    const totalBlocks = Math.ceil(partChapters.length / blockSize);
    for (let blockIdx = 0; blockIdx < totalBlocks; blockIdx += 1) {
      const slice = partChapters
        .slice(blockIdx * blockSize, (blockIdx + 1) * blockSize)
        .filter((chapter) => olderIds.has(chapter.id));
      if (slice.length === 0) continue;
      for (const chapter of slice) covered.add(chapter.id);

      const blockSummaries = slice
        .map((chapter) => summaryById.get(chapter.id))
        .filter((item): item is ChapterSummary => Boolean(item));
      const blockKind = blockSummaryKind(lineId, part.id, blockIdx);
      const exactBlockSummary = summaryOf(
        cachedArchive(bookId, blockKind, digest([part.title, blockIdx, blockSummaries])),
      );
      const latestBlockSummary = exactBlockSummary || summaryOf(latestCachedArchive(bookId, blockKind));
      const partSummary =
        !latestBlockSummary && totalBlocks === 1
          ? summaryOf(latestCachedArchive(bookId, `part-summary/${lineId}/${part.id}`))
          : "";
      const fallbackSummary = blockSummaries
        .map((item) => item.summary)
        .join("；")
        .slice(0, 260);
      blocks.push({
        blockId: `${part.id}::${blockIdx}`,
        partId: part.id,
        partTitle: part.title,
        blockIdx,
        chapterIds: slice.map((chapter) => chapter.id),
        summary: latestBlockSummary || partSummary || fallbackSummary || part.summary || part.title,
      });
    }
  }

  const remaining = older.filter((chapter) => !covered.has(chapter.id));
  for (let offset = 0; offset < remaining.length; offset += blockSize) {
    const slice = remaining.slice(offset, offset + blockSize);
    const blockIdx = Math.floor(offset / blockSize);
    blocks.push({
      blockId: `misc::${blockIdx}`,
      partId: "misc",
      partTitle: "其他前文",
      blockIdx,
      chapterIds: slice.map((chapter) => chapter.id),
      summary: slice
        .map((chapter) => summaryById.get(chapter.id)?.summary ?? chapter.outline ?? chapter.title)
        .join("；")
        .slice(0, 260),
    });
  }
  return blocks;
}

function buildStage2Candidates(
  older: readonly Chapter[],
  summaryById: ReadonlyMap<string, ChapterSummary>,
  selectedBlockIds: readonly string[],
  blocks: readonly HierarchicalBlock[],
  openForeshadowingChapterIds: readonly string[],
  characterOriginChapterIds: readonly string[],
): ChapterSummary[] {
  const olderOrder = new Map(older.map((chapter, index) => [chapter.id, index] as const));
  const picked = new Set<string>();
  const maxStage2 = SCALE_BUDGETS.maxStage2Summaries;

  const tryAdd = (chapterId: string) => {
    if (picked.size >= maxStage2) return;
    if (!olderOrder.has(chapterId)) return;
    picked.add(chapterId);
  };

  for (const chapter of older.slice(-SCALE_BUDGETS.recentChaptersAlwaysIncluded)) {
    tryAdd(chapter.id);
  }

  for (const chId of openForeshadowingChapterIds) {
    tryAdd(chId);
  }

  for (const chId of characterOriginChapterIds) {
    tryAdd(chId);
  }

  const selectedSet = new Set(selectedBlockIds);
  for (const block of blocks) {
    if (!selectedSet.has(block.blockId)) continue;
    for (const chId of block.chapterIds) {
      tryAdd(chId);
      if (picked.size >= maxStage2) break;
    }
    if (picked.size >= maxStage2) break;
  }

  return [...picked]
    .sort((a, b) => (olderOrder.get(a) ?? 0) - (olderOrder.get(b) ?? 0))
    .map((id) => summaryById.get(id))
    .filter((entry): entry is ChapterSummary => Boolean(entry));
}

async function selectFromSummaries(
  bookId: string,
  lineId: string,
  chapter: Chapter,
  target: { chapterId: string; title: string; outline: string; emotion: string; characters: string[] },
  candidateSummaries: readonly ChapterSummary[],
): Promise<ArchiveSelection[]> {
  if (candidateSummaries.length === 0) return [];
  const raw = await callArchiveJson(
    {
      messages: [
        { role: "system", content: "档案员旧章精选。根据本章章纲从给出的前文章提要选最多五个相关旧章。没有需要的前文就返回空列表。只返回 JSON：{\"selection\":[{\"chapterId\":\"候选的永久章ID\",\"reason\":\"与本章有关的具体原因\"}]}。" },
        { role: "user", content: JSON.stringify({ chapter: target, candidates: candidateSummaries }) },
      ],
      timeoutMs: 50_000,
      retryDelays: [],
      maxTokens: 4096,
      taskType: "memory",
    },
    (parsed) => {
      const list = (parsed as { selection?: unknown } | null)?.selection;
      if (!Array.isArray(list)) throw new Error("invalid selection");
      return list;
    },
  );
  const candidates = new Set(candidateSummaries.map((entry) => entry.chapterId));
  const selection: ArchiveSelection[] = [];
  for (const choice of raw) {
    if (selection.length >= 5) break;
    if (!choice || typeof choice.chapterId !== "string" || !candidates.delete(choice.chapterId)) continue;
    const reason = clean(choice.reason, 200);
    if (!reason) continue;
    const body = await readChapterBody(bookId, choice.chapterId, lineId);
    const text = relevantExcerpt(body.text, chapter);
    if (text) selection.push({ chapterId: choice.chapterId, text, reason });
  }
  return selection;
}

export async function executeContextSelection(
  bookId: string,
  lineId: string,
  chapter: Chapter,
  older: readonly Chapter[],
  summaries: readonly ChapterSummary[],
): Promise<ContextSelectionResult> {
  const target = {
    chapterId: chapter.id,
    title: chapter.title,
    outline: chapter.outline,
    emotion: chapter.emotion,
    characters: chapter.characters,
  };

  if (older.length <= SCALE_BUDGETS.hierarchicalThresholdChapters) {
    const selection = await selectFromSummaries(bookId, lineId, chapter, target, summaries);
    return {
      selection,
      coverage: {
        totalChapters: older.length,
        consideredChapters: summaries.length,
        omitted: 0,
        truncated: false,
        stage: "chapters",
      },
    };
  }

  const summaryById = new Map(summaries.map((item) => [item.chapterId, item] as const));
  const [framework, fsh] = await Promise.all([
    readFramework(bookId, lineId),
    listForeshadowing(bookId, lineId).catch(() => ({ enabled: false, items: [] as Array<{ status: string; plantedChapterId: string; title: string }> })),
  ]);
  const openFshItems = fsh.enabled ? fsh.items.filter((item) => item.status === "open") : [];
  const openForeshadowingChapterIds = openFshItems.map((item) => item.plantedChapterId);

  let characterOriginChapterIds: string[] = [];
  if (chapter.characters.length > 0) {
    try {
      const mem = await loadMemory(bookId, framework, lineId);
      const charSet = new Set(chapter.characters.map((name) => name.trim()).filter(Boolean));
      const seenOrigin = new Set<string>();
      for (const entry of mem.active) {
        if (!entry.fromChapterId || seenOrigin.has(entry.fromChapterId)) continue;
        const subjects = entry.subject.split(/[与和]/).map((s) => s.trim()).filter(Boolean);
        if (subjects.some((name) => charSet.has(name))) {
          seenOrigin.add(entry.fromChapterId);
        }
      }
      characterOriginChapterIds = [...seenOrigin];
    } catch {
      characterOriginChapterIds = [];
    }
  }

  const blocks = buildHierarchicalBlocks(bookId, lineId, framework, older, summaryById);
  const validBlockIds = new Set(blocks.map((block) => block.blockId));

  let selectedBlockIds: string[] = [];
  try {
    const stage1Ids = await callArchiveJson(
      {
        messages: [
          {
            role: "system",
            content: `【分块粗筛】档案员分层检索第一阶段。根据本章章纲、出场人物与未回收伏笔，从给出的前文部/块提要中选出最相关的最多 ${SCALE_BUDGETS.maxCandidateBlocks} 个候选块。只返回 JSON：{"blockIds":["候选blockId"]}。`,
          },
          {
            role: "user",
            content: JSON.stringify({
              chapter: target,
              openForeshadowing: openFshItems.map((item) => item.title).slice(0, 20),
              maxBlocks: SCALE_BUDGETS.maxCandidateBlocks,
              blocks: blocks.map((block) => ({
                blockId: block.blockId,
                partTitle: block.partTitle,
                chapterCount: block.chapterIds.length,
                summary: block.summary,
              })),
            }),
          },
        ],
        timeoutMs: 50_000,
        retryDelays: [],
        maxTokens: 2048,
        taskType: "memory",
      },
      (parsed) => {
        const list = (parsed as { blockIds?: unknown } | null)?.blockIds;
        if (!Array.isArray(list)) throw new Error("invalid blockIds");
        return list.filter((id): id is string => typeof id === "string" && validBlockIds.has(id));
      },
    );
    selectedBlockIds = [...new Set(stage1Ids)].slice(0, SCALE_BUDGETS.maxCandidateBlocks);
  } catch (error) {
    console.warn("[archivist] 分块粗筛失败，回退首尾分块", chapter.id, error instanceof AppError ? error.code : "block_filter_failed");
    const fallback = [
      ...blocks.slice(0, 2),
      ...blocks.slice(-Math.max(1, SCALE_BUDGETS.maxCandidateBlocks - 2)),
    ].map((block) => block.blockId);
    selectedBlockIds = [...new Set(fallback)].slice(0, SCALE_BUDGETS.maxCandidateBlocks);
  }

  const stage2Candidates = buildStage2Candidates(
    older,
    summaryById,
    selectedBlockIds,
    blocks,
    openForeshadowingChapterIds,
    characterOriginChapterIds,
  );
  const selection = await selectFromSummaries(bookId, lineId, chapter, target, stage2Candidates);
  const coverage: CoverageInfo = {
    totalChapters: older.length,
    consideredChapters: stage2Candidates.length,
    shards: blocks.length,
    omitted: Math.max(0, older.length - stage2Candidates.length),
    truncated: false,
    stage: "parts",
  };
  return { selection, coverage };
}

export function requestContextSelectionWithCoverage(
  bookId: string,
  lineId: string,
  chapter: Chapter,
  older: readonly Chapter[],
): ContextSelectionResult | null {
  if (older.length === 0) {
    return {
      selection: [],
      coverage: {
        totalChapters: 0,
        consideredChapters: 0,
        omitted: 0,
        truncated: false,
        stage: "chapters",
      },
    };
  }
  const completeSummaries = new Map(getChapterSummaries(bookId, lineId, older)
    .map((entry) => [entry.chapterId, entry]));
  const wordCounts = getChapterWordCountsForLine(bookId, lineId);

  const summaries = older.map((entry) => completeSummaries.get(entry.id) ?? {
    chapterId: entry.id,
    summary: entry.outline || entry.title,
    version: wordCounts.get(entry.id)?.version ?? entry.updatedAt,
  });
  const target = {
    chapterId: chapter.id, title: chapter.title, outline: chapter.outline,
    emotion: chapter.emotion, characters: chapter.characters,
  };
  const hierarchical = older.length > SCALE_BUDGETS.hierarchicalThresholdChapters;
  const inputDigest = digest([target, summaries, hierarchical ? "v5-hierarchical" : "v1"]);
  const kind = `context-selection/${lineId}/${chapter.id}`;
  const cached = selectionResultOf(cachedArchive(bookId, kind, inputDigest), older.length);
  if (cached) return cached;
  if (!isConfigured()) return null;

  scheduleBackground(`${bookId}::${kind}::${inputDigest}`, async () => {
    try {
      const result = await executeContextSelection(bookId, lineId, chapter, older, summaries);
      cacheArchive(bookId, kind, inputDigest, result);
      publish(bookId, "memory", { lineId, chapterId: chapter.id, contextSelectionReady: true });
    } catch (error) {
      console.warn("[archivist] 旧章精选生成跳过", chapter.id, error instanceof AppError ? error.code : "selection_invalid");
    }
  });
  return null;
}

export function requestContextSelection(
  bookId: string,
  lineId: string,
  chapter: Chapter,
  older: readonly Chapter[],
): ArchiveSelection[] | null {
  return requestContextSelectionWithCoverage(bookId, lineId, chapter, older)?.selection ?? null;
}

export function chapterStatusRows(framework: Framework, runs: Map<string, MemoryRunRow>) {
  const chapters = allChapters(framework);
  return chapters.map((chapter, index) => {
    const row = runs.get(chapter.id) ?? null;
    const status = runView(row);
    return {
      chapterId: chapter.id,
      chapterNumber: index + 1,
      chapterTitle: chapter.title,
      recordCount: row?.record_count ?? 0,
      pendingCount: row?.pending_count ?? 0,
      status: status.status,
      error: status.error,
      updatedAt: status.updatedAt,
    };
  });
}

export { chapterContext, MAIN_LINE };
