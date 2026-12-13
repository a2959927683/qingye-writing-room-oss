import { randomBytes } from "node:crypto";
import type { EditorAnnotationKind } from "../../../shared/writing-review.js";
import { LORE_CATEGORIES, MEMORY_CATEGORIES } from "../../../shared/types.js";
import {
  deleteCustomGenreRow,
  getCustomGenreRow,
  listCustomGenreRows,
  upsertCustomGenreRow,
} from "../db.js";
import { AppError } from "../errors.js";

export const GENRE_TEMPLATE_PATH = "genre-template.json";

export interface GenreField {
  id: string;
  label: string;
  type: "text" | "long-text" | "names" | "number";
}

export interface GenreTemplate {
  id: string;
  version: number;
  name: string;
  description?: string;
  isBuiltin?: boolean;
  partLabel?: string;
  chapterLabel?: string;
  loreCategories: readonly string[];
  loreFields: Readonly<Record<string, readonly string[]>>;
  characterCategory: string | null;
  framework: {
    partFields: readonly GenreField[] | null;
    chapterFields: readonly GenreField[];
  };
  memoryRecords: readonly { category: string; tracksState: boolean }[];
  setupFields: readonly GenreField[];
  reviewChecks?: Readonly<Partial<Record<EditorAnnotationKind, string>>>;
  foreshadowingEnabled: boolean;
  foreshadowingLabel: string;
  sourceTrackingEnabled: boolean;

  knowledgeTrackingEnabled?: boolean;
  consistencyChecks: readonly string[];
  auditDimensions: readonly string[];
  defaultBannedWords: readonly string[];
  defaultChapterWords: number;
}

export interface CorruptGenreTemplateDiagnostic {
  id: string;
  name: string;
  error: string;
}

export interface CustomGenreTemplateInput {
  name: unknown;
  description?: unknown;
  partLabel?: unknown;
  chapterLabel?: unknown;
  hasParts?: unknown;
  loreCategories: unknown;
  loreFields?: unknown;
  characterCategory?: unknown;
  memoryCategories?: unknown;
  memoryRecords?: unknown;
  framework?: unknown;
  partFields?: unknown;
  chapterFields?: unknown;
  foreshadowingEnabled?: unknown;
  foreshadowingLabel?: unknown;
  sourceTrackingEnabled?: unknown;
  knowledgeTrackingEnabled?: unknown;
  consistencyChecks?: unknown;
  auditDimensions?: unknown;
  defaultChapterWords?: unknown;
  defaultBannedWords?: unknown;
  baseTemplateId?: unknown;
}

const DEFAULT_REVIEW_CHECKS: Readonly<Partial<Record<EditorAnnotationKind, string>>> = {
  missing_event: "逐项核对本章章纲里必须发生的事。正文没写到时，明确写出缺少哪件事，在适合补写的现有段落旁批注。",
  continuity: "对照资料包和前文，查找人物、物件、时间或事件之间有依据的矛盾。",
  repetition: "指出重复使用且影响阅读的句式或桥段。程序已经指出的相同位置无需重复批注。",
  ai_tone: "指出明显的套话、重复总结和抽象空话；具体解释为什么这处不合适。",
};

