import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import type {
  SourceAnnotationItem,
  SourceAnnotationKind,
  SourceKind,
  SourceRecord,
  SourcesListResponse,
} from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { CheckIcon, CloseIcon, FileTextIcon, PenIcon, PlusIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { ActionGuard } from "../../lib/action-guard";
import { api, errorMessage, jsonBody } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import "./sources.css";

export interface SourcesPanelModalProps {
  open: boolean;
  bookId: string;
  chapterId?: string | null;
  onClose: () => void;
  onChanged?: () => void;
}

type MainTab = "sources" | "annotations";
type SourceKindFilter = "all" | SourceKind;
type AnnotationKindFilter = "all" | SourceAnnotationKind;
type Reliability = SourceRecord["reliability"];

const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  interview: "采访",
  doc: "文档",
  note: "笔记",
  archive: "档案",
};

const SOURCE_KIND_FILTERS: ReadonlyArray<{ value: SourceKindFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "interview", label: "采访" },
  { value: "doc", label: "文档" },
  { value: "note", label: "笔记" },
  { value: "archive", label: "档案" },
];

const RELIABILITY_META: Record<Reliability, { label: string; chipClass: string }> = {
  verified: { label: "已核实", chipClass: "chip-success" },
  secondary: { label: "二手转述", chipClass: "chip-warning" },
  unverified: { label: "待核实", chipClass: "chip-danger" },
};

interface SourceDraftForm {
  editingId: string | null;
  version: number | null;
  title: string;
  kind: SourceKind;
  reliability: Reliability;
  origin: string;
  occurredAt: string;
  summary: string;
  content: string;
  tagsText: string;
}

const EMPTY_SOURCE_FORM: SourceDraftForm = {
  editingId: null,
  version: null,
  title: "",
  kind: "interview",
  reliability: "verified",
  origin: "",
  occurredAt: "",
  summary: "",
  content: "",
  tagsText: "",
};

