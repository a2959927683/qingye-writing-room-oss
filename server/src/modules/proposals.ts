import { createHash, randomBytes } from "node:crypto";
import {
  FRAMEWORK_LIMITS,
  LORE_LIMITS,
  type AutoAcceptReceipt,
  type BringMode,
  type Chapter,
  type ChapterDraft,
  type DraftPart,
  type FrameworkPart,
  type LoreCard,
  type LoreCategory,
  type LoreField,
  type Proposal,
  type ProposalItemDecision,
  type ProposalItemDecisions,
  type ProposalItemStatus,
  type ProposalKind,
  type TextAnchor,
} from "../../../shared/types.js";
import {
  getChapterSyncStateRow,
  getDb,
  getProposalRow,
  getTaskRow,
  type ProposalAcceptOpRow,
  type ProposalItemRow,
  insertProposal,
  listProposalRows,
  updateProposalMetadata,
  updateProposalPayload,
  updateProposalStatus,
  type ProposalRow,
} from "../db.js";
import { countPendingProposals, countProposals } from "../db.js";
import { AppError } from "../errors.js";
import { appendBookPreference, getBookTemplate } from "./books.js";
import { createCard, createCardFromProposal, getCard, loreCardPath, newCardId, updateCard } from "./lore.js";
import {
  applyDraftPart,
  chapterByIdOrThrow,
  chapterNumber,
  findChapter,
  markChapterDone,
  readFramework,
  saveChapterOutline,
  writeFramework,
} from "./framework.js";
import {
  deleteChapterBody,
  locateProposalAnchor,
  refreshChapterWordCount,
  readChapterBody,
  writeChapterBody,
} from "./manuscript.js";
import { publish } from "./events.js";
import { scheduleChapterMemory } from "./archivist.js";
import {
  MAIN_LINE, assertBookId, assertCardId, assertChapterId, assertLineId, assertProposalId,
  changedBookPaths, commitBook, findAcceptCommit, isWhitelistBookPath, lineDir, readBookFile,
  restoreBookPaths, restoreLinePathsFromCommit, snapshotBookPaths, withDeferredBookCommits,
  withLineLock, type BookFileSnapshot,
} from "./storage.js";
import { currentHead, runGit, runGitRaw } from "../git.js";
import { loadMemory, MEMORY_FILE, revokeMemoryRecord, restoreMemoryRecord, statusOf } from "./memory.js";
import {
  FORESHADOWING_FILE,
  applyForeshadowingProposal,
  assertForeshadowingId,
  listForeshadowing,
} from "./foreshadowing.js";
import {
  SOURCES_ANNOTATIONS_PATH,
  applySourceAnnotationProposal,
  assertAnnotationId,
  listSources,
} from "./sources.js";
import { snapshotDeletedChapterToTrash } from "./trash.js";

export function newProposalId(): string {
  return `prop_${randomBytes(8).toString("hex")}`;
}

export type ProposalWithDiagnostics = Proposal & {
  corrupt?: true;
  corruptReason?: string;
};

interface ProposalPayload {
  card?: LoreCard;
  part?: DraftPart;
  draft?: ChapterDraft;
  baseText?: string;

  batchId?: string;
  batchOrder?: number;
}

function tryParseJson<T>(value: string | null): { ok: true; value: T } | { ok: false } {
  if (typeof value !== "string") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(value) as T };
  } catch {
    return { ok: false };
  }
}

function asObjectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isPlainObject(value: unknown): boolean {
  return asObjectRecord(value) !== null;
}

function isValidLoreCardPayload(value: unknown): value is LoreCard {
  const obj = asObjectRecord(value);
  return obj !== null && typeof obj.name === "string" && typeof obj.category === "string";
}

function isValidDraftPartPayload(value: unknown): value is DraftPart {
  const obj = asObjectRecord(value);
  return obj !== null && typeof obj.title === "string" && Array.isArray(obj.chapters);
}

function isValidChapterDraftPayload(value: unknown): value is ChapterDraft {
  const obj = asObjectRecord(value);
  return obj !== null && typeof obj.chapterId === "string" && typeof obj.text === "string";
}

