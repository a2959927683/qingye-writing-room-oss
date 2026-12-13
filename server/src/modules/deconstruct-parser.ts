import path from "node:path";
import {
  DECONSTRUCT_LIMITS,
  type DeconstructBoundarySource,
  type DeconstructSourceFormat,
} from "../../../shared/deconstruct.js";
import { countWords } from "../../../shared/text.js";
import { AppError } from "../errors.js";
import { parseZip, type ParsedZipEntry } from "../lib/zip.js";

export interface ParsedChapterDraft {
  volumeTitle: string;
  title: string;
  text: string;
  charCount: number;
  startOffset: number;
  endOffset: number;
  boundarySource: DeconstructBoundarySource;
}

export interface ParsedDeconstructBook {
  title: string;
  author: string;
  sourceFormat: DeconstructSourceFormat;
  detectedEncoding: string;
  normalizedText: string;
  totalChars: number;
  chapters: ParsedChapterDraft[];
}

export interface ParseDeconstructInput {
  filename: string;
  buffer: Buffer;
  format?: DeconstructSourceFormat;
  title?: string;
  author?: string;
  encoding?: string;
}

const VOLUME_CN_RE = /^第[零一二三四五六七八九十百千万两\d]{1,8}[卷部辑集](?:\s+.*|：.*|:.*|·.*)?$/;
const VOLUME_EN_RE = /^(?:Volume|Vol\.?|Part)\s+\d+.*$/i;

const CHAPTER_CN_RE = /^第[零一二三四五六七八九十百千万两\d]{1,8}[章节回集则](?:$|\s+.*|[：:·、].*)$/;
const CHAPTER_EN_RE = /^(?:Chapter|Ch\.?)\s*\d+(?:$|\s+.*|[：:.-].*)$/i;
const CHAPTER_SPECIAL_RE = /^(?:序章|楔子|引子|开篇|尾声|终章|后记|番外[^\n]{0,25})$/;

const OPENING_QUOTE_START_RE = /^[“"「『‘']/;
const DIALOGUE_TRAILING_RE = /[，、“「『]$/;

const FALLBACK_CHUNK_TARGET_CHARS = 4000;
const EPUB_LARGE_CHAPTER_SPLIT_THRESHOLD = 25_000;

function stripFileExtension(filename: string): string {
  const base = path.basename(filename || "未命名作品");
  const stripped = base.replace(/\.(txt|epub)$/i, "").trim();
  return stripped || "未命名作品";
}

function normalizeTextContent(raw: string): string {
  return raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\0/g, "");
}

function assertUploadLimits(buffer: Buffer): void {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AppError("empty_file", "导入的文件为空", 400);
  }
  if (buffer.length > DECONSTRUCT_LIMITS.maxUploadBytes) {
    throw new AppError("file_too_large", "文件大小超过 50 MB 上限，请拆分后再导入", 400);
  }
}

function assertTextLengthLimit(text: string): void {
  const chars = countWords(text);
  if (chars > DECONSTRUCT_LIMITS.maxTotalChars || text.length > DECONSTRUCT_LIMITS.maxTotalChars * 2) {
    throw new AppError("text_too_long", "文本字数超过 1000 万字上限，请拆分后再导入", 400);
  }
}

export function detectAndDecodeText(
  buffer: Buffer,
  preferredEncoding?: string,
): { text: string; encoding: string } {
  assertUploadLimits(buffer);

  let encoding = "utf-8";
  let decoded = "";

  const normalizedPref = preferredEncoding?.trim().toLowerCase();
  if (normalizedPref && normalizedPref !== "auto") {
    try {
      decoded = new TextDecoder(normalizedPref, { fatal: false }).decode(buffer);
      encoding = normalizedPref;
    } catch {
      throw new AppError("unsupported_encoding", `不支持的文本编码：${preferredEncoding}`, 400);
    }
  } else if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    decoded = new TextDecoder("utf-8", { fatal: false }).decode(buffer.subarray(3));
    encoding = "utf-8-bom";
  } else if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    decoded = new TextDecoder("utf-16le", { fatal: false }).decode(buffer.subarray(2));
    encoding = "utf-16le";
  } else if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    decoded = new TextDecoder("utf-16be", { fatal: false }).decode(buffer.subarray(2));
    encoding = "utf-16be";
  } else {
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      encoding = "utf-8";
    } catch {
      try {
        decoded = new TextDecoder("gb18030", { fatal: false }).decode(buffer);
        encoding = "gb18030";
      } catch {
        decoded = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
        encoding = "utf-8";
      }
    }
  }

  const text = normalizeTextContent(decoded);
  assertTextLengthLimit(text);
  return { text, encoding };
}

