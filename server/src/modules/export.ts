import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Framework } from "../../../shared/types.js";
import { AppError } from "../errors.js";
import { buildZipAsync, escapeXml, sanitizeXmlText, type ZipEntryInput } from "../lib/zip.js";
import { getBookFile, getBookTemplate } from "./books.js";
import { readFramework } from "./framework.js";
import { GENRE_TEMPLATE_PATH } from "./genres.js";
import { readChapterBody } from "./manuscript.js";
import { MEMORY_FILE } from "./memory.js";
import { BOOK_SETTINGS_PATH } from "./books.js";
import { MAIN_LINE, isLineActive, lineDir, withLineLock } from "./storage.js";

export type BookExportFormat = "epub" | "docx" | "txt" | "backup";

export interface BookExportResult {
  format: BookExportFormat;
  filename: string;
  contentType: string;
  data: Buffer;
}

interface ExportChapter {
  number: number;
  id: string;
  title: string;
  partTitle: string;
  text: string;
}

const BACKUP_ROOT_WHITELIST = new Set<string>([
  "book.json",
  BOOK_SETTINGS_PATH,
  GENRE_TEMPLATE_PATH,
  "framework.json",
  "foreshadowing.json",
]);

function safeDownloadStem(title: string): string {
  const noControls = Array.from(title, (ch) => (ch.charCodeAt(0) < 0x20 ? "_" : ch)).join("");
  const cleaned = noControls
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "未命名作品";
}

function splitParagraphs(text: string): string[] {
  const clean = sanitizeXmlText(text).replace(/\r\n?/g, "\n");
  const lines = clean.split("\n").map((line) => line.trimEnd());
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim().length > 0) out.push(line);
  }
  return out;
}

async function collectDoneChapters(
  bookId: string,
  lineId: string,
  framework: Framework,
): Promise<ExportChapter[]> {
  const chapters: ExportChapter[] = [];
  let number = 0;
  for (const part of framework.parts) {
    for (const chapter of part.chapters) {
      number += 1;
      if (chapter.status !== "done") continue;
      const body = await readChapterBody(bookId, chapter.id, lineId);
      chapters.push({
        number,
        id: chapter.id,
        title: chapter.title || `第 ${number} 章`,
        partTitle: part.title,
        text: body.text,
      });
    }
  }
  return chapters;
}

function xhtmlDocument(title: string, bodyHtml: string): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE html>`,
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh-CN" lang="zh-CN">`,
    `<head>`,
    `  <meta charset="UTF-8" />`,
    `  <title>${escapeXml(title)}</title>`,
    `  <link rel="stylesheet" type="text/css" href="styles/book.css" />`,
    `</head>`,
    `<body>`,
    bodyHtml,
    `</body>`,
    `</html>`,
    "",
  ].join("\n");
}