function safeRowToProposal(row: ProposalRow): ProposalWithDiagnostics {
  const kind = (row.kind ?? "lore") as ProposalKind;
  const source: "manual" | "prewrite" | "batch_write" =
    row.source === "prewrite" || row.source === "batch_write" ? row.source : "manual";
  const parsedPaths = tryParseJson<string[]>(row.affected_paths_json ?? null);
  const affectedPaths = parsedPaths.ok && Array.isArray(parsedPaths.value)
    ? parsedPaths.value.filter((item): item is string => typeof item === "string")
    : undefined;
  const commonMeta = {
    source,
    staleReason: row.stale_reason ?? null,
    autoAccepted: Boolean(row.auto_accepted),
    rollbackCommitHash: row.rollback_commit_hash ?? null,
    acceptCommitHash: row.accept_commit_hash ?? null,
    ...(affectedPaths ? { affectedPaths } : {}),
  };
  const parsed = tryParseJson<ProposalPayload>(row.payload_json);
  const corrupt = (reason: string): ProposalWithDiagnostics => ({
    id: row.id,
    bookId: row.book_id,
    kind,
    status: row.status,
    card: null,
    part: null,
    draft: null,
    revision: row.revision,
    ...commonMeta,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    corrupt: true,
    corruptReason: reason,
  });

  if (!parsed.ok || !isPlainObject(parsed.value)) {
    return corrupt("这条待审批内容的数据读不了，可以否决或丢弃后重新生成");
  }
  const payload = parsed.value;
  if (kind === "lore" && !isValidLoreCardPayload(payload.card)) {
    return corrupt("这张待审批资料卡的数据读不了，可以否决后重新生成");
  }
  if (kind === "framework_part" && !isValidDraftPartPayload(payload.part)) {
    return corrupt("这一部的框架初稿数据读不了，可以否决后重新生成");
  }
  if (kind === "chapter_draft" && !isValidChapterDraftPayload(payload.draft)) {
    return corrupt("这份章节草稿的数据读不了，可以丢弃后重新生成");
  }

  return {
    id: row.id,
    bookId: row.book_id,
    kind,
    status: row.status,
    card:
      kind === "lore" && payload.card
        ? {
            ...payload.card,
            version: typeof payload.card.version === "number" ? payload.card.version : 1,
          }
        : null,
    part: kind === "framework_part" ? payload.part ?? null : null,
    draft:
      kind === "chapter_draft" && payload.draft
        ? {
            ...payload.draft,
            baseVersion: payload.draft.baseVersion ?? "",
            source: payload.draft.source ?? source,
            ...(payload.draft.batchJobId !== undefined ? { batchJobId: payload.draft.batchJobId } : {}),
            staleReason: row.stale_reason ?? payload.draft.staleReason ?? null,
          }
        : null,
    revision: row.revision,
    ...commonMeta,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToProposal(row: ProposalRow): Proposal {
  const parsed = safeRowToProposal(row);
  if (parsed.corrupt) {
    throw new AppError(
      "proposal_corrupt",
      parsed.corruptReason ?? "这张待审批的内容读不了，可以否决它再重新生成",
      422,
    );
  }
  return parsed;
}

function insert(
  kind: ProposalKind,
  bookId: string,
  lineId: string,
  payload: unknown,
  sortOrder: number,
  source: "manual" | "prewrite" | "batch_write" = "manual",
): ProposalRow {
  const now = new Date().toISOString();
  const row: ProposalRow = {
    id: newProposalId(),
    book_id: bookId,
    line_id: lineId,
    kind,
    status: "pending",
    payload_json: JSON.stringify(payload),
    revision: 0,
    sort_order: sortOrder,
    source,
    created_at: now,
    updated_at: now,
  };
  insertProposal(row);
  return row;
}

export async function createLoreDraftProposals(
  bookId: string,
  cards: Omit<LoreCard, "id" | "version" | "createdAt" | "updatedAt">[],
  lineId: string = MAIN_LINE,
): Promise<Proposal[]> {
  const now = new Date().toISOString();
  const created: Proposal[] = [];
  for (let index = 0; index < cards.length; index += 1) {
    const generated = cards[index]!;
    const card: LoreCard = {
      id: newCardId(),
      ...generated,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    created.push(rowToProposal(insert("lore", bookId, lineId, { card }, index)));
  }
  publish(bookId, "proposal", { kind: "lore", count: created.length });
  return created;
}

export function createFrameworkProposals(
  bookId: string,
  parts: DraftPart[],
  lineId: string = MAIN_LINE,
): Proposal[] {

  const batchId = `fbatch_${randomBytes(6).toString("hex")}`;
  const created = parts.map((part, index) =>
    rowToProposal(
      insert("framework_part", bookId, lineId, { part, batchId, batchOrder: index }, index),
    ),
  );
  publish(bookId, "proposal", { kind: "framework_part", count: created.length });
  return created;
}

export function createChapterDraftProposal(
  bookId: string,
  draft: ChapterDraft,
  lineId: string = MAIN_LINE,
  baseText?: string,
  meta?: { source?: "manual" | "prewrite" | "batch_write"; batchJobId?: string },
): Proposal {
  const source = meta?.source ?? draft.source ?? "manual";
  const batchJobId = meta?.batchJobId ?? draft.batchJobId ?? null;
  const storedDraft: ChapterDraft = {
    ...draft,
    source,
    ...(batchJobId !== null ? { batchJobId } : {}),
  };
  const proposal = transaction(() => {
    const row = insert("chapter_draft", bookId, lineId, { draft: storedDraft, baseText }, 0, source);
    if (storedDraft.status !== "writing") insertDraftItem(row.id, storedDraft, baseText);
    return rowToProposal(row);
  });
  if (storedDraft.status !== "writing") {
    publish(bookId, "proposal", {
      id: proposal.id,
      kind: "chapter_draft",
      chapterId: storedDraft.chapterId,
      lineId,
      source,
    });
  }
  return proposal;
}

function insertDraftItem(proposalId: string, draft: ChapterDraft, baseText?: string): void {
  insertChecklistItem(proposalId, {
    targetKind: "chapter_draft",
    targetId: draft.chapterId,
    operation: "update",
    before: baseText ?? null,
    after: draft.text,
    baseVersion: draft.baseVersion || null,
  }, 0);
  if (Array.isArray(draft.speculations)) {
    draft.speculations.forEach((spec, idx) => {
      if (!spec?.quote?.trim()) return;
      const annId = `srcann_${randomBytes(8).toString("hex")}`;
      insertChecklistItem(proposalId, {
        targetKind: "source_annotation",
        targetId: annId,
        operation: "add",
        before: null,
        after: {
          id: annId,
          chapterId: draft.chapterId,
          kind: "speculation",
          sourceId: spec.sourceId ?? null,
          quote: spec.quote,
          note: spec.note || "AI 生成草稿标记为推测 / 待核实",
          confirmed: false,
        },
      }, idx + 1);
    });
  }
}

export function finishChapterDraftProposal(id: string, draft: ChapterDraft): Proposal {
  const row = getProposalRow(id);
  if (!row || row.kind !== "chapter_draft" || row.status !== "pending") {
    throw new AppError("draft_already_handled", "这一份草稿已处理，请打开最新草稿", 409);
  }
  const finished = transaction(() => {
    const existingPayload = parseProposalJson<ProposalPayload>(row.payload_json);
    const oldDraft = existingPayload.draft;
    const source =
      draft.source ??
      oldDraft?.source ??
      (row.source === "prewrite" || row.source === "batch_write" ? row.source : "manual");
    const batchJobId = draft.batchJobId !== undefined ? draft.batchJobId : oldDraft?.batchJobId;
    const nextDraft: ChapterDraft = {
      ...draft,
      source,
      ...(batchJobId !== undefined ? { batchJobId } : {}),
    };
    updateProposalPayload(
      id,
      JSON.stringify({ draft: nextDraft, baseText: existingPayload.baseText }),
      row.revision,
    );
    if (row.source !== source) {
      updateProposalMetadata(id, { source });
    }
    if (nextDraft.status !== "writing" && !checklistRows(id).length) {
      insertDraftItem(id, nextDraft, existingPayload.baseText);
    }
    return rowToProposal(getProposalRow(id)!);
  });
  publish(row.book_id, "proposal", {
    id,
    kind: "chapter_draft",
    chapterId: draft.chapterId,
    lineId: row.line_id,
    source: finished.source,
  });
  return finished;
}

export function markProposalStale(proposalId: string, staleReason: string): void {
  const cleanId = assertProposalId(proposalId);
  const row = getProposalRow(cleanId);
  if (!row || row.status !== "pending") return;
  const reason = staleReason.trim() || "前文或章纲已更新，原草稿已作废";
  transaction(() => {
    updateProposalMetadata(cleanId, {
      status: "superseded",
      stale_reason: reason,
    });
    getDb()
      .prepare(
        "UPDATE proposal_items SET status = 'superseded' WHERE proposal_id = ? AND status IN ('pending', 'conflict')",
      )
      .run(cleanId);
  });
  publish(row.book_id, "proposal", {
    id: cleanId,
    status: "superseded",
    kind: row.kind,
    staleReason: reason,
    lineId: row.line_id,
  });
}

function listChapterDraftRows(
  bookId: string,
  chapterId: string,
  lineId: string,
  statuses?: readonly ProposalRow["status"][],
): ProposalRow[] {
  assertBookId(bookId);
  assertChapterId(chapterId);
  assertLineId(lineId);
  const statusClause = statuses?.length
    ? ` AND status IN (${statuses.map(() => "?").join(",")})`
    : "";
  const params = statuses?.length
    ? [bookId, lineId, chapterId, ...statuses]
    : [bookId, lineId, chapterId];
  return getDb()
    .prepare(
      `SELECT * FROM proposals
       WHERE book_id = ? AND line_id = ? AND kind = 'chapter_draft'
         AND CASE WHEN json_valid(payload_json) = 1 THEN json_extract(payload_json, '$.draft.chapterId') END = ?${statusClause}
       ORDER BY sort_order ASC, created_at ASC`,
    )
    .all(...params) as unknown as ProposalRow[];
}

export function listChapterDrafts(bookId: string, chapterId: string, lineId = MAIN_LINE): Proposal[] {
  return listChapterDraftRows(bookId, chapterId, lineId)
    .map(safeRowToProposal)
    .filter((proposal) => !proposal.corrupt && proposal.draft?.chapterId === chapterId && proposal.draft.status !== "writing")
    .reverse();
}

export function listProposals(bookId: string, lineId: string = MAIN_LINE): Proposal[] {
  return listProposalRows(bookId, lineId)
    .filter((row) => String(row.kind) !== "checklist")
    .map(safeRowToProposal);
}

export function listProposalsOfKind(
  bookId: string,
  kind: ProposalKind,
  lineId: string = MAIN_LINE,
): Proposal[] {
  return listProposalRows(bookId, lineId, kind).map(safeRowToProposal);
}

export function pendingDraftForChapter(
  bookId: string,
  chapterId: string,
  lineId: string = MAIN_LINE,
): Proposal | null {
  const rows = listChapterDraftRows(bookId, chapterId, lineId, ["pending"]);
  for (const row of [...rows].reverse()) {
    const proposal = safeRowToProposal(row);
    if (!proposal.corrupt && proposal.draft?.chapterId === chapterId && proposal.draft.status !== "writing") {
      return proposal;
    }
  }
  return null;
}

export function chapterDraftHandledAfter(
  bookId: string,
  chapterId: string,
  since: string,
  lineId: string = MAIN_LINE,
): boolean {
  return listChapterDraftRows(bookId, chapterId, lineId, ["approved", "rejected"]).some((row) => {
    if (row.updated_at <= since) return false;
    const proposal = safeRowToProposal(row);
    return !proposal.corrupt && proposal.draft?.chapterId === chapterId;
  });
}

export function proposalsSummary(
  bookId: string,
  lineId: string = MAIN_LINE,
): {
  proposals: Proposal[];
  total: number;
  pendingCount: number;
  allHandled: boolean;
  pendingFrameworkCount: number;
  diagnostics?: string[];
} {
  const proposals = listProposalsOfKind(bookId, "lore", lineId) as ProposalWithDiagnostics[];
  const frameworkProposals = listProposalsOfKind(bookId, "framework_part", lineId) as ProposalWithDiagnostics[];
  const corruptLore = proposals.filter((item) => item.corrupt && item.status === "pending");
  const corruptFramework = frameworkProposals.filter((item) => item.corrupt && item.status === "pending");
  const diagnostics: string[] = [];
  if (corruptLore.length > 0) {
    diagnostics.push(`有 ${corruptLore.length} 条待审批资料卡数据损坏，已隔离，可否决后重新生成（${corruptLore.map((item) => item.id).join("、")}）`);
  }
  if (corruptFramework.length > 0) {
    diagnostics.push(`有 ${corruptFramework.length} 条框架初稿数据损坏，已隔离，可否决后重新生成（${corruptFramework.map((item) => item.id).join("、")}）`);
  }

  const total = countProposals(bookId, lineId, "lore");
  const pendingCount = countPendingProposals(bookId, lineId, "lore");
  return {
    proposals,
    total,
    pendingCount,
    allHandled: total > 0 && pendingCount === 0,
    pendingFrameworkCount: countPendingProposals(bookId, lineId, "framework_part"),
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

export async function approveProposal(
  bookId: string,
  proposalId: string,
  lineId: string = MAIN_LINE,
): Promise<Proposal> {
  return withLineLock(bookId, lineId, async () => {
    const row = getProposalRow(proposalId);
    if (!row || row.book_id !== bookId || row.line_id !== lineId) {
      throw new AppError("proposal_not_found", "这张待审批的内容不存在", 404);
    }
    if (row.status === "approved") return rowToProposal(row);
    if (row.status === "rejected") {
      throw new AppError("proposal_rejected", "这张已经否决了，不能直接采纳", 409);
    }
    if (row.status === "superseded") {
      throw new AppError("proposal_superseded", "这一份已经被新的草稿取代了", 409);
    }
    const proposal = rowToProposal(row);
    if (proposal.kind === "lore") {
      if (!proposal.card) throw new AppError("proposal_corrupt", "这张待审批的资料卡读不了", 500);
      await createCardFromProposal(bookId, proposal.card, lineId);
    } else if (proposal.kind === "framework_part") {
      if (!proposal.part) throw new AppError("proposal_corrupt", "这一部的框架初稿读不了", 500);

      let payload: ProposalPayload = {};
      try {
        payload = JSON.parse(row.payload_json) as ProposalPayload;
      } catch {
        payload = {};
      }
      await applyDraftPart(bookId, proposal.part, lineId, {
        batchId: typeof payload.batchId === "string" ? payload.batchId : undefined,
        order: typeof payload.batchOrder === "number" ? payload.batchOrder : undefined,
      });
    } else {

      throw new AppError("use_draft_endpoint", "章草稿要走写作室的采纳按钮", 400);
    }
    updateProposalStatus(proposalId, "approved");
    publish(bookId, "proposal", { id: proposalId, status: "approved", kind: proposal.kind });
    const updated = getProposalRow(proposalId);
    if (!updated) throw new AppError("proposal_missing", "采纳后找不到这条内容，请刷新页面", 500);
    return rowToProposal(updated);
  });
}

export interface BulkLoreApprovalResult {
  approved: Proposal[];
  skippedCorruptCount: number;
  diagnostics: string[];
  archive: string | null;
}

export async function approveAllPendingLore(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<BulkLoreApprovalResult> {
  assertBookId(bookId);
  assertLineId(lineId);
  return withLineLock(bookId, lineId, async () => {
    const pendingRows = listProposalRows(bookId, lineId, "lore").filter((row) => row.status === "pending");
    const valid: Array<{ row: ProposalRow; card: LoreCard }> = [];
    const diagnostics: string[] = [];

    for (const row of pendingRows) {
      const parsed = safeRowToProposal(row);
      if (parsed.corrupt || !parsed.card) {
        diagnostics.push(`待审批资料卡「${row.id}」数据损坏，已跳过并保留原记录`);
        continue;
      }
      valid.push({ row, card: parsed.card });
    }

    if (valid.length === 0) {
      return {
        approved: [],
        skippedCorruptCount: diagnostics.length,
        diagnostics,
        archive: null,
      };
    }

    const paths = valid.map(({ card }) => loreCardPath(card.id));
    const snapshot = await snapshotBookPaths(bookId, lineId, paths);
    let archive: string | null = null;
    try {
      await withDeferredBookCommits(bookId, lineId, paths, async () => {
        for (const { card } of valid) {
          await createCardFromProposal(bookId, card, lineId, { commit: false });
        }
      });

      archive = await commitBook(
        bookId,
        paths,
        `全部采纳资料卡初稿（${valid.length} 张）`,
        lineId,
      );
    } catch (error) {
      await restoreBookPaths(bookId, lineId, snapshot).catch(() => undefined);
      throw error;
    }

    const approved = transaction(() => {
      const out: Proposal[] = [];
      for (const { row } of valid) {
        updateProposalStatus(row.id, "approved");
        const updated = getProposalRow(row.id);
        if (updated) out.push(rowToProposal(updated));
      }
      return out;
    });

    publish(bookId, "lore", { lineId, count: approved.length, change: "batch_approved" });
    publish(bookId, "proposal", { kind: "lore", status: "approved", count: approved.length, lineId });
    if (archive) publish(bookId, "archive", { lineId, archive });

    return {
      approved,
      skippedCorruptCount: diagnostics.length,
      diagnostics,
      archive,
    };
  });
}

export async function rejectProposal(
  bookId: string,
  proposalId: string,
  lineId: string = MAIN_LINE,
  options?: { reason?: string },
): Promise<Proposal & { preferenceSaved: boolean }> {
  return withLineLock(bookId, lineId, async () => {
    const row = getProposalRow(proposalId);
    if (!row || row.book_id !== bookId || row.line_id !== lineId) {
      throw new AppError("proposal_not_found", "这张待审批的内容不存在", 404);
    }
    if (row.status === "approved") {
      throw new AppError("proposal_approved", "这条已经采纳了，不能再否决", 409);
    }
    if (row.status === "rolled_back") {
      throw new AppError("proposal_rolled_back", "这条已自动回退，不能再否决", 409);
    }
    const applying = getDb()
      .prepare("SELECT 1 FROM proposal_accept_ops WHERE proposal_id = ? AND status = 'applying'")
      .get(proposalId);
    if (applying) {
      throw new AppError("proposal_accept_busy", "这条内容正在采纳，请等采纳结束", 409);
    }
    const reason = typeof options?.reason === "string" ? options.reason.trim() : "";
    let preferenceSaved = false;
    if (reason) {
      const pref = await appendBookPreference(bookId, reason, lineId);
      preferenceSaved = pref.added;
    }
    if (row.status === "rejected") {
      return { ...safeRowToProposal(row), preferenceSaved };
    }
    transaction(() => {
      updateProposalStatus(proposalId, "rejected");
      getDb()
        .prepare(
          "UPDATE proposal_items SET status = 'rejected' WHERE proposal_id = ? AND status IN ('pending', 'conflict')",
        )
        .run(proposalId);
    });
    publish(bookId, "proposal", { id: proposalId, status: "rejected", kind: row.kind, lineId });
    const updated = getProposalRow(proposalId);
    if (!updated) throw new AppError("proposal_missing", "否决后找不到这条内容，请刷新页面", 500);
    return { ...safeRowToProposal(updated), preferenceSaved };
  });
}

export function getPendingProposal(
  bookId: string,
  proposalId: string,
  lineId: string = MAIN_LINE,
): Proposal {
  const row = getProposalRow(proposalId);
  if (!row || row.book_id !== bookId || row.line_id !== lineId) {
    throw new AppError("proposal_not_found", "这张待审批的资料卡不存在", 404);
  }
  if (row.status !== "pending") {
    throw new AppError("proposal_handled", "这张卡已经处理过了，不能再重写", 409);
  }
  return rowToProposal(row);
}

export function replacePendingProposalCard(proposal: Proposal, card: LoreCard): Proposal {
  const row = getProposalRow(proposal.id);
  if (!row || row.status !== "pending") {
    throw new AppError("proposal_handled", "这张卡已经处理过了，不能再重写", 409);
  }
  updateProposalPayload(proposal.id, JSON.stringify({ card }), row.revision + 1);
  const updated = getProposalRow(proposal.id);
  if (!updated) throw new AppError("proposal_missing", "重写后找不到这张卡，请刷新页面", 500);
  return rowToProposal(updated);
}

const VALID_BRING_MODES: readonly BringMode[] = ["always", "mentioned", "never"];

function limitField(
  raw: unknown,
  max: number,
  label: string,
  code: string,
): string {
  const cleaned = typeof raw === "string" ? raw.trim() : "";
  if (cleaned.length > max) {
    throw new AppError(
      code,
      `${label}最多 ${max} 字，现在有 ${cleaned.length} 字，精简一点再保存`,
      400,
    );
  }
  return cleaned;
}

function normalizePendingWords(
  values: readonly string[] | undefined,
  maxItem: number,
  maxCount: number,
  label: string,
  itemCode: string,
  countCode: string,
): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of values) {
    const cleaned = typeof entry === "string" ? entry.trim() : "";
    if (!cleaned) continue;
    limitField(cleaned, maxItem, label, itemCode);
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length > maxCount) {
      throw new AppError(
        countCode,
        `${label}最多 ${maxCount} 个，现在多了几个，删掉几个再保存`,
        400,
      );
    }
  }
  return out;
}

function normalizePendingLoreFields(fields: readonly LoreField[] | undefined): LoreField[] {
  if (!Array.isArray(fields)) return [];
  const out: LoreField[] = [];
  for (const field of fields) {
    if (!field || typeof field !== "object") continue;
    const label = typeof field.label === "string" ? field.label.trim() : "";
    const value = typeof field.value === "string" ? field.value.trim() : "";
    if (!label && !value) continue;
    if (!label || !value) {
      throw new AppError("invalid_lore_field", "资料卡的自定义字段需要同时填写字段名和内容", 400);
    }
    limitField(label, LORE_LIMITS.fieldLabel, "字段名", "field_label_too_long");
    limitField(value, LORE_LIMITS.fieldValue, `字段「${label}」的内容`, "field_value_too_long");
    out.push({ label, value });
    if (out.length > LORE_LIMITS.maxFields) {
      throw new AppError(
        "too_many_fields",
        `一张卡最多 ${LORE_LIMITS.maxFields} 个字段，删掉几个再保存`,
        400,
      );
    }
  }
  return out;
}

export interface PendingLoreEditInput {
  category: string;
  name: string;
  summary?: string;
  detail?: string;
  aliases?: readonly string[];
  fields?: readonly LoreField[];
  bring?: BringMode;
  revision?: number;
}

export async function updatePendingLoreProposal(
  bookId: string,
  proposalId: string,
  input: PendingLoreEditInput,
  lineId: string = MAIN_LINE,
): Promise<Proposal> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertProposalId(proposalId);
  return withLineLock(bookId, lineId, async () => {
    const template = await getBookTemplate(bookId, lineId);
    const row = getProposalRow(proposalId);
    if (!row || row.book_id !== bookId || row.line_id !== lineId) {
      throw new AppError("proposal_not_found", "这张待审批的资料卡不存在", 404);
    }
    if (row.kind !== "lore") {
      throw new AppError("invalid_proposal_kind", "这条待审批内容不是资料卡", 400);
    }
    if (row.status !== "pending") {
      throw new AppError("proposal_handled", "这张卡已经处理过了，不能再修改", 409);
    }
    if (typeof input.revision === "number" && input.revision !== row.revision) {
      throw new AppError("proposal_revision_conflict", "这张资料卡刚被更新过，请刷新后再改", 409);
    }
    const parsed = tryParseJson<ProposalPayload>(row.payload_json);
    if (!parsed.ok || !isPlainObject(parsed.value) || !isValidLoreCardPayload(parsed.value.card)) {
      throw new AppError("proposal_corrupt", "这张待审批的资料卡读不了，可以否决后再重新生成", 422);
    }
    const existing = parsed.value.card;
    const category = template.loreCategories.includes(input.category)
      ? (input.category as LoreCategory)
      : null;
    if (!category) {
      throw new AppError("invalid_category", "请选择资料卡的类别", 400);
    }
    const name = limitField(input.name, LORE_LIMITS.name, "名字", "name_too_long");
    if (!name) {
      throw new AppError("invalid_name", "资料卡要有一个名字", 400);
    }
    const summary = limitField(
      input.summary ?? "",
      LORE_LIMITS.summary,
      "一句摘要",
      "summary_too_long",
    );
    const detail = limitField(
      input.detail ?? "",
      LORE_LIMITS.detail,
      "具体内容",
      "detail_too_long",
    );
    const bring =
      input.bring && VALID_BRING_MODES.includes(input.bring)
        ? input.bring
        : VALID_BRING_MODES.includes(existing.bring)
          ? existing.bring
          : "mentioned";

    const nextCard: LoreCard = {
      ...existing,
      id: existing.id || newCardId(),
      category,
      name,
      summary,
      detail,
      aliases: normalizePendingWords(
        input.aliases,
        LORE_LIMITS.alias,
        LORE_LIMITS.maxAliases,
        "别名",
        "alias_too_long",
        "too_many_aliases",
      ),
      fields: normalizePendingLoreFields(input.fields),
      bring,
      version: typeof existing.version === "number" ? existing.version : 1,
      createdAt: existing.createdAt || row.created_at,
      updatedAt: new Date().toISOString(),
    };
    const nextPayload: ProposalPayload = { ...parsed.value, card: nextCard };
    updateProposalPayload(proposalId, JSON.stringify(nextPayload), row.revision + 1);
    publish(bookId, "proposal", { id: proposalId, status: "pending", kind: "lore", lineId });
    const updated = getProposalRow(proposalId);
    if (!updated) throw new AppError("proposal_missing", "保存后找不到这张待审批资料卡", 500);
    return rowToProposal(updated);
  });
}

export type PendingFrameworkEditInput =
  | (Partial<DraftPart> & { revision?: number })
  | { part: DraftPart; revision?: number };

export async function updatePendingFrameworkProposal(
  bookId: string,
  proposalId: string,
  input: PendingFrameworkEditInput,
  lineId: string = MAIN_LINE,
): Promise<Proposal> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertProposalId(proposalId);
  return withLineLock(bookId, lineId, async () => {
    const template = await getBookTemplate(bookId, lineId);
    const row = getProposalRow(proposalId);
    if (!row || row.book_id !== bookId || row.line_id !== lineId) {
      throw new AppError("proposal_not_found", "这一部的框架初稿不存在", 404);
    }
    if (row.kind !== "framework_part") {
      throw new AppError("invalid_proposal_kind", "这条待审批内容不是框架初稿", 400);
    }
    if (row.status !== "pending") {
      throw new AppError("proposal_handled", "这一部的框架初稿已经处理过了，不能再修改", 409);
    }
    if (typeof input.revision === "number" && input.revision !== row.revision) {
      throw new AppError("proposal_revision_conflict", "这一部的框架初稿刚被更新过，请刷新后再改", 409);
    }
    const parsed = tryParseJson<ProposalPayload>(row.payload_json);
    if (!parsed.ok || !isPlainObject(parsed.value) || !isValidDraftPartPayload(parsed.value.part)) {
      throw new AppError("proposal_corrupt", "这一部的框架初稿读不了，可以否决后再重新生成", 422);
    }
    const existing = parsed.value.part;
    const patch = "part" in input && input.part ? input.part : (input as Partial<DraftPart>);
    const title = limitField(
      patch.title ?? existing.title,
      FRAMEWORK_LIMITS.partTitle,
      "部的标题",
      "part_title_too_long",
    );
    if (template.framework.partFields !== null && !title) {
      throw new AppError("invalid_part_title", "这一部要有一个标题", 400);
    }
    const summary = limitField(
      patch.summary ?? existing.summary ?? "",
      FRAMEWORK_LIMITS.partSummary,
      "本部讲什么",
      "part_summary_too_long",
    );
    const climax = limitField(
      patch.climax ?? existing.climax ?? "",
      FRAMEWORK_LIMITS.partClimax,
      "本部高潮",
      "part_climax_too_long",
    );

    const rawChapters = patch.chapters ?? existing.chapters;
    if (!Array.isArray(rawChapters)) {
      throw new AppError("invalid_part_chapters", "这一部的章节列表格式不对", 400);
    }
    if (rawChapters.length > FRAMEWORK_LIMITS.maxChaptersPerPart) {
      throw new AppError(
        "too_many_chapters",
        `一部最多 ${FRAMEWORK_LIMITS.maxChaptersPerPart} 章，现在有 ${rawChapters.length} 章，请精简后再保存`,
        400,
      );
    }
    const chapters = rawChapters.map((rawChapter, idx) => {
      if (!rawChapter || typeof rawChapter !== "object") {
        throw new AppError("invalid_proposal_chapter", `第 ${idx + 1} 章的内容格式不对`, 400);
      }
      const chTitle = limitField(
        rawChapter.title,
        FRAMEWORK_LIMITS.chapterTitle,
        `第 ${idx + 1} 章标题`,
        "chapter_title_too_long",
      );
      if (!chTitle) {
        throw new AppError("invalid_chapter_title", `第 ${idx + 1} 章要有一个标题`, 400);
      }
      const outline = limitField(
        rawChapter.outline ?? "",
        FRAMEWORK_LIMITS.outline,
        `第 ${idx + 1} 章章纲`,
        "outline_too_long",
      );
      const emotion = limitField(
        rawChapter.emotion ?? "",
        FRAMEWORK_LIMITS.emotion,
        `第 ${idx + 1} 章情绪走向`,
        "emotion_too_long",
      );
      const characters = normalizePendingWords(
        rawChapter.characters,
        LORE_LIMITS.name,
        FRAMEWORK_LIMITS.characters,
        `第 ${idx + 1} 章出场人物`,
        "character_name_too_long",
        "too_many_characters",
      );
      return { ...rawChapter, title: chTitle, outline, emotion, characters };
    });

    const nextPart: DraftPart = { title, summary, climax, chapters };
    const nextPayload: ProposalPayload = { ...parsed.value, part: nextPart };
    updateProposalPayload(proposalId, JSON.stringify(nextPayload), row.revision + 1);
    publish(bookId, "proposal", { id: proposalId, status: "pending", kind: "framework_part", lineId });
    const updated = getProposalRow(proposalId);
    if (!updated) throw new AppError("proposal_missing", "保存后找不到这一部的框架初稿", 500);
    return rowToProposal(updated);
  });
}

export function discardChapterDraft(
  bookId: string,
  proposalId: string,
  lineId: string = MAIN_LINE,
): Proposal {
  const row = getProposalRow(assertProposalId(proposalId));
  if (!row || row.book_id !== bookId || row.line_id !== lineId) {
    throw new AppError("proposal_not_found", "这份待审批的章节草稿不存在", 404);
  }
  if (row.kind !== "chapter_draft") {
    throw new AppError("not_a_draft", "这不是一章的草稿", 400);
  }
  if (row.status !== "pending") {
    throw new AppError("proposal_handled", "这份草稿已经处理过了，请刷新页面", 409);
  }
  const applying = getDb().prepare("SELECT 1 FROM proposal_accept_ops WHERE proposal_id = ? AND status = 'applying'").get(proposalId);
  if (applying) throw new AppError("proposal_accept_busy", "这份草稿正在采纳，请等采纳结束", 409);
  transaction(() => {
    updateProposalStatus(proposalId, "rejected");
    getDb().prepare("UPDATE proposal_items SET status = 'rejected' WHERE proposal_id = ? AND status IN ('pending','conflict')").run(proposalId);
  });
  publish(bookId, "proposal", { id: proposalId, status: "rejected", kind: "chapter_draft", lineId });
  return safeRowToProposal({ ...row, status: "rejected" });
}

export interface AdoptDraftResult {
  lineId?: string;
  chapter: Chapter;
  archive: string | null;

  handEditArchive: string | null;
  number: number;
  wordCount: number;
}

export class DraftConflictError extends AppError {
  constructor(message: string, readonly currentWords: number) {
    super("draft_conflict", message, 409);
    this.name = "DraftConflictError";
  }
}

export interface NewProposalItem {
  targetKind: string;
  targetId: string;
  operation: "add" | "update" | "delete";
  before: unknown;
  after: unknown;
  baseVersion?: string | null;
  anchor?: TextAnchor | null;
}

export const PROPOSAL_CHECKLIST_MAX_ITEMS = 320;

export interface ChecklistItem extends NewProposalItem {
  id: string;
  status: ProposalItemStatus;
  corrupt?: true;
  corruptReason?: string;
}

type ChecklistSource = "chat" | "writing" | "review";

export interface ProposalChecklist {
  id: string;
  bookId: string;
  lineId: string;
  source: ChecklistSource;
  status: ProposalRow["status"];
  createdAt: string;
  items: ChecklistItem[];
  issue: string | null;
  autoAccepted?: boolean;
  rollbackCommitHash?: string | null;
  acceptCommitHash?: string | null;
  affectedPaths?: string[];
  staleReason?: string | null;
  corrupt?: true;
  corruptReason?: string;
  diagnostics?: string[];
}

interface ChecklistMetadata {
  source?: ChecklistSource;
  noFork?: boolean;
  issue?: string;
  draft?: ChapterDraft;
  baseText?: string;
}

function transaction<T>(work: () => T): T {
  const db = getDb();
  db.exec("SAVEPOINT proposal_change");
  try {
    const result = work();
    db.exec("RELEASE proposal_change");
    return result;
  } catch (error) {
    db.exec("ROLLBACK TO proposal_change; RELEASE proposal_change");
    throw error;
  }
}

function checklistRows(proposalId: string): ProposalItemRow[] {
  return getDb().prepare("SELECT * FROM proposal_items WHERE proposal_id = ? ORDER BY sort_order")
    .all(proposalId) as unknown as ProposalItemRow[];
}

function parseProposalJson<T>(value: string | null): T {
  try {
    return JSON.parse(value ?? "null") as T;
  } catch {
    throw new AppError("proposal_corrupt", "这张改动清单的内容读不了，请保留原清单并重新生成", 500);
  }
}

function readChecklistItem(row: ProposalItemRow): ChecklistItem {
  const beforeRes = tryParseJson(row.before_json);
  const afterRes = tryParseJson(row.after_json);
  const anchorRes = tryParseJson<TextAnchor | null>(row.anchor_json);
  const anchorObj = anchorRes.ok ? asObjectRecord(anchorRes.value) : null;
  const anchorValid =
    anchorRes.ok &&
    (anchorRes.value === null ||
      (anchorObj !== null &&
        typeof anchorObj.chapterId === "string" &&
        typeof anchorObj.quote === "string"));
  const corrupt = !beforeRes.ok || !afterRes.ok || !anchorValid;
  return {
    id: row.id,
    targetKind: row.target_kind,
    targetId: row.target_id,
    operation: row.operation,
    before: beforeRes.ok ? beforeRes.value : row.before_json,
    after: afterRes.ok ? afterRes.value : row.after_json,
    baseVersion: row.base_version,
    anchor: anchorValid ? anchorRes.value : null,
    status: row.status,
    ...(corrupt ? { corrupt: true as const, corruptReason: "这条改动内容读不了，可以跳过或否决" } : {}),
  };
}

function insertChecklistItem(proposalId: string, item: NewProposalItem, index: number): void {
  getDb().prepare(
    "INSERT INTO proposal_items (id, proposal_id, target_kind, target_id, operation, before_json, after_json, base_version, anchor_json, status, sort_order) VALUES (?,?,?,?,?,?,?,?,?,'pending',?)",
  ).run(
    "item_" + randomBytes(8).toString("hex"), proposalId, item.targetKind, item.targetId, item.operation,
    JSON.stringify(item.before ?? null), JSON.stringify(item.after ?? null), item.baseVersion ?? null,
    JSON.stringify(item.anchor ?? null), index,
  );
}

function checklistHeader(bookId: string, lineId: string, id: string): ProposalRow {
  const row = getProposalRow(assertProposalId(id));
  if (!row || row.book_id !== bookId || row.line_id !== lineId ||
      (String(row.kind) !== "checklist" && row.kind !== "chapter_draft")) {
    throw new AppError("proposal_not_found", "这张改动清单不存在", 404);
  }
  return row;
}

function checklistOf(row: ProposalRow): ProposalChecklist {
  const metaRes = tryParseJson<ChecklistMetadata>(row.payload_json);
  const metadata: ChecklistMetadata = metaRes.ok && isPlainObject(metaRes.value) ? metaRes.value : {};
  const latest = getDb().prepare(
    "SELECT status, snapshot_json FROM proposal_accept_ops WHERE proposal_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
  ).get(row.id) as Pick<ProposalAcceptOpRow, "status" | "snapshot_json"> | undefined;
  const snapRes = latest?.status === "rolled_back"
    ? tryParseJson<AcceptanceSnapshot>(latest.snapshot_json)
    : null;
  const issue = (snapRes?.ok && isPlainObject(snapRes.value) ? snapRes.value.issue : undefined) ?? metadata.issue ?? null;
  const items = checklistRows(row.id).map(readChecklistItem);
  const corruptItems = items.filter((item) => item.corrupt);
  const headerCorrupt = !metaRes.ok || !isPlainObject(metaRes.value);
  const snapCorrupt = snapRes !== null && (!snapRes.ok || !isPlainObject(snapRes.value));
  const diagnostics: string[] = [];
  if (headerCorrupt) diagnostics.push("清单元信息损坏，已按安全默认值隔离展示");
  if (snapCorrupt) diagnostics.push("历史采纳恢复信息损坏，已隔离");
  if (corruptItems.length > 0) {
    diagnostics.push(`有 ${corruptItems.length} 条改动内容损坏，已隔离，可勾选其他条目采纳或跳过/否决损坏项`);
  }
  const hasCorrupt = headerCorrupt || snapCorrupt || corruptItems.length > 0;
  const pathsRes = tryParseJson<string[]>(row.affected_paths_json ?? null);
  const affectedPaths = pathsRes.ok && Array.isArray(pathsRes.value)
    ? pathsRes.value.filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    id: row.id,
    bookId: row.book_id,
    lineId: row.line_id,
    source: metadata.source ?? (row.kind === "chapter_draft" ? "writing" : "chat"),
    status: row.status,
    createdAt: row.created_at,
    items,
    issue,
    autoAccepted: Boolean(row.auto_accepted),
    rollbackCommitHash: row.rollback_commit_hash ?? null,
    acceptCommitHash: row.accept_commit_hash ?? null,
    ...(affectedPaths ? { affectedPaths } : {}),
    staleReason: row.stale_reason ?? null,
    ...(hasCorrupt ? { corrupt: true as const, corruptReason: diagnostics.join("；"), diagnostics } : {}),
  };
}

