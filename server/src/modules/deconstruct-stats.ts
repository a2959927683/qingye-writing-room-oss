import {
  DECONSTRUCT_LIMITS,
  type DeconstructCostEstimate,
  type DeconstructStyleStats,
} from "../../../shared/deconstruct.js";
import { countWords } from "../../../shared/text.js";

const CONNECTORS: readonly string[] = [
  "却",
  "竟",
  "便",
  "只是",
  "然而",
  "仿佛",
  "忽然",
  "于是",
  "顿时",
  "竟然",
  "不过",
  "虽然",
  "但是",
  "随即",
  "不由",
  "似乎",
  "唯有",
  "反倒",
  "毕竟",
];

const STOPWORDS = new Set<string>([
  "的是",
  "了一",
  "一个",
  "不是",
  "没有",
  "什么",
  "自己",
  "他们",
  "我们",
  "你们",
  "这个",
  "那个",
  "已经",
  "可以",
  "因为",
  "所以",
  "但是",
  "如果",
  "就是",
  "还是",
  "这么",
  "那么",
  "怎么",
  "知道",
  "一下",
  "起来",
  "出来",
  "进去",
  "过来",
  "过去",
  "时候",
  "东西",
  "地方",
  "样子",
  "有些",
  "一样",
  "一直",
  "一点",
  "这里",
  "那里",
  "这些",
  "那些",
  "然后",
  "而且",
  "或者",
  "虽然",
  "不过",
  "只是",
  "可是",
  "其实",
  "于是",
  "突然",
  "忽然",
  "说道",
  "问道",
  "笑道",
  "看着",
  "听着",
  "说着",
  "笑着",
  "心中",
  "心里",
  "面前",
  "身后",
  "身旁",
  "手中",
  "眼中",
  "脸上",
]);

const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["“", "”"],
  ["「", "」"],
  ["『", "』"],
];