export function SourcesPanelModal({
  open,
  bookId,
  chapterId,
  onClose,
  onChanged,
}: SourcesPanelModalProps): ReactNode {
  const { showToast } = useToast();
  const [tab, setTab] = useState<MainTab>("sources");
  const [data, setData] = useState<SourcesListResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [sourceKindFilter, setSourceKindFilter] = useState<SourceKindFilter>("all");
  const [showSourceForm, setShowSourceForm] = useState(false);
  const [sourceForm, setSourceForm] = useState<SourceDraftForm>(EMPTY_SOURCE_FORM);
  const [confirmDeleteSourceId, setConfirmDeleteSourceId] = useState<string | null>(null);

  const [onlyCurrentChapter, setOnlyCurrentChapter] = useState(Boolean(chapterId));
  const [annKindFilter, setAnnKindFilter] = useState<AnnotationKindFilter>("all");
  const [showAnnForm, setShowAnnForm] = useState(false);
  const [annKind, setAnnKind] = useState<SourceAnnotationKind>("citation");
  const [annSourceId, setAnnSourceId] = useState("");
  const [annQuote, setAnnQuote] = useState("");
  const [annNote, setAnnNote] = useState("");
  const [confirmDeleteAnnId, setConfirmDeleteAnnId] = useState<string | null>(null);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const guard = useMemo(() => new ActionGuard(undefined, 250), []);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      guard.invalidate("sources-action");
    };
  }, [guard]);

  useEffect(() => {
    setOnlyCurrentChapter(Boolean(chapterId));
  }, [chapterId]);

  const loadSources = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<SourcesListResponse>(`/api/books/${encodeURIComponent(bookId)}/sources`, { signal });
      if (!mountedRef.current || signal?.aborted) return;
      setData(result);
    } catch (caught: unknown) {
      if (signal?.aborted || (caught instanceof DOMException && caught.name === "AbortError")) return;
      if (!mountedRef.current) return;
      setError(errorMessage(caught, "信源台账读不了，请稍后再试"));
    } finally {
      if (mountedRef.current && !signal?.aborted) {
        setLoading(false);
      }
    }
  }, [bookId]);

  useEffect(() => {
    if (!open) {
      setShowSourceForm(false);
      setShowAnnForm(false);
      setConfirmDeleteSourceId(null);
      setConfirmDeleteAnnId(null);
      guard.invalidate("sources-action");
      return;
    }
    const controller = new AbortController();
    void loadSources(controller.signal);
    return () => controller.abort();
  }, [open, loadSources, guard]);

  function openCreateSource(): void {
    setSourceForm(EMPTY_SOURCE_FORM);
    setShowSourceForm(true);
    setConfirmDeleteSourceId(null);
  }

  function openEditSource(source: SourceRecord): void {
    setSourceForm({
      editingId: source.id,
      version: source.version,
      title: source.title,
      kind: source.kind,
      reliability: source.reliability,
      origin: source.origin,
      occurredAt: source.occurredAt,
      summary: source.summary,
      content: source.content,
      tagsText: source.tags.join("，"),
    });
    setShowSourceForm(true);
    setConfirmDeleteSourceId(null);
  }

  async function submitSourceForm(event: FormEvent): Promise<void> {
    event.preventDefault();
    const title = sourceForm.title.trim();
    if (!title) {
      setError("请填写素材标题");
      return;
    }
    const objectId = sourceForm.editingId ? `edit:${sourceForm.editingId}` : "create-source";
    const round = guard.begin({ scope: "sources-action", objectId });
    if (!round) return;
    setBusyKey(objectId);
    setError(null);
    const tags = sourceForm.tagsText
      .split(/[,，\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    const payload = {
      title,
      kind: sourceForm.kind,
      reliability: sourceForm.reliability,
      origin: sourceForm.origin.trim(),
      occurredAt: sourceForm.occurredAt.trim(),
      summary: sourceForm.summary.trim(),
      content: sourceForm.content.trim(),
      tags,
      ...(sourceForm.version !== null ? { version: sourceForm.version } : {}),
    };
    try {
      if (sourceForm.editingId) {
        await api<{ source: SourceRecord }>(
          `/api/books/${encodeURIComponent(bookId)}/sources/${encodeURIComponent(sourceForm.editingId)}`,
          { method: "PUT", body: jsonBody(payload) },
        );
        if (!mountedRef.current || !guard.isCurrent(round)) return;
        showToast(`已更新素材「${title}」`, "success");
      } else {
        await api<{ source: SourceRecord }>(
          `/api/books/${encodeURIComponent(bookId)}/sources`,
          { method: "POST", body: jsonBody(payload) },
        );
        if (!mountedRef.current || !guard.isCurrent(round)) return;
        showToast(`已新增素材「${title}」`, "success");
      }
      setShowSourceForm(false);
      setSourceForm(EMPTY_SOURCE_FORM);
      await loadSources();
      onChanged?.();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "保存原始素材失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function deleteSourceById(sourceId: string, label: string, event: MouseEvent<HTMLButtonElement>): Promise<void> {
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const round = guard.begin({ scope: "sources-action", objectId: `del-source:${sourceId}` }, pointer);
    if (!round) return;
    setBusyKey(`del-source:${sourceId}`);
    setError(null);
    try {
      await api<{ ok: boolean }>(
        `/api/books/${encodeURIComponent(bookId)}/sources/${encodeURIComponent(sourceId)}`,
        { method: "DELETE" },
      );
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setConfirmDeleteSourceId(null);
      showToast(`已删除素材「${label}」`, "info");
      await loadSources();
      onChanged?.();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "删除素材失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function submitAnnotationForm(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!chapterId) {
      setError("请先在写作室或阅读模式打开具体章节，再新增正文出处标注");
      return;
    }
    const quote = annQuote.trim();
    if (!quote) {
      setError("请填写对应的正文引文");
      return;
    }
    const round = guard.begin({ scope: "sources-action", objectId: "create-ann" });
    if (!round) return;
    setBusyKey("create-ann");
    setError(null);
    const linked = (data?.sources ?? []).find((s) => s.id === annSourceId) ?? null;
    try {
      await api<{ annotation: SourceAnnotationItem }>(
        `/api/books/${encodeURIComponent(bookId)}/sources/annotations`,
        {
          method: "POST",
          body: jsonBody({
            chapterId,
            kind: annKind,
            sourceId: linked?.id ?? null,
            sourceTitle: linked?.title ?? null,
            quote,
            before: "",
            after: "",
            note: annNote.trim(),
            confirmed: annKind === "citation",
          }),
        },
      );
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setShowAnnForm(false);
      setAnnQuote("");
      setAnnNote("");
      setAnnSourceId("");
      showToast(annKind === "citation" ? "已记录信源出处" : "已记录 AI 推测（待核实）", "success");
      await loadSources();
      onChanged?.();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "新增标注失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function updateAnnotationItem(
    item: SourceAnnotationItem,
    patch: { kind?: SourceAnnotationKind; confirmed?: boolean },
    toastText: string,
    event: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const key = `upd-ann:${item.id}`;
    const round = guard.begin({ scope: "sources-action", objectId: key }, pointer);
    if (!round) return;
    setBusyKey(key);
    setError(null);
    try {
      await api<{ annotation: SourceAnnotationItem }>(
        `/api/books/${encodeURIComponent(bookId)}/sources/annotations/${encodeURIComponent(item.id)}`,
        { method: "PUT", body: jsonBody(patch) },
      );
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      showToast(toastText, "success");
      await loadSources();
      onChanged?.();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "更新标注失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusyKey(null);
    }
  }

  async function deleteAnnotationById(annotationId: string, event: MouseEvent<HTMLButtonElement>): Promise<void> {
    const pointer = event.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined;
    const key = `del-ann:${annotationId}`;
    const round = guard.begin({ scope: "sources-action", objectId: key }, pointer);
    if (!round) return;
    setBusyKey(key);
    setError(null);
    try {
      await api<{ ok: boolean }>(
        `/api/books/${encodeURIComponent(bookId)}/sources/annotations/${encodeURIComponent(annotationId)}`,
        { method: "DELETE" },
      );
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setConfirmDeleteAnnId(null);
      showToast("已删除该条出处标注", "info");
      await loadSources();
      onChanged?.();
    } catch (caught: unknown) {
      if (!mountedRef.current || !guard.isCurrent(round)) return;
      setError(errorMessage(caught, "删除标注失败，请稍后再试"));
    } finally {
      guard.finish(round);
      if (mountedRef.current) setBusyKey(null);
    }
  }

  const allSources = data?.sources ?? [];
  const corruptSources = data?.corruptSources ?? [];
  const filteredSources = sourceKindFilter === "all"
    ? allSources
    : allSources.filter((item) => item.kind === sourceKindFilter);

  const allAnnotations = data?.annotations ?? [];
  const corruptAnnotations = data?.corruptAnnotations ?? [];
  const filteredAnnotations = allAnnotations.filter((item) => {
    if (onlyCurrentChapter && chapterId && item.chapterId !== chapterId) return false;
    if (annKindFilter !== "all" && item.kind !== annKindFilter) return false;
    return true;
  });

  return (
    <Modal open={open} title="原始素材与出处台账" onClose={onClose}>
      <div className="sources-modal-body">
        <div className="sources-main-tabs" role="tablist" aria-label="信源台账分类">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "sources"}
            className={`btn btn-sm btn-outline sources-tab-btn${tab === "sources" ? " is-active" : ""}`}
            onClick={() => setTab("sources")}
          >
            <FileTextIcon size="sm" />
            原始素材（{allSources.length}）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "annotations"}
            className={`btn btn-sm btn-outline sources-tab-btn${tab === "annotations" ? " is-active" : ""}`}
            onClick={() => setTab("annotations")}
          >
            <CheckIcon size="sm" />
            正文出处与推测（{allAnnotations.length}）
          </button>
        </div>

        {data && !data.enabled ? (
          <div className="alert alert-warning" role="status">
            <WarningIcon size="md" className="alert-icon" />
            <span>当前文体默认未启用信源跟踪，你仍可在此保存原始素材或记录正文出处。</span>
          </div>
        ) : null}

        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <div className="stack-xs">
              <span>{error}</span>
              <div>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => void loadSources()}
                  disabled={loading}
                >
                  <RefreshIcon size="sm" />
                  重新加载
                </button>
              </div>
            </div>
          </div>
        ) : null}

        {loading && !data ? (
          <div className="stack-sm" aria-label="正在加载信源台账">
            <div className="skeleton skeleton-xs" />
            <div className="skeleton skeleton-xs" />
          </div>
        ) : tab === "sources" ? (
          <div className="stack">
            <div className="sources-toolbar">
              <div className="sources-filters" role="group" aria-label="按素材类型筛选">
                {SOURCE_KIND_FILTERS.map((f) => (
                  <button
                    key={f.value}
                    type="button"
                    className={`btn btn-sm btn-outline sources-tab-btn${sourceKindFilter === f.value ? " is-active" : ""}`}
                    onClick={() => setSourceKindFilter(f.value)}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => (showSourceForm && !sourceForm.editingId ? setShowSourceForm(false) : openCreateSource())}
                disabled={busyKey !== null}
              >
                <PlusIcon size="sm" />
                {showSourceForm && !sourceForm.editingId ? "收起表单" : "新增素材"}
              </button>
            </div>

            {showSourceForm ? (
              <form className="sources-form-card" onSubmit={(event) => void submitSourceForm(event)}>
                <div className="sources-form-grid">
                  <label className="field span-2">
                    <span className="label">素材标题 *</span>
                    <input
                      className="input"
                      value={sourceForm.title}
                      onChange={(e) => setSourceForm((prev) => ({ ...prev, title: e.target.value }))}
                      placeholder="例如：2024 年 3 月受访人林某口述记录"
                      required
                    />
                  </label>
                  <label className="field">
                    <span className="label">素材类型</span>
                    <select
                      className="select"
                      value={sourceForm.kind}
                      onChange={(e) => setSourceForm((prev) => ({ ...prev, kind: e.target.value as SourceKind }))}
                    >
                      <option value="interview">采访</option>
                      <option value="doc">文档</option>
                      <option value="note">笔记</option>
                      <option value="archive">档案</option>
                    </select>
                  </label>
                  <label className="field">
                    <span className="label">可信度</span>
                    <select
                      className="select"
                      value={sourceForm.reliability}
                      onChange={(e) =>
                        setSourceForm((prev) => ({ ...prev, reliability: e.target.value as Reliability }))
                      }
                    >
                      <option value="verified">已核实（一手/权威）</option>
                      <option value="secondary">二手转述</option>
                      <option value="unverified">待核实</option>
                    </select>
                  </label>
                  <label className="field">
                    <span className="label">出处渠道</span>
                    <input
                      className="input"
                      value={sourceForm.origin}
                      onChange={(e) => setSourceForm((prev) => ({ ...prev, origin: e.target.value }))}
                      placeholder="例如：档案馆卷宗 / 电话采访"
                    />
                  </label>
                  <label className="field">
                    <span className="label">发生/记录时间</span>
                    <input
                      className="input"
                      value={sourceForm.occurredAt}
                      onChange={(e) => setSourceForm((prev) => ({ ...prev, occurredAt: e.target.value }))}
                      placeholder="例如：1998-06 / 2024 年春"
                    />
                  </label>
                  <label className="field span-2">
                    <span className="label">标签（逗号或空格分隔）</span>
                    <input
                      className="input"
                      value={sourceForm.tagsText}
                      onChange={(e) => setSourceForm((prev) => ({ ...prev, tagsText: e.target.value }))}
                      placeholder="例如：关键证人，时间线"
                    />
                  </label>
                  <label className="field span-2">
                    <span className="label">一句话摘要</span>
                    <input
                      className="input"
                      value={sourceForm.summary}
                      onChange={(e) => setSourceForm((prev) => ({ ...prev, summary: e.target.value }))}
                      placeholder="这份材料证明了什么核心事实？"
                    />
                  </label>
                  <label className="field span-2">
                    <span className="label">原始材料正文</span>
                    <textarea
                      className="textarea"
                      value={sourceForm.content}
                      onChange={(e) => setSourceForm((prev) => ({ ...prev, content: e.target.value }))}
                      placeholder="粘贴采访原话、档案摘录或核对笔记…"
                    />
                  </label>
                </div>
                <div className="sources-form-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => {
                      setShowSourceForm(false);
                      setSourceForm(EMPTY_SOURCE_FORM);
                    }}
                    disabled={busyKey !== null}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="btn btn-sm btn-primary"
                    disabled={busyKey !== null}
                  >
                    <CheckIcon size="sm" />
                    {sourceForm.editingId ? "保存修改" : "保存素材"}
                  </button>
                </div>
              </form>
            ) : null}

            {filteredSources.length === 0 ? (
              <p className="hint">还没有符合条件的原始素材，点击上方“新增素材”开始整理。</p>
            ) : (
              <ul className="sources-list" aria-label="原始素材列表">
                {filteredSources.map((source) => {
                  const rel = RELIABILITY_META[source.reliability];
                  const isConfirming = confirmDeleteSourceId === source.id;
                  return (
                    <li key={source.id} className="source-card">
                      <div className="source-card-head">
                        <span className="chip chip-accent">{SOURCE_KIND_LABELS[source.kind]}</span>
                        <span className={`chip ${rel.chipClass}`}>{rel.label}</span>
                        <span className="source-card-title">{source.title}</span>
                      </div>
                      {source.summary ? <p className="source-card-summary">{source.summary}</p> : null}
                      <div className="source-card-meta">
                        {source.origin ? <span>渠道：{source.origin}</span> : null}
                        {source.occurredAt ? <span>时间：{source.occurredAt}</span> : null}
                        <span>更新于 {formatDateTime(source.updatedAt)}</span>
                      </div>
                      {source.tags.length > 0 ? (
                        <div className="source-bar-badges">
                          {source.tags.map((tag) => (
                            <span key={tag} className="chip">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {isConfirming ? (
                        <div className="source-confirm-inline" role="region" aria-label="确认删除素材">
                          <span>确认删除素材「{source.title}」吗？</span>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={(event) => void deleteSourceById(source.id, source.title, event)}
                            disabled={busyKey !== null}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => setConfirmDeleteSourceId(null)}
                            disabled={busyKey !== null}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div className="source-card-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => openEditSource(source)}
                            disabled={busyKey !== null}
                          >
                            <PenIcon size="sm" />
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => setConfirmDeleteSourceId(source.id)}
                            disabled={busyKey !== null}
                          >
                            <CloseIcon size="sm" />
                            删除
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {corruptSources.length > 0 ? (
              <section className="sources-corrupt-block" aria-label="损坏的素材文件">
                <div className="error-text">
                  <WarningIcon size="md" />
                  <span>以下原始素材文件已损坏并隔离，不影响其余正常素材（{corruptSources.length} 条）</span>
                </div>
                <ul className="sources-list">
                  {corruptSources.map((record) => {
                    const isConfirming = confirmDeleteSourceId === record.id;
                    return (
                      <li key={record.id} className="source-card source-card-corrupt">
                        <div className="source-card-head">
                          <span className="chip chip-danger">素材损坏</span>
                          <span className="source-card-title">{record.id}</span>
                        </div>
                        <p className="source-card-summary">原因：{record.reason}</p>
                        {record.raw ? (
                          <details className="raw-preview-details">
                            <summary>查看原始内容预览</summary>
                            <pre className="raw-output-preview">{record.raw}</pre>
                          </details>
                        ) : null}
                        {isConfirming ? (
                          <div className="source-confirm-inline">
                            <span>确认清理损坏素材「{record.id}」？</span>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={(event) => void deleteSourceById(record.id, record.id, event)}
                              disabled={busyKey !== null}
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline"
                              onClick={() => setConfirmDeleteSourceId(null)}
                              disabled={busyKey !== null}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <div className="source-card-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => setConfirmDeleteSourceId(record.id)}
                              disabled={busyKey !== null}
                            >
                              <CloseIcon size="sm" />
                              删除损坏条目
                            </button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            ) : null}
          </div>
        ) : (
          <div className="stack">
            <div className="sources-toolbar">
              <div className="sources-filters" role="group" aria-label="筛选正文出处与推测">
                {chapterId ? (
                  <button
                    type="button"
                    className={`btn btn-sm btn-outline sources-tab-btn${onlyCurrentChapter ? " is-active" : ""}`}
                    onClick={() => setOnlyCurrentChapter((prev) => !prev)}
                  >
                    {onlyCurrentChapter ? "仅当前章" : "全部章节"}
                  </button>
                ) : null}
                {(
                  [
                    { value: "all", label: "全部类型" },
                    { value: "citation", label: "信源出处" },
                    { value: "speculation", label: "AI 推测" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    className={`btn btn-sm btn-outline sources-tab-btn${annKindFilter === item.value ? " is-active" : ""}`}
                    onClick={() => setAnnKindFilter(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => setShowAnnForm((prev) => !prev)}
                disabled={!chapterId || busyKey !== null}
                title={!chapterId ? "打开具体章节后可新增标注" : undefined}
              >
                <PlusIcon size="sm" />
                {showAnnForm ? "收起表单" : "新增出处 / 推测"}
              </button>
            </div>

            {!chapterId ? (
              <p className="hint">打开具体章节后，可在此直接为正文段落新增信源出处或待核实推测标注。</p>
            ) : null}

            {showAnnForm && chapterId ? (
              <form className="sources-form-card" onSubmit={(event) => void submitAnnotationForm(event)}>
                <div className="sources-form-grid">
                  <label className="field">
                    <span className="label">标注类型</span>
                    <select
                      className="select"
                      value={annKind}
                      onChange={(e) => setAnnKind(e.target.value as SourceAnnotationKind)}
                    >
                      <option value="citation">信源出处</option>
                      <option value="speculation">AI 推测 / 待核实</option>
                    </select>
                  </label>
                  <label className="field">
                    <span className="label">关联原始素材（选填）</span>
                    <select
                      className="select"
                      value={annSourceId}
                      onChange={(e) => setAnnSourceId(e.target.value)}
                    >
                      <option value="">不关联具体素材</option>
                      {allSources.map((src) => (
                        <option key={src.id} value={src.id}>
                          [{SOURCE_KIND_LABELS[src.kind]}] {src.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field span-2">
                    <span className="label">对应正文引文 *</span>
                    <textarea
                      className="textarea"
                      value={annQuote}
                      onChange={(e) => setAnnQuote(e.target.value)}
                      placeholder="粘贴正文里需要标注出处或待核实的语句…"
                      required
                    />
                  </label>
                  <label className="field span-2">
                    <span className="label">核实说明 / 备注</span>
                    <input
                      className="input"
                      value={annNote}
                      onChange={(e) => setAnnNote(e.target.value)}
                      placeholder="说明出处页码、时间或尚需核实的疑点…"
                    />
                  </label>
                </div>
                <div className="sources-form-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => setShowAnnForm(false)}
                    disabled={busyKey !== null}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className="btn btn-sm btn-primary"
                    disabled={busyKey !== null}
                  >
                    <CheckIcon size="sm" />
                    保存标注
                  </button>
                </div>
              </form>
            ) : null}

            {data?.annotationsCorruptError ? (
              <div className="alert alert-error" role="alert">
                <WarningIcon size="md" className="alert-icon" />
                <span>出处标注台账读取异常：{data.annotationsCorruptError}</span>
              </div>
            ) : null}

            {filteredAnnotations.length === 0 ? (
              <p className="hint">当前筛选下还没有正文出处或 AI 推测记录。</p>
            ) : (
              <ul className="sources-list" aria-label="正文出处与推测列表">
                {filteredAnnotations.map((item) => {
                  const isSpeculation = item.kind === "speculation";
                  const isConfirming = confirmDeleteAnnId === item.id;
                  return (
                    <li
                      key={item.id}
                      className={`source-card${isSpeculation ? " source-card-speculation" : ""}`}
                    >
                      <div className="source-card-head">
                        {isSpeculation ? (
                          <span className="chip chip-warning">
                            <WarningIcon size="xs" />
                            AI 推测 / 待核实
                          </span>
                        ) : (
                          <span className="chip chip-accent">信源出处</span>
                        )}
                        {item.confirmed ? <span className="chip chip-success">已核实</span> : null}
                        {item.anchorMissing ? (
                          <span className="chip chip-warning">原文已改动</span>
                        ) : null}
                        {item.sourceTitle ? (
                          <span className="chip chip-muted">来源：{item.sourceTitle}</span>
                        ) : null}
                      </div>

                      {item.quote ? (
                        <blockquote className="source-card-quote">“{item.quote}”</blockquote>
                      ) : null}

                      {item.note ? <p className="source-card-summary">{item.note}</p> : null}

                      <div className="source-card-meta">
                        <span>更新于 {formatDateTime(item.updatedAt)}</span>
                      </div>

                      {isConfirming ? (
                        <div className="source-confirm-inline" role="region" aria-label="确认删除标注">
                          <span>确认删除这条标注吗？</span>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={(event) => void deleteAnnotationById(item.id, event)}
                            disabled={busyKey !== null}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => setConfirmDeleteAnnId(null)}
                            disabled={busyKey !== null}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div className="source-card-actions">
                          {isSpeculation ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={(event) =>
                                void updateAnnotationItem(
                                  item,
                                  { kind: "citation", confirmed: true },
                                  "已核实并转为正式信源出处",
                                  event,
                                )
                              }
                              disabled={busyKey !== null}
                            >
                              <CheckIcon size="sm" />
                              转为信源出处
                            </button>
                          ) : null}
                          {!item.confirmed ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-outline"
                              onClick={(event) =>
                                void updateAnnotationItem(
                                  item,
                                  { confirmed: true },
                                  "已标记为核实确认",
                                  event,
                                )
                              }
                              disabled={busyKey !== null}
                            >
                              <CheckIcon size="sm" />
                              核实确认
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={() => setConfirmDeleteAnnId(item.id)}
                            disabled={busyKey !== null}
                          >
                            <CloseIcon size="sm" />
                            删除
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {corruptAnnotations.length > 0 ? (
              <section className="sources-corrupt-block" aria-label="异常出处标注">
                <div className="error-text">
                  <WarningIcon size="md" />
                  <span>异常出处标注已隔离（{corruptAnnotations.length} 条）</span>
                </div>
                <ul className="sources-list">
                  {corruptAnnotations.map((record) => (
                    <li
                      key={`${record.id ?? "idx"}-${record.index}`}
                      className="source-card source-card-corrupt"
                    >
                      <div className="source-card-head">
                        <span className="chip chip-danger">标注损坏</span>
                        <span className="source-card-title">
                          {record.id ?? `第 ${record.index + 1} 条`}
                        </span>
                      </div>
                      <p className="source-card-summary">原因：{record.reason}</p>
                      {record.raw ? (
                        <details className="raw-preview-details">
                          <summary>查看原始记录预览</summary>
                          <pre className="raw-output-preview">{record.raw}</pre>
                        </details>
                      ) : null}
                      {record.id ? (
                        <div className="source-card-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            onClick={(event) => void deleteAnnotationById(record.id!, event)}
                            disabled={busyKey !== null}
                          >
                            <CloseIcon size="sm" />
                            删除损坏标注
                          </button>
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        )}

        <div className="modal-actions">
          <button
            type="button"
            className="btn btn-outline"
            onClick={() => void loadSources()}
            disabled={loading || busyKey !== null}
          >
            <RefreshIcon size="sm" />
            刷新
          </button>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </Modal>
  );
}