export function createProposalChecklist(
  bookId: string,
  lineId: string,
  items: readonly NewProposalItem[],
  options: { source?: ChecklistSource; noFork?: boolean; issue?: string } = {},
): ProposalChecklist {
  assertBookId(bookId);
  assertLineId(lineId);
  if (!items.length || items.length > PROPOSAL_CHECKLIST_MAX_ITEMS) {
    throw new AppError("proposal_item_count", `改动清单需要有 1 到 ${PROPOSAL_CHECKLIST_MAX_ITEMS} 条改动`, 400);
  }
  const bodyTargets = new Map<string, { unanchored: number; anchors: Set<string> }>();
  for (const item of items) {
    if (!item.targetId || !["add", "update", "delete"].includes(item.operation)) {
      throw new AppError("invalid_proposal_item", "有一条改动缺少目标或操作类型", 400);
    }
    if (item.anchor && (item.anchor.chapterId !== item.targetId || !item.anchor.quote)) {
      throw new AppError("invalid_proposal_anchor", "这条改动的引文与目标章节对不上", 400);
    }
    if (item.targetKind === "chapter_body") {
      const state = bodyTargets.get(item.targetId) ?? { unanchored: 0, anchors: new Set<string>() };
      if (!item.anchor) {
        if (state.unanchored > 0) {
          throw new AppError("invalid_proposal_item", "同一章不能同时包含两条整章正文改动", 400);
        }
        if (state.anchors.size > 0) {
          throw new AppError("invalid_proposal_item", "同一章不能同时包含整章改动与局部锚点改动", 400);
        }
        state.unanchored += 1;
      } else {
        if (state.unanchored > 0) {
          throw new AppError("invalid_proposal_item", "同一章不能同时包含整章改动与局部锚点改动", 400);
        }
        const key = `${item.anchor.quote}\0${item.anchor.before ?? ""}\0${item.anchor.after ?? ""}`;
        if (state.anchors.has(key)) {
          throw new AppError("invalid_proposal_item", "同一处引文不能重复提议改动", 400);
        }
        state.anchors.add(key);
      }
      bodyTargets.set(item.targetId, state);
    }
    targetWriter(item.targetKind).paths(item);
  }
  const checklist = transaction(() => {
    const now = new Date().toISOString();
    const id = newProposalId();
    getDb().prepare(
      "INSERT INTO proposals (id,book_id,line_id,kind,status,payload_json,revision,sort_order,created_at,updated_at) VALUES (?,?,?,'checklist','pending',?,0,0,?,?)",
    ).run(id, bookId, lineId, JSON.stringify(options), now, now);
    items.forEach((item, index) => insertChecklistItem(id, item, index));
    return checklistOf(getProposalRow(id)!);
  });
  publish(bookId, "proposal", { id: checklist.id, status: "pending", kind: "checklist", lineId });
  return checklist;
}

