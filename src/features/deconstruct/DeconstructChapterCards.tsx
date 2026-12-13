import {
  useEffect,
  useId,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  DeconstructChapter,
  DeconstructChapterCard,
} from "../../../shared/deconstruct";
import {
  CheckIcon,
  CloseIcon,
  EyeIcon,
  PenIcon,
  RefreshIcon,
  SparkleIcon,
  WarningIcon,
} from "../../components/icons";
import { errorMessage } from "../../lib/api";
import { formatCount, formatRelativeTime } from "../../lib/format";
import {
  analyzeDeconstructChapter,
  getDeconstructChapterText,
  updateDeconstructChapterCard,
  type DeconstructTemplateMeta,
  type UpdateDeconstructChapterCardInput,
} from "./deconstruct-api";

export interface DeconstructChapterCardsProps {
  workId: string;
  genreId: string;
  chapters: DeconstructChapter[];
  cards: DeconstructChapterCard[];
  templateMeta?: DeconstructTemplateMeta;
  selectedChapterId?: string | null;
  onSelectChapter?: (chapterId: string) => void;
  onCardUpdated: (card: DeconstructChapterCard) => void;
  onRefreshCards?: () => void;
  filterCharacter?: string | null;
  onClearFilterCharacter?: () => void;
  disabled?: boolean;
}

type CardFilterStatus = "all" | "ready" | "none" | "stale" | "failed";

interface CardDraft {
  summary: string;
  narrativeFunction: string;
  dominantMood: string;
  moodIntensity: number;
  payoffType: string;
  payoffScore: number;
  cliffhangerHook: string;
  plantedText: string;
  paidOffText: string;
  castText: string;
  genreFields: Record<string, string>;
}

function getGenreLabels(genreId: string, templateMeta?: DeconstructTemplateMeta) {
  if (genreId === "essay") {
    return {
      payoff: templateMeta?.payoffLabel || "核心意象 / 点睛段",
      mood: templateMeta?.moodLabel || "情感气韵",
      hook: templateMeta?.hookLabel || "段尾余韵",
      foreshadowing: templateMeta?.foreshadowingLabel || "呼应线索",
    };
  }
  if (genreId === "nonfiction") {
    return {
      payoff: templateMeta?.payoffLabel || "张力节点 / 信源",
      mood: templateMeta?.moodLabel || "叙事基调",
      hook: templateMeta?.hookLabel || "推进悬念",
      foreshadowing: templateMeta?.foreshadowingLabel || "线索呼应",
    };
  }
  return {
    payoff: templateMeta?.payoffLabel || "爽点类型",
    mood: templateMeta?.moodLabel || "主导情绪",
    hook: templateMeta?.hookLabel || "章末钩子",
    foreshadowing: templateMeta?.foreshadowingLabel || "伏笔",
  };
}

function cardToDraft(card: DeconstructChapterCard): CardDraft {
  const planted = card.foreshadowing?.planted ?? [];
  const paidOff = card.foreshadowing?.paidOff ?? [];
  const cast = card.cast ?? [];
  return {
    summary: card.summary ?? "",
    narrativeFunction: card.narrativeFunction ?? "",
    dominantMood: card.dominantMood ?? "",
    moodIntensity: Number.isFinite(card.moodIntensity) ? card.moodIntensity : 5,
    payoffType: card.payoffType ?? "",
    payoffScore: Number.isFinite(card.payoffScore) ? card.payoffScore : 0,
    cliffhangerHook: card.cliffhangerHook ?? "",
    plantedText: planted.join("\n"),
    paidOffText: paidOff.join("\n"),
    castText: cast.join("、"),
    genreFields: { ...(card.genreFields ?? {}) },
  };
}