export const NOVEL_TEMPLATE: GenreTemplate = {
  id: "novel",
  version: 1,
  name: "小说",
  description: "多线长篇小说：支持卷/章框架、人物与势力资料、时间点状态记忆本",
  isBuiltin: true,
  partLabel: "部",
  chapterLabel: "章",
  loreCategories: LORE_CATEGORIES,
  loreFields: {
    世界观与规则: ["背景", "规则", "限制"],
    人物: ["身份", "外貌", "性格", "动机", "关系简述"],
    势力与地点: ["范围", "归属", "特征"],
    核心冲突: ["起因", "牵涉的人", "后果"],
  },
  characterCategory: "人物",
  framework: {
    partFields: [
      { id: "title", label: "标题", type: "text" },
      { id: "summary", label: "本部讲什么", type: "long-text" },
      { id: "climax", label: "本部高潮与结尾停在哪", type: "long-text" },
    ],
    chapterFields: [
      { id: "title", label: "标题", type: "text" },
      { id: "outline", label: "必须发生的事", type: "long-text" },
      { id: "emotion", label: "本章情绪走向", type: "text" },
      { id: "characters", label: "出场人物", type: "names" },
      { id: "hook", label: "章末钩子", type: "long-text" },
    ],
  },
  memoryRecords: [
    ...MEMORY_CATEGORIES.map((category) => ({
      category,
      tracksState: category !== "重要事件" && category !== "新人物与设定",
    })),
    { category: "知情记录", tracksState: false },
  ],
  setupFields: [
    { id: "subject", label: "题材", type: "text" },
    { id: "protagonist", label: "主角", type: "text" },
    { id: "tone", label: "基调", type: "text" },
    { id: "estimatedChapters", label: "预计章数", type: "number" },
  ],
  reviewChecks: DEFAULT_REVIEW_CHECKS,
  defaultBannedWords: [
    "嘴角勾起一抹弧度", "眼中闪过一丝", "深吸一口气", "不禁倒吸一口凉气",
    "空气仿佛凝固了", "目光如炬", "心中涌起一股", "眼神复杂", "嘴角微微上扬",
    "一股暖流涌上心头", "不由自主地", "命运的齿轮", "时光荏苒", "岁月如梭",
    "一抹苦笑", "意味深长地看了", "露出一抹冷笑", "瞳孔骤然收缩", "他愣在了原地",
    "她的心猛地一沉", "打破了沉默", "犹如晴天霹雳", "心头猛然一震", "泛起阵阵涟漪",
    "仿佛置身梦中", "一丝不易察觉", "嘴角扬起一个危险的弧度", "有些不知所措",
    "她的声音带着颤抖", "深深地吸了一口气",
  ],
  foreshadowingEnabled: true,
  foreshadowingLabel: "伏笔",
  sourceTrackingEnabled: false,
  knowledgeTrackingEnabled: true,
  consistencyChecks: ["人物生死与出场时间", "物品归属与线索流向", "时间线与地点连贯", "设定规则前后一致"],
  auditDimensions: ["主线冲突", "人物成长弧线", "节奏张力", "伏笔与回收密度"],
  defaultChapterWords: 3000,
};

export const ESSAY_TEMPLATE: GenreTemplate = {
  id: "essay",
  version: 1,
  name: "随笔散文",
  description: "单层篇目集：聚焦意象母题、风物片段与思绪余韵",
  isBuiltin: true,
  chapterLabel: "篇",
  loreCategories: ["意象与母题", "人物与剪影", "地点与风物", "核心观点"],
  loreFields: {
    意象与母题: ["意象来源", "象征延展"],
    人物与剪影: ["交往细节", "神态习惯"],
    地点与风物: ["感官印象", "时令气息"],
    核心观点: ["缘起触动", "思辨落点"],
  },
  characterCategory: "人物与剪影",
  framework: {
    partFields: null,
    chapterFields: [
      { id: "title", label: "篇名", type: "text" },
      { id: "outline", label: "篇目线索或触发物", type: "long-text" },
      { id: "emotion", label: "气韵与情绪基调", type: "text" },
      { id: "characters", label: "提及人物", type: "names" },
      { id: "theme", label: "核心落脚", type: "text" },
    ],
  },
  memoryRecords: [
    { category: "核心观点", tracksState: false },
    { category: "反复意象", tracksState: false },
    { category: "关键片段", tracksState: false },
    { category: "重要事件", tracksState: true },
  ],
  setupFields: [
    { id: "motif", label: "核心意象或线索", type: "text" },
    { id: "tone", label: "散文气韵", type: "text" },
    { id: "perspective", label: "叙述视角", type: "text" },
  ],
  reviewChecks: {
    missing_event: "核对本篇是否写出了预定线索、触发物与情绪转折。",
    continuity: "核对同一人物、风物或旧事在前后的细节记忆是否一致。",
    repetition: DEFAULT_REVIEW_CHECKS.repetition,
    ai_tone: "指出空泛抒情、说教收尾与陈词滥调，保留克制自然的质感。",
  },
  defaultBannedWords: ["总之", "综上所述", "正能量", "深刻地说明了", "岁月静好"],
  foreshadowingEnabled: true,
  foreshadowingLabel: "前后呼应",
  sourceTrackingEnabled: false,
  knowledgeTrackingEnabled: false,
  consistencyChecks: ["意象与触发物呼应", "观点与记忆细节一致", "重复表达与篇幅平衡", "文风气质统一"],
  auditDimensions: ["主题聚焦", "意象与情感递进", "结构留白", "呼应与收束"],
  defaultChapterWords: 1800,
};

