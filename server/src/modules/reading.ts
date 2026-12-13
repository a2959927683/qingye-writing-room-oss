import type {
  Framework,
  ReadingChapter,
  ReadingCommitOption,
  ReadingLineOption,
  ReadingView,
  ReadingProgress,
  ReadingSettings,
  SourceAnnotationItem,
} from "../../../shared/types.js";
import type { ReviewAnnotation } from "../../../shared/writing-review.js";
import { countWords } from "../../../shared/text.js";
import { AppError } from "../errors.js";
import { withCommitBlobReader } from "../git-batch.js";
import { countPendingProposals, getChapterWordCount, getDb, getSetting } from "../db.js";
import { getBookFile, getBookTemplate, getOfficialLine, touchBook, type BookSummaryDetails } from "./books.js";
import { allChapters, readFramework } from "./framework.js";
import { countCards } from "./lore.js";
import { locateProposalAnchor, readChapterBody, refreshChapterWordCount } from "./manuscript.js";
import { MAIN_LINE, bookDir, getStoredOfficialLineId, isWhitelistBookPath, listArchives, resolveBookCommitRef, withLineLock } from "./storage.js";
import { findReadingAnchorOffset, getReadingProgress, getReadingSettings } from "./presence.js";
import { listSources } from "./sources.js";

async function refreshMissingWordCounts(
  bookId: string, lineId: string, entries: ReadingView["toc"],
): Promise<void> {
  await withLineLock(bookId, lineId, async () => {
    const updates = await Promise.allSettled(entries.map(async (entry) => {
      const stored = getChapterWordCount(bookId, lineId, entry.id);
      if (stored) {
        entry.wordCount = stored.wordCount;
      } else {
        await refreshChapterWordCount(bookId, entry.id, lineId);
        entry.wordCount = getChapterWordCount(bookId, lineId, entry.id)!.wordCount;
      }
    }));
    const failure = updates.find((update) => update.status === "rejected");
    if (failure) throw failure.reason;
  });
}

async function readTocFromFramework(
  bookId: string,
  lineId: string,
  framework: Framework,
): Promise<ReadingView["toc"]> {
  const rows = getDb().prepare(
    "SELECT chapter_id, word_count FROM chapter_word_counts WHERE book_id = ? AND line_id = ?",
  ).all(bookId, lineId) as Array<{ chapter_id: string; word_count: number }>;
  const counts = new Map(rows.map((row) => [row.chapter_id, row.word_count]));
  const toc: ReadingView["toc"] = [];
  const missing: ReadingView["toc"] = [];
  let number = 0;
  for (const part of framework.parts) {
    for (const chapter of part.chapters) {
      number += 1;
      if (chapter.status !== "done") continue;
      const wordCount = counts.get(chapter.id);
      const entry = { id: chapter.id, number, title: chapter.title, partTitle: part.title, wordCount: wordCount ?? 0 };
      toc.push(entry);
      if (wordCount === undefined) missing.push(entry);
    }
  }
  if (missing.length) await refreshMissingWordCounts(bookId, lineId, missing);
  return toc;
}

function buildReadingBookSummary(
  book: Awaited<ReturnType<typeof getBookFile>>,
  lineId: string,
  framework: Framework,
  approvedLoreCount: number,
  template: Awaited<ReturnType<typeof getBookTemplate>>,
): BookSummaryDetails {
  const chapters = allChapters(framework);
  const corrupt = "corrupt" in book && book.corrupt ? true : undefined;
  const repairNotice = "repairNotice" in book ? book.repairNotice : undefined;
  return {
    id: book.id,
    title: book.title,
    genre: template.id,
    genreId: template.id,
    genreName: template.name,
    templateVersion: template.version,
    synopsis: book.synopsis,
    activeLineId: lineId,
    officialLineId: getStoredOfficialLineId(book.id),
    createdAt: book.createdAt,
    lastOpenedAt: getSetting(`book.opened:${book.id}:${lineId}`) ?? book.lastOpenedAt,
    approvedLoreCount,
    pendingLoreCount: countPendingProposals(book.id, lineId, "lore"),
    pendingDraftCount: countPendingProposals(book.id, lineId),
    pendingFrameworkCount: countPendingProposals(book.id, lineId, "framework_part"),
    chapterCount: chapters.length,
    doneChapterCount: chapters.filter((chapter) => chapter.status === "done").length,
    ...(corrupt ? { corrupt, repairNotice } : {}),
  };
}