export function listProposalChecklists(bookId: string, lineId: string = MAIN_LINE): ProposalChecklist[] {
  return listProposalRows(bookId, lineId)
    .filter((row) => String(row.kind) === "checklist")
    .reverse()
    .map(checklistOf);
}

export function getProposalChecklist(bookId: string, lineId: string, proposalId: string): ProposalChecklist {
  return checklistOf(checklistHeader(bookId, lineId, proposalId));
}

export interface ProposalTargetWriter {
  paths(item: NewProposalItem): readonly string[];
  read(bookId: string, lineId: string, item: NewProposalItem): Promise<{ value: unknown; version?: string }>;
  apply(bookId: string, lineId: string, item: NewProposalItem): Promise<void>;
}

const proposalWriters = new Map<string, ProposalTargetWriter>();

export function registerProposalTarget(kind: string, writer: ProposalTargetWriter): void {
  proposalWriters.set(kind, writer);
}

function targetWriter(kind: string): ProposalTargetWriter {
  const writer = proposalWriters.get(kind);
  if (!writer) throw new AppError("unsupported_proposal_target", "这类改动目前无法保存，请换一种改法", 400);
  return writer;
}

function chapterPath(chapterId: string): string {
  return "manuscript/" + assertChapterId(chapterId) + ".txt";
}

function objectValue<T>(value: unknown, label: string): T {
  if (typeof value !== "object" || !value || Array.isArray(value)) {
    throw new AppError("invalid_proposal_value", "这条改动的" + label + "格式不对", 400);
  }
  return value as T;
}

function textValue(value: unknown): string {
  if (typeof value !== "string") throw new AppError("invalid_proposal_value", "这条改动缺少正文", 400);
  return value;
}

export function previewProposalBody(current: string, item: NewProposalItem): string {
  const text = item.operation === "delete" ? "" : textValue(item.after);
  if (!item.anchor) return text;
  const range = locateProposalAnchor(current, item.anchor, true);
  if (!range) throw new AppError("proposal_anchor_changed", "原文位置已经改动，找不到唯一位置，请保留原稿或重新提议", 409);
  return current.slice(0, range.start) + text + current.slice(range.end);
}

export function expireLineProposals(bookId: string, lineId: string): void {
  getDb().prepare("UPDATE proposals SET status = 'expired' WHERE book_id = ? AND line_id = ? AND status IN ('generating','pending')")
    .run(bookId, lineId);
  getDb().prepare(`
    UPDATE proposal_items SET status = 'expired' WHERE status IN ('pending','conflict') AND proposal_id IN
    (SELECT id FROM proposals WHERE book_id = ? AND line_id = ? AND status = 'expired')
  `).run(bookId, lineId);
}

const bodyWriter: ProposalTargetWriter = {
  paths: (item) => item.targetKind === "chapter_draft"
    ? [chapterPath(item.targetId), "framework.json"] : [chapterPath(item.targetId)],
  async read(bookId, lineId, item) {
    const body = await readChapterBody(bookId, item.targetId, lineId);
    return { value: body.text, version: body.version };
  },
  async apply(bookId, lineId, item) {
    const framework = await readFramework(bookId, lineId);
    chapterByIdOrThrow(framework, item.targetId);
    if (!item.anchor && item.operation === "delete") {
      await deleteChapterBody(bookId, item.targetId, lineId);
      return;
    }
    const body = await readChapterBody(bookId, item.targetId, lineId);
    await writeChapterBody(bookId, item.targetId, previewProposalBody(body.text, item), lineId);
    if (!item.anchor && item.targetKind === "chapter_draft") await markChapterDone(bookId, item.targetId, lineId);
  },
};

registerProposalTarget("chapter_body", bodyWriter);
registerProposalTarget("chapter_draft", bodyWriter);