function isVolumeHeading(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 50) return false;
  if (OPENING_QUOTE_START_RE.test(trimmed) || DIALOGUE_TRAILING_RE.test(trimmed)) return false;
  return VOLUME_CN_RE.test(trimmed) || VOLUME_EN_RE.test(trimmed);
}

function isChapterHeading(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 60) return false;
  if (OPENING_QUOTE_START_RE.test(trimmed) || DIALOGUE_TRAILING_RE.test(trimmed)) return false;
  return CHAPTER_CN_RE.test(trimmed) || CHAPTER_EN_RE.test(trimmed) || CHAPTER_SPECIAL_RE.test(trimmed);
}

interface LineSpan {
  raw: string;
  trimmed: string;
  start: number;
  end: number;
}

function splitLinesWithOffsets(text: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let cursor = 0;
  while (cursor <= text.length) {
    const nl = text.indexOf("\n", cursor);
    const end = nl === -1 ? text.length : nl;
    const raw = text.slice(cursor, end);
    spans.push({ raw, trimmed: raw.trim(), start: cursor, end });
    if (nl === -1) break;
    cursor = nl + 1;
  }
  return spans;
}

function splitByParagraphChunks(
  normalizedText: string,
  boundarySource: DeconstructBoundarySource,
  volumeTitle = "",
): ParsedChapterDraft[] {
  const lines = splitLinesWithOffsets(normalizedText);
  const paragraphs: Array<{ text: string; start: number; end: number; chars: number }> = [];
  for (const line of lines) {
    if (!line.trimmed) continue;
    paragraphs.push({
      text: line.trimmed,
      start: line.start,
      end: line.end,
      chars: countWords(line.trimmed),
    });
  }
  if (paragraphs.length === 0) return [];

  const chapters: ParsedChapterDraft[] = [];
  let bucket: typeof paragraphs = [];
  let bucketChars = 0;

  const flush = (): void => {
    if (bucket.length === 0) return;
    const text = bucket.map((item) => item.text).join("\n\n");
    const index = chapters.length + 1;
    chapters.push({
      volumeTitle,
      title: `第 ${index} 节`,
      text,
      charCount: countWords(text),
      startOffset: bucket[0]!.start,
      endOffset: bucket[bucket.length - 1]!.end,
      boundarySource,
    });
    bucket = [];
    bucketChars = 0;
  };

  for (const para of paragraphs) {
    if (bucket.length > 0 && bucketChars + para.chars > FALLBACK_CHUNK_TARGET_CHARS && bucketChars >= FALLBACK_CHUNK_TARGET_CHARS * 0.6) {
      flush();
    }
    bucket.push(para);
    bucketChars += para.chars;
    if (bucketChars >= FALLBACK_CHUNK_TARGET_CHARS) {
      flush();
    }
  }
  flush();

  return chapters;
}