export const NONFICTION_TEMPLATE: GenreTemplate = {
  id: "nonfiction",
  version: 1,
  name: "纪实",
  description: "非虚构叙事：强调真实人物档案、时间坐标与信源核查",
  isBuiltin: true,
  partLabel: "辑",
  chapterLabel: "节",
  loreCategories: ["真实人物", "时间线与事件", "地点与现场", "档案与信源"],
  loreFields: {
    真实人物: ["身份背景", "与事件关联", "采访备注"],
    时间线与事件: ["时间节点", "核心事实"],
    地点与现场: ["现场特征", "历史沿革"],
    档案与信源: ["出处来源", "可信度备注"],
  },
  characterCategory: "真实人物",
  framework: {
    partFields: [
      { id: "title", label: "这一辑标题", type: "text" },
      { id: "summary", label: "这一专题的主线", type: "long-text" },
      { id: "climax", label: "阶段节点与核查终点", type: "long-text" },
    ],
    chapterFields: [
      { id: "title", label: "节标题", type: "text" },
      { id: "outline", label: "本节还原的事实经过", type: "long-text" },
      { id: "emotion", label: "叙事节制与基调", type: "text" },
      { id: "characters", label: "涉事人物", type: "names" },
      { id: "evidence", label: "核心信源与凭证", type: "long-text" },
    ],
  },
  memoryRecords: [
    { category: "事实核查", tracksState: true },
    { category: "证言与信源", tracksState: false },
    { category: "时间坐标", tracksState: false },
    { category: "待核疑点", tracksState: true },
  ],
  setupFields: [
    { id: "topic", label: "纪实主题与切口", type: "long-text" },
    { id: "era", label: "时代与地点跨度", type: "text" },
    { id: "stance", label: "观察者位置与尺度", type: "text" },
  ],
  reviewChecks: {
    missing_event: "核对本节大纲中必须交代的时间点、人物与凭证是否落到实处。",
    continuity: "核对时间、数字、证言口径和地点细节是否前后矛盾或越界臆测。",
    repetition: DEFAULT_REVIEW_CHECKS.repetition,
    ai_tone: "指出无根据的心理揣测、煽情腔与空洞议论。",
  },
  defaultBannedWords: ["据可靠消息不难想象", "或许当时", "感天动地", "毋庸置疑"],
  foreshadowingEnabled: true,
  foreshadowingLabel: "前后呼应",
  sourceTrackingEnabled: true,
  knowledgeTrackingEnabled: false,
  consistencyChecks: ["事实与数字口径一致", "时间线与地点坐标一致", "人物身份与信源出处一致"],
  auditDimensions: ["主题主线", "事实密度与信源支撑", "叙事节奏", "章节呼应与收束"],
  defaultChapterWords: 3200,
};

export const DIARY_TEMPLATE: GenreTemplate = {
  id: "diary",
  version: 1,
  name: "日记",
  description: "逐日随记：单层按日记录心境、日常交集与私密观察",
  isBuiltin: true,
  chapterLabel: "则",
  loreCategories: ["日常人际", "生活场所", "心境与念头", "阶段事件"],
  loreFields: {
    日常人际: ["关系亲疏", "近期交集"],
    生活场所: ["日常细节", "方位印象"],
    心境与念头: ["触发事件", "变化线索"],
    阶段事件: ["起止时间", "后续牵连"],
  },
  characterCategory: "日常人际",
  framework: {
    partFields: null,
    chapterFields: [
      { id: "title", label: "日期与题记", type: "text" },
      { id: "outline", label: "当日记事要点", type: "long-text" },
      { id: "emotion", label: "当日心绪", type: "text" },
      { id: "characters", label: "当天遇到的人", type: "names" },
      { id: "weather", label: "天气与环境记号", type: "text" },
    ],
  },
  memoryRecords: [
    { category: "心境变化", tracksState: true },
    { category: "日常约定", tracksState: true },
    { category: "生活细节", tracksState: false },
  ],
  setupFields: [
    { id: "diarist", label: "记录者身份与处境", type: "text" },
    { id: "timespan", label: "记录起始时间或季节", type: "text" },
    { id: "voice", label: "口吻与语言习惯", type: "text" },
  ],
  reviewChecks: {
    missing_event: "核对这一则日记是否记全了当日关键小事与约定。",
    continuity: "核对前后日期、作息、人物称呼与约定事项是否接得上。",
    repetition: DEFAULT_REVIEW_CHECKS.repetition,
    ai_tone: "避免过度工整的作文腔和生硬升华，保持日记私密口吻。",
  },
  defaultBannedWords: ["人生感悟如下", "今天真是意义非凡的一天"],
  foreshadowingEnabled: true,
  foreshadowingLabel: "线索与呼应",
  sourceTrackingEnabled: false,
  knowledgeTrackingEnabled: false,
  consistencyChecks: ["日期与作息时间衔接", "日常约定与后续落实一致", "人物称呼与生活细节一致"],
  auditDimensions: ["时间线自然度", "情感与生活细节变化", "约定与线索呼应"],
  defaultChapterWords: 1200,
};

