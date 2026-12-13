import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Modal } from "../../components/Modal";
import { CheckIcon, CloseIcon, PlusIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { api, jsonBody } from "../../lib/api";
import "./genres.css";

export type GenreFieldType = "text" | "long-text" | "names" | "number";

export interface GenreTemplateFieldView {
  id: string;
  label: string;
  type: GenreFieldType | string;
}

export interface GenreTemplateView {
  id: string;
  version: number;
  name: string;
  description?: string;
  isBuiltin?: boolean;
  partLabel?: string;
  chapterLabel?: string;
  loreCategories: string[];
  loreFields: Record<string, string[]>;
  characterCategory: string | null;
  framework: {
    partFields: GenreTemplateFieldView[] | null;
    chapterFields: GenreTemplateFieldView[];
  };
  memoryRecords: Array<{ category: string; tracksState: boolean }>;
  setupFields: Array<{ id: string; label: string; type: string }>;
  foreshadowingEnabled?: boolean;
  foreshadowingLabel?: string;
  sourceTrackingEnabled?: boolean;
  defaultChapterWords: number;
}

export interface CorruptGenreDiagnostic {
  id: string;
  name: string;
  error: string;
}

interface FrameworkFieldForm {
  id: string;
  label: string;
  type: GenreFieldType;
}

interface FormState {
  editingId: string | null;
  baseTemplateId: string;
  name: string;
  description: string;
  hasParts: boolean;
  partLabel: string;
  chapterLabel: string;
  loreCategoriesText: string;
  loreFieldsMap: Record<string, string>;
  characterCategory: string;
  partFields: FrameworkFieldForm[];
  chapterFields: FrameworkFieldForm[];
  memoryCategoriesText: string;
  foreshadowingEnabled: boolean;
  foreshadowingLabel: string;
  sourceTrackingEnabled: boolean;
  defaultChapterWords: string;
}

const DEFAULT_PART_FIELDS: FrameworkFieldForm[] = [
  { id: "title", label: "标题", type: "text" },
  { id: "summary", label: "本部讲什么", type: "long-text" },
  { id: "climax", label: "本部高潮与结尾停在哪", type: "long-text" },
];

const DEFAULT_CHAPTER_FIELDS: FrameworkFieldForm[] = [
  { id: "title", label: "标题", type: "text" },
  { id: "outline", label: "必须发生的事", type: "long-text" },
  { id: "emotion", label: "本章情绪走向", type: "text" },
  { id: "characters", label: "出场人物", type: "names" },
];

function normalizeFieldType(value: unknown): GenreFieldType {
  return value === "long-text" || value === "names" || value === "number" ? value : "text";
}

function cloneFields(fields: readonly GenreTemplateFieldView[] | null | undefined, fallback: FrameworkFieldForm[]): FrameworkFieldForm[] {
  if (!fields || fields.length === 0) return fallback.map((item) => ({ ...item }));
  return fields.map((item) => ({
    id: item.id,
    label: item.label,
    type: normalizeFieldType(item.type),
  }));
}

function nextCustomFieldId(prefix: string, existing: FrameworkFieldForm[]): string {
  const taken = new Set(existing.map((item) => item.id));
  let index = existing.length + 1;
  while (taken.has(`${prefix}_${index}`)) index += 1;
  return `${prefix}_${index}`;
}

function parseList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,，、\r\n]+/)) {
    const clean = part.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function loreFieldsToMap(loreFields?: Record<string, string[]>): Record<string, string> {
  if (!loreFields) return {};
  return Object.fromEntries(
    Object.entries(loreFields).map(([category, fields]) => [category, fields.join("、")]),
  );
}

function emptyForm(base?: GenreTemplateView): FormState {
  const defaultCats = base?.loreCategories ?? ["核心设定", "主要人物", "地点与场景"];
  const defaultFields = loreFieldsToMap(base?.loreFields);
  if (!base) {
    defaultFields["核心设定"] = "背景、规则";
    defaultFields["主要人物"] = "身份、动机、关系";
    defaultFields["地点与场景"] = "特征、氛围";
  }
  return {
    editingId: null,
    baseTemplateId: base?.id ?? "novel",
    name: base ? `${base.name}（自用）` : "",
    description: base?.description ?? "",
    hasParts: base ? base.framework.partFields !== null : true,
    partLabel: base?.partLabel ?? "部",
    chapterLabel: base?.chapterLabel ?? "章",
    loreCategoriesText: defaultCats.join("、"),
    loreFieldsMap: defaultFields,
    characterCategory: base?.characterCategory ?? "",
    partFields: cloneFields(base?.framework.partFields, DEFAULT_PART_FIELDS),
    chapterFields: cloneFields(base?.framework.chapterFields, DEFAULT_CHAPTER_FIELDS),
    memoryCategoriesText: (base?.memoryRecords.map((item) => item.category) ?? ["重要事件", "状态变化"]).join("、"),
    foreshadowingEnabled: base?.foreshadowingEnabled ?? true,
    foreshadowingLabel: base?.foreshadowingLabel ?? "线索与呼应",
    sourceTrackingEnabled: base?.sourceTrackingEnabled ?? base?.id === "nonfiction",
    defaultChapterWords: String(base?.defaultChapterWords ?? 2500),
  };
}

function formFromExisting(template: GenreTemplateView): FormState {
  return {
    editingId: template.id,
    baseTemplateId: template.id,
    name: template.name,
    description: template.description ?? "",
    hasParts: template.framework.partFields !== null,
    partLabel: template.partLabel ?? "部",
    chapterLabel: template.chapterLabel ?? "章",
    loreCategoriesText: template.loreCategories.join("、"),
    loreFieldsMap: loreFieldsToMap(template.loreFields),
    characterCategory: template.characterCategory ?? "",
    partFields: cloneFields(template.framework.partFields, DEFAULT_PART_FIELDS),
    chapterFields: cloneFields(template.framework.chapterFields, DEFAULT_CHAPTER_FIELDS),
    memoryCategoriesText: template.memoryRecords.map((item) => item.category).join("、"),
    foreshadowingEnabled: template.foreshadowingEnabled ?? true,
    foreshadowingLabel: template.foreshadowingLabel ?? "线索与呼应",
    sourceTrackingEnabled: template.sourceTrackingEnabled ?? template.id === "nonfiction",
    defaultChapterWords: String(template.defaultChapterWords),
  };
}

export function GenreManagerModal({
  open,
  onClose,
  onChanged,
}: {
  open: boolean;
  onClose: () => void;
  onChanged?: (genres: GenreTemplateView[], selectedId?: string) => void;
}): ReactNode {
  const [genres, setGenres] = useState<GenreTemplateView[]>([]);
  const [corrupt, setCorrupt] = useState<CorruptGenreDiagnostic[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const { showToast } = useToast();

  async function refresh(selectedId?: string): Promise<void> {
    setLoading(true);
    setError(null);
    try {
      const data = await api<{ genres: GenreTemplateView[]; corrupt?: CorruptGenreDiagnostic[] }>("/api/genres");
      setGenres(data.genres);
      setCorrupt(data.corrupt ?? []);
      onChanged?.(data.genres, selectedId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "文体模板列表读不了，请重试");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) {
      setForm(null);
      setError(null);
      return;
    }
    void refresh();

  }, [open]);

  const parsedLoreCategories = form ? parseList(form.loreCategoriesText) : [];
  const parsedMemoryCategories = form ? parseList(form.memoryCategoriesText) : [];

  function updateFrameworkField(
    scope: "partFields" | "chapterFields",
    index: number,
    patch: Partial<FrameworkFieldForm>,
  ): void {
    setForm((prev) => prev ? {
      ...prev,
      [scope]: prev[scope].map((item, idx) => idx === index ? { ...item, ...patch } : item),
    } : prev);
  }

  function addFrameworkField(scope: "partFields" | "chapterFields"): void {
    const prefix = scope === "partFields" ? "part_field" : "chapter_field";
    setForm((prev) => prev ? {
      ...prev,
      [scope]: [...prev[scope], { id: nextCustomFieldId(prefix, prev[scope]), label: "", type: "text" }],
    } : prev);
  }

  function removeFrameworkField(scope: "partFields" | "chapterFields", index: number): void {
    setForm((prev) => prev ? {
      ...prev,
      [scope]: prev[scope].filter((item, idx) => idx !== index || item.id === "title"),
    } : prev);
  }

  async function submitForm(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!form || busy) return;
    if (!form.name.trim()) {
      setError("请填写文体名称");
      return;
    }
    if (parsedLoreCategories.length === 0) {
      setError("请至少填写 1 个资料卡类别");
      return;
    }
    if (parsedMemoryCategories.length === 0) {
      setError("请至少填写 1 个记忆类别");
      return;
    }
    const cleanChapterFields = form.chapterFields
      .map((item) => ({ id: item.id, label: item.label.trim(), type: item.type }))
      .filter((item) => item.label.length > 0);
    if (cleanChapterFields.length === 0) {
      setError("请至少保留 1 个单节框架字段");
      return;
    }
    const cleanPartFields = form.partFields
      .map((item) => ({ id: item.id, label: item.label.trim(), type: item.type }))
      .filter((item) => item.label.length > 0);
    if (form.hasParts && cleanPartFields.length === 0) {
      setError("请至少保留 1 个分部框架字段");
      return;
    }
    const words = Number(form.defaultChapterWords);
    if (!Number.isFinite(words) || words < 100 || words > 50000) {
      setError("默认单章目标字数请填 100 到 50000 之间");
      return;
    }

    const loreFields: Record<string, string[]> = {};
    for (const cat of parsedLoreCategories) {
      const parsed = parseList(form.loreFieldsMap[cat] ?? "");
      if (parsed.length > 0) loreFields[cat] = parsed;
    }

    setBusy(true);
    setError(null);
    try {
      const payload = {
        name: form.name.trim(),
        description: form.description.trim(),
        hasParts: form.hasParts,
        ...(form.hasParts ? { partLabel: form.partLabel.trim() || "部" } : {}),
        chapterLabel: form.chapterLabel.trim() || "章",
        loreCategories: parsedLoreCategories,
        loreFields,
        characterCategory:
          form.characterCategory && parsedLoreCategories.includes(form.characterCategory)
            ? form.characterCategory
            : null,
        framework: {
          partFields: form.hasParts ? cleanPartFields : null,
          chapterFields: cleanChapterFields,
        },
        memoryRecords: parsedMemoryCategories.map((category) => ({ category, tracksState: true })),
        foreshadowingEnabled: form.foreshadowingEnabled,
        foreshadowingLabel: form.foreshadowingLabel.trim() || "线索与呼应",
        sourceTrackingEnabled: form.sourceTrackingEnabled,
        defaultChapterWords: Math.round(words),
        baseTemplateId: form.baseTemplateId,
      };
      const result = await api<{ genre: GenreTemplateView }>(
        form.editingId ? `/api/genres/${form.editingId}` : "/api/genres",
        {
          method: form.editingId ? "PUT" : "POST",
          body: jsonBody(payload),
        },
      );
      showToast(form.editingId ? `已更新自定义文体「${result.genre.name}」` : `已创建自定义文体「${result.genre.name}」`, "success");
      setForm(null);
      await refresh(result.genre.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存自定义文体失败，请再试一次");
    } finally {
      setBusy(false);
    }
  }

  async function removeGenre(id: string, name: string): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api(`/api/genres/${id}`, { method: "DELETE" });
      showToast(`已删除「${name}」，已建旧书仍保留原模板快照`, "success");
      await refresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "删除失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }

  const chapterUnitName = form?.chapterLabel.trim() || "章";
  const partUnitName = form?.partLabel.trim() || "部";

  return (
    <Modal open={open} title={form ? (form.editingId ? "编辑自定义文体" : "新建自定义文体") : "管理文体模板"} onClose={onClose}>
      <div className="stack">
        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <span>{error}</span>
          </div>
        ) : null}

        {corrupt.map((item) => (
          <div className="alert alert-warning" role="status" key={item.id}>
            <WarningIcon size="md" className="alert-icon" />
            <div className="stack-sm">
              <span>自定义文体「{item.name}」：{item.error}</span>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                disabled={busy}
                onClick={() => void removeGenre(item.id, item.name)}
              >
                清理这条损坏模板
              </button>
            </div>
          </div>
        ))}

        {form ? (
          <form className="genre-manager-form" onSubmit={(event) => void submitForm(event)}>
            <label className="field">
              <span className="label">文体名称</span>
              <input
                className="input"
                value={form.name}
                maxLength={40}
                onChange={(event) => setForm((prev) => prev ? { ...prev, name: event.target.value } : prev)}
                placeholder="例如：播客文稿、田野手记"
                required
              />
            </label>
            <label className="field">
              <span className="label">文体说明（选填）</span>
              <input
                className="input"
                value={form.description}
                maxLength={140}
                onChange={(event) => setForm((prev) => prev ? { ...prev, description: event.target.value } : prev)}
                placeholder="简单写写这套模板适合写什么"
              />
            </label>
            <div className="genre-manager-grid">
              <label className="genre-manager-check">
                <input
                  type="checkbox"
                  checked={form.hasParts}
                  onChange={(event) => setForm((prev) => prev ? { ...prev, hasParts: event.target.checked } : prev)}
                />
                <span>框架分「{partUnitName} / {chapterUnitName}」两级</span>
              </label>
              <label className="field">
                <span className="label">默认每节目标字数</span>
                <input
                  className="input"
                  type="number"
                  min={100}
                  max={50000}
                  value={form.defaultChapterWords}
                  onChange={(event) => setForm((prev) => prev ? { ...prev, defaultChapterWords: event.target.value } : prev)}
                />
              </label>
              <label className="genre-manager-check">
                <input
                  type="checkbox"
                  checked={form.foreshadowingEnabled}
                  onChange={(event) => setForm((prev) => prev ? { ...prev, foreshadowingEnabled: event.target.checked } : prev)}
                />
                <span>启用伏笔 / 前后呼应追踪</span>
              </label>
              <label className="genre-manager-check">
                <input
                  type="checkbox"
                  checked={form.sourceTrackingEnabled}
                  onChange={(event) => setForm((prev) => prev ? { ...prev, sourceTrackingEnabled: event.target.checked } : prev)}
                />
                <span>启用纪实信源台账与推测标注</span>
              </label>
              <label className="field">
                <span className="label">伏笔呼应术语名称</span>
                <input
                  className="input"
                  maxLength={16}
                  value={form.foreshadowingLabel}
                  onChange={(event) => setForm((prev) => prev ? { ...prev, foreshadowingLabel: event.target.value } : prev)}
                  placeholder="线索与呼应"
                />
              </label>
              {form.hasParts ? (
                <label className="field">
                  <span className="label">分部层级名称（如：部、辑、卷）</span>
                  <input
                    className="input"
                    value={form.partLabel}
                    maxLength={10}
                    onChange={(event) => setForm((prev) => prev ? { ...prev, partLabel: event.target.value } : prev)}
                    placeholder="部"
                  />
                </label>
              ) : null}
              <label className="field">
                <span className="label">单节层级名称（如：章、篇、节、则）</span>
                <input
                  className="input"
                  value={form.chapterLabel}
                  maxLength={10}
                  onChange={(event) => setForm((prev) => prev ? { ...prev, chapterLabel: event.target.value } : prev)}
                  placeholder="章"
                />
              </label>
            </div>

            <label className="field">
              <span className="label">资料卡类别（用顿号或逗号分隔）</span>
              <input
                className="input"
                value={form.loreCategoriesText}
                onChange={(event) => setForm((prev) => prev ? { ...prev, loreCategoriesText: event.target.value } : prev)}
                placeholder="例如：核心观点、受访者、背景材料"
              />
              {parsedLoreCategories.length ? (
                <div className="genre-manager-chips">
                  {parsedLoreCategories.map((cat) => <span className="chip chip-tight" key={cat}>{cat}</span>)}
                </div>
              ) : null}
            </label>

            {parsedLoreCategories.length > 0 ? (
              <div className="genre-manager-subsection">
                <span className="label">各资料类别字段（用顿号或逗号分隔，留空按默认）</span>
                {parsedLoreCategories.map((cat) => (
                  <label className="field" key={cat}>
                    <span className="label-note">「{cat}」字段</span>
                    <input
                      className="input"
                      aria-label={`资料类别「${cat}」字段`}
                      value={form.loreFieldsMap[cat] ?? ""}
                      onChange={(event) => {
                        const val = event.target.value;
                        setForm((prev) => prev ? {
                          ...prev,
                          loreFieldsMap: { ...prev.loreFieldsMap, [cat]: val },
                        } : prev);
                      }}
                      placeholder="例如：概要、细节"
                    />
                  </label>
                ))}
              </div>
            ) : null}

            <label className="field">
              <span className="label">人物主类别（用于 AI 初稿与出场人物提示）</span>
              <select
                className="select"
                value={form.characterCategory}
                onChange={(event) => setForm((prev) => prev ? { ...prev, characterCategory: event.target.value } : prev)}
              >
                <option value="">不限定人物类别</option>
                {parsedLoreCategories.map((cat) => <option key={cat} value={cat}>{cat}</option>)}
              </select>
            </label>

            {form.hasParts ? (
              <div className="genre-manager-subsection">
                <div className="genre-manager-subhead">
                  <span className="label">「{partUnitName}」框架字段</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => addFrameworkField("partFields")}
                    disabled={form.partFields.length >= 12}
                  >
                    <PlusIcon size="sm" />
                    添加{partUnitName}字段
                  </button>
                </div>
                {form.partFields.map((field, index) => (
                  <div className="genre-field-row" key={`${field.id}-${index}`}>
                    <input
                      className="input genre-field-row-label"
                      aria-label={`分部字段 ${index + 1} 名称`}
                      value={field.label}
                      maxLength={30}
                      placeholder="字段显示名称"
                      onChange={(event) => updateFrameworkField("partFields", index, { label: event.target.value })}
                    />
                    <select
                      className="select genre-field-row-type"
                      aria-label={`分部字段 ${index + 1} 类型`}
                      value={field.type}
                      disabled={field.id === "title"}
                      onChange={(event) => updateFrameworkField("partFields", index, { type: normalizeFieldType(event.target.value) })}
                    >
                      <option value="text">短文本</option>
                      <option value="long-text">长文本</option>
                      <option value="names">名单</option>
                      <option value="number">数字</option>
                    </select>
                    {field.id !== "title" ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet genre-field-remove"
                        aria-label={`删除分部字段 ${field.label || index + 1}`}
                        onClick={() => removeFrameworkField("partFields", index)}
                      >
                        <CloseIcon size="sm" />
                      </button>
                    ) : <span className="genre-field-lock hint">必填</span>}
                  </div>
                ))}
              </div>
            ) : null}

            <div className="genre-manager-subsection">
              <div className="genre-manager-subhead">
                <span className="label">「{chapterUnitName}」框架字段</span>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => addFrameworkField("chapterFields")}
                  disabled={form.chapterFields.length >= 12}
                >
                  <PlusIcon size="sm" />
                  添加{chapterUnitName}字段
                </button>
              </div>
              {form.chapterFields.map((field, index) => (
                <div className="genre-field-row" key={`${field.id}-${index}`}>
                  <input
                    className="input genre-field-row-label"
                    aria-label={`单节字段 ${index + 1} 名称`}
                    value={field.label}
                    maxLength={30}
                    placeholder="字段显示名称"
                    onChange={(event) => updateFrameworkField("chapterFields", index, { label: event.target.value })}
                  />
                  <select
                    className="select genre-field-row-type"
                    aria-label={`单节字段 ${index + 1} 类型`}
                    value={field.type}
                    disabled={field.id === "title"}
                    onChange={(event) => updateFrameworkField("chapterFields", index, { type: normalizeFieldType(event.target.value) })}
                  >
                    <option value="text">短文本</option>
                    <option value="long-text">长文本</option>
                    <option value="names">名单</option>
                    <option value="number">数字</option>
                  </select>
                  {field.id !== "title" ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet genre-field-remove"
                      aria-label={`删除单节字段 ${field.label || index + 1}`}
                      onClick={() => removeFrameworkField("chapterFields", index)}
                    >
                      <CloseIcon size="sm" />
                    </button>
                  ) : <span className="genre-field-lock hint">必填</span>}
                </div>
              ))}
            </div>

            <label className="field">
              <span className="label">记忆本类别（用顿号或逗号分隔）</span>
              <input
                className="input"
                value={form.memoryCategoriesText}
                onChange={(event) => setForm((prev) => prev ? { ...prev, memoryCategoriesText: event.target.value } : prev)}
                placeholder="例如：事实核查、状态变化、关键约定"
              />
            </label>
            <div className="modal-actions">
              <button type="button" className="btn btn-quiet" onClick={() => setForm(null)} disabled={busy}>
                返回列表
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                <CheckIcon size="md" />
                {busy ? "正在保存…" : "保存文体模板"}
              </button>
            </div>
          </form>
        ) : (
          <div className="stack">
            <div className="row row-wrap">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setForm(emptyForm(genres[0]))}
                disabled={busy}
              >
                <PlusIcon size="md" />
                新建自定义文体
              </button>
              <span className="hint">改或删自定义文体时，已建旧书继续使用建书当刻的模板快照。</span>
            </div>
            {loading ? <p className="hint">正在读取文体模板…</p> : (
              <div className="genre-manager-list">
                {genres.map((item) => {
                  const builtin = item.isBuiltin !== false;
                  return (
                    <article className="genre-manager-item" key={item.id}>
                      <div className="genre-manager-item-head">
                        <span className="genre-manager-item-title">{item.name}</span>
                        <span className="chip chip-tight">{builtin ? "内置" : `自定义 v${item.version}`}</span>
                        <span className="chip chip-tight">
                          {item.framework.partFields ? `${item.partLabel ?? "部"} / ${item.chapterLabel ?? "章"}` : `单层${item.chapterLabel ?? "篇"}`}
                        </span>
                      </div>
                      {item.description ? <p className="genre-manager-item-meta">{item.description}</p> : null}
                      <p className="genre-manager-item-meta">
                        资料：{item.loreCategories.join("、")} · 记忆：{item.memoryRecords.map((m) => m.category).join("、")}
                      </p>
                      <div className="genre-manager-actions">
                        {builtin ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => setForm(emptyForm(item))}
                            disabled={busy}
                          >
                            基于此另建
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline"
                              onClick={() => setForm(formFromExisting(item))}
                              disabled={busy}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-quiet"
                              onClick={() => void removeGenre(item.id, item.name)}
                              disabled={busy}
                            >
                              删除
                            </button>
                          </>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