registerProposalTarget("lore_card", {
  paths: (item) => ["lore/cards/" + assertCardId(item.targetId) + ".json"],
  async read(bookId, lineId, item) {
    try {
      const card = await getCard(bookId, item.targetId, lineId);
      return { value: card, version: String(card.version) };
    } catch (error) {
      if (error instanceof AppError && error.code === "card_not_found") return { value: null };
      throw error;
    }
  },
  async apply(bookId, lineId, item) {
    const card = objectValue<LoreCard>(item.after, "资料卡");
    const input = { ...card, version: undefined };
    if (item.operation === "add") await createCard(bookId, input, lineId, { id: item.targetId });
    else await updateCard(bookId, item.targetId, input, lineId);
  },
});

registerProposalTarget("chapter_outline", {
  paths: (item) => {
    assertChapterId(item.targetId);
    return ["framework.json"];
  },
  async read(bookId, lineId, item) {
    const chapter = findChapter(await readFramework(bookId, lineId), item.targetId);
    return { value: chapter, version: chapter?.updatedAt };
  },
  async apply(bookId, lineId, item) {
    await saveChapterOutline(bookId, item.targetId, objectValue<Chapter>(item.after, "章纲"), lineId);
  },
});

registerProposalTarget("chapter", {
  paths: (item) => item.operation === "delete"
    ? ["framework.json", chapterPath(item.targetId)] : ["framework.json"],
  async read(bookId, lineId, item) {
    const chapter = findChapter(await readFramework(bookId, lineId), item.targetId);
    return { value: chapter, version: chapter?.updatedAt };
  },
  async apply(bookId, lineId, item) {
    assertChapterId(item.targetId);
    const framework = await readFramework(bookId, lineId);
    if (item.operation === "delete") {
      const owner = framework.parts.find((part) => part.chapters.some((chapter) => chapter.id === item.targetId));
      if (!owner) throw new AppError("chapter_not_found", "这章已经不存在", 404);
      const indexInPart = owner.chapters.findIndex((c) => c.id === item.targetId);
      const chapter = owner.chapters[indexInPart]!;
      const body = await readChapterBody(bookId, item.targetId, lineId);
      await snapshotDeletedChapterToTrash({
        bookId,
        lineId,
        partId: owner.id,
        partTitle: owner.title,
        indexInPart,
        chapter,
        bodyText: body.text,
      });
      owner.chapters = owner.chapters.filter((ch) => ch.id !== item.targetId);
      await deleteChapterBody(bookId, item.targetId, lineId);
    } else if (item.operation === "add") {
      const { partId, id, title, outline, emotion, characters } = objectValue<Chapter & { partId: string }>(item.after, "章节");
      const owner = framework.parts.find((part) => part.id === partId);
      if (!owner || id !== item.targetId || !title?.trim() || !Array.isArray(characters)) {
        throw new AppError("invalid_proposal_chapter", "新章节缺少有效的部、标题或章编号", 400);
      }
      owner.chapters.push({ id, title, outline, emotion, characters, status: "draft", updatedAt: new Date().toISOString() });
    } else {
      throw new AppError("invalid_proposal_chapter", "请用章纲改动来更新章节", 400);
    }
    await writeFramework(bookId, framework, lineId);
  },
});

registerProposalTarget("framework_part", {
  paths: () => ["framework.json"],
  async read(bookId, lineId, item) {
    const framework = await readFramework(bookId, lineId);
    return { value: framework.parts.find((part) => part.id === item.targetId) ?? null };
  },
  async apply(bookId, lineId, item) {
    const framework = await readFramework(bookId, lineId);
    const index = framework.parts.findIndex((part) => part.id === item.targetId);
    if (item.operation === "delete") {
      const part = framework.parts[index];
      if (!part || part.chapters.length) {
        throw new AppError("proposal_part_has_chapters", "这一部还有章节，请先为这些章安排去处", 409);
      }
      framework.parts.splice(index, 1);
    } else {
      const { id, title, summary, climax, chapters } = objectValue<FrameworkPart>(item.after, "框架");
      if (id !== item.targetId || !title?.trim() || !Array.isArray(chapters)) {
        throw new AppError("invalid_proposal_part", "框架改动缺少有效的部编号和标题", 400);
      }
      if (index < 0) framework.parts.push({ id, title, summary, climax, chapters });
      else framework.parts[index] = { ...framework.parts[index]!, title, summary, climax };
    }
    await writeFramework(bookId, framework, lineId);
  },
});

interface PartOrder {
  id: string;
  chapterIds: string[];
}

registerProposalTarget("chapter_order", {
  paths: () => ["framework.json"],
  async read(bookId, lineId) {
    const framework = await readFramework(bookId, lineId);
    return { value: framework.parts.map((part) => ({ id: part.id, chapterIds: part.chapters.map(({ id }) => id) })) };
  },
  async apply(bookId, lineId, item) {
    const framework = await readFramework(bookId, lineId);
    const order = item.after as PartOrder[];
    const parts = new Map(framework.parts.map((part) => [part.id, part]));
    const chapters = new Map(framework.parts.flatMap((part) => part.chapters.map((chapter) => [chapter.id, chapter] as const)));
    if (!Array.isArray(order) || order.length !== parts.size) {
      throw new AppError("proposal_order_changed", "改动清单与现在的部或章节对不上，请重新生成", 409);
    }
    framework.parts = order.map(({ id, chapterIds }) => {
      const part = parts.get(id);
      if (!part || !Array.isArray(chapterIds)) {
        throw new AppError("proposal_order_changed", "改动清单与现在的部或章节对不上，请重新生成", 409);
      }
      parts.delete(id);
      return { ...part, chapters: chapterIds.map((chapterId) => {
        const found = chapters.get(chapterId);
        if (!found) throw new AppError("proposal_order_changed", "改动清单与现在的章节对不上，请重新生成", 409);
        chapters.delete(chapterId);
        return found;
      }) };
    });
    if (chapters.size) throw new AppError("proposal_order_missing_chapter", "调整顺序时不能遗漏已有章节", 409);
    await writeFramework(bookId, framework, lineId);
  },
});

registerProposalTarget("memory_record", {
  paths: () => [MEMORY_FILE],
  async read(bookId, lineId, item) {
    const record = (await loadMemory(bookId, await readFramework(bookId, lineId), lineId)).all.find(({ id }) => id === item.targetId);
    return { value: record ? { ...record, status: statusOf(record) } : null, version: record ? statusOf(record) : undefined };
  },
  async apply(bookId, lineId, item) {
    const after = item.after as { status?: string } | null;
    if (item.operation === "delete" || after?.status === "revoked") {
      await revokeMemoryRecord(bookId, item.targetId, lineId);
    } else if (after?.status === "active") {
      await restoreMemoryRecord(bookId, item.targetId, lineId);
    } else {
      throw new AppError("proposal_memory_change_unsupported", "这条记忆改动需要重新生成", 400);
    }
  },
});

registerProposalTarget("foreshadowing", {
  paths: () => [FORESHADOWING_FILE],
  async read(bookId, lineId, item) {
    const cleanId = assertForeshadowingId(item.targetId);
    const existing = (await listForeshadowing(bookId, lineId)).items.find((entry) => entry.id === cleanId) ?? null;
    return { value: existing, version: existing?.updatedAt };
  },
  async apply(bookId, lineId, item) {
    const cleanId = assertForeshadowingId(item.targetId);
    if (item.operation === "delete") {
      await applyForeshadowingProposal(bookId, lineId, { action: "delete", id: cleanId });
      return;
    }
    const raw = objectValue<Record<string, unknown>>(item.after, "伏笔内容");
    if (item.operation === "add") {
      await applyForeshadowingProposal(bookId, lineId, {
        action: "add",
        id: cleanId,
        title: typeof raw.title === "string" ? raw.title : "",
        content: typeof raw.content === "string" ? raw.content : "",
        plantedChapterId: typeof raw.plantedChapterId === "string" ? raw.plantedChapterId : "",
        plannedPayoffChapterId: typeof raw.plannedPayoffChapterId === "string" ? raw.plannedPayoffChapterId : null,
        remindAfterChapters: typeof raw.remindAfterChapters === "number" ? raw.remindAfterChapters : undefined,
        note: typeof raw.note === "string" ? raw.note : "",
      });
      return;
    }
    await applyForeshadowingProposal(bookId, lineId, {
      action: "update",
      id: cleanId,
      ...(raw.title !== undefined ? { title: String(raw.title) } : {}),
      ...(raw.content !== undefined ? { content: String(raw.content) } : {}),
      ...(raw.plantedChapterId !== undefined ? { plantedChapterId: String(raw.plantedChapterId) } : {}),
      ...(raw.plannedPayoffChapterId !== undefined
        ? { plannedPayoffChapterId: raw.plannedPayoffChapterId ? String(raw.plannedPayoffChapterId) : null }
        : {}),
      ...(typeof raw.remindAfterChapters === "number" ? { remindAfterChapters: raw.remindAfterChapters } : {}),
      ...(raw.resolvedChapterId !== undefined
        ? { resolvedChapterId: raw.resolvedChapterId ? String(raw.resolvedChapterId) : null }
        : {}),
      ...(raw.status === "open" || raw.status === "resolved" || raw.status === "abandoned"
        ? { status: raw.status }
        : {}),
      ...(raw.note !== undefined ? { note: String(raw.note) } : {}),
    });
  },
});

registerProposalTarget("source_annotation", {
  paths: () => [SOURCES_ANNOTATIONS_PATH],
  async read(bookId, lineId, item) {
    const cleanId = assertAnnotationId(item.targetId);
    const existing = (await listSources(bookId, lineId)).annotations.find((entry) => entry.id === cleanId) ?? null;
    return { value: existing, version: existing?.updatedAt };
  },
  async apply(bookId, lineId, item) {
    const cleanId = assertAnnotationId(item.targetId);
    if (item.operation === "delete") {
      await applySourceAnnotationProposal(bookId, lineId, { action: "delete", id: cleanId });
      return;
    }
    const raw = objectValue<Record<string, unknown>>(item.after, "信源与推测标注");
    if (item.operation === "add") {
      await applySourceAnnotationProposal(bookId, lineId, {
        action: "add",
        id: cleanId,
        chapterId: typeof raw.chapterId === "string" ? raw.chapterId : "",
        kind: raw.kind === "speculation" ? "speculation" : "citation",
        sourceId: typeof raw.sourceId === "string" ? raw.sourceId : null,
        sourceTitle: typeof raw.sourceTitle === "string" ? raw.sourceTitle : null,
        quote: typeof raw.quote === "string" ? raw.quote : "",
        before: typeof raw.before === "string" ? raw.before : "",
        after: typeof raw.after === "string" ? raw.after : "",
        note: typeof raw.note === "string" ? raw.note : "",
        confirmed: Boolean(raw.confirmed),
      });
      return;
    }
    await applySourceAnnotationProposal(bookId, lineId, {
      action: "update",
      id: cleanId,
      ...(raw.kind === "citation" || raw.kind === "speculation" ? { kind: raw.kind } : {}),
      ...(raw.sourceId !== undefined ? { sourceId: raw.sourceId ? String(raw.sourceId) : null } : {}),
      ...(raw.sourceTitle !== undefined ? { sourceTitle: raw.sourceTitle ? String(raw.sourceTitle) : null } : {}),
      ...(raw.note !== undefined ? { note: String(raw.note) } : {}),
      ...(typeof raw.confirmed === "boolean" ? { confirmed: raw.confirmed } : {}),
    });
  },
});

export interface ProposalLineHooks {
  chooseTarget(input: {
    bookId: string;
    lineId: string;
    operationId: string;
    items: readonly ChecklistItem[];
    noFork: boolean;
  }): Promise<string | { lineId: string; chapterId: string } | null>;
  open(operation: ProposalAcceptOpRow): Promise<void>;
  rollback(operation: ProposalAcceptOpRow): Promise<void>;

  finish(operation: ProposalAcceptOpRow): Promise<void>;
}

let lineHooks: ProposalLineHooks | undefined;

export function configureProposalLines(hooks: ProposalLineHooks | undefined): void {
  lineHooks = hooks;
}

interface AcceptanceSnapshot {
  files: BookFileSnapshot[];
  forkChapterId?: string;
  issue?: string;
}

export interface AcceptProposalOptions {
  itemIds?: readonly string[];
  decisions?: ProposalItemDecisions;
  confirmDelete?: boolean;
  deviceId?: string;
}