export const PHILOSOPHY_TEMPLATE: GenreTemplate = {
  id: "philosophy",
  version: 1,
  name: "哲学与思考",
  description: "概念与论证推演：沉淀核心概念界定、命题与反例诘问",
  isBuiltin: true,
  partLabel: "卷",
  chapterLabel: "节",
  loreCategories: ["核心概念", "命题与论点", "思想脉络", "思想家与对话者"],
  loreFields: {
    核心概念: ["界定范围", "相邻辨析"],
    命题与论点: ["前提预设", "反例挑战"],
    思想脉络: ["学派渊源", "问题流变"],
    思想家与对话者: ["代表主张", "交锋要点"],
  },
  characterCategory: "思想家与对话者",
  framework: {
    partFields: [
      { id: "title", label: "本卷标题", type: "text" },
      { id: "summary", label: "本卷追问的根本问题", type: "long-text" },
      { id: "climax", label: "推演目标与敞开处", type: "long-text" },
    ],
    chapterFields: [
      { id: "title", label: "节标题", type: "text" },
      { id: "outline", label: "本节论证推进与诘难", type: "long-text" },
      { id: "emotion", label: "思辨节奏与语气", type: "text" },
      { id: "characters", label: "对话的思想者", type: "names" },
      { id: "conceptFocus", label: "关键概念锚点", type: "text" },
    ],
  },
  memoryRecords: [
    { category: "概念界定", tracksState: true },
    { category: "论证命题", tracksState: false },
    { category: "反例与诘问", tracksState: true },
    { category: "思想线索", tracksState: false },
  ],
  setupFields: [
    { id: "coreQuestion", label: "核心追问", type: "long-text" },
    { id: "method", label: "思辨路径", type: "text" },
    { id: "tradition", label: "对话的思想传统", type: "text" },
  ],
  reviewChecks: {
    missing_event: "核对本节是否完成既定论证步骤与对反例的回应。",
    continuity: "核对同一概念界定、前提承诺与推论结论是否前后自洽。",
    repetition: DEFAULT_REVIEW_CHECKS.repetition,
    ai_tone: "指出空洞术语堆砌与循环论证，要求每一步界定清晰。",
  },
  defaultBannedWords: ["总而言之言而总之", "放之四海而皆准", "浅显易懂地来说"],
  foreshadowingEnabled: true,
  foreshadowingLabel: "线索与呼应",
  sourceTrackingEnabled: false,
  knowledgeTrackingEnabled: false,
  consistencyChecks: ["核心概念界定前后一致", "前提预设与推论结论自洽", "反例与诘问回应闭环"],
  auditDimensions: ["核心追问深度", "论证层次递进", "概念辨析清晰度", "问题回环呼应"],
  defaultChapterWords: 2200,
};

export const BUILTIN_TEMPLATES: readonly GenreTemplate[] = [
  NOVEL_TEMPLATE,
  ESSAY_TEMPLATE,
  NONFICTION_TEMPLATE,
  DIARY_TEMPLATE,
  PHILOSOPHY_TEMPLATE,
];

export const BUILTIN_GENRE_IDS = BUILTIN_TEMPLATES.map((template) => template.id);

const templates = new Map<string, Map<number, GenreTemplate>>(
  BUILTIN_TEMPLATES.map((template) => [template.id, new Map([[template.version, template]])]),
);

export function isBuiltinGenreId(id: string): boolean {
  return BUILTIN_GENRE_IDS.includes(id);
}

function cleanShortText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  const source = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,，、\r\n]+/)
      : [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of source) {
    const text = cleanShortText(item, maxLen);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    unique.push(text);
    if (unique.length >= maxItems) break;
  }
  return unique;
}

function isGenreField(value: unknown): value is GenreField {
  if (!value || typeof value !== "object") return false;
  const field = value as Partial<GenreField>;
  return (
    typeof field.id === "string" &&
    field.id.trim().length > 0 &&
    typeof field.label === "string" &&
    field.label.trim().length > 0 &&
    (field.type === "text" || field.type === "long-text" || field.type === "names" || field.type === "number")
  );
}

const SAFE_CUSTOM_GENRE_DEFAULTS = {
  foreshadowingEnabled: true,
  foreshadowingLabel: "线索与呼应",
  sourceTrackingEnabled: false,
  knowledgeTrackingEnabled: false,
  consistencyChecks: ["事实与时间线一致", "核心设定与表述前后一致", "关键线索与呼应完整"],
  auditDimensions: ["主题聚焦", "结构节奏", "人物与线索推进"],
} as const;

function fallbackGenreFieldsForId(id: string) {
  const builtin = BUILTIN_TEMPLATES.find((item) => item.id === id);
  if (builtin) {
    return {
      foreshadowingEnabled: builtin.foreshadowingEnabled,
      foreshadowingLabel: builtin.foreshadowingLabel,
      sourceTrackingEnabled: builtin.sourceTrackingEnabled,
      knowledgeTrackingEnabled: builtin.knowledgeTrackingEnabled ?? id === "novel",
      consistencyChecks: builtin.consistencyChecks,
      auditDimensions: builtin.auditDimensions,
    };
  }
  return SAFE_CUSTOM_GENRE_DEFAULTS;
}