export function detectTxtChapters(
  normalizedText: string,
  boundarySource: DeconstructBoundarySource = "auto",
): ParsedChapterDraft[] {
  const cleanText = normalizeTextContent(normalizedText);
  if (!cleanText.trim()) return [];

  const lines = splitLinesWithOffsets(cleanText);
  const headings: Array<{
    kind: "volume" | "chapter";
    lineIndex: number;
    title: string;
    start: number;
    end: number;
  }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trimmed) continue;
    if (isVolumeHeading(line.trimmed)) {
      headings.push({ kind: "volume", lineIndex: i, title: line.trimmed, start: line.start, end: line.end });
    } else if (isChapterHeading(line.trimmed)) {
      headings.push({ kind: "chapter", lineIndex: i, title: line.trimmed, start: line.start, end: line.end });
    }
  }

  const chapterHeadings = headings.filter((item) => item.kind === "chapter");
  if (chapterHeadings.length === 0) {
    const firstVolume = headings.find((item) => item.kind === "volume")?.title ?? "";
    return splitByParagraphChunks(cleanText, boundarySource, firstVolume);
  }

  const chapters: ParsedChapterDraft[] = [];

  const firstHeading = headings[0]!;
  if (firstHeading.start > 0) {
    const prefaceSlice = cleanText.slice(0, firstHeading.start).trim();
    const prefaceChars = countWords(prefaceSlice);
    if (prefaceChars >= 50) {
      chapters.push({
        volumeTitle: "",
        title: "序言/引子",
        text: prefaceSlice,
        charCount: prefaceChars,
        startOffset: 0,
        endOffset: firstHeading.start,
        boundarySource,
      });
    }
  }

  let currentVolume = "";
  for (let i = 0; i < headings.length; i += 1) {
    const heading = headings[i]!;
    if (heading.kind === "volume") {
      currentVolume = heading.title;
      continue;
    }

    const bodyStart = heading.end < cleanText.length && cleanText[heading.end] === "\n"
      ? heading.end + 1
      : heading.end;
    const nextHeading = headings[i + 1];
    const bodyEnd = nextHeading ? nextHeading.start : cleanText.length;
    const bodyText = cleanText.slice(bodyStart, bodyEnd).trim();
    const text = bodyText || heading.title;
    chapters.push({
      volumeTitle: currentVolume,
      title: heading.title,
      text,
      charCount: countWords(text),
      startOffset: heading.start,
      endOffset: bodyEnd,
      boundarySource,
    });
  }

  return chapters;
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  middot: "·",
  copy: "©",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    const mapped = NAMED_ENTITIES[body.toLowerCase()];
    return mapped ?? full;
  });
}

export function xhtmlToPlainText(xhtml: string): { title: string; text: string } {
  const headingMatch = /<h[12]\b[^>]*>([\s\S]*?)<\/h[12]>/i.exec(xhtml);
  const titleTagMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(xhtml);
  const rawTitle = headingMatch?.[1] ?? titleTagMatch?.[1] ?? "";
  const title = decodeHtmlEntities(rawTitle.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

  const bodyOnly = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(xhtml)?.[1] ?? xhtml;
  const cleaned = bodyOnly
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|h[1-6]|li|blockquote|tr|section|article)>/gi, "\n\n")
    .replace(/<(?:p|div|h[1-6]|li|blockquote|tr|section|article)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  const decoded = normalizeTextContent(decodeHtmlEntities(cleaned));
  const paragraphs = decoded
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((line) => line.length > 0);

  return { title, text: paragraphs.join("\n\n") };
}

function parseXmlAttributes(tagContent: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(tagContent)) !== null) {
    const key = match[1]!.toLowerCase();
    const value = decodeHtmlEntities(match[2] ?? match[3] ?? "");
    attrs[key] = value;
  }
  return attrs;
}

function resolvePosixPath(baseDir: string, relativeHref: string): string {
  const withoutFragment = relativeHref.split("#")[0] ?? "";
  let decoded = withoutFragment;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch {

  }
  const normalized = decoded.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!baseDir || baseDir === ".") {
    return path.posix.normalize(normalized).replace(/^\/+/, "");
  }
  return path.posix.normalize(path.posix.join(baseDir, normalized)).replace(/^\/+/, "");
}

interface TocEntryInfo {
  title: string;
  volumeTitle: string;
}