export interface ProposalAcceptance {
  checklist: ProposalChecklist;
  operationId: string | null;
  targetLineId: string;
  archive: string | null;
  handEditArchive: string | null;
}

export class ProposalConflictError extends AppError {
  constructor(readonly items: Array<{ id: string; current: unknown }>) {
    super("proposal_conflict", "这处你已经改过，请选用 AI 的、保留我的或跳过这一条", 409);
    this.name = "ProposalConflictError";
  }
}

const INTERRUPTED_ACCEPTANCE = "上次采纳被中断，请重新采纳";

function selectedItems(checklist: ProposalChecklist, ids?: readonly string[]): ChecklistItem[] {
  if (ids && (!Array.isArray(ids) || ids.some((id) => typeof id !== "string"))) {
    throw new AppError("invalid_proposal_selection", "勾选的改动条目格式不对", 400);
  }
  const unsettled = checklist.items.filter((item) => item.status === "pending" || item.status === "conflict");
  if (!ids) return unsettled;
  const selected = new Set(ids);
  const items = unsettled.filter((item) => selected.has(item.id));
  if (items.length !== selected.size || items.length !== ids.length) {
    throw new AppError("proposal_selection_changed", "部分改动已经处理，请刷新清单再试", 409);
  }
  return items;
}

function findDecision(decisions: ProposalItemDecisions | undefined, itemId: string): ProposalItemDecision | undefined {
  const decision = decisions && Object.hasOwn(decisions, itemId) ? decisions[itemId] : undefined;
  if (decision !== undefined && !["apply", "keep_mine", "skip"].includes(decision)) {
    throw new AppError("invalid_proposal_decision", "这条改动的处理选项无效，请重新选择", 400);
  }
  return decision;
}

function isConflict(item: NewProposalItem, current: { value: unknown; version?: string }): boolean {
  if (item.anchor && typeof current.value === "string" && item.targetKind === "chapter_body") {
    return locateProposalAnchor(current.value, item.anchor, false) === null;
  }
  if (item.baseVersion !== null && item.baseVersion !== undefined) return item.baseVersion !== current.version;
  if (item.operation === "add") return current.value !== null;
  if (item.before === null && item.targetKind === "chapter_draft") return false;
  return JSON.stringify(item.before) !== JSON.stringify(current.value);
}

async function detectConflicts(
  checklist: ProposalChecklist, items: ChecklistItem[], decisions: ProposalItemDecisions | undefined,
): Promise<Array<{ id: string; current: unknown }>> {
  const conflicts: Array<{ id: string; current: unknown }> = [];
  for (const item of items) {
    if (findDecision(decisions, item.id)) continue;
    const current = await targetWriter(item.targetKind).read(checklist.bookId, checklist.lineId, item);
    if (isConflict(item, current)) conflicts.push({ id: item.id, current: current.value });
  }
  return conflicts;
}

function updateItemStatus(proposalId: string, itemId: string, status: ProposalItemStatus): void {
  getDb().prepare("UPDATE proposal_items SET status = ? WHERE proposal_id = ? AND id = ?").run(status, proposalId, itemId);
}

function settleChecklist(proposalId: string): void {
  const statuses = checklistRows(proposalId).map((item) => item.status);
  if (!statuses.length || statuses.some((status) => status === "pending" || status === "conflict")) return;
  updateProposalStatus(proposalId, statuses.includes("approved") ? "approved" : "rejected");
}

function supersedeOtherDrafts(row: ProposalRow): void {
  if (row.kind !== "chapter_draft") return;
  const draft = rowToProposal(row).draft;
  if (!draft) return;
  for (const other of listChapterDrafts(row.book_id, draft.chapterId, row.line_id)) {
    if (other.id === row.id || other.status !== "pending") continue;
    updateProposalStatus(other.id, "superseded");
    for (const item of checklistRows(other.id)) updateItemStatus(other.id, item.id, "superseded");
  }
}

function storeOperation(operation: ProposalAcceptOpRow): void {
  getDb().prepare(
    "INSERT INTO proposal_accept_ops (operation_id,proposal_id,book_id,line_id,device_id,item_ids_json,item_decisions_json," +
    "target_line_id,base_head,snapshot_json,status,commit_hash,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    operation.operation_id, operation.proposal_id, operation.book_id, operation.line_id,
    operation.device_id, operation.item_ids_json, operation.item_decisions_json, operation.target_line_id,
    operation.base_head, operation.snapshot_json, operation.status, operation.commit_hash, operation.created_at,
    operation.updated_at,
  );
}

function saveOperationPlan(operation: ProposalAcceptOpRow): void {
  getDb().prepare("UPDATE proposal_accept_ops SET target_line_id = ?, item_decisions_json = ?, snapshot_json = ?, updated_at = ? WHERE operation_id = ?")
    .run(operation.target_line_id, operation.item_decisions_json, operation.snapshot_json, new Date().toISOString(), operation.operation_id);
}

function finishOperation(
  operation: ProposalAcceptOpRow, status: "committed" | "rolled_back", hash: string | null,
): void {
  getDb().prepare("UPDATE proposal_accept_ops SET status = ?, commit_hash = ?, snapshot_json = ?, updated_at = ? WHERE operation_id = ?")
    .run(status, hash, operation.snapshot_json, new Date().toISOString(), operation.operation_id);
}

function clearOrReportOperation(operation: ProposalAcceptOpRow, issue?: string): void {
  const ids = parseProposalJson<string[]>(operation.item_ids_json);
  if (issue) {
    const snapshot = parseProposalJson<AcceptanceSnapshot>(operation.snapshot_json);
    operation.snapshot_json = JSON.stringify({ ...snapshot, issue });
  }
  transaction(() => {
    if (issue) for (const id of ids) updateItemStatus(operation.proposal_id, id, "pending");
    finishOperation(operation, "rolled_back", null);
  });
}

async function finalizeAcceptance(operation: ProposalAcceptOpRow, commit: string | null): Promise<void> {
  const selected = parseProposalJson<string[]>(operation.item_ids_json);
  const decisions = parseProposalJson<ProposalItemDecisions | null>(operation.item_decisions_json);
  if (!decisions || selected.some((id) => findDecision(decisions, id) === undefined)) {
    throw new AppError("proposal_operation_corrupt", "上次采纳的逐条决定读不了，请保留原始清单", 500);
  }
  if (operation.target_line_id !== operation.line_id) {
    if (!lineHooks) throw new AppError("proposal_line_unavailable", "上次采纳的剧情线暂时无法切换", 500);
    await lineHooks.finish(operation);
  }
  transaction(() => {
    for (const id of selected) {
      updateItemStatus(operation.proposal_id, id, decisions[id] === "apply" ? "approved" : "skipped");
    }
    settleChecklist(operation.proposal_id);
    const proposal = getProposalRow(operation.proposal_id);
    if (proposal?.status === "approved") supersedeOtherDrafts(proposal);
    finishOperation(operation, "committed", commit);
  });
}

async function reconcileAcceptance(operation: ProposalAcceptOpRow, issue: string): Promise<string | null> {
  const { book_id: bookId, line_id: lineId, target_line_id: targetLineId } = operation;
  const forked = targetLineId !== lineId;
  const commit = forked
    ? await findForkCommit(operation)
    : await findAcceptCommit(bookId, lineId, operation.operation_id);
  if (commit) {
    await finalizeAcceptance(operation, commit);
    return commit;
  }
  if (forked) {
    if (!lineHooks) throw new AppError("proposal_line_unavailable", "上次采纳的剧情线暂时无法恢复", 500);
    await lineHooks.rollback(operation);
  }

  const snapshot = parseProposalJson<AcceptanceSnapshot>(operation.snapshot_json);
  await restoreBookPaths(bookId, lineId, snapshot.files);
  for (const entry of snapshot.files) {
    const chapterId = /^manuscript\/(ch_[a-z0-9]+)\.txt$/.exec(entry.path)?.[1];
    if (chapterId) await refreshChapterWordCount(bookId, chapterId, lineId);
  }
  clearOrReportOperation(operation, issue);
  publish(bookId, "proposal", { id: operation.proposal_id, status: "pending", lineId });
  return null;
}

async function findForkCommit(operation: ProposalAcceptOpRow): Promise<string | null> {
  try {
    await readBookFile(operation.book_id, operation.target_line_id);
  } catch (error) {
    if (error instanceof AppError && error.code === "content_missing") return null;
    throw error;
  }
  return findAcceptCommit(operation.book_id, operation.target_line_id, operation.operation_id);
}

function applyingOperations(bookId?: string, lineId?: string): ProposalAcceptOpRow[] {
  const sql = "SELECT * FROM proposal_accept_ops WHERE status = 'applying'";
  return (bookId && lineId
    ? getDb().prepare(sql + " AND book_id = ? AND line_id = ? ORDER BY rowid").all(bookId, lineId)
    : getDb().prepare(sql + " ORDER BY rowid").all()) as unknown as ProposalAcceptOpRow[];
}

export async function recoverProposalAcceptOperations(): Promise<void> {
  const scopes = new Map(applyingOperations().map((op) => [op.book_id + "/" + op.line_id, op]));
  for (const operation of scopes.values()) {
    await withLineLock(operation.book_id, operation.line_id, () => recoverLineAcceptances(operation.book_id, operation.line_id));
  }
}

async function recoverLineAcceptances(bookId: string, lineId: string): Promise<void> {
  for (const operation of applyingOperations(bookId, lineId)) {
    const archive = await reconcileAcceptance(operation, INTERRUPTED_ACCEPTANCE);
    if (archive) notifyAcceptance(operation, archive);
  }
}

function notifyAcceptance(operation: ProposalAcceptOpRow, commit: string | null): void {
  const { book_id: bookId, line_id: lineId, target_line_id: targetLineId, proposal_id: proposalId } = operation;
  const decisionsRes = tryParseJson<ProposalItemDecisions>(operation.item_decisions_json);
  const decisions = decisionsRes.ok && isPlainObject(decisionsRes.value) ? decisionsRes.value : {};
  const rows = checklistRows(proposalId);
  const applied = rows.filter((row) => decisions[row.id] === "apply");
  publish(bookId, "proposal", {
    id: proposalId,
    status: getProposalRow(proposalId)?.status,
    lineId,
    targetLineId,
    appliedTargets: applied.map((row) => ({
      targetKind: row.target_kind,
      targetId: row.target_id,
      anchored: Boolean(row.anchor_json && row.anchor_json !== "null"),
    })),
  });
  if (!commit) return;
  const sent = new Set<string>();
  for (const row of applied) {
    const kind = row.target_kind;
    const chapterId = ["chapter_body", "chapter_draft", "chapter", "chapter_outline"].includes(kind) ? row.target_id : undefined;
    const payload = { lineId: targetLineId, chapterId, targetKind: kind, anchored: Boolean(row.anchor_json && row.anchor_json !== "null"), proposalId };
    if (chapterId && ["chapter_draft", "chapter_body", "chapter"].includes(kind)) publish(bookId, "manuscript", payload);
    if (["chapter_draft", "chapter", "chapter_outline", "chapter_order", "framework_part"].includes(kind) && !sent.has("framework")) {
      publish(bookId, "framework", payload);
      sent.add("framework");
    }
    if (kind === "lore_card" && !sent.has("lore")) {
      publish(bookId, "lore", payload);
      sent.add("lore");
    }
    if (kind === "foreshadowing" && !sent.has("foreshadowing")) {
      publish(bookId, "foreshadowing", { lineId: targetLineId, proposalId });
      sent.add("foreshadowing");
    }
    if (kind === "source_annotation" && !sent.has("sources")) {
      publish(bookId, "sources", { lineId: targetLineId, proposalId });
      sent.add("sources");
    }
    if (kind === "memory_record" && !sent.has("memory")) {
      const recRes = tryParseJson<{ fromChapterId?: string } | null>(row.after_json ?? row.before_json);
      const record = recRes.ok ? recRes.value : null;
      publish(bookId, "memory", { lineId: targetLineId, chapterId: record?.fromChapterId });
      sent.add("memory");
    }
    if (kind === "book_settings" && !sent.has("settings")) {
      publish(bookId, "settings", { lineId: targetLineId, proposalId });
      sent.add("settings");
    }
    if ((kind === "chapter_draft" || kind === "chapter_body") && chapterId && targetLineId === lineId) {
      scheduleChapterMemory(bookId, lineId, chapterId, { force: true });
    }
  }
  const reason = getProposalRow(proposalId)?.kind === "chapter_draft" ? "采纳 AI 草稿" : "采纳改动清单";
  publish(bookId, "archive", { archive: commit, reason, lineId: targetLineId });
}