function splitListText(raw: string): string[] {
  return raw
    .split(/[\n,，、;；]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function DeconstructChapterCards({
  workId,
  genreId,
  chapters,
  cards,
  templateMeta,
  selectedChapterId,
  onSelectChapter,
  onCardUpdated,
  onRefreshCards,
  filterCharacter,
  onClearFilterCharacter,
  disabled = false,
}: DeconstructChapterCardsProps): ReactNode {
  const searchInputId = useId();
  const labels = useMemo(
    () => getGenreLabels(genreId, templateMeta),
    [genreId, templateMeta],
  );

  const cardsByChapter = useMemo(() => {
    const map = new Map<string, DeconstructChapterCard>();
    for (const card of cards) map.set(card.chapterId, card);
    return map;
  }, [cards]);

  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(
    chapters[0]?.id ?? null,
  );
  const [statusFilter, setStatusFilter] = useState<CardFilterStatus>("all");
  const [searchText, setSearchText] = useState("");
  const [visibleCardCount, setVisibleCardCount] = useState(80);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<CardDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [analyzingChapterId, setAnalyzingChapterId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [excerptOpen, setExcerptOpen] = useState(false);
  const [excerptParagraphs, setExcerptParagraphs] = useState<string[]>([]);
  const [excerptLoading, setExcerptLoading] = useState(false);
  const [excerptError, setExcerptError] = useState<string | null>(null);

  const filteredChapters = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    const charFilter = filterCharacter?.trim().toLowerCase() ?? "";
    return chapters.filter((chapter) => {
      const card = cardsByChapter.get(chapter.id);
      const cast = card?.cast ?? [];
      if (statusFilter === "ready" && (!card || card.status !== "ready" || card.stale)) return false;
      if (statusFilter === "none" && card) return false;
      if (statusFilter === "stale" && !(card?.stale || chapter.cardStatus === "stale")) return false;
      if (
        statusFilter === "failed" &&
        !(card?.status === "failed" || card?.status === "corrupt")
      ) {
        return false;
      }
      if (charFilter) {
        const hitCast = cast.some((name) => name.toLowerCase().includes(charFilter));
        if (!hitCast) return false;
      }
      if (!needle) return true;
      return (
        chapter.title.toLowerCase().includes(needle) ||
        String(chapter.chapterOrder).includes(needle) ||
        (card?.summary ?? "").toLowerCase().includes(needle) ||
        (card?.dominantMood ?? "").toLowerCase().includes(needle) ||
        (card?.payoffType ?? "").toLowerCase().includes(needle) ||
        cast.some((name) => name.toLowerCase().includes(needle))
      );
    });
  }, [chapters, cardsByChapter, statusFilter, searchText, filterCharacter]);

  const activeChapterId = useMemo(() => {
    const preferred = selectedChapterId ?? internalSelectedId;
    if (preferred && chapters.some((item) => item.id === preferred)) return preferred;
    return filteredChapters[0]?.id ?? chapters[0]?.id ?? null;
  }, [selectedChapterId, internalSelectedId, chapters, filteredChapters]);

  const activeChapter = useMemo(
    () => chapters.find((item) => item.id === activeChapterId) ?? null,
    [chapters, activeChapterId],
  );
  const activeCard = activeChapter ? cardsByChapter.get(activeChapter.id) ?? null : null;

  useEffect(() => {
    setEditing(false);
    setActionError(null);
    setActionNotice(null);
    setExcerptOpen(false);
    setExcerptParagraphs([]);
    setExcerptError(null);
  }, [activeChapterId]);

  useEffect(() => {
    if (!editing) {
      setDraft(activeCard ? cardToDraft(activeCard) : null);
    }
  }, [activeChapterId, activeCard, editing]);

  useEffect(() => {
    setVisibleCardCount(80);
  }, [searchText, statusFilter, filterCharacter]);

  useEffect(() => {
    if (!activeChapterId) return;
    const idx = filteredChapters.findIndex((item) => item.id === activeChapterId);
    if (idx >= 0) {
      setVisibleCardCount((prev) => (idx >= prev ? Math.ceil((idx + 1) / 80) * 80 : prev));
    }
  }, [activeChapterId, filteredChapters]);

  useEffect(() => {
    if (!excerptOpen || !activeChapterId) return;
    const controller = new AbortController();
    setExcerptLoading(true);
    setExcerptError(null);
    void getDeconstructChapterText(workId, activeChapterId, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const list =
          res.paragraphs.length > 0
            ? res.paragraphs
            : res.text
                .split(/\n+/)
                .map((item) => item.trim())
                .filter(Boolean);
        setExcerptParagraphs(list);
      })
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setExcerptError(errorMessage(caught, "读取本章原文失败"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setExcerptLoading(false);
      });
    return () => {
      controller.abort();
    };
  }, [workId, activeChapterId, excerptOpen]);

  function handleSelect(chapterId: string): void {
    setInternalSelectedId(chapterId);
    onSelectChapter?.(chapterId);
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
      event.preventDefault();
    }
  }

  async function handleSaveCard(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!activeChapter || !draft || saving || disabled) return;
    setSaving(true);
    setActionError(null);
    setActionNotice(null);
    const patch: UpdateDeconstructChapterCardInput = {
      summary: draft.summary.trim(),
      narrativeFunction: draft.narrativeFunction.trim(),
      dominantMood: draft.dominantMood.trim(),
      moodIntensity: Math.max(1, Math.min(10, Math.round(draft.moodIntensity))),
      payoffType: draft.payoffType.trim(),
      payoffScore: Math.max(0, Math.min(10, Math.round(draft.payoffScore))),
      cliffhangerHook: draft.cliffhangerHook.trim(),
      foreshadowing: {
        planted: splitListText(draft.plantedText),
        paidOff: splitListText(draft.paidOffText),
      },
      cast: splitListText(draft.castText),
      genreFields: draft.genreFields,
    };
    try {
      const { card } = await updateDeconstructChapterCard(workId, activeChapter.id, patch);
      onCardUpdated(card);
      setEditing(false);
      setActionNotice("已保存你的章节卡修改");
    } catch (caught: unknown) {
      setActionError(errorMessage(caught, "保存章节卡失败，请重试"));
    } finally {
      setSaving(false);
    }
  }

  async function handleAnalyzeSingle(chapterId: string): Promise<void> {
    if (disabled || analyzingChapterId) return;
    setAnalyzingChapterId(chapterId);
    setActionError(null);
    setActionNotice(null);
    try {
      const { card } = await analyzeDeconstructChapter(workId, chapterId);
      onCardUpdated(card);
      setActionNotice("单章拆解已完成");
    } catch (caught: unknown) {
      setActionError(errorMessage(caught, "单章拆解失败，请检查模型配置后重试"));
    } finally {
      setAnalyzingChapterId(null);
    }
  }

  const extraFieldDefs = useMemo(() => {
    const defined = templateMeta?.extraFields ?? [];
    const seen = new Set(defined.map((item) => item.key));
    const extras = [...defined];
    if (activeCard) {
      for (const key of Object.keys(activeCard.genreFields ?? {})) {
        if (!seen.has(key)) {
          extras.push({ key, label: key });
          seen.add(key);
        }
      }
    }
    return extras;
  }, [templateMeta, activeCard]);

  if (chapters.length === 0) {
    return (
      <div className="deconstruct-empty">
        <h3 className="deconstruct-empty-title">暂无章节</h3>
        <p className="deconstruct-empty-desc">导入书稿后即可逐章生成并编辑章节卡。</p>
      </div>
    );
  }

  const filterButtons: Array<{ key: CardFilterStatus; label: string }> = [
    { key: "all", label: "全部" },
    { key: "ready", label: "已分析" },
    { key: "none", label: "未分析" },
    { key: "stale", label: "边界已变" },
    { key: "failed", label: "失败 / 损坏" },
  ];

  const activeCast = activeCard?.cast ?? [];
  const activePlanted = activeCard?.foreshadowing?.planted ?? [];
  const activePaidOff = activeCard?.foreshadowing?.paidOff ?? [];
  const activeQuotes = activeCard?.quotes ?? [];
  const activeGenreFields = activeCard?.genreFields ?? {};

  return (
    <div className="deconstruct-cards-layout">
      <div className="deconstruct-cards-list">
        <div className="deconstruct-cards-toolbar is-stacked">
          <div className="deconstruct-header-actions" role="group" aria-label="章节卡状态筛选">
            {filterButtons.map((item) => (
              <button
                key={item.key}
                type="button"
                className={`deconstruct-tab${statusFilter === item.key ? " is-active" : ""}`}
                onClick={() => setStatusFilter(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="deconstruct-header-actions">
            <label className="sr-only" htmlFor={searchInputId}>
              搜索章节卡
            </label>
            <input
              id={searchInputId}
              className="input"
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder="搜索章名、概要、情绪或人物"
            />
            {onRefreshCards ? (
              <button
                type="button"
                className="btn btn-quiet deconstruct-action-btn"
                onClick={onRefreshCards}
                aria-label="刷新章节卡"
              >
                <RefreshIcon size="md" />
              </button>
            ) : null}
          </div>
        </div>

        {filterCharacter ? (
          <div className="deconstruct-diagnostics">
            <div className="deconstruct-card-head">
              <span>当前按出场人物筛选：{filterCharacter}</span>
              {onClearFilterCharacter ? (
                <button
                  type="button"
                  className="btn btn-quiet deconstruct-action-btn"
                  onClick={onClearFilterCharacter}
                >
                  <CloseIcon size="sm" />
                  <span>清除筛选</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {filteredChapters.length === 0 ? (
          <div className="deconstruct-empty">
            <h3 className="deconstruct-empty-title">没有符合条件的章节卡</h3>
            <p className="deconstruct-empty-desc">
              可以切换上方筛选条件，或运行快速档 / 完整档拆书生成章节卡。
            </p>
          </div>
        ) : (
          <>
          {filteredChapters.slice(0, visibleCardCount).map((chapter) => {
            const card = cardsByChapter.get(chapter.id);
            const cardCast = card?.cast ?? [];
            const isSelected = chapter.id === activeChapterId;
            const isFailed = card?.status === "failed" || card?.status === "corrupt";
            const isStale = Boolean(card?.stale || chapter.cardStatus === "stale");
            return (
              <div
                key={chapter.id}
                role="button"
                tabIndex={0}
                className={`deconstruct-card-item${isSelected ? " is-selected" : ""}${
                  isStale ? " is-stale" : ""
                }${isFailed ? " is-failed" : ""}`}
                onClick={() => handleSelect(chapter.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleSelect(chapter.id);
                  }
                }}
              >
                <div className="deconstruct-card-head">
                  <strong>
                    第 {chapter.chapterOrder} 章 {chapter.title}
                  </strong>
                  <div className="deconstruct-card-tags">
                    {!card ? (
                      <span className="deconstruct-status is-imported">未分析</span>
                    ) : isFailed ? (
                      <span className="deconstruct-status is-failed">
                        {card.status === "corrupt" ? "数据损坏" : "拆解失败"}
                      </span>
                    ) : (
                      <span className="deconstruct-status is-complete">已分析</span>
                    )}
                    {isStale ? (
                      <span className="deconstruct-status is-partial">边界已变</span>
                    ) : null}
                    {card?.userEdited ? (
                      <span className="deconstruct-badge is-annot">已手工编辑</span>
                    ) : null}
                  </div>
                </div>

                {card && !isFailed ? (
                  <>
                    <p className="deconstruct-card-summary">
                      {card.summary || "（暂无章节概要）"}
                    </p>
                    <div className="deconstruct-card-tags">
                      {card.dominantMood ? (
                        <span className="deconstruct-badge">
                          {labels.mood}：{card.dominantMood}（
                          {Number.isFinite(card.moodIntensity) ? card.moodIntensity : 0}/10）
                        </span>
                      ) : null}
                      {card.payoffType ? (
                        <span className="deconstruct-badge is-neutral">
                          {labels.payoff}：{card.payoffType}（
                          {Number.isFinite(card.payoffScore) ? card.payoffScore : 0}/10）
                        </span>
                      ) : null}
                      {cardCast.slice(0, 4).map((person) => (
                        <span key={person} className="deconstruct-badge is-neutral">
                          {person}
                        </span>
                      ))}
                    </div>
                  </>
                ) : card && isFailed ? (
                  <p className="deconstruct-work-error">
                    {card.errorMessage || "本章拆解未成功，可在右侧查看原始输出或单章重拆。"}
                  </p>
                ) : (
                  <p className="deconstruct-import-hint">
                    {formatCount(chapter.charCount)} 字 · 尚未生成章节卡
                  </p>
                )}
              </div>
            );
          })}
          {filteredChapters.length > visibleCardCount ? (
            <button
              type="button"
              className="btn btn-sm btn-outline deconstruct-load-more"
              onClick={() => setVisibleCardCount((c) => c + 80)}
            >
              加载更多章节（已显示 {visibleCardCount} / {filteredChapters.length}）
            </button>
          ) : null}
          </>
        )}
      </div>

      <aside className="deconstruct-card-drawer" aria-label="章节卡详情与编辑">
        {activeChapter ? (
          <>
            <div className="deconstruct-card-head">
              <div>
                <h3 className="deconstruct-chart-title">
                  第 {activeChapter.chapterOrder} 章 {activeChapter.title}
                </h3>
                <span className="deconstruct-import-hint">
                  {formatCount(activeChapter.charCount)} 字
                  {activeCard?.updatedAt ? ` · 更新于 ${formatRelativeTime(activeCard.updatedAt)}` : ""}
                </span>
              </div>

              <div className="deconstruct-header-actions">
                {activeCard && !editing ? (
                  <button
                    type="button"
                    className="btn btn-outline deconstruct-action-btn"
                    onClick={() => {
                      setDraft(cardToDraft(activeCard));
                      setEditing(true);
                      setActionError(null);
                      setActionNotice(null);
                    }}
                    disabled={disabled}
                  >
                    <PenIcon size="md" />
                    <span>编辑卡片</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn-primary deconstruct-action-btn"
                  onClick={() => void handleAnalyzeSingle(activeChapter.id)}
                  disabled={disabled || analyzingChapterId === activeChapter.id}
                >
                  <SparkleIcon size="md" />
                  <span>
                    {analyzingChapterId === activeChapter.id
                      ? "拆解中…"
                      : activeCard
                        ? "单章重拆"
                        : "单章拆解"}
                  </span>
                </button>
              </div>
            </div>

            {activeCard?.stale ? (
              <div className="deconstruct-diagnostics">
                {activeCard.userEdited
                  ? "本章边界有变动，已保留你的手工修改；如需重新抽取请点击“单章重拆”。"
                  : "本章边界已变动，建议点击“单章重拆”更新卡片内容。"}
              </div>
            ) : null}

            {actionError ? (
              <div className="alert alert-error" role="alert">
                <WarningIcon size="md" className="alert-icon" />
                <span>{actionError}</span>
              </div>
            ) : null}

            {actionNotice ? (
              <div className="alert alert-success" role="status">
                <CheckIcon size="md" className="alert-icon" />
                <span>{actionNotice}</span>
              </div>
            ) : null}

            {!activeCard ? (
              <p className="deconstruct-import-hint">
                本章尚未生成拆书卡片。可点击上方“单章拆解”单独抽取本章，或在顶部运行快速档 / 完整档批量拆书。
              </p>
            ) : editing && draft ? (
              <form className="deconstruct-card-form" onSubmit={(e) => void handleSaveCard(e)}>
                <label className="deconstruct-field">
                  <span className="deconstruct-field-label">章节概要</span>
                  <textarea
                    className="textarea"
                    rows={3}
                    value={draft.summary}
                    onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
                    disabled={saving}
                  />
                </label>

                <label className="deconstruct-field">
                  <span className="deconstruct-field-label">章节作用</span>
                  <input
                    className="input"
                    type="text"
                    value={draft.narrativeFunction}
                    onChange={(e) => setDraft({ ...draft, narrativeFunction: e.target.value })}
                    onKeyDown={handleInputKeyDown}
                    disabled={saving}
                  />
                </label>

                <div className="deconstruct-form-grid">
                  <label className="deconstruct-field">
                    <span className="deconstruct-field-label">{labels.mood}</span>
                    <input
                      className="input"
                      type="text"
                      value={draft.dominantMood}
                      onChange={(e) => setDraft({ ...draft, dominantMood: e.target.value })}
                      onKeyDown={handleInputKeyDown}
                      disabled={saving}
                    />
                  </label>

                  <label className="deconstruct-field">
                    <span className="deconstruct-field-label">情绪强度（1–10）</span>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={10}
                      value={draft.moodIntensity}
                      onChange={(e) =>
                        setDraft({ ...draft, moodIntensity: Number(e.target.value) || 1 })
                      }
                      disabled={saving}
                    />
                  </label>

                  <label className="deconstruct-field">
                    <span className="deconstruct-field-label">{labels.payoff}</span>
                    <input
                      className="input"
                      type="text"
                      value={draft.payoffType}
                      onChange={(e) => setDraft({ ...draft, payoffType: e.target.value })}
                      onKeyDown={handleInputKeyDown}
                      disabled={saving}
                    />
                  </label>

                  <label className="deconstruct-field">
                    <span className="deconstruct-field-label">强度评分（0–10）</span>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      max={10}
                      value={draft.payoffScore}
                      onChange={(e) =>
                        setDraft({ ...draft, payoffScore: Number(e.target.value) || 0 })
                      }
                      disabled={saving}
                    />
                  </label>
                </div>

                <label className="deconstruct-field">
                  <span className="deconstruct-field-label">{labels.hook}</span>
                  <input
                    className="input"
                    type="text"
                    value={draft.cliffhangerHook}
                    onChange={(e) => setDraft({ ...draft, cliffhangerHook: e.target.value })}
                    onKeyDown={handleInputKeyDown}
                    disabled={saving}
                  />
                </label>

                <label className="deconstruct-field">
                  <span className="deconstruct-field-label">出场人物（逗号或顿号分隔）</span>
                  <input
                    className="input"
                    type="text"
                    value={draft.castText}
                    onChange={(e) => setDraft({ ...draft, castText: e.target.value })}
                    onKeyDown={handleInputKeyDown}
                    disabled={saving}
                  />
                </label>

                <div className="deconstruct-form-grid">
                  <label className="deconstruct-field">
                    <span className="deconstruct-field-label">
                      埋下{labels.foreshadowing}（每行一条）
                    </span>
                    <textarea
                      className="textarea"
                      rows={2}
                      value={draft.plantedText}
                      onChange={(e) => setDraft({ ...draft, plantedText: e.target.value })}
                      disabled={saving}
                    />
                  </label>

                  <label className="deconstruct-field">
                    <span className="deconstruct-field-label">
                      回收{labels.foreshadowing}（每行一条）
                    </span>
                    <textarea
                      className="textarea"
                      rows={2}
                      value={draft.paidOffText}
                      onChange={(e) => setDraft({ ...draft, paidOffText: e.target.value })}
                      disabled={saving}
                    />
                  </label>
                </div>

                {extraFieldDefs.map((field) => (
                  <label key={field.key} className="deconstruct-field">
                    <span className="deconstruct-field-label">{field.label}</span>
                    <input
                      className="input"
                      type="text"
                      value={draft.genreFields[field.key] ?? ""}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          genreFields: { ...draft.genreFields, [field.key]: e.target.value },
                        })
                      }
                      onKeyDown={handleInputKeyDown}
                      disabled={saving}
                    />
                  </label>
                ))}

                <div className="deconstruct-header-actions">
                  <button
                    type="submit"
                    className="btn btn-primary deconstruct-action-btn"
                    disabled={saving}
                  >
                    <CheckIcon size="md" />
                    <span>{saving ? "保存中…" : "保存修改"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet deconstruct-action-btn"
                    onClick={() => setEditing(false)}
                    disabled={saving}
                  >
                    取消
                  </button>
                </div>
              </form>
            ) : (
              <div className="deconstruct-card-form">
                {activeCard.status !== "ready" ? (
                  <div className="deconstruct-work-error">
                    <strong>
                      {activeCard.status === "corrupt" ? "章节卡数据损坏" : "本章拆解失败"}
                    </strong>
                    <p>{activeCard.errorMessage || "未能解析出完整结构，请点击单章重拆。"}</p>
                  </div>
                ) : null}

                {activeCard.rawOutputPreview ? (
                  <details>
                    <summary className="deconstruct-field-label">查看原始模型输出预览</summary>
                    <pre className="deconstruct-raw-preview">{activeCard.rawOutputPreview}</pre>
                  </details>
                ) : null}

                <div className="deconstruct-field">
                  <span className="deconstruct-field-label">章节概要</span>
                  <p className="deconstruct-card-summary">{activeCard.summary || "—"}</p>
                </div>

                <div className="deconstruct-field">
                  <span className="deconstruct-field-label">章节作用</span>
                  <p className="deconstruct-card-summary">
                    {activeCard.narrativeFunction || "—"}
                  </p>
                </div>

                <div className="deconstruct-card-tags">
                  <span className="deconstruct-badge">
                    {labels.mood}：{activeCard.dominantMood || "—"}（
                    {Number.isFinite(activeCard.moodIntensity) ? activeCard.moodIntensity : 0}/10）
                  </span>
                  <span className="deconstruct-badge is-neutral">
                    {labels.payoff}：{activeCard.payoffType || "—"}（
                    {Number.isFinite(activeCard.payoffScore) ? activeCard.payoffScore : 0}/10）
                  </span>
                </div>

                <div className="deconstruct-field">
                  <span className="deconstruct-field-label">{labels.hook}</span>
                  <p className="deconstruct-card-summary">
                    {activeCard.cliffhangerHook || "—"}
                  </p>
                </div>

                <div className="deconstruct-field">
                  <span className="deconstruct-field-label">出场人物</span>
                  <div className="deconstruct-card-tags">
                    {activeCast.length > 0 ? (
                      activeCast.map((person) => (
                        <span key={person} className="deconstruct-badge is-neutral">
                          {person}
                        </span>
                      ))
                    ) : (
                      <span className="deconstruct-import-hint">—</span>
                    )}
                  </div>
                </div>

                <div className="deconstruct-field">
                  <span className="deconstruct-field-label">
                    埋下{labels.foreshadowing} / 回收{labels.foreshadowing}
                  </span>
                  <p className="deconstruct-card-summary">
                    埋设：{activePlanted.join("；") || "无"}
                  </p>
                  <p className="deconstruct-card-summary">
                    回收：{activePaidOff.join("；") || "无"}
                  </p>
                </div>

                {extraFieldDefs.map((field) => {
                  const value = activeGenreFields[field.key];
                  if (!value) return null;
                  return (
                    <div key={field.key} className="deconstruct-field">
                      <span className="deconstruct-field-label">{field.label}</span>
                      <p className="deconstruct-card-summary">{value}</p>
                    </div>
                  );
                })}

                {activeQuotes.length > 0 ? (
                  <div className="deconstruct-field">
                    <span className="deconstruct-field-label">原文出处引文</span>
                    <div className="deconstruct-quote-list">
                      {activeQuotes.map((ref, idx) => (
                        <div
                          key={`${activeCard.id}-q-${idx}`}
                          className={`deconstruct-quote-item${
                            ref?.anchorMissing ? " deconstruct-quote-missing" : ""
                          }`}
                        >
                          <strong>{ref?.claim || ""}</strong>
                          <span>“{ref?.anchor?.quote || ""}”</span>
                          {ref?.anchorMissing ? (
                            <span className="deconstruct-import-hint">
                              原文已改动，原引文锚点可能已偏移
                            </span>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            <div className="deconstruct-field">
              <button
                type="button"
                className="btn btn-quiet deconstruct-action-btn"
                onClick={() => setExcerptOpen((prev) => !prev)}
                aria-expanded={excerptOpen}
              >
                <EyeIcon size="md" />
                <span>{excerptOpen ? "收起原书本章片段" : "展开原书本章片段（仅个人对照）"}</span>
              </button>

              {excerptOpen ? (
                excerptLoading ? (
                  <p className="deconstruct-import-hint">正在读取原书本章正文…</p>
                ) : excerptError ? (
                  <p className="deconstruct-work-error">{excerptError}</p>
                ) : (
                  <div className="deconstruct-paragraph-list">
                    {excerptParagraphs.map((paragraph, index) => (
                      <p key={`excerpt-${index}`} className="deconstruct-paragraph-text">
                        {paragraph}
                      </p>
                    ))}
                  </div>
                )
              ) : null}
            </div>
          </>
        ) : (
          <p className="deconstruct-import-hint">请在左侧选择一章查看拆解卡片。</p>
        )}
      </aside>
    </div>
  );
}