function roundTo(value: number, digits: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function countDialogueCharsInParagraph(paragraph: string): number {
  let total = 0;
  for (const [open, close] of QUOTE_PAIRS) {
    let cursor = 0;
    while (cursor < paragraph.length) {
      const start = paragraph.indexOf(open, cursor);
      if (start === -1) break;
      const end = paragraph.indexOf(close, start + 1);
      if (end === -1) break;
      const inner = paragraph.slice(start + 1, end);
      total += countWords(inner);
      cursor = end + 1;
    }
  }
  return total;
}

function countMatches(text: string, regex: RegExp): number {
  let count = 0;
  for (const _ of text.matchAll(regex)) {
    count += 1;
  }
  return count;
}

function computeWindowedTtr(text: string, windowSize = 2000): number {
  const tokens: string[] = [];
  for (const match of text.matchAll(/[\u4e00-\u9fff]|[A-Za-z0-9]+/g)) {
    tokens.push(match[0].toLowerCase());
  }
  if (tokens.length === 0) return 0;
  if (tokens.length <= windowSize) {
    return roundTo(new Set(tokens).size / tokens.length, 4);
  }
  let sum = 0;
  let windows = 0;
  for (let start = 0; start + windowSize <= tokens.length; start += windowSize) {
    const uniq = new Set<string>();
    for (let i = start; i < start + windowSize; i += 1) {
      uniq.add(tokens[i]!);
    }
    sum += uniq.size / windowSize;
    windows += 1;
  }
  return windows > 0 ? roundTo(sum / windows, 4) : 0;
}

function extractTopWords(chapters: readonly { id: string; text: string }[], limit = 20): Array<{ word: string; count: number }> {
  const counts = new Map<string, number>();

  const MAX_MAP_SIZE = 120_000;

  for (const chapter of chapters) {
    for (const runMatch of chapter.text.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
      const run = runMatch[0];
      const len = run.length;
      for (let i = 0; i < len; i += 1) {
        const maxGram = Math.min(4, len - i);
        for (let gram = 2; gram <= maxGram; gram += 1) {
          const token = run.slice(i, i + gram);
          if (STOPWORDS.has(token)) continue;

          if (/^[的了在是和与着过吗呢吧啊哦嘛]|[的了在是和与着过吗呢吧啊哦嘛]$/.test(token)) continue;
          counts.set(token, (counts.get(token) ?? 0) + 1);
        }
      }
      if (counts.size > MAX_MAP_SIZE) {
        for (const [k, v] of counts) {
          if (v <= 1) counts.delete(k);
        }
      }
    }
  }

  return [...counts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([word, count]) => ({ word, count }));
}

export function computeTextStyleStats(
  chapters: readonly { id: string; text: string }[],
): DeconstructStyleStats {
  const chapterCount = chapters.length;
  let totalChars = 0;
  let dialogueChars = 0;
  let paragraphCount = 0;
  let paragraphCharsSum = 0;
  let shortParagraphCount = 0;
  const sentenceLengths: number[] = [];

  let commaCount = 0;
  let periodCount = 0;
  let exclamationCount = 0;
  let questionCount = 0;
  let ellipsisCount = 0;
  let dashCount = 0;

  const connectorCounts = new Map<string, number>();
  for (const conn of CONNECTORS) connectorCounts.set(conn, 0);

  const combinedForTtr: string[] = [];

  for (const chapter of chapters) {
    const text = chapter.text.replace(/\r\n?/g, "\n");
    const chapterChars = countWords(text);
    totalChars += chapterChars;
    combinedForTtr.push(text);

    const lines = text.split("\n");
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      paragraphCount += 1;
      const pLen = countWords(trimmed);
      paragraphCharsSum += pLen;
      if (pLen <= 40) shortParagraphCount += 1;
      dialogueChars += Math.min(pLen, countDialogueCharsInParagraph(trimmed));
    }

    const rawSentences = text.split(/[。！？!?…]+/);
    for (const seg of rawSentences) {
      if (!/[\p{L}\p{N}]/u.test(seg)) continue;
      const sLen = countWords(seg);
      if (sLen > 0) sentenceLengths.push(sLen);
    }

    commaCount += countMatches(text, /[，,]/g);
    periodCount += countMatches(text, /。/g);
    exclamationCount += countMatches(text, /[！!]/g);
    questionCount += countMatches(text, /[？?]/g);
    ellipsisCount += countMatches(text, /……|…|\.{3,}/g);
    dashCount += countMatches(text, /——|—|--/g);

    for (const conn of CONNECTORS) {
      let idx = text.indexOf(conn);
      let hits = 0;
      while (idx !== -1) {
        hits += 1;
        idx = text.indexOf(conn, idx + conn.length);
      }
      if (hits > 0) {
        connectorCounts.set(conn, (connectorCounts.get(conn) ?? 0) + hits);
      }
    }
  }

  const sentenceCount = sentenceLengths.length;
  let avgSentenceLength = 0;
  let medianSentenceLength = 0;
  let shortSentenceRatio = 0;
  let longSentenceRatio = 0;

  if (sentenceCount > 0) {
    const sum = sentenceLengths.reduce((acc, val) => acc + val, 0);
    avgSentenceLength = roundTo(sum / sentenceCount, 1);
    const sorted = [...sentenceLengths].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    medianSentenceLength = sorted.length % 2 === 1
      ? sorted[mid]!
      : roundTo((sorted[mid - 1]! + sorted[mid]!) / 2, 1);
    const shortCount = sentenceLengths.filter((len) => len <= 15).length;
    const longCount = sentenceLengths.filter((len) => len >= 45).length;
    shortSentenceRatio = roundTo(shortCount / sentenceCount, 4);
    longSentenceRatio = roundTo(longCount / sentenceCount, 4);
  }

  const per1k = (count: number): number => (totalChars > 0 ? roundTo((count / totalChars) * 1000, 2) : 0);

  const topConnectors = [...connectorCounts.entries()]
    .filter(([, count]) => count > 0)
    .map(([word, count]) => ({ word, per1k: per1k(count) }))
    .sort((a, b) => b.per1k - a.per1k || a.word.localeCompare(b.word))
    .slice(0, 15);

  const vocabRichness = computeWindowedTtr(combinedForTtr.join("\n"));
  const topWords = extractTopWords(chapters, 20);

  return {
    totalChars,
    chapterCount,
    avgChapterChars: chapterCount > 0 ? Math.round(totalChars / chapterCount) : 0,
    sentenceCount,
    avgSentenceLength,
    medianSentenceLength,
    shortSentenceRatio,
    longSentenceRatio,
    dialogueRatio: totalChars > 0 ? roundTo(Math.min(1, dialogueChars / totalChars), 4) : 0,
    paragraphCount,
    avgParagraphLength: paragraphCount > 0 ? roundTo(paragraphCharsSum / paragraphCount, 1) : 0,
    shortParagraphRatio: paragraphCount > 0 ? roundTo(shortParagraphCount / paragraphCount, 4) : 0,
    vocabRichness,
    topWords,
    topConnectors,
    punctuationPer1k: {
      comma: per1k(commaCount),
      period: per1k(periodCount),
      exclamation: per1k(exclamationCount),
      question: per1k(questionCount),
      ellipsis: per1k(ellipsisCount),
      dash: per1k(dashCount),
    },
  };
}