async function buildEpubBuffer(
  bookId: string,
  title: string,
  genreName: string,
  synopsis: string,
  chapters: ExportChapter[],
): Promise<Buffer> {
  const uuid = `urn:uuid:${randomUUID()}`;
  const modified = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const entries: ZipEntryInput[] = [

    { name: "mimetype", content: "application/epub+zip", store: true },
    {
      name: "META-INF/container.xml",
      content: [
        `<?xml version="1.0" encoding="UTF-8"?>`,
        `<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">`,
        `  <rootfiles>`,
        `    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" />`,
        `  </rootfiles>`,
        `</container>`,
        "",
      ].join("\n"),
    },
    {
      name: "OEBPS/styles/book.css",
      content: [
        `body { font-family: "Noto Serif SC", "Songti SC", serif; line-height: 1.8; margin: 1.5em; }`,
        `h1, h2 { font-weight: 700; margin: 1.2em 0 0.6em; }`,
        `.part-label { color: #666; font-size: 0.9em; margin-bottom: 0.25em; }`,
        `p { text-indent: 2em; margin: 0 0 0.8em; }`,
        `.synopsis p { text-indent: 0; }`,
        "",
      ].join("\n"),
    },
  ];

  const synopsisHtml = splitParagraphs(synopsis)
    .map((para) => `    <p>${escapeXml(para)}</p>`)
    .join("\n");
  entries.push({
    name: "OEBPS/titlepage.xhtml",
    content: xhtmlDocument(
      title,
      [
        `  <section epub:type="titlepage">`,
        `    <h1>${escapeXml(title)}</h1>`,
        `    <p class="part-label">${escapeXml(genreName)}</p>`,
        synopsisHtml ? `    <div class="synopsis">\n${synopsisHtml}\n    </div>` : "",
        `  </section>`,
      ].filter(Boolean).join("\n"),
    ),
  });

  const manifestItems = [
    `<item id="css" href="styles/book.css" media-type="text/css" />`,
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />`,
    `<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml" />`,
    `<item id="titlepage" href="titlepage.xhtml" media-type="application/xhtml+xml" />`,
  ];
  const spineItems = [`<itemref idref="titlepage" />`];
  const navItems: string[] = [];
  const ncxNavPoints: string[] = [];

  for (const [index, chapter] of chapters.entries()) {
    const fileIndex = String(index + 1).padStart(3, "0");
    const href = `chapter-${fileIndex}.xhtml`;
    const itemId = `chap_${fileIndex}`;
    const heading = `第 ${chapter.number} 章 · ${chapter.title}`;
    const paragraphs = splitParagraphs(chapter.text);
    const bodyParas = paragraphs.length
      ? paragraphs.map((para) => `    <p>${escapeXml(para)}</p>`).join("\n")
      : `    <p></p>`;
    const partLine = chapter.partTitle
      ? `    <p class="part-label">${escapeXml(chapter.partTitle)}</p>\n`
      : "";
    entries.push({
      name: `OEBPS/${href}`,
      content: xhtmlDocument(
        heading,
        `  <section epub:type="chapter">\n${partLine}    <h2>${escapeXml(heading)}</h2>\n${bodyParas}\n  </section>`,
      ),
    });
    manifestItems.push(`<item id="${itemId}" href="${href}" media-type="application/xhtml+xml" />`);
    spineItems.push(`<itemref idref="${itemId}" />`);
    navItems.push(`      <li><a href="${href}">${escapeXml(heading)}</a></li>`);
    ncxNavPoints.push(
      `    <navPoint id="navPoint-${index + 1}" playOrder="${index + 1}"><navLabel><text>${escapeXml(heading)}</text></navLabel><content src="${href}" /></navPoint>`,
    );
  }

  entries.push({
    name: "OEBPS/nav.xhtml",
    content: xhtmlDocument(
      `${title} 目录`,
      [
        `  <nav epub:type="toc" id="toc">`,
        `    <h1>目录</h1>`,
        `    <ol>`,
        ...navItems,
        `    </ol>`,
        `  </nav>`,
      ].join("\n"),
    ),
  });

  entries.push({
    name: "OEBPS/toc.ncx",
    content: [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">`,
      `  <head>`,
      `    <meta name="dtb:uid" content="${escapeXml(uuid)}" />`,
      `    <meta name="dtb:depth" content="1" />`,
      `  </head>`,
      `  <docTitle><text>${escapeXml(title)}</text></docTitle>`,
      `  <navMap>`,
      ...ncxNavPoints,
      `  </navMap>`,
      `</ncx>`,
      "",
    ].join("\n"),
  });

  entries.push({
    name: "OEBPS/content.opf",
    content: [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bookid" version="3.0" xml:lang="zh-CN">`,
      `  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">`,
      `    <dc:identifier id="bookid">${escapeXml(uuid)}</dc:identifier>`,
      `    <dc:identifier>${escapeXml(bookId)}</dc:identifier>`,
      `    <dc:title>${escapeXml(title)}</dc:title>`,
      `    <dc:language>zh-CN</dc:language>`,
      `    <meta property="dcterms:modified">${modified}</meta>`,
      `  </metadata>`,
      `  <manifest>`,
      ...manifestItems.map((line) => `    ${line}`),
      `  </manifest>`,
      `  <spine toc="ncx">`,
      ...spineItems.map((line) => `    ${line}`),
      `  </spine>`,
      `</package>`,
      "",
    ].join("\n"),
  });

  return buildZipAsync(entries);
}