async function applyAnchoredChapterBodyGroup(
  bookId: string,
  lineId: string,
  chapterId: string,
  groupItems: readonly ChecklistItem[],
): Promise<void> {
  const framework = await readFramework(bookId, lineId);
  chapterByIdOrThrow(framework, chapterId);
  const body = await readChapterBody(bookId, chapterId, lineId);
  const located = groupItems.map((item) => {
    const replacement = item.operation === "delete" ? "" : textValue(item.after);
    const range = locateProposalAnchor(body.text, item.anchor!, true);
    if (!range) {
      throw new AppError("proposal_anchor_changed", "原文位置已经改动，找不到唯一位置，请保留原稿或重新提议", 409);
    }
    return { start: range.start, end: range.end, replacement };
  });
  located.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let index = 1; index < located.length; index += 1) {
    if (located[index]!.start < located[index - 1]!.end) {
      throw new AppError("proposal_anchor_overlap", "同一章里的多条正文改动互相重叠，请调整后再采纳", 409);
    }
  }
  let cursor = 0;
  let updated = "";
  for (const edit of located) {
    updated += body.text.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  updated += body.text.slice(cursor);
  await writeChapterBody(bookId, chapterId, updated, lineId);
}

export async function acceptProposalItems(
  bookId: string, lineId: string, proposalId: string, options: AcceptProposalOptions = {},
): Promise<ProposalAcceptance> {
  return withLineLock(bookId, lineId, async () => {
    await recoverLineAcceptances(bookId, lineId);
    const row = checklistHeader(bookId, lineId, proposalId);
    const checklist = checklistOf(row);
    const items = selectedItems(checklist, options.itemIds);
    if (!items.length) {
      return { checklist, operationId: null, targetLineId: lineId, archive: null, handEditArchive: null };
    }

    const decisions = Object.fromEntries(items.map((item) => [item.id, findDecision(options.decisions, item.id) ?? "apply"]));
    const applying = items.filter((item) => decisions[item.id] === "apply");
    if (applying.some((item) => item.corrupt)) {
      throw new AppError("proposal_corrupt", "选中的改动有内容损坏，请改选跳过或保留原文", 422);
    }
    if (applying.some((item) => item.operation === "delete") && options.confirmDelete !== true) {
      throw new AppError("proposal_delete_confirmation", "清单含删除改动，请确认后再采纳", 409);
    }
    const paths = [...new Set(applying.flatMap((item) => targetWriter(item.targetKind).paths(item)))];
    const now = new Date().toISOString();
    const operation: ProposalAcceptOpRow = {
      operation_id: "accept_" + randomBytes(12).toString("hex"),
      proposal_id: proposalId, book_id: bookId, line_id: lineId,
      device_id: options.deviceId ?? null,
      item_ids_json: JSON.stringify(items.map((item) => item.id)),
      item_decisions_json: null,
      target_line_id: lineId,
      base_head: await currentHead(lineDir(bookId, lineId)),
      snapshot_json: JSON.stringify({ files: await snapshotBookPaths(bookId, lineId, paths) }),
      status: "applying", commit_hash: null, created_at: now, updated_at: now,
    };

    selectedItems(getProposalChecklist(bookId, lineId, proposalId), items.map((item) => item.id));
    storeOperation(operation);

    let archive: string | null = null;
    let handEditArchive: string | null = null;
    try {
      const conflicts = await detectConflicts(checklist, items, options.decisions);
      if (conflicts.length) {
        transaction(() => {
          for (const conflict of conflicts) updateItemStatus(proposalId, conflict.id, "conflict");
          clearOrReportOperation(operation);
        });
        throw new ProposalConflictError(conflicts);
      }

      const targetLineId = applying.length && lineHooks
        ? await lineHooks.chooseTarget({
          bookId, lineId, operationId: operation.operation_id, items: applying,
          noFork: Boolean(parseProposalJson<ChecklistMetadata>(row.payload_json).noFork),
        })
        : null;
      if (targetLineId && typeof targetLineId === "object") {
        const snapshot = parseProposalJson<AcceptanceSnapshot>(operation.snapshot_json);
        operation.snapshot_json = JSON.stringify({ ...snapshot, forkChapterId: assertChapterId(targetLineId.chapterId) });
      }
      const chosenLineId = typeof targetLineId === "string" ? targetLineId : targetLineId?.lineId;
      operation.target_line_id = chosenLineId ? assertLineId(chosenLineId) : lineId;
      operation.item_decisions_json = JSON.stringify(decisions);
      saveOperationPlan(operation);
      if (operation.target_line_id !== lineId && lineHooks) await lineHooks.open(operation);

      const target = operation.target_line_id;
      const dirty = await changedBookPaths(bookId, target, paths);
      if (dirty.length && target === lineId) handEditArchive = await commitBook(bookId, dirty, "采纳前存档", target);

      const anchoredGroups = new Map<string, ChecklistItem[]>();
      for (const item of applying) {
        if (item.targetKind === "chapter_body" && item.anchor) {
          const list = anchoredGroups.get(item.targetId) ?? [];
          list.push(item);
          anchoredGroups.set(item.targetId, list);
        }
      }
      const appliedAnchoredChapters = new Set<string>();

      await withDeferredBookCommits(bookId, target, paths, async () => {
        for (const item of applying) {
          if (item.targetKind === "chapter_body" && item.anchor) {
            if (appliedAnchoredChapters.has(item.targetId)) continue;
            appliedAnchoredChapters.add(item.targetId);
            await applyAnchoredChapterBodyGroup(bookId, target, item.targetId, anchoredGroups.get(item.targetId)!);
            continue;
          }
          await targetWriter(item.targetKind).apply(bookId, target, item);
        }
      });
      const changed = await changedBookPaths(bookId, target, paths);
      if (changed.length) {
        const reason = row.kind === "chapter_draft" ? "采纳 AI 草稿" : "采纳改动清单";
        archive = await commitBook(bookId, changed, reason + " " + proposalId + " [accept-op:" + operation.operation_id + "]", target);
      }

      await finalizeAcceptance(operation, archive);
    } catch (error) {
      if (error instanceof ProposalConflictError) throw error;
      const issue = error instanceof AppError ? error.message : "采纳改动时写入失败，已保留采纳前的内容，请重试";
      archive = await reconcileAcceptance(operation, issue);
      if (!archive) {
        if (error instanceof AppError) throw error;
        throw new AppError("proposal_accept_failed", issue, 500);
      }
    }

    notifyAcceptance(operation, archive);
    return {
      checklist: getProposalChecklist(bookId, lineId, proposalId),
      operationId: operation.operation_id,
      targetLineId: operation.target_line_id,
      archive,
      handEditArchive,
    };
  });
}

export async function rejectProposalItems(
  bookId: string,
  lineId: string,
  proposalId: string,
  ids?: readonly string[],
  options?: { reason?: string },
): Promise<ProposalChecklist & { preferenceSaved: boolean }> {
  return withLineLock(bookId, lineId, async () => {
    await recoverLineAcceptances(bookId, lineId);
    const checklist = getProposalChecklist(bookId, lineId, proposalId);
    const selected = selectedItems(checklist, ids);
    const reason = typeof options?.reason === "string" ? options.reason.trim() : "";
    let preferenceSaved = false;
    if (reason) {
      const pref = await appendBookPreference(bookId, reason, lineId);
      preferenceSaved = pref.added;
    }
    transaction(() => {
      for (const item of selected) updateItemStatus(proposalId, item.id, "rejected");
      settleChecklist(proposalId);
    });
    publish(bookId, "proposal", { id: proposalId, status: getProposalRow(proposalId)?.status, lineId });
    return { ...getProposalChecklist(bookId, lineId, proposalId), preferenceSaved };
  });
}

export class RollbackConflictError extends AppError {
  constructor(readonly modifiedPaths: string[]) {
    super(
      "rollback_conflict",
      "自动采纳后这些内容又有新修改，确认回退将覆盖后续改动",
      409,
      { modifiedPaths },
    );
    this.name = "RollbackConflictError";
  }
}

function sha256Text(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function computeChapterOutlineHash(chapter: Chapter): string {
  const rawFields = (chapter as { fields?: Record<string, unknown> }).fields;
  const fields = rawFields
    ? Object.keys(rawFields)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = rawFields[key];
          return acc;
        }, {})
    : {};
  return sha256Text(
    JSON.stringify({
      title: chapter.title.trim(),
      outline: chapter.outline.trim(),
      emotion: chapter.emotion.trim(),
      characters: chapter.characters.map((c) => c.trim()),
      hook: ((chapter as { hook?: string }).hook ?? "").trim(),
      fields,
    }),
  );
}

function computeChapterBodyHash(text: string): string {
  return sha256Text(text.replace(/\r\n/g, "\n").trim());
}

function computeSyncPairHash(outlineHash: string, bodyHash: string): string {
  return sha256Text(`${outlineHash}\0${bodyHash}`);
}

async function hasAutoAcceptSafetyBlock(
  bookId: string,
  lineId: string,
  row: ProposalRow,
  checklist: ProposalChecklist,
  unsettled: readonly ChecklistItem[],
): Promise<boolean> {
  if (row.source === "prewrite") return true;
  if (checklist.corrupt || unsettled.length === 0 || unsettled.some((item) => item.corrupt)) {
    return true;
  }
  if (unsettled.some((item) => item.operation === "delete")) return true;

  if (row.kind === "chapter_draft") {
    const parsed = safeRowToProposal(row);
    if (parsed.corrupt || !parsed.draft) return true;
    const draft = parsed.draft;
    if (draft.source === "prewrite") return true;
    if (draft.status !== "complete" || draft.error !== null || !draft.text.trim()) return true;
    if (draft.taskId) {
      const taskRow = getTaskRow(draft.taskId);
      if (taskRow && taskRow.status !== "complete") return true;
    }
    const payloadRes = tryParseJson<ProposalPayload>(row.payload_json);
    const baseText = payloadRes.ok ? payloadRes.value.baseText : undefined;
    if (!draft.baseVersion) {
      const currentBody = await readChapterBody(bookId, draft.chapterId, lineId);
      if (currentBody.text !== (baseText ?? "")) return true;
    }
  }

  const conflicts = await detectConflicts(checklist, [...unsettled], undefined);
  if (conflicts.length > 0) return true;

  const framework = await readFramework(bookId, lineId);
  const bodyTargets = new Map<string, ChecklistItem[]>();
  for (const item of unsettled) {
    if (item.targetKind === "chapter_draft" || item.targetKind === "chapter_body") {
      const list = bodyTargets.get(item.targetId) ?? [];
      list.push(item);
      bodyTargets.set(item.targetId, list);
    }
  }

  for (const [chapterId, itemsForChapter] of bodyTargets.entries()) {
    const chapter = findChapter(framework, chapterId);
    if (!chapter) return true;
    const body = await readChapterBody(bookId, chapterId, lineId);
    const syncRow = getChapterSyncStateRow(bookId, lineId, chapterId);
    if (syncRow) {
      if (syncRow.drifted !== 0 && (syncRow.drift_kind === "outline_changed" || syncRow.drift_kind === "both")) {
        return true;
      }
      const currO = computeChapterOutlineHash(chapter);
      const currB = computeChapterBodyHash(body.text);
      const pair = computeSyncPairHash(currO, currB);
      if (body.text.trim() && currO !== syncRow.outline_hash && syncRow.dismissed_pair_hash !== pair) {
        return true;
      }
    }
    if (chapter.updatedAt > row.created_at) {
      return true;
    }
    const anchored = itemsForChapter.filter((item) => item.targetKind === "chapter_body" && item.anchor);
    if (anchored.length > 1) {
      const ranges: Array<{ start: number; end: number }> = [];
      for (const item of anchored) {
        const range = locateProposalAnchor(body.text, item.anchor!, true);
        if (!range) return true;
        ranges.push(range);
      }
      ranges.sort((a, b) => a.start - b.start || a.end - b.end);
      for (let idx = 1; idx < ranges.length; idx += 1) {
        if (ranges[idx]!.start < ranges[idx - 1]!.end) return true;
      }
    }
  }

  return false;
}