export interface ReadingSessionView extends ReadingView {
  progress: ReadingProgress | null;
  progressOffset: number | null;
  progressMissing: boolean;
  settings: ReadingSettings;
}

export interface ReadingOptions {
  commitHash?: string | null;
  viewSource?: "official" | "active" | "line" | "commit";
  readOnly?: boolean;
  includeMetadata?: boolean;
}

async function listReadingLinesMetadata(bookId: string): Promise<ReadingLineOption[]> {
  const officialId = getOfficialLine(bookId);
  const rows = getDb()
    .prepare("SELECT id, name FROM lines WHERE book_id = ? AND deleted_at IS NULL ORDER BY created_at, id")
    .all(bookId) as Array<{ id: string; name: string }>;
  return Promise.all(
    rows.map(async (row) => {
      let doneChapterCount = 0;
      try {
        const fw = await readFramework(bookId, row.id);
        doneChapterCount = allChapters(fw).filter((c) => c.status === "done").length;
      } catch {
        doneChapterCount = 0;
      }
      return {
        id: row.id,
        name: row.name,
        isOfficial: row.id === officialId,
        doneChapterCount,
      };
    }),
  );
}

function readLiveAnnotationsForChapter(
  bookId: string,
  lineId: string,
  chapterId: string,
  bodyText: string,
): { reviewId: string | null; annotations: ReviewAnnotation[] } {
  const row = getDb()
    .prepare(
      `SELECT id FROM chapter_reviews
       WHERE book_id = ? AND line_id = ? AND chapter_id = ? AND proposal_id IS NULL AND status != 'expired'
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(bookId, lineId, chapterId) as { id: string } | undefined;
  if (!row) return { reviewId: null, annotations: [] };
  const annRows = getDb()
    .prepare("SELECT * FROM review_annotations WHERE review_id = ? ORDER BY sort_order, id")
    .all(row.id) as Array<{
      id: string;
      source: ReviewAnnotation["source"];
      kind: string;
      anchor_json: string;
      message: string;
      suggestion: string | null;
      matched_chapter_id: string | null;
      ignored: number;
    }>;
  const out: ReviewAnnotation[] = [];
  for (const item of annRows) {
    try {
      const anchor = JSON.parse(item.anchor_json) as { chapterId?: string; quote?: string; before?: string; after?: string };
      if (!anchor?.quote || anchor.chapterId !== chapterId) continue;
      const fullAnchor = {
        chapterId,
        quote: anchor.quote,
        before: typeof anchor.before === "string" ? anchor.before : "",
        after: typeof anchor.after === "string" ? anchor.after : "",
      };
      out.push({
        id: item.id,
        source: item.source,
        kind: item.kind as never,
        anchor: fullAnchor,
        message: item.message,
        suggestion: item.suggestion,
        matchedChapterId: item.matched_chapter_id,
        ignored: item.ignored === 1,
        anchorMissing: !locateProposalAnchor(bodyText, fullAnchor, false),
      } as ReviewAnnotation);
    } catch {

    }
  }
  return { reviewId: row.id, annotations: out };
}

function parseCommitSourcesForChapter(raw: string | null, chapterId: string): SourceAnnotationItem[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { items?: unknown[] };
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    const out: SourceAnnotationItem[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Partial<SourceAnnotationItem>;
      if (rec.chapterId !== chapterId || !rec.id || !rec.quote) continue;
      out.push({
        id: rec.id,
        chapterId: rec.chapterId,
        kind: rec.kind === "speculation" ? "speculation" : "citation",
        sourceId: rec.sourceId ?? null,
        sourceTitle: rec.sourceTitle ?? null,
        quote: rec.quote,
        before: rec.before ?? "",
        after: rec.after ?? "",
        note: rec.note ?? "",
        confirmed: Boolean(rec.confirmed),
        createdAt: rec.createdAt ?? "",
        updatedAt: rec.updatedAt ?? "",
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function readHistoricChapters(bookId: string, commit: string, chapterId: string | null, withSources: boolean) {
  return withCommitBlobReader(bookDir(bookId), commit, async (read) => {
    const [fwRaw, bookRaw] = await read(["framework.json", "book.json"]);
    const framework: Framework = fwRaw ? JSON.parse(fwRaw) as Framework : { parts: [] };
    const toc: ReadingView["toc"] = [];
    let number = 0;
    for (const part of framework.parts) {
      for (const ch of part.chapters) {
        number += 1;
        if (ch.status === "done") toc.push({ id: ch.id, number, title: ch.title, partTitle: part.title, wordCount: 0 });
      }
    }
    const index = Math.max(0, toc.findIndex((entry) => entry.id === chapterId));
    const current = toc[index];
    let bodyText = "";
    const batchSize = 16;
    for (let start = 0; start < toc.length; start += batchSize) {
      const entries = toc.slice(start, start + batchSize);
      const paths = entries.map((entry) => `manuscript/${entry.id}.txt`);
      if (!paths.every(isWhitelistBookPath)) throw new AppError("invalid_book_path", "只允许读取书籍内容文件", 400);
      const bodies = await read(paths);
      entries.forEach((entry, offset) => {
        const text = bodies[offset] ?? "";
        entry.wordCount = countWords(text);
        if (entry === current) bodyText = text;
      });
    }
    const sourceAnnotations = withSources && current
      ? parseCommitSourcesForChapter((await read(["sources/annotations.json"]))[0] ?? null, current.id)
      : [];
    return { framework, bookRaw, toc, index, bodyText, sourceAnnotations };
  });
}

export async function readReadingView(
  bookId: string,
  lineId: string = MAIN_LINE,
  chapterId: string | null = null,
  options: ReadingOptions = {},
): Promise<ReadingSessionView> {
  const officialLineId = getOfficialLine(bookId);
  const rawCommit = options.commitHash?.trim() || null;

  if (rawCommit) {
    const resolvedCommit = await resolveBookCommitRef(bookId, rawCommit);
    const [template, liveBook, commitsRaw] = await Promise.all([
      getBookTemplate(bookId, lineId),
      getBookFile(bookId, lineId),
      options.includeMetadata ? listArchives(bookId, lineId, 30).catch(() => []) : Promise.resolve([]),
    ]);
    const { framework, bookRaw, toc, index, bodyText, sourceAnnotations } = await readHistoricChapters(
      bookId, resolvedCommit, chapterId, template.sourceTrackingEnabled,
    );
    const parsedBook = bookRaw ? (() => { try { return JSON.parse(bookRaw) as { title?: string; synopsis?: string }; } catch { return {}; } })() : {};

    const settings = getReadingSettings();
    const linesList = options.includeMetadata ? await listReadingLinesMetadata(bookId) : undefined;
    const commits: ReadingCommitOption[] | undefined = options.includeMetadata
      ? commitsRaw.map((c) => ({ hash: c.hash, shortHash: c.hash.slice(0, 7), message: c.message, at: c.at }))
      : undefined;

    const sessionBook = buildReadingBookSummary(
      { ...liveBook, title: parsedBook.title || liveBook.title, synopsis: parsedBook.synopsis ?? liveBook.synopsis },
      lineId,
      framework,
      0,
      template,
    );

    if (toc.length === 0) {
      return {
        book: sessionBook,
        lineId,
        officialLineId,
        readOnly: true,
        viewSource: "commit",
        commitHash: resolvedCommit,
        ...(linesList ? { lines: linesList } : {}),
        ...(commits ? { commits } : {}),
        annotations: [],
        sourceAnnotations: [],
        sourceTrackingEnabled: template.sourceTrackingEnabled,
        toc,
        chapter: null,
        previousId: null,
        nextId: null,
        progress: null,
        progressOffset: null,
        progressMissing: false,
        settings,
      };
    }

    const current = toc[index]!;
    const chapter: ReadingChapter = {
      id: current.id,
      number: current.number,
      title: current.title,
      partTitle: current.partTitle,
      wordCount: current.wordCount,
      text: bodyText,
    };
    return {
      book: sessionBook,
      lineId,
      officialLineId,
      readOnly: true,
      viewSource: "commit",
      commitHash: resolvedCommit,
      ...(linesList ? { lines: linesList } : {}),
      ...(commits ? { commits } : {}),
      annotations: [],
      sourceAnnotations,
      sourceTrackingEnabled: template.sourceTrackingEnabled,
      toc,
      chapter,
      previousId: index > 0 ? toc[index - 1]!.id : null,
      nextId: index < toc.length - 1 ? toc[index + 1]!.id : null,
      progress: null,
      progressOffset: null,
      progressMissing: false,
      settings,
    };
  }

  const readOnly = Boolean(options.readOnly);
  const viewSource = options.viewSource ?? (officialLineId === lineId ? "official" : "active");

  const [book, framework, approvedLoreCount, template, commitsRaw] = await Promise.all([
    chapterId === null && !readOnly ? touchBook(bookId, lineId) : getBookFile(bookId, lineId),
    readFramework(bookId, lineId),
    countCards(bookId, lineId),
    getBookTemplate(bookId, lineId),
    options.includeMetadata ? listArchives(bookId, lineId, 30).catch(() => []) : Promise.resolve([]),
  ]);
  const [toc, sessionBook] = [
    await readTocFromFramework(bookId, lineId, framework),
    buildReadingBookSummary(book, lineId, framework, approvedLoreCount, template),
  ];
  const session = await readReadingSession(bookId, lineId, chapterId, toc);
  const liveReview = session.chapter
    ? readLiveAnnotationsForChapter(bookId, lineId, session.chapter.id, session.chapter.text)
    : { reviewId: null, annotations: [] };
  let sourceAnnotations: SourceAnnotationItem[] = [];
  if (template.sourceTrackingEnabled && session.chapter) {
    const srcState = await listSources(bookId, lineId);
    sourceAnnotations = srcState.annotations.filter((a) => a.chapterId === session.chapter!.id);
  }
  const linesList = options.includeMetadata ? await listReadingLinesMetadata(bookId) : undefined;
  const commits: ReadingCommitOption[] | undefined = options.includeMetadata
    ? commitsRaw.map((c) => ({ hash: c.hash, shortHash: c.hash.slice(0, 7), message: c.message, at: c.at }))
    : undefined;

  return {
    book: sessionBook,
    lineId,
    officialLineId,
    readOnly,
    viewSource,
    commitHash: null,
    ...(linesList ? { lines: linesList } : {}),
    ...(commits ? { commits } : {}),
    reviewId: liveReview.reviewId,
    annotations: liveReview.annotations,
    sourceAnnotations,
    sourceTrackingEnabled: template.sourceTrackingEnabled,
    ...session,
  };
}

async function readReadingSession(
  bookId: string,
  lineId: string,
  chapterId: string | null,
  toc: ReadingView["toc"],
): Promise<Omit<ReadingSessionView, "book">> {
  const progress = getReadingProgress(bookId, lineId);
  const settings = getReadingSettings();
  const progressChapter = progress?.anchor.chapterId;
  const canRestoreChapter = toc.some((entry) => entry.id === progressChapter);
  const progressChapterMissing = chapterId === null && progress !== null && !canRestoreChapter;

  if (toc.length === 0) {
    return {
      toc, chapter: null, previousId: null, nextId: null,
      progress, settings, progressOffset: null, progressMissing: progressChapterMissing,
    };
  }

  const wanted = chapterId ?? (canRestoreChapter ? progressChapter : toc[0]!.id);
  const index = toc.findIndex((entry) => entry.id === wanted);
  if (chapterId && index < 0) {
    throw new AppError(
      "chapter_not_readable",
      "这一章还没有正文（或还没标为写完），阅读模式里读不到",
      404,
    );
  }
  const current = toc[index]!;

  const body = await readChapterBody(bookId, current.id, lineId);
  const chapter: ReadingChapter = {
    id: current.id,
    number: current.number,
    title: current.title,
    partTitle: current.partTitle,
    wordCount: current.wordCount,
    text: body.text,
  };
  const progressOffset = progress?.anchor.chapterId === current.id
    ? findReadingAnchorOffset(body.text, progress.anchor)
    : null;
  return {
    toc,
    chapter,
    progress,
    settings,
    progressOffset,
    progressMissing: progressChapterMissing || (progress?.anchor.chapterId === current.id && progressOffset === null),
    previousId: index > 0 ? toc[index - 1]!.id : null,
    nextId: index < toc.length - 1 ? toc[index + 1]!.id : null,
  };
}