function docxParagraph(text: string, styleId?: string): string {
  const styleXml = styleId ? `<w:pPr><w:pStyle w:val="${styleId}" /></w:pPr>` : "";
  return `    <w:p>${styleXml}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
}

async function buildDocxBuffer(
  title: string,
  genreName: string,
  synopsis: string,
  chapters: ExportChapter[],
): Promise<Buffer> {
  const bodyBlocks: string[] = [
    docxParagraph(title, "Title"),
    docxParagraph(`文体：${genreName}`),
  ];
  for (const para of splitParagraphs(synopsis)) {
    bodyBlocks.push(docxParagraph(para));
  }

  let lastPart = "";
  for (const chapter of chapters) {
    if (chapter.partTitle && chapter.partTitle !== lastPart) {
      lastPart = chapter.partTitle;
      bodyBlocks.push(docxParagraph(chapter.partTitle, "Heading1"));
    }
    bodyBlocks.push(docxParagraph(`第 ${chapter.number} 章 · ${chapter.title}`, "Heading2"));
    const paragraphs = splitParagraphs(chapter.text);
    for (const para of paragraphs) {
      bodyBlocks.push(docxParagraph(para));
    }
  }

  const documentXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`,
    `  <w:body>`,
    ...bodyBlocks,
    `    <w:sectPr><w:pgSz w:w="11906" w:h="16838" /></w:sectPr>`,
    `  </w:body>`,
    `</w:document>`,
    "",
  ].join("\n");

  const contentTypesXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`,
    `  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />`,
    `  <Default Extension="xml" ContentType="application/xml" />`,
    `  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml" />`,
    `  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml" />`,
    `</Types>`,
    "",
  ].join("\n");

  const relsXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml" />`,
    `</Relationships>`,
    "",
  ].join("\n");

  const docRelsXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`,
    `  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml" />`,
    `</Relationships>`,
    "",
  ].join("\n");

  const stylesXml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">`,
    `  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal" /></w:style>`,
    `  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title" /><w:rPr><w:b /><w:sz w:val="44" /></w:rPr></w:style>`,
    `  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1" /><w:rPr><w:b /><w:sz w:val="34" /></w:rPr></w:style>`,
    `  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2" /><w:rPr><w:b /><w:sz w:val="28" /></w:rPr></w:style>`,
    `</w:styles>`,
    "",
  ].join("\n");

  return buildZipAsync([
    { name: "[Content_Types].xml", content: contentTypesXml },
    { name: "_rels/.rels", content: relsXml },
    { name: "word/_rels/document.xml.rels", content: docRelsXml },
    { name: "word/styles.xml", content: stylesXml },
    { name: "word/document.xml", content: documentXml },
  ]);
}

async function buildTxtZipBuffer(
  title: string,
  genreName: string,
  synopsis: string,
  chapters: ExportChapter[],
): Promise<Buffer> {
  const intro = [
    `《${title}》`,
    `文体：${genreName}`,
    `已写完章节：${chapters.length} 章`,
    synopsis ? `\n梗概：\n${synopsis}` : "",
    "",
  ].filter(Boolean).join("\n");
  const entries: ZipEntryInput[] = [
    { name: "00-书目与梗概.txt", content: intro },
  ];
  for (const chapter of chapters) {
    const seq = String(chapter.number).padStart(3, "0");
    const safeChap = safeDownloadStem(chapter.title).slice(0, 40);
    const header = [
      chapter.partTitle ? `${chapter.partTitle}\n` : "",
      `第 ${chapter.number} 章 · ${chapter.title}\n\n`,
      chapter.text.replace(/\r\n?/g, "\n"),
      "\n",
    ].join("");
    entries.push({ name: `${seq}-${safeChap}.txt`, content: header });
  }
  return buildZipAsync(entries);
}

