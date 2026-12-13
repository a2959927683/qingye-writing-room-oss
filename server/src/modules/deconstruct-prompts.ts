import type {
  DeconstructBookMap,
  DeconstructChapter,
  DeconstructChapterCard,
  DeconstructStyleStats,
  DeconstructTechnique,
} from "../../../shared/deconstruct.js";
import type { ChatMessage } from "./ai.js";
import { getTemplate, NOVEL_TEMPLATE, type GenreTemplate } from "./genres.js";

export interface DeconstructTemplateMeta {
  genreId: string;
  genreName: string;
  payoffLabel: string;
  moodLabel: string;
  hookLabel: string;
  foreshadowingLabel: string;
  worldbuildingLabel: string;
  extraFields: Array<{ key: string; label: string; description: string }>;
}

const MAX_CHAPTER_PROMPT_CHARS = 24_000;
const MAX_SAMPLE_EXCERPT_CHARS = 1200;

function resolveGenreTemplate(genreId: string): GenreTemplate {
  try {
    return getTemplate(genreId);
  } catch {
    return NOVEL_TEMPLATE;
  }
}

export function getDeconstructTemplateMeta(genreId: string): DeconstructTemplateMeta {
  const tpl = resolveGenreTemplate(genreId);
  if (tpl.id === "novel") {
    return {
      genreId: tpl.id,
      genreName: tpl.name,
      payoffLabel: "爽点类型与强度",
      moodLabel: "主导情绪",
      hookLabel: "章末钩子",
      foreshadowingLabel: tpl.foreshadowingLabel || "伏笔",
      worldbuildingLabel: "世界观与信息投放",
      extraFields: [
        { key: "conflict", label: "核心冲突", description: "本章最主要的矛盾冲突与推动力" },
        { key: "pacing", label: "节奏推进", description: "起承转合节奏与信息密度变化" },
      ],
    };
  }
  if (tpl.id === "essay") {
    return {
      genreId: tpl.id,
      genreName: tpl.name,
      payoffLabel: "点睛段与意象强度",
      moodLabel: "情感气韵",
      hookLabel: "收束余韵",
      foreshadowingLabel: tpl.foreshadowingLabel || "前后呼应",
      worldbuildingLabel: "意象与风物推进",
      extraFields: [
        { key: "imagery", label: "核心意象", description: "贯穿本篇的关键物象、风物或触发物" },
        { key: "structure", label: "结构手法", description: "起兴、转折、留白与收束方式" },
      ],
    };
  }
  if (tpl.id === "nonfiction") {
    return {
      genreId: tpl.id,
      genreName: tpl.name,
      payoffLabel: "张力节点与信源强度",
      moodLabel: "叙事基调",
      hookLabel: "悬念与过渡",
      foreshadowingLabel: tpl.foreshadowingLabel || "前后呼应",
      worldbuildingLabel: "背景与信源投放",
      extraFields: [
        { key: "materials", label: "素材使用方式", description: "档案、访谈、时间坐标等素材的编排方式" },
        { key: "sceneRestore", label: "场景还原手法", description: "现场细节重建与叙事视角控制" },
      ],
    };
  }

  const auditDims = tpl.auditDimensions.slice(0, 2);
  const extraFields = auditDims.length > 0
    ? auditDims.map((dim, idx) => ({
        key: `dim_${idx + 1}`,
        label: dim,
        description: `围绕「${dim}」提炼本章表现与结构手法`,
      }))
    : [
        { key: "structure", label: "结构手法", description: "本章的核心结构安排与推进方式" },
        { key: "highlight", label: "亮点表现", description: "本章最具辨识度的表达或信息落点" },
      ];

  return {
    genreId: tpl.id,
    genreName: tpl.name,
    payoffLabel: auditDims[0] ? `${auditDims[0]}强度` : "亮点强度",
    moodLabel: "情绪基调",
    hookLabel: "章末收束/钩子",
    foreshadowingLabel: tpl.foreshadowingLabel || "前后呼应",
    worldbuildingLabel: tpl.loreCategories[0] ? `${tpl.loreCategories[0]}投放` : "背景信息投放",
    extraFields,
  };
}