export function normalizeGenreSnapshot(raw: unknown): GenreTemplate | null {
  if (!raw || typeof raw !== "object") return null;
  const data = raw as Partial<GenreTemplate>;
  const id = cleanShortText(data.id, 60);
  const name = cleanShortText(data.name, 40);
  const version = typeof data.version === "number" && Number.isInteger(data.version) && data.version >= 1
    ? data.version
    : null;
  if (!id || !name || !version) return null;
  const loreCategories = normalizeStringList(data.loreCategories, 20, 24);
  if (loreCategories.length === 0) return null;
  const rawFields = data.loreFields && typeof data.loreFields === "object" ? data.loreFields : {};
  const loreFields: Record<string, string[]> = {};
  for (const category of loreCategories) {
    loreFields[category] = normalizeStringList((rawFields as Record<string, unknown>)[category], 12, 24);
  }
  const memoryRaw = Array.isArray(data.memoryRecords) ? data.memoryRecords : [];
  const memoryRecords: Array<{ category: string; tracksState: boolean }> = [];
  const seenMemory = new Set<string>();
  for (const entry of memoryRaw) {
    if (!entry || typeof entry !== "object") continue;
    const category = cleanShortText((entry as { category?: unknown }).category, 24);
    if (!category || seenMemory.has(category)) continue;
    seenMemory.add(category);
    memoryRecords.push({ category, tracksState: Boolean((entry as { tracksState?: unknown }).tracksState) });
  }
  if (memoryRecords.length === 0) return null;
  const fw = data.framework;
  if (!fw || typeof fw !== "object") return null;
  const partFields = fw.partFields === null
    ? null
    : Array.isArray(fw.partFields)
      ? fw.partFields.filter(isGenreField)
      : null;
  if (fw.partFields !== null && (!partFields || partFields.length === 0)) return null;
  const chapterFields = Array.isArray(fw.chapterFields) ? fw.chapterFields.filter(isGenreField) : [];
  if (chapterFields.length === 0) return null;
  const setupFields = Array.isArray(data.setupFields) ? data.setupFields.filter(isGenreField) : [];
  const characterCategory = typeof data.characterCategory === "string" && loreCategories.includes(data.characterCategory)
    ? data.characterCategory
    : null;
  const defaultChapterWords =
    typeof data.defaultChapterWords === "number" &&
    Number.isFinite(data.defaultChapterWords) &&
    data.defaultChapterWords >= 100 &&
    data.defaultChapterWords <= 50_000
      ? Math.round(data.defaultChapterWords)
      : NOVEL_TEMPLATE.defaultChapterWords;
  const genreFallback = fallbackGenreFieldsForId(id);
  const foreshadowingEnabled = typeof data.foreshadowingEnabled === "boolean"
    ? data.foreshadowingEnabled
    : genreFallback.foreshadowingEnabled;
  const foreshadowingLabel = cleanShortText(data.foreshadowingLabel, 16) || genreFallback.foreshadowingLabel;
  const sourceTrackingEnabled = typeof data.sourceTrackingEnabled === "boolean"
    ? data.sourceTrackingEnabled
    : genreFallback.sourceTrackingEnabled;
  const knowledgeTrackingEnabled = typeof data.knowledgeTrackingEnabled === "boolean"
    ? data.knowledgeTrackingEnabled
    : genreFallback.knowledgeTrackingEnabled;
  if (id === "novel" && knowledgeTrackingEnabled && !seenMemory.has("知情记录")) {
    seenMemory.add("知情记录");
    memoryRecords.push({ category: "知情记录", tracksState: false });
  }
  const rawConsistency = data.consistencyChecks !== undefined
    ? normalizeStringList(data.consistencyChecks, 16, 40)
    : [];
  const consistencyChecks = rawConsistency.length > 0 ? rawConsistency : [...genreFallback.consistencyChecks];
  const rawAudit = data.auditDimensions !== undefined
    ? normalizeStringList(data.auditDimensions, 16, 30)
    : [];
  const auditDimensions = rawAudit.length > 0 ? rawAudit : [...genreFallback.auditDimensions];
  return {
    id,
    version,
    name,
    ...(typeof data.description === "string" && data.description.trim() ? { description: data.description.trim().slice(0, 140) } : {}),
    ...(isBuiltinGenreId(id) ? { isBuiltin: true } : { isBuiltin: false }),
    ...(typeof data.partLabel === "string" && data.partLabel.trim() ? { partLabel: data.partLabel.trim().slice(0, 10) } : {}),
    ...(typeof data.chapterLabel === "string" && data.chapterLabel.trim() ? { chapterLabel: data.chapterLabel.trim().slice(0, 10) } : {}),
    loreCategories,
    loreFields,
    characterCategory,
    framework: { partFields, chapterFields },
    memoryRecords,
    setupFields,
    reviewChecks: data.reviewChecks && typeof data.reviewChecks === "object" ? data.reviewChecks : DEFAULT_REVIEW_CHECKS,
    foreshadowingEnabled,
    foreshadowingLabel,
    sourceTrackingEnabled,
    knowledgeTrackingEnabled,
    consistencyChecks,
    auditDimensions,
    defaultBannedWords: normalizeStringList(data.defaultBannedWords, 80, 40),
    defaultChapterWords,
  };
}

