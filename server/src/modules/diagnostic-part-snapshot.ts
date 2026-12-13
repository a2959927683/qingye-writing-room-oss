import { createHash } from "node:crypto";
import type { Chapter, ForeshadowingListResponse, FrameworkPart, GenreTemplate } from "../../../shared/types.js";
import { readChapterBody } from "./manuscript.js";

export interface WrittenChapterEntry {
  number: number;
  chapter: Chapter;
  body: string;
}

export async function readWrittenPart(
  bookId: string, lineId: string, part: FrameworkPart, firstNumber: number,
): Promise<WrittenChapterEntry[]> {
  const written: WrittenChapterEntry[] = [];
  for (const [offset, chapter] of part.chapters.entries()) {
    const { text: body } = await readChapterBody(bookId, chapter.id, lineId);
    if (body.trim()) written.push({ number: firstNumber + offset, chapter, body });
  }
  return written;
}

export function preparePartAuditInputs(
  part: FrameworkPart, written: readonly WrittenChapterEntry[], template: GenreTemplate, fsh: ForeshadowingListResponse,
) {
  const ids = new Set(part.chapters.map((chapter) => chapter.id));
  const related = fsh.enabled ? fsh.items.filter((item) =>
    ids.has(item.plantedChapterId) || (item.plannedPayoffChapterId && ids.has(item.plannedPayoffChapterId)),
  ) : [];
  const label = template.partLabel ?? "部";
  const entries = related.map((item) => `- ${item.title}（${item.status}）：${item.content}`);
  const planPrompt = `【本${label}涉及${template.foreshadowingLabel}】\n${entries.join("\n") || "（无）"}`;

  const hash = createHash("sha256");
  hash.update(JSON.stringify(["part-audit:v2", part.id, part.title, part.summary, part.climax,
    part.chapters.length, label, template.auditDimensions, planPrompt]));
  for (const { chapter, number, body } of written) {
    const digest = createHash("sha256").update(body, "utf8").digest("hex");
    hash.update(JSON.stringify([number, chapter.id, chapter.title, chapter.outline, chapter.updatedAt, digest]));
  }
  return { sourceHash: hash.digest("hex"), planPrompt };
}