export function selectFastSampleChapterIds(
  chapters: readonly { id: string; charCount: number }[],
): string[] {
  if (chapters.length === 0) return [];
  const totalChars = chapters.reduce((acc, ch) => acc + ch.charCount, 0);
  if (totalChars <= DECONSTRUCT_LIMITS.fastSampleTargetChars) {
    return chapters.map((ch) => ch.id);
  }

  const chosenIndices = new Set<number>();
  let chosenChars = 0;

  const tryAdd = (index: number, allowExceedMax = false): boolean => {
    if (index < 0 || index >= chapters.length || chosenIndices.has(index)) return false;
    const ch = chapters[index]!;
    if (!allowExceedMax && chosenIndices.size > 0 && chosenChars + ch.charCount > DECONSTRUCT_LIMITS.fastSampleMaxChars) {
      return false;
    }
    chosenIndices.add(index);
    chosenChars += ch.charCount;
    return true;
  };

  tryAdd(0, true);

  if (chapters.length >= 2) tryAdd(1);
  if (chapters.length >= 3) tryAdd(chapters.length - 1);

  if (chapters.length > 3 && chosenChars < DECONSTRUCT_LIMITS.fastSampleTargetChars) {
    const middleIndices: number[] = [];
    for (let i = 2; i < chapters.length - 1; i += 1) {
      middleIndices.push(i);
    }
    const avgMiddleChars = Math.max(
      500,
      middleIndices.reduce((acc, idx) => acc + chapters[idx]!.charCount, 0) / Math.max(1, middleIndices.length),
    );
    const needed = Math.max(
      1,
      Math.ceil((DECONSTRUCT_LIMITS.fastSampleTargetChars - chosenChars) / avgMiddleChars),
    );
    const step = Math.max(1, middleIndices.length / needed);
    for (let pos = 0; pos < middleIndices.length; pos += step) {
      if (chosenChars >= DECONSTRUCT_LIMITS.fastSampleTargetChars) break;
      const idx = middleIndices[Math.min(middleIndices.length - 1, Math.floor(pos))]!;
      tryAdd(idx);
    }

    for (const idx of middleIndices) {
      if (chosenChars >= DECONSTRUCT_LIMITS.fastSampleTargetChars) break;
      tryAdd(idx);
    }
  }

  return [...chosenIndices]
    .sort((a, b) => a - b)
    .map((idx) => chapters[idx]!.id);
}

export function computeDeconstructCostEstimate(
  workId: string,
  mode: "fast" | "full",
  chapters: readonly { id: string; charCount: number }[],
): DeconstructCostEstimate {
  const totalChapters = chapters.length;
  const totalChars = chapters.reduce((acc, ch) => acc + ch.charCount, 0);
  const selectedIds = mode === "fast" ? selectFastSampleChapterIds(chapters) : chapters.map((ch) => ch.id);
  const selectedSet = new Set(selectedIds);
  const selectedChapters = selectedIds.length;
  const selectedChars = chapters
    .filter((ch) => selectedSet.has(ch.id))
    .reduce((acc, ch) => acc + ch.charCount, 0);

  const estimatedCalls = selectedChapters + 3;

  const estimatedInputTokens = Math.round(selectedChars * 1.45 + estimatedCalls * 900);
  const estimatedOutputTokens = Math.round(selectedChapters * 650 + 3 * 1800);
  const estimatedSecondsMin = Math.max(10, Math.round(estimatedCalls * 4));
  const estimatedSecondsMax = Math.max(25, Math.round(estimatedCalls * 12));

  const modeLabel = mode === "fast" ? "快速档（抽样约 4 万字）" : "完整档（全书逐章）";
  const costNote = `${modeLabel}预计调用 ${estimatedCalls} 次模型，按约 1.45 token/字折算输入约 ${estimatedInputTokens.toLocaleString("en-US")} tokens、输出约 ${estimatedOutputTokens.toLocaleString("en-US")} tokens（仅作参考，不设调用上限）。`;

  return {
    workId,
    mode,
    totalChapters,
    selectedChapters,
    totalChars,
    selectedChars,
    estimatedCalls,
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedSecondsMin,
    estimatedSecondsMax,
    costNote,
  };
}

export function computeEtaSeconds(elapsedMs: number, completedSteps: number, totalSteps: number): number | null {
  const remaining = Math.max(0, totalSteps - completedSteps);
  if (remaining === 0) return 0;
  if (completedSteps <= 0 || elapsedMs <= 0) return null;
  const avgMsPerStep = elapsedMs / completedSteps;
  return Math.max(1, Math.round((avgMsPerStep * remaining) / 1000));
}