function readCustomTemplatesState(): {
  templates: GenreTemplate[];
  corrupt: CorruptGenreTemplateDiagnostic[];
} {
  let rows: ReturnType<typeof listCustomGenreRows>;
  try {
    rows = listCustomGenreRows();
  } catch {
    return { templates: [], corrupt: [] };
  }
  const result: GenreTemplate[] = [];
  const corrupt: CorruptGenreTemplateDiagnostic[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.template_json) as unknown;
      const valid = normalizeGenreSnapshot(parsed);
      if (!valid || valid.id !== row.id || isBuiltinGenreId(row.id)) {
        corrupt.push({
          id: row.id,
          name: row.name || row.id,
          error: "自定义文体模板字段缺损，已隔离保护，不影响其他文体或已有书",
        });
        continue;
      }
      result.push({ ...valid, version: row.version, isBuiltin: false });
    } catch {
      corrupt.push({
        id: row.id,
        name: row.name || row.id,
        error: "自定义文体模板数据损坏，已隔离保护，可删除或重建",
      });
    }
  }
  return { templates: result, corrupt };
}

export function registerGenreTemplate(template: GenreTemplate): () => void {
  const versions = templates.get(template.id) ?? new Map<number, GenreTemplate>();
  if (versions.has(template.version)) {
    throw new AppError("duplicate_genre_template", "这个文体模板版本已经存在", 409);
  }
  versions.set(template.version, template);
  templates.set(template.id, versions);
  return () => {
    if (versions.get(template.version) !== template) return;
    versions.delete(template.version);
    if (versions.size === 0) templates.delete(template.id);
  };
}

