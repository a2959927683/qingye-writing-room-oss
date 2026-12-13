import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type {
  LoreCard,
  SeriesCardFork,
  SeriesSummary,
  SeriesView,
  SharedLoreCardView,
} from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { ArrowRightIcon, EyeIcon, LockIcon, PlusIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { errorMessage } from "../../lib/api";
import { bringLabel, formatDateTime } from "../../lib/format";
import { navigate } from "../../lib/router";
import {
  forkSeriesCardToBook,
  listSeries,
  promoteLocalCardToSeries,
} from "../insights-api";
import "./series.css";

const DEFAULT_VISIBLE_SHARED = 8;

export interface SeriesLoreBannerProps {
  bookId: string;
  lineId?: string;
  series: SeriesSummary | null;
  sharedCards: SharedLoreCardView[];
  localCards?: LoreCard[];
  forks?: SeriesCardFork[];

  promoteLocalCard?: LoreCard | null;
  onPromoteClose?: () => void;
  onForked?: (result: { localCard: LoreCard; fork: SeriesCardFork }) => void;
  onPromoted?: (sharedCard: SharedLoreCardView) => void;
  onChanged?: () => void;
  onOpenSeries?: (seriesId: string) => void;
}

export function SeriesLoreBanner({
  bookId,
  lineId,
  series,
  sharedCards,
  localCards = [],
  forks = [],
  promoteLocalCard = null,
  onPromoteClose,
  onForked,
  onPromoted,
  onChanged,
  onOpenSeries,
}: SeriesLoreBannerProps): ReactNode {
  const { showToast } = useToast();
  const [detailCard, setDetailCard] = useState<SharedLoreCardView | null>(null);
  const [forkingId, setForkingId] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [showAllShared, setShowAllShared] = useState(false);

  const [promoteOpen, setPromoteOpen] = useState(false);
  const [selectedLocalId, setSelectedLocalId] = useState("");
  const [targetSeriesId, setTargetSeriesId] = useState(series?.id ?? "");
  const [promoteMode, setPromoteMode] = useState<"create" | "update">("create");
  const [targetSharedCardId, setTargetSharedCardId] = useState("");
  const [allSeries, setAllSeries] = useState<SeriesView[]>([]);
  const [loadingSeries, setLoadingSeries] = useState(false);
  const [promoting, setPromoting] = useState(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);

  const activeSharedCards = useMemo(
    () => sharedCards.filter((card) => !card.overriddenByLocalCardId && !card.forkedLocalCardId),
    [sharedCards],
  );
  const visibleSharedCards = useMemo(
    () => (showAllShared ? activeSharedCards : activeSharedCards.slice(0, DEFAULT_VISIBLE_SHARED)),
    [activeSharedCards, showAllShared],
  );
  const overriddenCards = useMemo(
    () => sharedCards.filter((card) => Boolean(card.overriddenByLocalCardId || card.forkedLocalCardId)),
    [sharedCards],
  );
  const outdatedForks = useMemo(
    () => forks.filter((fork) => fork.hasUpdate && fork.latestSharedVersion),
    [forks],
  );

  const canUpdateTargetSeries = Boolean(
    series && targetSeriesId === series.id && sharedCards.length > 0,
  );

  const openSeriesSpace = useCallback(
    (seriesId: string) => {
      if (onOpenSeries) {
        onOpenSeries(seriesId);
      } else {
        navigate(`/series/${encodeURIComponent(seriesId)}`);
      }
    },
    [onOpenSeries],
  );

  useEffect(() => {
    if (!promoteLocalCard) return;
    setSelectedLocalId(promoteLocalCard.id);
    setTargetSeriesId(series?.id ?? "");
    const sameName = sharedCards.find(
      (card) => card.name.trim().toLowerCase() === promoteLocalCard.name.trim().toLowerCase(),
    );
    setPromoteMode(sameName ? "update" : "create");
    setTargetSharedCardId(sameName?.id ?? "");
    setPromoteError(null);
    setPromoteOpen(true);
  }, [promoteLocalCard, series?.id, sharedCards]);

  useEffect(() => {
    if (!promoteOpen) return;
    let cancelled = false;
    setLoadingSeries(true);
    listSeries()
      .then(({ series: list }) => {
        if (cancelled) return;
        setAllSeries(list);
        setTargetSeriesId((prev) => prev || series?.id || list[0]?.id || "");
      })
      .catch(() => {
        if (!cancelled) setAllSeries([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingSeries(false);
      });
    return () => {
      cancelled = true;
    };
  }, [promoteOpen, series?.id]);

  const closePromoteModal = useCallback(() => {
    setPromoteOpen(false);
    setPromoteError(null);
    onPromoteClose?.();
  }, [onPromoteClose]);

  async function handleFork(card: SharedLoreCardView): Promise<void> {
    if (forkingId) return;
    setForkingId(card.id);
    setBannerError(null);
    try {
      const result = await forkSeriesCardToBook(bookId, card.id, lineId);
      showToast(`已将「${card.name}」派生为本书独立资料卡`, "success");
      if (detailCard?.id === card.id) setDetailCard(null);
      onForked?.(result);
      onChanged?.();
    } catch (caught) {
      setBannerError(errorMessage(caught, "派生为本书独立卡失败，请稍后重试"));
    } finally {
      setForkingId(null);
    }
  }

  function handleOpenManualPromote(): void {
    const firstLocal = localCards[0];
    setSelectedLocalId(firstLocal?.id ?? "");
    setTargetSeriesId(series?.id ?? "");
    setPromoteMode("create");
    setTargetSharedCardId("");
    setPromoteError(null);
    setPromoteOpen(true);
  }

  async function handleConfirmPromote(): Promise<void> {
    if (promoting) return;
    const localId = promoteLocalCard?.id ?? selectedLocalId;
    if (!localId) {
      setPromoteError("请先选择要同步的本书资料卡");
      return;
    }
    if (!targetSeriesId) {
      setPromoteError("请先选择目标系列（如尚无系列，请先前往系列空间新建）");
      return;
    }
    const effectiveMode = promoteMode === "update" && canUpdateTargetSeries ? "update" : "create";
    if (effectiveMode === "update" && !targetSharedCardId) {
      setPromoteError("请选择要覆盖更新的系列共享卡");
      return;
    }
    setPromoting(true);
    setPromoteError(null);
    try {
      const { sharedCard } = await promoteLocalCardToSeries(
        bookId,
        {
          localCardId: localId,
          seriesId: targetSeriesId,
          mode: effectiveMode,
          targetSharedCardId: effectiveMode === "update" ? targetSharedCardId : undefined,
        },
        lineId,
      );
      showToast(
        effectiveMode === "update"
          ? `已将本书卡更新同步至系列共享卡「${sharedCard.name}」（v${sharedCard.version}）`
          : `已将本书卡同步新建为系列共享卡「${sharedCard.name}」`,
        "success",
      );
      onPromoted?.(sharedCard);
      onChanged?.();
      closePromoteModal();
    } catch (caught) {
      setPromoteError(errorMessage(caught, "同步到系列共享库失败，请稍后重试"));
    } finally {
      setPromoting(false);
    }
  }

  const chosenLocalCard =
    promoteLocalCard ?? localCards.find((card) => card.id === selectedLocalId) ?? null;

  return (
    <>
      {!series && sharedCards.length === 0 ? (
        <section className="series-lore-banner series-lore-compact" aria-label="所属系列">
          <div className="series-lore-banner-head">
            <div className="series-lore-banner-title">
              <span>所属系列</span><span className="hint">未加入</span>
            </div>
            <div className="series-card-actions">
              {localCards.length > 0 ? (
                <button
                  type="button"
                  className="btn btn-sm btn-quiet series-touch-btn"
                  onClick={handleOpenManualPromote}
                >
                  <PlusIcon size="sm" /> 同步本书卡到系列
                </button>
              ) : null}
              <button
                type="button"
                className="btn btn-sm btn-quiet series-touch-btn"
                onClick={() => navigate("/series")}
              >
                管理系列 <ArrowRightIcon size="sm" />
              </button>
            </div>
          </div>
        </section>
      ) : (
        <section className="glass-strong series-lore-banner" aria-label="系列共享设定">
          <div className="series-lore-banner-head">
            <div className="series-lore-banner-title">
              <span className="series-badge series-badge-shared">
                <LockIcon size="xs" /> 系列共享 · 只读
              </span>
              <span>{series ? `所属系列：${series.name}` : "系列共享设定"}</span>
              {series?.position !== undefined ? (
                <span className="series-pos-badge">第 {series.position} 部</span>
              ) : null}
            </div>
            <div className="series-card-actions">
              {localCards.length > 0 ? (
                <button
                  type="button"
                  className="btn btn-sm btn-outline series-touch-btn"
                  onClick={handleOpenManualPromote}
                >
                  <PlusIcon size="sm" /> 同步本书卡到系列
                </button>
              ) : null}
              {series ? (
                <button
                  type="button"
                  className="btn btn-sm btn-primary series-touch-btn"
                  onClick={() => openSeriesSpace(series.id)}
                >
                  在系列空间编辑 <ArrowRightIcon size="sm" />
                </button>
              ) : null}
            </div>
          </div>

          {bannerError ? (
            <div className="series-alert" role="alert">
              <span>{bannerError}</span>
            </div>
          ) : null}

          {outdatedForks.length > 0 ? (
            <div className="series-alert series-alert-info">
              <span>
                <WarningIcon size="sm" /> 有 {outdatedForks.length} 张已派生的本地卡对应的系列原卡已更新（最高至 v
                {outdatedForks.reduce((max, item) => Math.max(max, item.latestSharedVersion ?? item.sharedVersion), 0)}
                ），可前往系列空间对比查看，系统不会自动覆盖你的本地卡。
              </span>
            </div>
          ) : null}

          {activeSharedCards.length === 0 ? (
            <p className="series-field-hint">
              当前系列暂无对本书可见的未覆盖共享资料卡（受“可见起点”或本书本地卡覆盖规则控制）。
            </p>
          ) : (
            <>
              <div className="series-lore-banner-list">
                {visibleSharedCards.map((card) => (
                  <article className="series-card-tile" key={card.id}>
                    <div className="series-card-tile-head">
                      <h3 className="series-card-name">{card.name}</h3>
                      <div className="series-card-badges">
                        <span className="series-badge series-badge-cat">{card.category}</span>
                        <span className="series-badge series-badge-shared">只读 v{card.version}</span>
                      </div>
                    </div>
                    <p className="series-card-summary">{card.summary || "（暂无摘要）"}</p>
                    <div className="series-card-footer">
                      <span className="series-card-meta">{bringLabel(card.bring)}</span>
                      <div className="series-card-actions">
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet series-touch-btn"
                          onClick={() => setDetailCard(card)}
                        >
                          <EyeIcon size="sm" /> 查看
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-outline series-touch-btn"
                          disabled={forkingId === card.id}
                          onClick={() => void handleFork(card)}
                        >
                          {forkingId === card.id ? "派生中…" : "派生为本书独立卡"}
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
              {activeSharedCards.length > DEFAULT_VISIBLE_SHARED ? (
                <button
                  type="button"
                  className="btn btn-sm btn-outline series-touch-btn series-banner-expand-btn"
                  onClick={() => setShowAllShared((prev) => !prev)}
                >
                  {showAllShared
                    ? "收起共享卡"
                    : `展开全部（共 ${activeSharedCards.length} 张共享卡）`}
                </button>
              ) : null}
            </>
          )}

          {overriddenCards.length > 0 ? (
            <details className="series-lore-details">
              <summary>
                已由本书覆盖 / 已派生的共享卡（{overriddenCards.length} 张，不重复注入上下文）
              </summary>
              <div className="series-lore-banner-list">
                {overriddenCards.map((card) => (
                  <article className="series-card-tile" key={card.id}>
                    <div className="series-card-tile-head">
                      <h3 className="series-card-name">{card.name}</h3>
                      <span className="series-badge series-badge-muted">
                        {card.forkedLocalCardId ? "已派生" : "本地同名优先"}
                      </span>
                    </div>
                    <p className="series-card-summary">{card.summary || "（暂无摘要）"}</p>
                    <div className="series-card-footer">
                      <span className="series-card-meta">系列 v{card.version}</span>
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet series-touch-btn"
                        onClick={() => setDetailCard(card)}
                      >
                        查看原卡
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </details>
          ) : null}
        </section>
      )}

      <Modal
        open={detailCard !== null}
        title={detailCard ? `${detailCard.name} · 系列共享只读卡` : "系列共享卡详情"}
        onClose={() => setDetailCard(null)}
      >
        {detailCard ? (
          <div className="series-readonly-detail">
            <div className="series-card-badges">
              <span className="series-badge series-badge-shared">
                <LockIcon size="xs" /> 系列共享 · 只读
              </span>
              <span className="series-badge series-badge-cat">{detailCard.category}</span>
              <span className="series-badge series-badge-muted">{bringLabel(detailCard.bring)}</span>
              <span className="series-badge series-badge-muted">
                {detailCard.visibleFromPosition === 0
                  ? "全部成员书可见"
                  : `第 ${detailCard.visibleFromPosition} 部起可见`}
              </span>
              <span className="series-badge series-badge-muted">v{detailCard.version}</span>
            </div>

            {detailCard.aliases.length > 0 ? (
              <p className="series-field-hint">别名：{detailCard.aliases.join("、")}</p>
            ) : null}

            <div className="series-field">
              <span className="series-field-label">摘要</span>
              <div className="series-readonly-block">{detailCard.summary || "（无摘要）"}</div>
            </div>

            {detailCard.detail ? (
              <div className="series-field">
                <span className="series-field-label">详细设定</span>
                <div className="series-readonly-block">{detailCard.detail}</div>
              </div>
            ) : null}

            {detailCard.fields.length > 0 ? (
              <div className="series-field">
                <span className="series-field-label">自定义字段</span>
                <div className="series-readonly-block">
                  {detailCard.fields.map((field, index) => (
                    <div key={`${field.label}-${index}`}>
                      <strong>{field.label}：</strong>
                      <span>{field.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <p className="series-card-meta">
              最近更新：{formatDateTime(detailCard.updatedAt)} · 所属系列：{detailCard.seriesName}
            </p>

            <div className="series-modal-footer">
              <button
                type="button"
                className="btn btn-outline series-touch-btn"
                onClick={() => {
                  const sid = detailCard.seriesId;
                  setDetailCard(null);
                  openSeriesSpace(sid);
                }}
              >
                在系列空间编辑
              </button>
              <div className="series-modal-footer-right">
                <button
                  type="button"
                  className="btn btn-primary series-touch-btn"
                  disabled={forkingId === detailCard.id}
                  onClick={() => void handleFork(detailCard)}
                >
                  {forkingId === detailCard.id ? "派生中…" : "派生为本书独立卡"}
                </button>
              </div>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal open={promoteOpen} title="同步本书资料卡到系列共享库" onClose={closePromoteModal}>
        <div className="series-editor-form">
          {promoteError ? (
            <div className="series-alert" role="alert">
              <span>{promoteError}</span>
            </div>
          ) : null}

          <p className="series-field-hint">
            同步操作仅由你手动确认执行，会将当前本书资料卡的内容复制到目标系列共享库（更新时自动保留旧版修订）。
          </p>

          {!promoteLocalCard ? (
            <div className="series-field">
              <label className="series-field-label" htmlFor="series-promote-local">
                选择本书资料卡
              </label>
              <select
                id="series-promote-local"
                className="series-select"
                value={selectedLocalId}
                disabled={promoting}
                onChange={(event) => setSelectedLocalId(event.target.value)}
              >
                <option value="">请选择一张本书资料卡…</option>
                {localCards.map((card) => (
                  <option key={card.id} value={card.id}>
                    [{card.category}] {card.name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <div className="series-readonly-block">
              <strong>
                [{promoteLocalCard.category}] {promoteLocalCard.name}
              </strong>
              <div>{promoteLocalCard.summary || "（无摘要）"}</div>
            </div>
          )}

          <div className="series-field">
            <label className="series-field-label" htmlFor="series-promote-target">
              目标系列
            </label>
            <select
              id="series-promote-target"
              className="series-select"
              value={targetSeriesId}
              disabled={promoting || loadingSeries}
              onChange={(event) => {
                const nextId = event.target.value;
                setTargetSeriesId(nextId);
                if (nextId !== series?.id) {
                  setPromoteMode("create");
                  setTargetSharedCardId("");
                }
              }}
            >
              <option value="">
                {loadingSeries ? "读取系列列表…" : "请选择目标系列…"}
              </option>
              {allSeries.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}（{item.bookCount} 部书 · {item.cardCount} 张共享卡）
                </option>
              ))}
              {series && !allSeries.some((item) => item.id === series.id) ? (
                <option value={series.id}>{series.name}</option>
              ) : null}
            </select>
          </div>

          <div className="series-field">
            <span className="series-field-label">同步方式</span>
            <div className="series-category-pills">
              <button
                type="button"
                className={`series-pill-btn${promoteMode === "create" ? " is-active" : ""}`}
                disabled={promoting}
                onClick={() => setPromoteMode("create")}
              >
                新建为系列共享卡
              </button>
              <button
                type="button"
                className={`series-pill-btn${promoteMode === "update" ? " is-active" : ""}`}
                disabled={promoting || !canUpdateTargetSeries}
                onClick={() => setPromoteMode("update")}
              >
                覆盖更新已有共享卡
              </button>
            </div>
          </div>

          {promoteMode === "update" && canUpdateTargetSeries ? (
            <div className="series-field">
              <label className="series-field-label" htmlFor="series-promote-shared">
                选择要覆盖的系列共享卡
              </label>
              <select
                id="series-promote-shared"
                className="series-select"
                value={targetSharedCardId}
                disabled={promoting}
                onChange={(event) => setTargetSharedCardId(event.target.value)}
              >
                <option value="">请选择一张系列共享卡…</option>
                {sharedCards.map((card) => (
                  <option key={card.id} value={card.id}>
                    [{card.category}] {card.name}（v{card.version}）
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {chosenLocalCard ? (
            <p className="series-field-hint">
              预览：将同步「{chosenLocalCard.name}」（{chosenLocalCard.category}，
              {bringLabel(chosenLocalCard.bring)}）。
            </p>
          ) : null}

          <div className="series-modal-footer">
            <button
              type="button"
              className="btn btn-outline series-touch-btn"
              disabled={promoting}
              onClick={closePromoteModal}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary series-touch-btn"
              disabled={promoting || !chosenLocalCard || !targetSeriesId}
              onClick={() => void handleConfirmPromote()}
            >
              {promoting ? "同步中…" : "确认同步到系列"}
            </button>
          </div>
        </div>
      </Modal>
    </>
  );
}