function truncateChapterText(text: string): string {
  if (text.length <= MAX_CHAPTER_PROMPT_CHARS) return text;
  const head = Math.floor(MAX_CHAPTER_PROMPT_CHARS * 0.65);
  const tail = MAX_CHAPTER_PROMPT_CHARS - head;
  return `${text.slice(0, head)}\n\n……（中段过长已省略 ${text.length - MAX_CHAPTER_PROMPT_CHARS} 字）……\n\n${text.slice(-tail)}`;
}

export function buildChapterCardMessages(input: {
  workTitle: string;
  genreId: string;
  chapter: DeconstructChapter;
  chapterText: string;
}): ChatMessage[] {
  const meta = getDeconstructTemplateMeta(input.genreId);
  const extraSpec = meta.extraFields
    .map((f) => `    "${f.key}": "字符串（${f.label}：${f.description}）"`)
    .join(",\n");

  const system = [
    "【拆书任务：章节卡抽取】",
    "你是专业的中文长篇拆书编辑，负责将单章内容提炼为高度结构化、抽象化的章节分析卡。",
    `当前文体模板：${meta.genreName}（genreId: ${meta.genreId}）。`,
    "【防抄袭硬性红线】",
    "1. summary、narrativeFunction、cliffhangerHook、foreshadowing、genreFields 必须使用你自己的结构化概括语言，严禁大段复述、照搬或堆砌原文原句（任意单字段都不得出现与原文连续 13 字以上雷同的表述）。",
    "2. 仅允许在 quotes 字段中提供 1–3 条极短的原文佐证句（每条 quote 控制在 10–35 字，必须逐字出自原文）用于读者核对定位，严禁复制整段。",
    "3. 严格只输出一个合法 JSON 对象，不要包含额外解释。",
    "输出 JSON 结构如下：",
    "{",
    '  "summary": "80-220字高度概括的本章概要（禁止照抄原文句子）",',
    '  "narrativeFunction": "本章在全书结构中的作用（如：立人设/抛悬念/冲突升级/转折收束）",',
    `  "dominantMood": "${meta.moodLabel}（2-12字词组）",`,
    '  "moodIntensity": 1到10的整数,',
    `  "payoffType": "${meta.payoffLabel}类型（无则写“铺垫过渡”）",`,
    '  "payoffScore": 0到10的整数,',
    `  "cliffhangerHook": "${meta.hookLabel}（概括章末留白或钩子，禁止照抄原文）",`,
    `  "foreshadowing": { "planted": ["本章埋下的${meta.foreshadowingLabel}"], "paidOff": ["本章回收的${meta.foreshadowingLabel}"] },`,
    '  "cast": ["本章出场或重点提及的人物名"],',
    '  "genreFields": {',
    extraSpec,
    "  },",
    '  "quotes": [{ "claim": "该引文佐证的分析结论", "quote": "原文10-35字短句" }]',
    "}",
  ].join("\n");

  const user = [
    `作品：《${input.workTitle}》`,
    `文体：${meta.genreName}（${meta.genreId}）`,
    `章节ID：${input.chapter.id}`,
    `章序：第 ${input.chapter.chapterOrder} 章`,
    input.chapter.volumeTitle ? `所属卷：${input.chapter.volumeTitle}` : "",
    `章标题：${input.chapter.title}`,
    "待拆解正文：",
    "---",
    truncateChapterText(input.chapterText),
    "---",
  ]
    .filter(Boolean)
    .join("\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function buildStyleProfileMessages(input: {
  workTitle: string;
  genreId: string;
  stats: DeconstructStyleStats;
  sampleExcerpts: Array<{ chapterId: string; chapterOrder: number; title: string; text: string }>;
  sensitiveEntities: readonly string[];
}): ChatMessage[] {
  const meta = getDeconstructTemplateMeta(input.genreId);
  const topWordsStr = input.stats.topWords
    .slice(0, 12)
    .map((item) => `${item.word}(${item.count})`)
    .join("、");
  const connectorsStr = input.stats.topConnectors
    .slice(0, 10)
    .map((item) => `${item.word}(${item.per1k}/千字)`)
    .join("、");

  const system = [
    "【拆书任务：文风档案与脱敏样例】",
    "你是资深中文文风分析师。请根据程序统计指标与抽样文本，归纳可迁移的写作风格特征，并产出完全脱敏的短风格示例。",
    "【防抄袭与实体脱敏硬性红线】",
    "1. aiSummary 与 styleNotesDraft 必须纯粹描述叙述视角、句式节奏、对话比例、感官落点与措辞习惯，严禁出现原书书名、人名、地名、门派/机构名或具体情节。",
    "2. anonymizedExcerpts 必须包含 4–5 段短示例（每段 80–200 字），仅用于示范文风与节奏：",
    "   - 必须将所有人名替换为「人物甲」「人物乙」「人物丙」，地名替换为「某地」「某城」，组织替换为「某派」；",
    "   - 严禁直接照搬原书连续 13 字以上的原句！必须通过改写意象与情境，保留原书句式节奏与叙述质感，但完全脱离原书情节与原句。",
    "3. styleNotesDraft 控制在 300–1200 字，适合直接作为新书的文风要求。",
    "4. 严格只输出一个合法 JSON 对象：",
    "{",
    '  "aiSummary": "150-350字文风总评（不含原书专名与情节）",',
    '  "styleNotesDraft": "可直接用于写作指令的分条文风守则（不含原书专名）",',
    '  "anonymizedExcerpts": [',
    '    { "chapterId": "来源章ID（如 dch_...）", "label": "示例场景标签（如：克制对话节奏）", "text": "80-200字完全脱敏且无原句照搬的风格短样例" }',
    "  ]",
    "}",
  ].join("\n");

  const statsBlock = [
    `总字数：${input.stats.totalChars}，章节数：${input.stats.chapterCount}，章均字数：${input.stats.avgChapterChars}`,
    `平均句长：${input.stats.avgSentenceLength} 字（中位数 ${input.stats.medianSentenceLength}），短句(<=15字)占比 ${(input.stats.shortSentenceRatio * 100).toFixed(1)}%，长句(>=45字)占比 ${(input.stats.longSentenceRatio * 100).toFixed(1)}%`,
    `对话占比：${(input.stats.dialogueRatio * 100).toFixed(1)}%，平均段长：${input.stats.avgParagraphLength} 字，短段(<=40字)占比 ${(input.stats.shortParagraphRatio * 100).toFixed(1)}%`,
    `词汇丰富度(TTR)：${input.stats.vocabRichness}`,
    `标点每千字：逗号 ${input.stats.punctuationPer1k.comma}、句号 ${input.stats.punctuationPer1k.period}、感叹号 ${input.stats.punctuationPer1k.exclamation}、问号 ${input.stats.punctuationPer1k.question}、省略号 ${input.stats.punctuationPer1k.ellipsis}、破折号 ${input.stats.punctuationPer1k.dash}`,
    topWordsStr ? `高频实词：${topWordsStr}` : "",
    connectorsStr ? `常用衔接词：${connectorsStr}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const entityBlock = input.sensitiveEntities.length > 0
    ? `严禁在输出中出现的敏感专名清单：${input.sensitiveEntities.slice(0, 60).join("、")}`
    : "";

  const samplesBlock = input.sampleExcerpts
    .slice(0, 5)
    .map(
      (s) =>
        `=== 样本章节 ${s.chapterId}（第 ${s.chapterOrder} 章《${s.title}》） ===\n${s.text.slice(0, MAX_SAMPLE_EXCERPT_CHARS)}`,
    )
    .join("\n\n");

  const user = [
    `文体：${meta.genreName}（${meta.genreId}）`,
    entityBlock,
    "【程序化文风统计指标】",
    statsBlock,
    "【代表章节抽样片段（仅供提取句式与叙述节奏，严禁原句照搬）】",
    samplesBlock || "（无抽样片段，请仅依据统计指标生成文风总结与脱敏示例）",
  ]
    .filter(Boolean)
    .join("\n\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function compactCardSummaries(
  chapters: readonly DeconstructChapter[],
  cards: readonly DeconstructChapterCard[],
  maxCards = 200,
): string {
  const chapterMap = new Map(chapters.map((ch) => [ch.id, ch]));
  const readyCards = cards
    .filter((card) => card.status === "ready")
    .sort((a, b) => {
      const ca = chapterMap.get(a.chapterId)?.chapterOrder ?? 0;
      const cb = chapterMap.get(b.chapterId)?.chapterOrder ?? 0;
      return ca - cb;
    });

  const selected = readyCards.length <= maxCards
    ? readyCards
    : readyCards.filter((_, idx) => idx === 0 || idx === readyCards.length - 1 || idx % Math.ceil(readyCards.length / maxCards) === 0).slice(0, maxCards);

  return selected
    .map((card) => {
      const ch = chapterMap.get(card.chapterId);
      const order = ch?.chapterOrder ?? 0;
      const title = ch?.title ?? card.chapterId;
      const vol = ch?.volumeTitle ? `[${ch.volumeTitle}] ` : "";
      const planted = card.foreshadowing.planted.slice(0, 2).join("；");
      const paidOff = card.foreshadowing.paidOff.slice(0, 2).join("；");
      const cast = card.cast.slice(0, 6).join("、");
      return [
        `- 第${order}章（${card.chapterId}）${vol}《${title}》`,
        `概要：${card.summary.slice(0, 120)}`,
        `作用：${card.narrativeFunction.slice(0, 60)}`,
        `情绪：${card.dominantMood}(${card.moodIntensity}/10)`,
        `亮点：${card.payoffType}(${card.payoffScore}/10)`,
        card.cliffhangerHook ? `钩子：${card.cliffhangerHook.slice(0, 50)}` : "",
        cast ? `人物：${cast}` : "",
        planted ? `埋设：${planted}` : "",
        paidOff ? `回收：${paidOff}` : "",
      ]
        .filter(Boolean)
        .join(" | ");
    })
    .join("\n");
}

export function buildBookMapMessages(input: {
  workTitle: string;
  genreId: string;
  analysisMode: "fast" | "full";
  chapters: readonly DeconstructChapter[];
  cards: readonly DeconstructChapterCard[];
}): ChatMessage[] {
  const meta = getDeconstructTemplateMeta(input.genreId);

  const system = [
    "【拆书任务：全书图谱聚合】",
    "你是专业的长篇结构分析编辑。请仅根据已整理的章节卡摘要，聚合出全书情绪曲线、亮点/爽点密度分布、关键反转节点、分卷结构、核心人物关系网与信息投放节奏。",
    `当前文体：${meta.genreName}（亮点维度：${meta.payoffLabel}；信息投放维度：${meta.worldbuildingLabel}）。`,
    "【要求】",
    "1. 所有章节引用必须使用输入中给出的真实 chapterId（dch_*）与 chapterNumber。",
    "2. 严禁虚构未在章节卡中出现的章节号或人物。",
    "3. 严格只输出一个合法 JSON 对象：",
    "{",
    '  "summary": "150-350字全书结构总览",',
    '  "emotionCurve": [{ "chapterId": "dch_...", "chapterNumber": 1, "title": "章名", "mood": "情绪词", "intensity": 1到10, "valence": -5到5 }],',
    '  "payoffDensity": [{ "bucketLabel": "第1-3章", "startChapterNumber": 1, "endChapterNumber": 3, "count": 2, "avgScore": 7.5 }],',
    '  "twists": [{ "chapterId": "dch_...", "chapterNumber": 2, "title": "反转标题", "kind": "身份反转/局势反转/信息反转", "description": "简述反转机制" }],',
    '  "volumes": [{ "title": "第一卷", "startChapterNumber": 1, "endChapterNumber": 5, "summary": "卷概述", "climax": "卷高潮" }],',
    '  "characters": {',
    '    "nodes": [{ "name": "人物名", "role": "主角/对手/盟友/关键知情人", "appearances": 3 }],',
    '    "edges": [{ "from": "人物A", "to": "人物B", "relation": "关系", "evolution": "关系演变" }]',
    "  },",
    '  "worldbuildingPacing": [{ "chapterId": "dch_...", "chapterNumber": 1, "category": "规则/背景/信源", "disclosure": "投放信息概括", "pacingNote": "节奏说明" }]',
    "}",
  ].join("\n");

  const user = [
    `作品：《${input.workTitle}》`,
    `文体：${meta.genreName}（${meta.genreId}），分析档位：${input.analysisMode}`,
    `全书总章数：${input.chapters.length}，已分析章节卡数：${input.cards.filter((c) => c.status === "ready").length}`,
    "【章节卡精简摘要】",
    compactCardSummaries(input.chapters, input.cards),
  ].join("\n\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function buildTechniquesMessages(input: {
  workTitle: string;
  genreId: string;
  chapters: readonly DeconstructChapter[];
  cards: readonly DeconstructChapterCard[];
  bookMap: DeconstructBookMap | null;
  sensitiveEntities: readonly string[];
}): ChatMessage[] {
  const meta = getDeconstructTemplateMeta(input.genreId);

  const system = [
    "【拆书任务：抽象技法提炼】",
    "你是写作方法论专家。请基于章节卡与全书结构图谱，提炼 6–12 条高度抽象、可跨作品复用的写作技法卡片。",
    "【绝对红线】",
    "1. title、abstractPrinciple、executionSteps、pitfalls、applicableScenarios 必须完全脱离原书情节、书名、人名、地名、门派与道具名，写成普适的写作结构方法论！",
    "2. 严禁在技法正文中出现下方敏感专名清单中的任何词，也严禁引用原书句子。",
    "3. sourceChapterIds 仅填该技法在拆书库中的溯源章节 ID 数组（dch_*），供用户在拆书库回看。",
    "4. 严格只输出一个合法 JSON 对象：",
    "{",
    '  "techniques": [',
    "    {",
    '      "category": "开篇钩子/冲突铺垫/节奏控制/情绪推高/伏笔回收/人物塑造/信息投放 等",',
    '      "title": "6-20字抽象技法标题（不含原书专名）",',
    '      "abstractPrinciple": "60-180字抽象原理说明",',
    '      "executionSteps": ["步骤1", "步骤2", "步骤3"],',
    '      "pitfalls": "常见误区与避坑提醒",',
    '      "applicableScenarios": "适用场景（如：悬疑开篇/中段转折/高潮前蓄势）",',
    '      "sourceChapterIds": ["dch_..."]',
    "    }",
    "  ]",
    "}",
  ].join("\n");

  const entityBlock = input.sensitiveEntities.length > 0
    ? `【严禁出现在技法文字中的原书专名】${input.sensitiveEntities.slice(0, 60).join("、")}`
    : "";

  const user = [
    `文体：${meta.genreName}（${meta.genreId}）`,
    entityBlock,
    input.bookMap?.summary ? `【全书结构概览】\n${input.bookMap.summary}` : "",
    "【章节卡精简摘要】",
    compactCardSummaries(input.chapters, input.cards, 120),
  ]
    .filter(Boolean)
    .join("\n\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

export function buildAskBookMessages(input: {
  workTitle: string;
  genreId: string;
  question: string;
  forWritingChat: boolean;
  matchedChapters: Array<{
    chapter: DeconstructChapter;
    card: DeconstructChapterCard;
  }>;
  bookMap: DeconstructBookMap | null;
  styleSummary?: string;
  techniques: readonly DeconstructTechnique[];
}): ChatMessage[] {
  const meta = getDeconstructTemplateMeta(input.genreId);

  const originalityRule = input.forWritingChat
    ? "【书内对话防抄袭红线】当前调用来自写书对话室：严禁输出任何原书原句、长段摘抄或剧情仿写，仅允许用抽象分析语言回答，并标注「第 N 章《章名》」及写作手法。"
    : "【拆书库问答规则】回答须立足已拆解的章节卡与图谱，标明「第 N 章《章名》」；如需佐证，仅可简短提及卡片内已有的出处引文，不得编造未给出的内容。";

  const system = [
    "【拆书任务：拆书问答】",
    "你是用户的私人拆书助手，根据拆书库已生成的章节卡、全书图谱、文风总结与抽象技法回答用户关于这本书写作手法与结构的问题。",
    originalityRule,
    "严格只输出一个合法 JSON 对象：",
    "{",
    '  "answer": "清晰、结构化的中文回答（附带章节定位与写作手法拆解）",',
    '  "citations": [{ "chapterId": "dch_...", "chapterNumber": 1, "chapterTitle": "章名" }]',
    "}",
  ].join("\n");

  const cardBlocks = input.matchedChapters.map(({ chapter, card }) => {
    const lines = [
      `第 ${chapter.chapterOrder} 章（${chapter.id}）《${chapter.title}》`,
      `- 概要：${card.summary}`,
      `- 章节作用：${card.narrativeFunction}`,
      `- ${meta.moodLabel}：${card.dominantMood}（强度 ${card.moodIntensity}/10）`,
      `- ${meta.payoffLabel}：${card.payoffType}（评分 ${card.payoffScore}/10）`,
      card.cliffhangerHook ? `- ${meta.hookLabel}：${card.cliffhangerHook}` : "",
      card.foreshadowing.planted.length ? `- 埋设${meta.foreshadowingLabel}：${card.foreshadowing.planted.join("；")}` : "",
      card.foreshadowing.paidOff.length ? `- 回收${meta.foreshadowingLabel}：${card.foreshadowing.paidOff.join("；")}` : "",
      card.cast.length ? `- 出场人物：${card.cast.join("、")}` : "",
    ];
    if (!input.forWritingChat && card.quotes.length > 0) {
      const qStr = card.quotes
        .slice(0, 2)
        .map((q) => `「${q.anchor.quote.slice(0, 40)}」(${q.claim})`)
        .join("；");
      lines.push(`- 卡片锚定短出处：${qStr}`);
    }
    return lines.filter(Boolean).join("\n");
  });

  const techBlock = input.techniques
    .slice(0, 6)
    .map((t) => `- [${t.category}] ${t.title}：${t.abstractPrinciple.slice(0, 100)}`)
    .join("\n");

  const mapBlock = input.bookMap
    ? [
        `全书概览：${input.bookMap.summary}`,
        input.bookMap.twists.length
          ? `关键反转：${input.bookMap.twists
              .slice(0, 6)
              .map((t) => `第${t.chapterNumber}章(${t.chapterId}) ${t.title}：${t.description}`)
              .join("；")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n")
    : "";

  const user = [
    `作品：《${input.workTitle}》（文体：${meta.genreName}）`,
    `用户问题：${input.question}`,
    `调用场景：${input.forWritingChat ? "书内写作对话（严格脱敏、不返回原文引文）" : "拆书库详情页问书"}`,
    mapBlock ? `【全书图谱摘要】\n${mapBlock}` : "",
    input.styleSummary ? `【文风总评】\n${input.styleSummary}` : "",
    cardBlocks.length > 0 ? `【最相关的章节卡】\n${cardBlocks.join("\n\n")}` : "【最相关的章节卡】\n（暂无已拆解章节卡）",
    techBlock ? `【已提炼抽象技法】\n${techBlock}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}