function parseNavXhtmlToc(navXml: string, navDir: string): Map<string, TocEntryInfo> {
  const map = new Map<string, TocEntryInfo>();
  const tocNavMatch = /<nav\b[^>]*epub:type\s*=\s*["'][^"']*\btoc\b[^"']*["'][^>]*>([\s\S]*?)<\/nav>/i.exec(navXml)
    ?? /<nav\b[^>]*>([\s\S]*?)<\/nav>/i.exec(navXml);
  const scope = tocNavMatch?.[1] ?? navXml;

  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(scope)) !== null) {
    const attrs = parseXmlAttributes(match[1]!);
    const href = attrs.href;
    if (!href) continue;
    const resolved = resolvePosixPath(navDir, href);
    const label = decodeHtmlEntities(match[2]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (!label || map.has(resolved)) continue;
    map.set(resolved, { title: label, volumeTitle: "" });
  }
  return map;
}

function parseNcxToc(ncxXml: string, ncxDir: string): Map<string, TocEntryInfo> {
  const map = new Map<string, TocEntryInfo>();

  const tokenRe = /<navPoint\b[^>]*>|<\/navPoint>|<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<\/navLabel>|<content\b([^>]*)\/?\s*>/gi;
  const stack: Array<{ label: string; src: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(ncxXml)) !== null) {
    const token = match[0]!;
    if (/^<navPoint\b/i.test(token)) {
      stack.push({ label: "", src: "" });
    } else if (/^<\/navPoint>/i.test(token)) {
      const node = stack.pop();
      if (node && node.src && node.label) {
        const resolved = resolvePosixPath(ncxDir, node.src);
        const parentVolume = stack.length > 0 ? stack[stack.length - 1]!.label : "";
        if (!map.has(resolved)) {
          map.set(resolved, { title: node.label, volumeTitle: parentVolume });
        }
      }
    } else if (match[1] !== undefined && stack.length > 0) {
      const text = decodeHtmlEntities(match[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
      if (text && !stack[stack.length - 1]!.label) {
        stack[stack.length - 1]!.label = text;
      }
    } else if (match[2] !== undefined && stack.length > 0) {
      const attrs = parseXmlAttributes(match[2]);
      if (attrs.src && !stack[stack.length - 1]!.src) {
        stack[stack.length - 1]!.src = attrs.src;
      }
    }
  }
  return map;
}

function findEntry(entryMap: Map<string, ParsedZipEntry>, targetPath: string): ParsedZipEntry | undefined {
  const direct = entryMap.get(targetPath);
  if (direct) return direct;
  const lower = targetPath.toLowerCase();
  for (const [key, entry] of entryMap) {
    if (key.toLowerCase() === lower) return entry;
  }
  return undefined;
}

export function parseEpubBuffer(
  buffer: Buffer,
  overrides?: { title?: string; author?: string; filename?: string },
): ParsedDeconstructBook {
  assertUploadLimits(buffer);

  const entries = parseZip(buffer, {
    maxEntries: 4000,
    maxEntryUncompressedBytes: 20 * 1024 * 1024,
    maxTotalUncompressedBytes: 100 * 1024 * 1024,
    rejectUnsafePaths: true,
  });

  const entryMap = new Map<string, ParsedZipEntry>();
  for (const entry of entries) {
    entryMap.set(entry.name.replace(/\\/g, "/").replace(/^\/+/, ""), entry);
  }

  let opfPath: string | null = null;
  const containerEntry = findEntry(entryMap, "META-INF/container.xml");
  if (containerEntry) {
    const containerXml = containerEntry.content.toString("utf8");
    const rootfileMatch = /<rootfile\b[^>]*full-path\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(containerXml);
    const candidate = rootfileMatch?.[1] ?? rootfileMatch?.[2];
    if (candidate) {
      opfPath = candidate.replace(/\\/g, "/").replace(/^\/+/, "");
    }
  }
  if (!opfPath) {
    const fallbackOpf = entries.find((item) => item.name.toLowerCase().endsWith(".opf"));
    opfPath = fallbackOpf?.name ?? null;
  }
  if (!opfPath) {
    throw new AppError("invalid_epub", "无法识别 EPUB 结构：缺少 OPF 清单文件", 400);
  }

  const opfEntry = findEntry(entryMap, opfPath);
  if (!opfEntry) {
    throw new AppError("invalid_epub", "无法读取 EPUB 的 OPF 清单文件", 400);
  }

  const opfXml = opfEntry.content.toString("utf8");
  const opfDir = path.posix.dirname(opfPath);

  const dcTitleMatch = /<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opfXml);
  const dcCreatorMatch = /<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opfXml);
  const parsedTitle = dcTitleMatch ? decodeHtmlEntities(dcTitleMatch[1]!.replace(/<[^>]+>/g, "")).trim() : "";
  const parsedAuthor = dcCreatorMatch ? decodeHtmlEntities(dcCreatorMatch[1]!.replace(/<[^>]+>/g, "")).trim() : "";

  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>();
  const itemRe = /<item\b([^>]*)\/?\s*>/gi;
  let itemMatch: RegExpExecArray | null;
  while ((itemMatch = itemRe.exec(opfXml)) !== null) {
    const attrs = parseXmlAttributes(itemMatch[1]!);
    if (!attrs.id || !attrs.href) continue;
    manifest.set(attrs.id, {
      href: resolvePosixPath(opfDir, attrs.href),
      mediaType: (attrs["media-type"] ?? "").toLowerCase(),
      properties: (attrs.properties ?? "").toLowerCase(),
    });
  }

  const spineTagMatch = /<spine\b([^>]*)>([\s\S]*?)<\/spine>/i.exec(opfXml);
  const spineAttrs = spineTagMatch ? parseXmlAttributes(spineTagMatch[1]!) : {};
  const spineBody = spineTagMatch?.[2] ?? "";
  const spineIds: string[] = [];
  const itemrefRe = /<itemref\b([^>]*)\/?\s*>/gi;
  let refMatch: RegExpExecArray | null;
  while ((refMatch = itemrefRe.exec(spineBody)) !== null) {
    const attrs = parseXmlAttributes(refMatch[1]!);
    if (attrs.idref) spineIds.push(attrs.idref);
  }

  let tocMap = new Map<string, TocEntryInfo>();
  let navItemId: string | null = null;
  for (const [id, item] of manifest) {
    if (item.properties.split(/\s+/).includes("nav")) {
      navItemId = id;
      const navEntry = findEntry(entryMap, item.href);
      if (navEntry) {
        tocMap = parseNavXhtmlToc(navEntry.content.toString("utf8"), path.posix.dirname(item.href));
      }
      break;
    }
  }
  if (tocMap.size === 0) {
    const ncxItem = (spineAttrs.toc ? manifest.get(spineAttrs.toc) : undefined)
      ?? [...manifest.values()].find((item) => item.mediaType === "application/x-dtbncx+xml" || item.href.toLowerCase().endsWith(".ncx"));
    if (ncxItem) {
      const ncxEntry = findEntry(entryMap, ncxItem.href);
      if (ncxEntry) {
        tocMap = parseNcxToc(ncxEntry.content.toString("utf8"), path.posix.dirname(ncxItem.href));
      }
    }
  }

  const rawChapters: Array<{ volumeTitle: string; title: string; text: string; charCount: number }> = [];
  const candidateIds = spineIds.length > 0
    ? spineIds
    : [...manifest.entries()]
        .filter(([, item]) => item.mediaType.includes("html"))
        .map(([id]) => id);

  for (const idref of candidateIds) {
    const item = manifest.get(idref);
    if (!item) continue;
    if (idref === navItemId && candidateIds.length > 1) continue;
    if (item.mediaType && !item.mediaType.includes("html") && !item.mediaType.includes("xml")) continue;
    const fileEntry = findEntry(entryMap, item.href);
    if (!fileEntry) continue;

    const extracted = xhtmlToPlainText(fileEntry.content.toString("utf8"));
    const chars = countWords(extracted.text);
    if (chars === 0) continue;

    const tocInfo = tocMap.get(item.href);
    const chapterTitle = tocInfo?.title || extracted.title || `第 ${rawChapters.length + 1} 章`;
    const volumeTitle = tocInfo?.volumeTitle ?? "";

    rawChapters.push({
      volumeTitle,
      title: chapterTitle,
      text: extracted.text,
      charCount: chars,
    });
  }

  if (rawChapters.length === 0) {
    throw new AppError("empty_content", "EPUB 文件中未找到可读正文内容", 400);
  }

  const expanded: Array<{
    volumeTitle: string;
    title: string;
    text: string;
    charCount: number;
    boundarySource: DeconstructBoundarySource;
  }> = [];

  if (rawChapters.length <= 2 && rawChapters.some((ch) => ch.charCount > EPUB_LARGE_CHAPTER_SPLIT_THRESHOLD)) {
    for (const ch of rawChapters) {
      if (ch.charCount > EPUB_LARGE_CHAPTER_SPLIT_THRESHOLD) {
        const subChapters = detectTxtChapters(ch.text, "auto");
        if (subChapters.length > 1) {
          for (const sub of subChapters) {
            expanded.push({
              volumeTitle: sub.volumeTitle || ch.volumeTitle,
              title: sub.title,
              text: sub.text,
              charCount: sub.charCount,
              boundarySource: "auto",
            });
          }
          continue;
        }
      }
      expanded.push({ ...ch, boundarySource: "epub_spine" });
    }
  } else {
    for (const ch of rawChapters) {
      expanded.push({ ...ch, boundarySource: "epub_spine" });
    }
  }

  let normalizedText = "";
  const chapters: ParsedChapterDraft[] = [];
  for (let i = 0; i < expanded.length; i += 1) {
    const ch = expanded[i]!;
    if (i > 0) normalizedText += "\n\n";
    const startOffset = normalizedText.length;
    normalizedText += ch.text;
    const endOffset = normalizedText.length;
    chapters.push({
      volumeTitle: ch.volumeTitle,
      title: ch.title,
      text: ch.text,
      charCount: ch.charCount,
      startOffset,
      endOffset,
      boundarySource: ch.boundarySource,
    });
  }

  assertTextLengthLimit(normalizedText);

  const finalTitle = overrides?.title?.trim() || parsedTitle || stripFileExtension(overrides?.filename ?? "");
  const finalAuthor = overrides?.author?.trim() || parsedAuthor || "";

  return {
    title: finalTitle,
    author: finalAuthor,
    sourceFormat: "epub",
    detectedEncoding: "utf-8",
    normalizedText,
    totalChars: countWords(normalizedText),
    chapters,
  };
}