function isWhitelistedBackupPath(rel: string): boolean {
  if (BACKUP_ROOT_WHITELIST.has(rel)) return true;
  if (/^lore\/cards\/[a-zA-Z0-9_-]+\.json$/.test(rel) || rel === "lore/order.json") return true;
  if (/^manuscript\/[a-zA-Z0-9_-]+\.txt$/.test(rel)) return true;
  if (/^sources\/[a-zA-Z0-9_-]+\.json$/.test(rel)) return true;
  if (rel === MEMORY_FILE) return true;
  return false;
}

async function collectBackupEntries(bookId: string, lineId: string): Promise<ZipEntryInput[]> {
  const dir = lineDir(bookId, lineId);
  const listDir = async (subDir: string, ext: string) => {
    const names = await fs.readdir(path.join(dir, subDir), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    return names
      .filter((item) => item.isFile() && item.name.endsWith(ext) && !item.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((item) => `${subDir}/${item.name}`);
  };

  const groups = await Promise.all([
    listDir("lore/cards", ".json"),
    listDir("manuscript", ".txt"),
    listDir("sources", ".json"),
  ]);
  const optional = new Set([BOOK_SETTINGS_PATH, GENRE_TEMPLATE_PATH, "foreshadowing.json", "lore/order.json", MEMORY_FILE]);
  const candidates = ["book.json", "framework.json", ...optional, ...groups.flat()];
  const entries: ZipEntryInput[] = [];
  for (const rel of candidates) {
    if (!isWhitelistedBackupPath(rel)) continue;

    for (let attempt = 0; ; attempt += 1) {
      try {
        entries.push({ name: rel, content: await fs.readFile(path.join(dir, rel)) });
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" && optional.has(rel)) break;

        if ((code !== "EPERM" && code !== "EBUSY") || attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }
  return entries;
}

export async function exportBook(
  bookId: string,
  format: BookExportFormat,
  lineId: string = MAIN_LINE,
): Promise<BookExportResult> {
  const snapshot = await withLineLock(bookId, lineId, async () => {
    if (!isLineActive(bookId, lineId)) {
      throw new AppError("line_not_found", "导出剧情线已不可用，请重新选择", 404);
    }
    const book = await getBookFile(bookId, lineId);
    const stem = safeDownloadStem(book.title);
    if (format === "backup") {
      return { format, stem, entries: await collectBackupEntries(bookId, lineId) } as const;
    }
    const [template, framework] = await Promise.all([getBookTemplate(bookId, lineId), readFramework(bookId, lineId)]);
    const chapters = await collectDoneChapters(bookId, lineId, framework);
    if (chapters.length === 0) {
      throw new AppError(
        "no_finished_chapters",
        "还没有写完并采纳的章节，先写完至少一章再导出成书（整书备份随时可导出）",
        400,
      );
    }
    return { format, stem, bookId: book.id, title: book.title, synopsis: book.synopsis, genre: template.name, chapters } as const;
  });

  if (snapshot.format === "backup") {
    return {
      format: "backup",
      filename: `${snapshot.stem}-整书备份.zip`,
      contentType: "application/zip",
      data: await buildZipAsync(snapshot.entries),
    };
  }
  const { stem, title, genre, synopsis, chapters } = snapshot;
  if (snapshot.format === "epub") {
    return {
      format: "epub",
      filename: `${stem}.epub`,
      contentType: "application/epub+zip",
      data: await buildEpubBuffer(snapshot.bookId, title, genre, synopsis, chapters),
    };
  }
  if (snapshot.format === "docx") {
    return {
      format: "docx",
      filename: `${stem}.docx`,
      contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      data: await buildDocxBuffer(title, genre, synopsis, chapters),
    };
  }
  return {
    format: "txt",
    filename: `${stem}-章节文本.zip`,
    contentType: "application/zip",
    data: await buildTxtZipBuffer(title, genre, synopsis, chapters),
  };
}
