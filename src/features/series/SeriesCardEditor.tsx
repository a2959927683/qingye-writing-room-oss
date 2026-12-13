import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  SERIES_LIMITS,
  type BringMode,
  type LoreField,
  type SeriesLoreRevision,
  type SeriesMember,
  type SharedLoreCardView,
} from "../../../shared/types";
import { preferredScrollBehavior } from "../../lib/motion";
import { Modal } from "../../components/Modal";
import { ClockIcon, PlusIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { ApiError, errorMessage } from "../../lib/api";
import { bringLabel, formatDateTime } from "../../lib/format";
import {
  createSeriesCard,
  deleteSeriesCard,
  listSeriesCardRevisions,
  restoreSeriesCardRevision,
  updateSeriesCard,
} from "../insights-api";
import "./series.css";

const QUICK_CATEGORIES = ["人物", "地点", "势力", "物品", "规则", "历史"] as const;

export interface SeriesCardEditorProps {
  open: boolean;
  seriesId: string;
  card: SharedLoreCardView | null;
  books?: SeriesMember[];
  onClose: () => void;
  onSaved: (card: SharedLoreCardView) => void;
  onDeleted?: (cardId: string) => void;
  onConflictReload?: () => Promise<SharedLoreCardView | null> | void;
}

interface CardDraft {
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliasesText: string;
  bring: BringMode;
  visibleFromPosition: number;
  fields: LoreField[];
}

function parseAliases(raw: string): string[] {
  return raw
    .split(/[、,，\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function draftFromCard(card: SharedLoreCardView | null): CardDraft {
  if (!card) {
    return {
      category: "人物",
      name: "",
      summary: "",
      detail: "",
      aliasesText: "",
      bring: "mentioned",
      visibleFromPosition: 0,
      fields: [],
    };
  }
  return {
    category: card.category,
    name: card.name,
    summary: card.summary,
    detail: card.detail,
    aliasesText: card.aliases.join("、"),
    bring: card.bring,
    visibleFromPosition: card.visibleFromPosition,
    fields: card.fields.map((field) => ({ ...field })),
  };
}

function isImeEnterBlocked(event: KeyboardEvent<HTMLInputElement>): boolean {
  return Boolean(event.nativeEvent.isComposing || event.keyCode === 229);
}

function isVersionConflict(caught: unknown): boolean {
  if (!(caught instanceof ApiError)) return false;
  if (caught.status === 409) return true;
  return /conflict|version/i.test(caught.code);
}

function snapshotPreview(snapshot: Record<string, unknown>): string {
  const name = typeof snapshot.name === "string" ? snapshot.name : "";
  const summary = typeof snapshot.summary === "string" ? snapshot.summary : "";
  const category = typeof snapshot.category === "string" ? snapshot.category : "";
  const parts = [category && `[${category}]`, name, summary].filter(Boolean);
  return parts.join(" · ") || "（无摘要）";
}

export function SeriesCardEditor({
  open,
  seriesId,
  card,
  books = [],
  onClose,
  onSaved,
  onDeleted,
  onConflictReload,
}: SeriesCardEditorProps): ReactNode {
  const { showToast } = useToast();
  const [tab, setTab] = useState<"edit" | "revisions">("edit");
  const [form, setForm] = useState<CardDraft>(() => draftFromCard(card));
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [reloadingConflict, setReloadingConflict] = useState(false);

  const [revisions, setRevisions] = useState<SeriesLoreRevision[]>([]);
  const [loadingRevisions, setLoadingRevisions] = useState(false);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null);

  const errorRef = useRef<HTMLDivElement>(null);
  const revisionsErrorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setTab("edit");
    setForm(draftFromCard(card));
    setError(null);
    setConflict(false);
    setConfirmDelete(false);
    setRevisions([]);
    setRevisionsError(null);
  }, [open, card]);

  useEffect(() => {
    if (error) {
      errorRef.current?.scrollIntoView({ behavior: preferredScrollBehavior(), block: "nearest" });
    }
  }, [error]);

  useEffect(() => {
    if (revisionsError) {
      revisionsErrorRef.current?.scrollIntoView({ behavior: preferredScrollBehavior(), block: "nearest" });
    }
  }, [revisionsError]);

  const loadRevisions = useCallback(async () => {
    if (!card) return;
    setLoadingRevisions(true);
    setRevisionsError(null);
    try {
      const { revisions: list } = await listSeriesCardRevisions(seriesId, card.id);
      setRevisions(list);
    } catch (caught) {
      setRevisionsError(errorMessage(caught, "修订历史暂时读不了，请稍后重试"));
    } finally {
      setLoadingRevisions(false);
    }
  }, [card, seriesId]);

  useEffect(() => {
    if (open && tab === "revisions" && card) {
      void loadRevisions();
    }
  }, [open, tab, card, loadRevisions]);

  async function handleSubmit(event?: FormEvent): Promise<void> {
    event?.preventDefault();
    if (saving || deleting) return;
    const category = form.category.trim();
    const name = form.name.trim();
    if (!category) {
      setError("请填写资料卡分类");
      return;
    }
    if (category.length > SERIES_LIMITS.category) {
      setError(`分类最多 ${SERIES_LIMITS.category} 个字`);
      return;
    }
    if (!name) {
      setError("请填写资料卡名称");
      return;
    }
    const cleanedFields = form.fields
      .map((field) => ({ label: field.label.trim(), value: field.value.trim() }))
      .filter((field) => field.label || field.value);
    const aliases = parseAliases(form.aliasesText);
    const visibleFromPosition = Math.max(0, Math.floor(Number(form.visibleFromPosition) || 0));

    setSaving(true);
    setError(null);
    setConflict(false);
    try {
      if (card) {
        const { card: updated } = await updateSeriesCard(seriesId, card.id, {
          version: card.version,
          category,
          name,
          summary: form.summary.trim(),
          detail: form.detail.trim(),
          aliases,
          fields: cleanedFields,
          bring: form.bring,
          visibleFromPosition,
        });
        showToast(`已保存共享卡「${updated.name}」（v${updated.version}）`, "success");
        onSaved(updated);
      } else {
        const { card: created } = await createSeriesCard(seriesId, {
          category,
          name,
          summary: form.summary.trim(),
          detail: form.detail.trim(),
          aliases,
          fields: cleanedFields,
          bring: form.bring,
          visibleFromPosition,
        });
        showToast(`已新建共享卡「${created.name}」`, "success");
        onSaved(created);
      }
    } catch (caught) {
      if (card && isVersionConflict(caught)) {
        setConflict(true);
        setError(
          errorMessage(
            caught,
            "这张共享卡已在其他标签页或设备被更新，请先刷新最新版本后再保存。",
          ),
        );
      } else {
        setError(errorMessage(caught, "保存共享卡失败，请稍后重试"));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleReloadLatest(): Promise<void> {
    if (!onConflictReload || reloadingConflict) return;
    setReloadingConflict(true);
    try {
      const latest = await onConflictReload();
      if (latest) {
        setForm(draftFromCard(latest));
        setConflict(false);
        setError(null);
        showToast(`已载入最新版本（v${latest.version}）`, "success");
      }
    } catch (caught) {
      setError(errorMessage(caught, "刷新最新版本失败，请关闭弹窗后重试"));
    } finally {
      setReloadingConflict(false);
    }
  }

  async function handleRestore(version: number): Promise<void> {
    if (!card || restoringVersion !== null) return;
    setRestoringVersion(version);
    setRevisionsError(null);
    try {
      const { card: restored } = await restoreSeriesCardRevision(seriesId, card.id, version);
      showToast(`已回退到 v${version}，当前为 v${restored.version}`, "success");
      onSaved(restored);
      setTab("edit");
    } catch (caught) {
      setRevisionsError(errorMessage(caught, "回退版本失败，请稍后重试"));
    } finally {
      setRestoringVersion(null);
    }
  }

  async function handleDelete(): Promise<void> {
    if (!card || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await deleteSeriesCard(seriesId, card.id);
      showToast(`已移除共享卡「${card.name}」`, "success");
      onDeleted?.(card.id);
      onClose();
    } catch (caught) {
      setError(errorMessage(caught, "删除共享卡失败，请稍后重试"));
    } finally {
      setDeleting(false);
    }
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== "Enter") return;
    if (isImeEnterBlocked(event)) return;
    event.preventDefault();
    void handleSubmit();
  }

  const maxPosition = books.reduce((max, book) => Math.max(max, book.position), 0);
  const positionOptions = Array.from(
    new Set([0, ...books.map((book) => book.position), form.visibleFromPosition]),
  ).sort((a, b) => a - b);

  return (
    <Modal
      open={open}
      title={card ? `编辑共享卡 · ${card.name}（v${card.version}）` : "新建系列共享资料卡"}
      onClose={onClose}
    >
      {card ? (
        <div className="series-editor-tabs" role="tablist" aria-label="共享卡面板切换">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "edit"}
            className={`series-pill-btn${tab === "edit" ? " is-active" : ""}`}
            onClick={() => setTab("edit")}
          >
            编辑内容
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "revisions"}
            className={`series-pill-btn${tab === "revisions" ? " is-active" : ""}`}
            onClick={() => setTab("revisions")}
          >
            <ClockIcon size="sm" /> 修订历史（最多 {SERIES_LIMITS.maxRevisions} 版）
          </button>
        </div>
      ) : null}

      {tab === "edit" ? (
        <form className="series-editor-form" onSubmit={(event) => void handleSubmit(event)}>
          {error ? (
            <div ref={errorRef} className={`series-alert${conflict ? " series-alert-warn" : ""}`} role="alert">
              <span>
                <WarningIcon size="sm" /> {error}
              </span>
              {conflict && onConflictReload ? (
                <button
                  type="button"
                  className="btn btn-sm btn-outline series-touch-btn"
                  disabled={reloadingConflict}
                  onClick={() => void handleReloadLatest()}
                >
                  <RefreshIcon size="sm" /> {reloadingConflict ? "刷新中…" : "载入最新版"}
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="series-field-row">
            <div className="series-field">
              <label className="series-field-label" htmlFor="series-card-name">
                名称
              </label>
              <input
                id="series-card-name"
                type="text"
                className="series-input"
                value={form.name}
                disabled={saving}
                placeholder="例如：玄天宗 / 林渊"
                onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                onKeyDown={handleInputKeyDown}
              />
            </div>

            <div className="series-field">
              <label className="series-field-label" htmlFor="series-card-category">
                分类（最多 {SERIES_LIMITS.category} 字）
              </label>
              <input
                id="series-card-category"
                type="text"
                className="series-input"
                maxLength={SERIES_LIMITS.category}
                value={form.category}
                disabled={saving}
                placeholder="人物 / 地点 / 规则"
                onChange={(event) => setForm((prev) => ({ ...prev, category: event.target.value }))}
                onKeyDown={handleInputKeyDown}
              />
            </div>
          </div>

          <div className="series-category-pills" aria-label="常用分类快捷填入">
            {QUICK_CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                className={`series-pill-btn${form.category === cat ? " is-active" : ""}`}
                disabled={saving}
                onClick={() => setForm((prev) => ({ ...prev, category: cat }))}
              >
                {cat}
              </button>
            ))}
          </div>

          <div className="series-field-row">
            <div className="series-field">
              <label className="series-field-label" htmlFor="series-card-bring">
                写作资料包带入规则
              </label>
              <select
                id="series-card-bring"
                className="series-select"
                value={form.bring}
                disabled={saving}
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, bring: event.target.value as BringMode }))
                }
              >
                <option value="mentioned">{bringLabel("mentioned")}</option>
                <option value="always">{bringLabel("always")}</option>
                <option value="never">{bringLabel("never")}</option>
              </select>
            </div>

            <div className="series-field">
              <label className="series-field-label" htmlFor="series-card-visible-pos">
                可见起点（防早期书剧透）
              </label>
              {books.length > 0 ? (
                <select
                  id="series-card-visible-pos"
                  className="series-select"
                  value={form.visibleFromPosition}
                  disabled={saving}
                  onChange={(event) =>
                    setForm((prev) => ({
                      ...prev,
                      visibleFromPosition: Number(event.target.value) || 0,
                    }))
                  }
                >
                  {positionOptions.map((pos) => {
                    const matched = books.find((item) => item.position === pos);
                    const label =
                      pos === 0
                        ? "0 · 全部成员书可见"
                        : matched?.bookTitle
                          ? `第 ${pos} 部起可见（《${matched.bookTitle}》及之后）`
                          : `第 ${pos} 部起可见`;
                    return (
                      <option key={pos} value={pos}>
                        {label}
                      </option>
                    );
                  })}
                </select>
              ) : (
                <input
                  id="series-card-visible-pos"
                  type="number"
                  min={0}
                  max={Math.max(99, maxPosition + 10)}
                  className="series-input"
                  value={form.visibleFromPosition}
                  disabled={saving}
                  onChange={(event) =>
                    setForm((prev) => ({
                      ...prev,
                      visibleFromPosition: Math.max(0, Math.floor(Number(event.target.value) || 0)),
                    }))
                  }
                  onKeyDown={handleInputKeyDown}
                />
              )}
              <span className="series-field-hint">
                仅对系列位置 ≥ 此值的成员书投影显示，0 表示全部成员书可见。
              </span>
            </div>
          </div>

          <div className="series-field">
            <label className="series-field-label" htmlFor="series-card-aliases">
              别名（顿号或逗号分隔）
            </label>
            <input
              id="series-card-aliases"
              type="text"
              className="series-input"
              value={form.aliasesText}
              disabled={saving}
              placeholder="例如：阿渊、林师兄"
              onChange={(event) =>
                setForm((prev) => ({ ...prev, aliasesText: event.target.value }))
              }
              onKeyDown={handleInputKeyDown}
            />
          </div>

          <div className="series-field">
            <label className="series-field-label" htmlFor="series-card-summary">
              简介摘要
            </label>
            <textarea
              id="series-card-summary"
              className="series-textarea"
              rows={3}
              value={form.summary}
              disabled={saving}
              placeholder="一两句话概括该设定在系列中的核心作用"
              onChange={(event) => setForm((prev) => ({ ...prev, summary: event.target.value }))}
            />
          </div>

          <div className="series-field">
            <label className="series-field-label" htmlFor="series-card-detail">
              详细设定
            </label>
            <textarea
              id="series-card-detail"
              className="series-textarea"
              rows={5}
              value={form.detail}
              disabled={saving}
              placeholder="补充跨书共用的背景、规则、关系或限制"
              onChange={(event) => setForm((prev) => ({ ...prev, detail: event.target.value }))}
            />
          </div>

          <div className="series-field">
            <div className="series-sidebar-head">
              <span className="series-field-label">自定义字段</span>
              <button
                type="button"
                className="btn btn-sm btn-outline series-touch-btn"
                disabled={saving}
                onClick={() =>
                  setForm((prev) => ({
                    ...prev,
                    fields: [...prev.fields, { label: "", value: "" }],
                  }))
                }
              >
                <PlusIcon size="sm" /> 添加字段
              </button>
            </div>
            {form.fields.length > 0 ? (
              <div className="series-custom-fields">
                {form.fields.map((field, index) => (
                  <div className="series-custom-field-item" key={index}>
                    <input
                      type="text"
                      className="series-input"
                      placeholder="字段名"
                      aria-label={`自定义字段名 ${index + 1}`}
                      value={field.label}
                      disabled={saving}
                      onChange={(event) =>
                        setForm((prev) => ({
                          ...prev,
                          fields: prev.fields.map((item, idx) =>
                            idx === index ? { ...item, label: event.target.value } : item,
                          ),
                        }))
                      }
                      onKeyDown={handleInputKeyDown}
                    />
                    <input
                      type="text"
                      className="series-input"
                      placeholder="字段内容"
                      aria-label={`自定义字段内容 ${index + 1}`}
                      value={field.value}
                      disabled={saving}
                      onChange={(event) =>
                        setForm((prev) => ({
                          ...prev,
                          fields: prev.fields.map((item, idx) =>
                            idx === index ? { ...item, value: event.target.value } : item,
                          ),
                        }))
                      }
                      onKeyDown={handleInputKeyDown}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet series-touch-btn"
                      disabled={saving}
                      onClick={() =>
                        setForm((prev) => ({
                          ...prev,
                          fields: prev.fields.filter((_, idx) => idx !== index),
                        }))
                      }
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          <div className="series-modal-footer">
            {card ? (
              confirmDelete ? (
                <div className="series-card-actions">
                  <button
                    type="button"
                    className="btn btn-danger series-touch-btn"
                    disabled={deleting}
                    onClick={() => void handleDelete()}
                  >
                    {deleting ? "删除中…" : "确认软删"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet series-touch-btn"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-quiet series-touch-btn"
                  disabled={saving}
                  onClick={() => setConfirmDelete(true)}
                >
                  删除此共享卡
                </button>
              )
            ) : (
              <span className="series-field-hint">共享卡仅由你在系列空间维护，AI 不可跨书修改。</span>
            )}
            <div className="series-modal-footer-right">
              <button
                type="button"
                className="btn btn-outline series-touch-btn"
                disabled={saving || deleting}
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="submit"
                className="btn btn-primary series-touch-btn"
                disabled={saving || deleting}
              >
                {saving ? "保存中…" : card ? "保存修改" : "创建共享卡"}
              </button>
            </div>
          </div>
        </form>
      ) : (
        <div className="series-editor-form">
          {revisionsError ? (
            <div ref={revisionsErrorRef} className="series-alert" role="alert">
              <span>{revisionsError}</span>
              <button
                type="button"
                className="btn btn-sm btn-outline series-touch-btn"
                onClick={() => void loadRevisions()}
              >
                重试
              </button>
            </div>
          ) : null}

          {loadingRevisions ? (
            <p className="series-field-hint">正在读取修订历史…</p>
          ) : revisions.length === 0 ? (
            <div className="series-empty">
              <span>暂无历史修订版本（每次保存修改会自动保留上一版快照）。</span>
            </div>
          ) : (
            <div className="series-revisions-list">
              {revisions.map((rev) => (
                <div className="series-revision-item" key={rev.version}>
                  <div className="series-revision-copy">
                    <div className="series-card-badges">
                      <span className="series-badge series-badge-cat">v{rev.version}</span>
                      <span className="series-card-meta">{formatDateTime(rev.savedAt)}</span>
                    </div>
                    <p className="series-card-summary">{snapshotPreview(rev.snapshot)}</p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline series-touch-btn"
                    disabled={restoringVersion !== null}
                    onClick={() => void handleRestore(rev.version)}
                  >
                    {restoringVersion === rev.version ? "回退中…" : "一键回退"}
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="series-modal-footer">
            <span className="series-field-hint">回退会生成新版本号并保留当前内容到修订历史。</span>
            <button
              type="button"
              className="btn btn-outline series-touch-btn"
              onClick={() => setTab("edit")}
            >
              返回编辑
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