export function parseTxtBuffer(
  buffer: Buffer,
  options?: { filename?: string; title?: string; author?: string; encoding?: string },
): ParsedDeconstructBook {
  const { text, encoding } = detectAndDecodeText(buffer, options?.encoding);
  const chapters = detectTxtChapters(text, "auto");
  if (chapters.length === 0) {
    throw new AppError("empty_content", "导入的文本没有可识别的正文内容", 400);
  }
  return {
    title: options?.title?.trim() || stripFileExtension(options?.filename ?? ""),
    author: options?.author?.trim() || "",
    sourceFormat: "txt",
    detectedEncoding: encoding,
    normalizedText: text,
    totalChars: countWords(text),
    chapters,
  };
}

export function parseDeconstructSource(input: ParseDeconstructInput): ParsedDeconstructBook {
  const inferredFormat: DeconstructSourceFormat = input.format
    ?? (input.filename.toLowerCase().endsWith(".epub") ? "epub" : "txt");

  if (inferredFormat === "epub") {
    return parseEpubBuffer(input.buffer, {
      filename: input.filename,
      title: input.title,
      author: input.author,
    });
  }
  return parseTxtBuffer(input.buffer, {
    filename: input.filename,
    title: input.title,
    author: input.author,
    encoding: input.encoding,
  });
}