export async function autoAcceptProposal(
  bookId: string,
  lineId: string,
  proposalId: string,
  summary?: string,
): Promise<AutoAcceptReceipt | null> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertProposalId(proposalId);

  return withLineLock(bookId, lineId, async () => {
    await recoverLineAcceptances(bookId, lineId);
    const row = getProposalRow(proposalId);
    if (!row || row.book_id !== bookId || row.line_id !== lineId) {
      throw new AppError("proposal_not_found", "这张待审批的内容不存在", 404);
    }
    if (row.status !== "pending") return null;
    if (row.kind !== "chapter_draft" && String(row.kind) !== "checklist") return null;

    if (row.kind === "chapter_draft") {
      const parsed = safeRowToProposal(row);
      if (parsed.corrupt || !parsed.draft) return null;
      const draft = parsed.draft;
      if (row.source === "prewrite" || draft.source === "prewrite") return null;
      if (draft.status !== "complete" || draft.error !== null || !draft.text.trim()) return null;
      if (!checklistRows(proposalId).length) {
        const payloadRes = tryParseJson<ProposalPayload>(row.payload_json);
        insertDraftItem(proposalId, draft, payloadRes.ok ? payloadRes.value.baseText : undefined);
      }
    }

    const checklist = checklistOf(row);
    const unsettled = checklist.items.filter((item) => item.status === "pending" || item.status === "conflict");
    if (await hasAutoAcceptSafetyBlock(bookId, lineId, row, checklist, unsettled)) {
      return null;
    }

    const candidatePaths = [...new Set(
      unsettled.flatMap((item) => targetWriter(item.targetKind).paths(item)),
    )].map((item) => item.replaceAll("\\", "/"));

    const cwd = lineDir(bookId, lineId);
    const cleanSummary = typeof summary === "string" && summary.trim()
      ? summary.replace(/\s+/g, " ").trim().slice(0, 80)
      : row.kind === "chapter_draft"
        ? `自动采纳草稿 ${proposalId}`
        : `自动采纳改动 ${proposalId}`;
    const checkpointMessage = `自动采纳前：${cleanSummary}`;

    const dirty = await changedBookPaths(bookId, lineId, candidatePaths);
    if (dirty.length > 0) {
      await runGit(cwd, ["add", "-A", "--", ...dirty]);
    }
    const staged = dirty.length > 0
      ? await runGit(cwd, ["diff", "--cached", "--name-only", "--", ...dirty])
      : "";
    if (staged) {
      await runGit(cwd, ["commit", "-m", checkpointMessage, "--", ...dirty]);
    } else {
      await runGit(cwd, ["commit", "--allow-empty", "-m", checkpointMessage]);
    }
    const rollbackCommitHash = await currentHead(cwd);
    if (!rollbackCommitHash) {
      throw new AppError("archive_failed", "自动采纳前创建存档点失败，请稍后重试", 500);
    }

    let acceptance: ProposalAcceptance;
    try {
      acceptance = await acceptProposalItems(bookId, lineId, proposalId, {
        itemIds: unsettled.map((item) => item.id),
      });
    } catch (error) {
      if (error instanceof ProposalConflictError) {
        return null;
      }
      throw error;
    }

    const targetLineId = acceptance.targetLineId;
    const targetCwd = lineDir(bookId, targetLineId);
    const acceptCommitHash = acceptance.archive ?? (await currentHead(targetCwd)) ?? rollbackCommitHash;
    let affectedPaths: string[] = [];
    if (acceptCommitHash !== rollbackCommitHash) {
      const diffRaw = await runGitRaw(targetCwd, [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        rollbackCommitHash,
        acceptCommitHash,
      ]);
      affectedPaths = diffRaw
        .split("\0")
        .filter(Boolean)
        .map((item) => item.replaceAll("\\", "/"))
        .filter(isWhitelistBookPath);
    }
    if (affectedPaths.length === 0 && acceptance.archive) {
      affectedPaths = candidatePaths.filter(isWhitelistBookPath);
    }

    const acceptedAt = new Date().toISOString();
    updateProposalMetadata(proposalId, {
      auto_accepted: 1,
      rollback_commit_hash: rollbackCommitHash,
      accept_commit_hash: acceptCommitHash,
      affected_paths_json: JSON.stringify(affectedPaths),
    });
    if (acceptance.operationId) {
      getDb()
        .prepare("UPDATE proposal_accept_ops SET pre_accept_commit_hash = ? WHERE operation_id = ?")
        .run(rollbackCommitHash, acceptance.operationId);
    }

    publish(bookId, "proposal", {
      id: proposalId,
      status: "approved",
      kind: row.kind,
      lineId: targetLineId,
      autoAccepted: true,
      rollbackCommitHash,
      acceptCommitHash,
      affectedPaths,
    });

    return {
      autoAccepted: true,
      proposalId,
      rollbackCommitHash,
      acceptCommitHash,
      affectedPaths,
      summary: cleanSummary,
      acceptedAt,
    };
  });
}

function publishRestoredPathEvents(
  bookId: string,
  lineId: string,
  proposalId: string,
  commitHash: string,
  affectedPaths: readonly string[],
): void {
  const sent = new Set<string>();
  for (const rel of affectedPaths) {
    const chMatch = /^manuscript\/(ch_[a-z0-9]+)\.txt$/.exec(rel);
    if (chMatch) {
      publish(bookId, "manuscript", { lineId, chapterId: chMatch[1], restored: true, proposalId });
      continue;
    }
    if (rel === "framework.json" && !sent.has("framework")) {
      publish(bookId, "framework", { lineId, restored: true, proposalId });
      sent.add("framework");
    } else if (rel.startsWith("lore/") && !sent.has("lore")) {
      publish(bookId, "lore", { lineId, restored: true, proposalId });
      sent.add("lore");
    } else if (rel === "book-settings.json" && !sent.has("settings")) {
      publish(bookId, "settings", { lineId, restored: true, proposalId });
      sent.add("settings");
    } else if (rel.startsWith("memory/") && !sent.has("memory")) {
      publish(bookId, "memory", { lineId, restored: true, proposalId });
      sent.add("memory");
    } else if (rel === FORESHADOWING_FILE && !sent.has("foreshadowing")) {
      publish(bookId, "foreshadowing", { lineId, restored: true, proposalId });
      sent.add("foreshadowing");
    } else if (rel.startsWith("sources/") && !sent.has("sources")) {
      publish(bookId, "sources", { lineId, restored: true, proposalId });
      sent.add("sources");
    }
  }
  publish(bookId, "archive", {
    archive: commitHash,
    reason: "回退自动采纳",
    lineId,
    proposalId,
  });
}

export async function rollbackAutoAcceptedProposal(
  bookId: string,
  lineId: string,
  proposalId: string,
  options: { confirmOverwrite?: boolean } = {},
): Promise<{ restored: true; rollbackCommitHash: string; restoredPaths: string[] }> {
  assertBookId(bookId);
  assertLineId(lineId);
  assertProposalId(proposalId);

  return withLineLock(bookId, lineId, async () => {
    await recoverLineAcceptances(bookId, lineId);
    const row = getProposalRow(proposalId);
    const latestOp = getDb()
      .prepare(
        "SELECT * FROM proposal_accept_ops WHERE proposal_id = ? AND status IN ('committed', 'rolled_back') ORDER BY created_at DESC, rowid DESC LIMIT 1",
      )
      .get(proposalId) as ProposalAcceptOpRow | undefined;
    const effectiveLineId = latestOp?.target_line_id ?? row?.line_id ?? lineId;
    if (!row || row.book_id !== bookId || (row.line_id !== lineId && effectiveLineId !== lineId)) {
      throw new AppError("proposal_not_found", "这条待审批记录不存在", 404);
    }
    if (!row.auto_accepted || !row.rollback_commit_hash || !row.accept_commit_hash) {
      throw new AppError("proposal_not_auto_accepted", "只有已自动采纳并留有存档点的改动才能一键回退", 409);
    }
    if (row.status === "rolled_back") {
      return {
        restored: true,
        rollbackCommitHash: row.rollback_commit_hash,
        restoredPaths: [],
      };
    }
    if (row.status !== "approved") {
      throw new AppError("proposal_not_auto_accepted", "只有已自动采纳的改动才能回退", 409);
    }

    const rollbackCommitHash = row.rollback_commit_hash;
    const acceptCommitHash = row.accept_commit_hash;
    const parsedPaths = tryParseJson<string[]>(row.affected_paths_json ?? null);
    let affectedPaths = parsedPaths.ok && Array.isArray(parsedPaths.value)
      ? parsedPaths.value.map((item) => String(item).replaceAll("\\", "/")).filter(isWhitelistBookPath)
      : [];
    if (affectedPaths.length === 0 && !parsedPaths.ok) {
      affectedPaths = [...new Set(
        checklistRows(proposalId)
          .filter((item) => item.status === "approved")
          .map(readChecklistItem)
          .flatMap((item) => targetWriter(item.targetKind).paths(item)),
      )].map((item) => item.replaceAll("\\", "/")).filter(isWhitelistBookPath);
    }

    if (affectedPaths.length > 0 && options.confirmOverwrite !== true) {
      const cwd = lineDir(bookId, effectiveLineId);
      const committedRaw = await runGitRaw(cwd, [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        acceptCommitHash,
        "HEAD",
        "--",
        ...affectedPaths,
      ]);
      const committedModified = committedRaw
        .split("\0")
        .filter(Boolean)
        .map((item) => item.replaceAll("\\", "/"));
      const dirtyModified = await changedBookPaths(bookId, effectiveLineId, affectedPaths);
      const modifiedPaths = [...new Set([...committedModified, ...dirtyModified])];
      if (modifiedPaths.length > 0) {
        throw new RollbackConflictError(modifiedPaths);
      }
    }

    const restored = await restoreLinePathsFromCommit(
      bookId,
      effectiveLineId,
      rollbackCommitHash,
      affectedPaths,
      `回退自动采纳：${proposalId}`,
    );

    transaction(() => {
      updateProposalMetadata(proposalId, { status: "rolled_back" });
      if (latestOp && latestOp.status === "committed") {
        getDb()
          .prepare("UPDATE proposal_accept_ops SET status = 'rolled_back', updated_at = ? WHERE operation_id = ?")
          .run(new Date().toISOString(), latestOp.operation_id);
      }
    });

    publish(bookId, "proposal", {
      id: proposalId,
      status: "rolled_back",
      kind: row.kind,
      lineId: effectiveLineId,
      rollbackCommitHash,
      restoredPaths: restored.restoredPaths,
    });
    publishRestoredPathEvents(bookId, effectiveLineId, proposalId, restored.commitHash, affectedPaths);

    return {
      restored: true,
      rollbackCommitHash,
      restoredPaths: restored.restoredPaths,
    };
  });
}

export async function adoptChapterDraft(
  bookId: string,
  proposalId: string,
  lineId: string = MAIN_LINE,
  options: { force?: boolean; deviceId?: string } = {},
): Promise<AdoptDraftResult> {
  const proposal = getPendingProposal(bookId, proposalId, lineId);
  if (proposal.kind !== "chapter_draft" || !proposal.draft) {
    throw new AppError("not_a_draft", "这不是一章的草稿", 400);
  }
  const draft = proposal.draft;
  if (!draft.text.trim()) throw new AppError("empty_draft", "这份草稿还没有文字，不能采纳", 400);
  if (!checklistRows(proposalId).length) insertDraftItem(proposalId, draft);
  const rows = checklistRows(proposalId);
  const itemIds = rows.map((row) => row.id);
  let result: ProposalAcceptance;
  try {
    result = await acceptProposalItems(bookId, lineId, proposalId, {
      itemIds,
      decisions: options.force ? Object.fromEntries(itemIds.map((id) => [id, "apply"])) : undefined,
      deviceId: options.deviceId,
    });
  } catch (error) {
    if (!(error instanceof ProposalConflictError)) throw error;
    const current = error.items[0]?.current;
    const words = typeof current === "string" ? current.replace(/\s/g, "").length : 0;
    throw new DraftConflictError("这处你已经改过：这一章在你开始写这版之后又改过。用 AI 的版本之前会先存档你的正文。", words);
  }
  const framework = await readFramework(bookId, result.targetLineId);
  return {
    chapter: chapterByIdOrThrow(framework, draft.chapterId),
    lineId: result.targetLineId,
    number: chapterNumber(framework, draft.chapterId),
    wordCount: draft.text.replace(/\s/g, "").length,
    archive: result.archive,
    handEditArchive: result.handEditArchive,
  };
}