export function getTemplate(id: string = NOVEL_TEMPLATE.id, version?: number): GenreTemplate {
  const versions = templates.get(id);
  const selected = version ?? (versions && Math.max(...versions.keys()));
  const registered = typeof selected === "number" ? versions?.get(selected) : undefined;
  if (registered) return registered;

  try {
    const row = getCustomGenreRow(id);
    if (row) {
      const parsed = normalizeGenreSnapshot(JSON.parse(row.template_json));
      if (parsed && (!version || row.version === version)) {
        return { ...parsed, version: row.version, isBuiltin: false };
      }
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
  }
  throw new AppError("unknown_genre_template", "找不到这个文体模板版本", 400);
}

export function listGenreTemplates(): GenreTemplate[] {
  return listGenreTemplatesWithDiagnostics().genres;
}

export function listGenreTemplatesWithDiagnostics(): {
  genres: GenreTemplate[];
  corrupt: CorruptGenreTemplateDiagnostic[];
} {
  const registered = [...templates.keys()].map((id) => {
    const versions = templates.get(id)!;
    return versions.get(Math.max(...versions.keys()))!;
  });
  const custom = readCustomTemplatesState();
  const seen = new Set(registered.map((item) => item.id));
  const genres = [
    ...registered,
    ...custom.templates.filter((item) => !seen.has(item.id)),
  ];
  return { genres, corrupt: custom.corrupt };
}

function normalizeFrameworkFieldList(
  raw: unknown,
  fallback: readonly GenreField[],
  kindLabel: string,
): GenreField[] {
  if (raw === undefined) return fallback.map((item) => ({ ...item }));
  if (!Array.isArray(raw)) {
    throw new AppError("invalid_genre_template", `${kindLabel}格式不对`, 400);
  }
  const out: GenreField[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry === "string") {
      const label = cleanShortText(entry, 30);
      if (!label) continue;
      const baseField = fallback[i];
      let id = baseField ? baseField.id : `field_${i + 1}`;
      let suffix = 1;
      while (seen.has(id)) {
        id = `field_${i + 1}_${suffix++}`;
      }
      seen.add(id);
      out.push({ id, label, type: baseField?.type ?? (i === 1 ? "long-text" : "text") });
      if (out.length >= 12) break;
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as Partial<GenreField>;
    const label = cleanShortText(obj.label, 30);
    if (!label) continue;
    let id = cleanShortText(obj.id, 40).replace(/[^a-zA-Z0-9_-]/g, "_");
    if (!id) id = `field_${i + 1}`;
    let suffix = 1;
    const baseId = id;
    while (seen.has(id)) {
      id = `${baseId}_${suffix++}`;
    }
    seen.add(id);
    const type: GenreField["type"] =
      obj.type === "text" || obj.type === "long-text" || obj.type === "names" || obj.type === "number"
        ? obj.type
        : "text";
    out.push({ id, label, type });
    if (out.length >= 12) break;
  }
  if (out.length === 0) {
    throw new AppError("invalid_genre_template", `请至少保留 1 个${kindLabel}`, 400);
  }
  return out;
}

function buildCustomTemplateFromInput(
  id: string,
  version: number,
  input: CustomGenreTemplateInput,
  fallbackTemplate?: GenreTemplate,
): GenreTemplate {
  const name = cleanShortText(input.name, 40);
  if (!name) throw new AppError("invalid_genre_template", "请填写文体名称", 400);
  const loreCategories = normalizeStringList(input.loreCategories, 12, 24);
  if (loreCategories.length === 0) {
    throw new AppError("invalid_genre_template", "请至少填写 1 个资料卡类别", 400);
  }
  const baseId = cleanShortText(input.baseTemplateId, 60);
  const base = baseId && (templates.has(baseId) || getCustomGenreRow(baseId))
    ? getTemplate(baseId)
    : (fallbackTemplate ?? NOVEL_TEMPLATE);
  const rawLoreFields = input.loreFields && typeof input.loreFields === "object"
    ? (input.loreFields as Record<string, unknown>)
    : {};
  const loreFields: Record<string, string[]> = {};
  for (const category of loreCategories) {
    const provided = normalizeStringList(rawLoreFields[category], 10, 24);
    loreFields[category] = provided.length ? provided : [...(base.loreFields[category] ?? ["概要", "细节"])];
  }

  const rawMem = Array.isArray(input.memoryRecords)
    ? input.memoryRecords
    : normalizeStringList(input.memoryCategories, 12, 24).map((category) => ({ category, tracksState: true }));
  const memoryRecords: Array<{ category: string; tracksState: boolean }> = [];
  const seenMem = new Set<string>();
  for (const item of rawMem) {
    if (typeof item === "string") {
      const category = cleanShortText(item, 24);
      if (!category || seenMem.has(category)) continue;
      seenMem.add(category);
      memoryRecords.push({ category, tracksState: true });
      continue;
    }
    if (item && typeof item === "object") {
      const category = cleanShortText((item as { category?: unknown }).category, 24);
      if (!category || seenMem.has(category)) continue;
      seenMem.add(category);
      memoryRecords.push({
        category,
        tracksState: (item as { tracksState?: unknown }).tracksState !== false,
      });
    }
  }
  if (memoryRecords.length === 0) {
    throw new AppError("invalid_genre_template", "请至少填写 1 个记忆记录类别", 400);
  }

  const hasParts = typeof input.hasParts === "boolean"
    ? input.hasParts
    : base.framework.partFields !== null;
  const partLabel = cleanShortText(input.partLabel, 10) || base.partLabel || "部";
  const chapterLabel = cleanShortText(input.chapterLabel, 10) || base.chapterLabel || "章";
  const description = cleanShortText(input.description, 140) || "自定义文体模板";
  const characterCategory = typeof input.characterCategory === "string" && loreCategories.includes(input.characterCategory.trim())
    ? input.characterCategory.trim()
    : input.characterCategory === null
      ? null
      : base.characterCategory && loreCategories.includes(base.characterCategory)
        ? base.characterCategory
        : loreCategories[0] ?? null;

  const wordsRaw = Number(input.defaultChapterWords);
  const defaultChapterWords = Number.isFinite(wordsRaw) && wordsRaw >= 100 && wordsRaw <= 50_000
    ? Math.round(wordsRaw)
    : base.defaultChapterWords;
  const defaultBannedWords = input.defaultBannedWords !== undefined
    ? normalizeStringList(input.defaultBannedWords, 80, 40)
    : [...base.defaultBannedWords];

  const fwInput = input.framework && typeof input.framework === "object" && !Array.isArray(input.framework)
    ? (input.framework as Record<string, unknown>)
    : {};
  const rawPartFields = fwInput.partFields !== undefined ? fwInput.partFields : input.partFields;
  const rawChapterFields = fwInput.chapterFields !== undefined ? fwInput.chapterFields : input.chapterFields;
  const fallbackPartFields = base.framework.partFields ?? NOVEL_TEMPLATE.framework.partFields ?? [];
  const fallbackChapterFields = base.framework.chapterFields.length
    ? base.framework.chapterFields
    : NOVEL_TEMPLATE.framework.chapterFields;
  const partFields = hasParts
    ? normalizeFrameworkFieldList(rawPartFields === null ? undefined : rawPartFields, fallbackPartFields, "分部字段")
    : null;
  const chapterFields = normalizeFrameworkFieldList(rawChapterFields, fallbackChapterFields, "章节字段");
  const foreshadowingEnabled = typeof input.foreshadowingEnabled === "boolean"
    ? input.foreshadowingEnabled
    : base.foreshadowingEnabled;
  const foreshadowingLabel = cleanShortText(input.foreshadowingLabel, 16) || base.foreshadowingLabel;
  const sourceTrackingEnabled = typeof input.sourceTrackingEnabled === "boolean"
    ? input.sourceTrackingEnabled
    : base.sourceTrackingEnabled;
  const knowledgeTrackingEnabled = typeof input.knowledgeTrackingEnabled === "boolean"
    ? input.knowledgeTrackingEnabled
    : (fallbackTemplate?.knowledgeTrackingEnabled ?? false);
  if (knowledgeTrackingEnabled && !seenMem.has("知情记录")) {
    seenMem.add("知情记录");
    memoryRecords.push({ category: "知情记录", tracksState: false });
  }
  const parsedConsistency = input.consistencyChecks !== undefined
    ? normalizeStringList(input.consistencyChecks, 16, 40)
    : [];
  const consistencyChecks = parsedConsistency.length > 0 ? parsedConsistency : [...base.consistencyChecks];
  const parsedAudit = input.auditDimensions !== undefined
    ? normalizeStringList(input.auditDimensions, 16, 30)
    : [];
  const auditDimensions = parsedAudit.length > 0 ? parsedAudit : [...base.auditDimensions];

  return {
    id,
    version,
    name,
    description,
    isBuiltin: false,
    ...(hasParts ? { partLabel } : {}),
    chapterLabel,
    loreCategories,
    loreFields,
    characterCategory,
    framework: {
      partFields,
      chapterFields,
    },
    memoryRecords,
    setupFields: base.setupFields,
    reviewChecks: base.reviewChecks ?? DEFAULT_REVIEW_CHECKS,
    foreshadowingEnabled,
    foreshadowingLabel,
    sourceTrackingEnabled,
    knowledgeTrackingEnabled,
    consistencyChecks,
    auditDimensions,
    defaultBannedWords,
    defaultChapterWords,
  };
}

export function createCustomGenreTemplate(input: CustomGenreTemplateInput): GenreTemplate {
  const id = `custom-${randomBytes(5).toString("hex")}`;
  const template = buildCustomTemplateFromInput(id, 1, input);
  upsertCustomGenreRow({
    id: template.id,
    version: template.version,
    name: template.name,
    template_json: JSON.stringify(template),
    updated_at: new Date().toISOString(),
  });
  return template;
}

export function updateCustomGenreTemplate(id: string, input: CustomGenreTemplateInput): GenreTemplate {
  const cleanId = cleanShortText(id, 60);
  if (!cleanId) throw new AppError("invalid_genre_template", "找不到这个文体模板", 404);
  if (isBuiltinGenreId(cleanId)) {
    throw new AppError("builtin_genre_immutable", "内置文体不能修改或删除，可以基于它新建自定义文体", 400);
  }
  const existing = getCustomGenreRow(cleanId);
  if (!existing) throw new AppError("genre_not_found", "找不到这个自定义文体模板", 404);
  const existingParsed = (() => {
    try {
      return normalizeGenreSnapshot(JSON.parse(existing.template_json)) ?? undefined;
    } catch {
      return undefined;
    }
  })();
  const nextVersion = existing.version + 1;
  const template = buildCustomTemplateFromInput(cleanId, nextVersion, input, existingParsed);
  upsertCustomGenreRow({
    id: template.id,
    version: template.version,
    name: template.name,
    template_json: JSON.stringify(template),
    updated_at: new Date().toISOString(),
  });
  return template;
}

export function deleteCustomGenreTemplate(id: string): void {
  const cleanId = cleanShortText(id, 60);
  if (!cleanId) throw new AppError("invalid_genre_template", "找不到这个文体模板", 404);
  if (isBuiltinGenreId(cleanId)) {
    throw new AppError("builtin_genre_immutable", "内置文体不能修改或删除", 400);
  }
  const deleted = deleteCustomGenreRow(cleanId);
  if (deleted === 0) throw new AppError("genre_not_found", "找不到这个自定义文体模板", 404);
}
