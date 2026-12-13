import type { ChapterWithHook } from "./framework.js";
import type { GenreTemplate } from "./genres.js";

export type ChapterWritingGenre = Pick<GenreTemplate, "id" | "name" | "sourceTrackingEnabled">;

export function genreProseGuidance(genre: ChapterWritingGenre): string {
  switch (genre.id) {
    case "nonfiction": return "沿可核查材料的时间或主题线索还原事实，区分记录、转述与推测；不为凑足篇幅补写动作、对话、心理或感官细节。";
    case "philosophy": return "围绕核心问题界定概念，说明前提与推论，回应相关反例或异议；区分自己的论证与有出处的引述，不虚构引文。";
    case "essay": return "围绕篇目线索、意象或观察铺开联想，逐步落到本篇核心感受，不套用固定事件结构。";
    case "diary": return "以记录者当日的见闻、处境和心绪组织正文，坚持其所知的范围，不替旁人虚构想法。";
    default: return "按本书文体、章纲字段和现有材料组织正文，以适合这一节的方式衔接，不强加虚构情节。";
  }
}

type WritingSource = { id: string; title: string };

function sourceCatalog(sources: readonly WritingSource[]): string {
  const catalog = sources.slice(0, 12).map(source => source.id + "(" + source.title + ")").join("、");
  return catalog ? "\n当前已有信源编号：" + catalog : "";
}

export function verifiedBranchSources(genre: ChapterWritingGenre, sources: readonly WritingSource[]): string {
  return genre.sourceTrackingEnabled
    ? "\n【信源约束】正文及备选方向都只使用作者给定的材料。未证实处留白，不编造目击、对白或引语，也不要输出推测标签。" + sourceCatalog(sources)
    : "";
}

export function nonfictionInstruction(sources: readonly WritingSource[]): string {
  return "\n\n【纪实信源与推测约定】以作者给出的手记、章纲和信源为依据。材料只记了一个读数，就写读数及其意义；不用为凑字数补写人物动作、旁人、天气、气味、声音或心理活动。"
    + "必须推测时，在行文中说明是推测，并在正文末尾用对应原句标注每处补写："
    + '\n<source_speculations>[{"quote":"正文中对应的原句","note":"待核实原因及建议查证方向","sourceId":"可选关联信源ID"}]</source_speculations>'
    + sourceCatalog(sources);
}

export function chapterOutlineLines(chapter: ChapterWithHook, number: number, template: GenreTemplate): string[] {
  const lines = [`第 ${number} 章 ${chapter.title}`];
  const fields = template.framework.chapterFields;
  const label = (id: string, fallback: string) => fields.find(field => field.id === id)?.label || fallback;
  if (chapter.outline) lines.push(`${label("outline", "本节要点")}：${chapter.outline}`);
  if (chapter.emotion) lines.push(`${label("emotion", "本节语气")}：${chapter.emotion}`);
  if (chapter.characters.length) lines.push(`${label("characters", "涉及对象")}：${chapter.characters.join("、")}`);
  if (template.id !== "novel") {
    for (const field of fields) {
      const value = chapter.fields?.[field.id];
      if (value !== undefined && value !== "") lines.push(`${field.label}：${Array.isArray(value) ? value.join("、") : value}`);
    }
  }
  return lines;
}
