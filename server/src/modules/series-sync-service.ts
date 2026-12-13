import { insertForkRow, listForkLocalIds, listForkRows, removeForkRows, type ForkRow } from "./series-sync.js";
import type { SeriesCardFork, SharedLoreCardView } from "../../../shared/types.js";
import { getDb } from "../db.js";
import { AppError, isAppError } from "../errors.js";
import { getBookTemplate } from "./books.js";
import { publish } from "./events.js";
import { createCard, getCard, getCardEntry, type LoreCardWithExclusions } from "./lore.js";
import {
  assertSeriesId,
  assertSharedCardId,
  createSeriesCard,
  getBookSeries,
  getSeriesCard,
  getSeriesDetail,
  updateSeriesCard,
} from "./series.js";
import { MAIN_LINE, assertBookId, assertLineId, withLineLock } from "./storage.js";

export interface ForkSharedCardResult {
  localCard: LoreCardWithExclusions;
  fork: SeriesCardFork;
}

export interface PromoteLocalCardResult {
  sharedCard: SharedLoreCardView;
}

function toForkView(row: ForkRow): SeriesCardFork {
  const latestSharedVersion =
    typeof row.latest_shared_version === "number" ? row.latest_shared_version : undefined;
  return {
    bookId: row.book_id,
    sharedCardId: row.shared_card_id,
    localCardId: row.local_card_id,
    sharedVersion: row.shared_version,
    ...(latestSharedVersion !== undefined
      ? {
          latestSharedVersion,
          hasUpdate: latestSharedVersion > row.shared_version,
        }
      : {}),
    forkedAt: row.forked_at,
  };
}

export function listBookSeriesForks(bookId: string, localIds?: Iterable<string>): SeriesCardFork[] {
  const cleanBookId = assertBookId(bookId);
  const rows = listForkRows(getDb(), cleanBookId);
  const present = localIds ? new Set(localIds) : null;
  return rows.filter((row) => !present || present.has(row.local_card_id)).map(toForkView);
}

export function removeSeriesCardFork(bookId: string, sharedCardId: string): boolean {
  const cleanBookId = assertBookId(bookId);
  const cleanSharedCardId = assertSharedCardId(sharedCardId);
  return removeForkRows(getDb(), cleanBookId, cleanSharedCardId);
}

export async function forkSharedCardToBook(
  bookId: string,
  lineId: string = MAIN_LINE,
  sharedCardId: string,
): Promise<ForkSharedCardResult> {
  const cleanBookId = assertBookId(bookId);
  const cleanLineId = assertLineId(lineId);
  const cleanSharedCardId = assertSharedCardId(sharedCardId);

  return withLineLock(cleanBookId, cleanLineId, async () => {
    const membership = getBookSeries(cleanBookId);
    if (!membership) {
      throw new AppError("book_not_in_series", "这本书尚未加入任何系列，无法派生共享资料卡", 400);
    }

    const sharedCard = getSeriesCard(membership.id, cleanSharedCardId);
    if (sharedCard.visibleFromPosition > (membership.position ?? 0)) {
      throw new AppError(
        "shared_card_not_visible",
        "这张共享资料卡对当前作品尚未可见，无法派生",
        403,
      );
    }

    const db = getDb();
    const existing = listForkLocalIds(db, cleanBookId, cleanSharedCardId);
    for (const localId of existing) {
      try {

        await getCardEntry(cleanBookId, localId, cleanLineId);
      } catch (error) {
        if (isAppError(error) && error.code === "card_not_found") continue;
        throw error;
      }
      throw new AppError("already_forked", "这张共享资料卡已经派生为本书独立卡", 409);
    }

    const { loreCategories } = await getBookTemplate(cleanBookId, cleanLineId);
    const resolvedCategory = loreCategories.includes(sharedCard.category)
      ? sharedCard.category
      : (loreCategories[0] ?? "世界观与规则");
    const resolvedSummary = sharedCard.summary || sharedCard.detail.slice(0, 60) || sharedCard.name;

    const localCard = await createCard(
      cleanBookId,
      {
        category: resolvedCategory,
        name: sharedCard.name,
        summary: resolvedSummary,
        detail: sharedCard.detail,
        aliases: sharedCard.aliases,
        fields: sharedCard.fields,
        bring: sharedCard.bring,
      },
      cleanLineId,
    );

    const forkedAt = new Date().toISOString();
    insertForkRow(db, {
      book_id: cleanBookId, shared_card_id: cleanSharedCardId, local_card_id: localCard.id,
      shared_version: sharedCard.version, forked_at: forkedAt,
    });

    publish(
      cleanBookId,
      "series",
      {
        seriesId: membership.id,
        action: "card_forked",
        sharedCardId: cleanSharedCardId,
        localCardId: localCard.id,
      },
      { type: "book" },
    );

    return {
      localCard,
      fork: {
        bookId: cleanBookId,
        sharedCardId: cleanSharedCardId,
        localCardId: localCard.id,
        sharedVersion: sharedCard.version,
        latestSharedVersion: sharedCard.version,
        hasUpdate: false,
        forkedAt,
      },
    };
  });
}

export async function promoteLocalCardToSeries(
  bookId: string,
  lineId: string = MAIN_LINE,
  localCardId: string,
  seriesId: string,
  mode: "create" | "update",
  targetSharedCardId?: string,
): Promise<PromoteLocalCardResult> {
  const cleanBookId = assertBookId(bookId);
  const cleanLineId = assertLineId(lineId);
  const cleanSeriesId = assertSeriesId(seriesId);

  if (mode !== "create" && mode !== "update") {
    throw new AppError("invalid_promote_mode", "同步模式仅支持 create 或 update", 400);
  }

  getSeriesDetail(cleanSeriesId);

  const localCard = await getCard(cleanBookId, localCardId, cleanLineId);
  const originRef = { bookId: cleanBookId, cardId: localCard.id };

  if (mode === "create") {
    const sharedCard = createSeriesCard(cleanSeriesId, {
      category: localCard.category,
      name: localCard.name,
      summary: localCard.summary,
      detail: localCard.detail,
      aliases: localCard.aliases,
      fields: localCard.fields,
      bring: localCard.bring,
      originRef,
    });
    return { sharedCard };
  }

  if (!targetSharedCardId) {
    throw new AppError("target_shared_card_required", "覆盖更新模式必须指定目标共享资料卡", 400);
  }
  const cleanTargetId = assertSharedCardId(targetSharedCardId);
  const existing = getSeriesCard(cleanSeriesId, cleanTargetId);

  const sharedCard = updateSeriesCard(cleanSeriesId, cleanTargetId, {
    version: existing.version,
    category: localCard.category,
    name: localCard.name,
    summary: localCard.summary,
    detail: localCard.detail,
    aliases: localCard.aliases,
    fields: localCard.fields,
    bring: localCard.bring,
    visibleFromPosition: existing.visibleFromPosition,
    originRef,
  });

  return { sharedCard };
}
