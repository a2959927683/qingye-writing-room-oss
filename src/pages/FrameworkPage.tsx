import { preferredScrollBehavior } from "../lib/motion";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import {
  FRAMEWORK_LIMITS,
  type BookSummary,
  type Chapter,
  type ChapterSyncStateView,
  type DraftPart,
  type Framework,
  type FrameworkDraftResponse,
  type Proposal,
  type StartWritingResponse,
} from "../../shared/types";
import { Modal } from "../components/Modal";
import { TopBar } from "../components/TopBar";
import {
  ArrowRightIcon,
  CheckIcon,
  CloseIcon,
  FrameIcon,
  PenIcon,
  PlusIcon,
  RefreshIcon,
  SparkleIcon,
  WarningIcon,
} from "../components/icons";
import { useAiSettings } from "../context/AiSettings";
import { useToast } from "../context/Toast";
import { actionGuard } from "../lib/action-guard";
import { ApiError, api, jsonBody } from "../lib/api";
import { getCachedBook } from "../lib/book-cache";
import { dialogStack, isImeComposing } from "../lib/dialog";
import { useBookEvents } from "../lib/events";
import { MobileDetailBack } from "../features/mobile/MobileDetailBack";
import { useReportPresence } from "../features/presence/PresenceProvider";
import { Link, navigate } from "../lib/router";
import { getFrameworkLabels, type FrameworkTemplateMeta } from "../features/framework/template-labels";
import { AuditReportModal } from "../features/diagnostics/AuditReportModal";
import { PasteOutlineModal } from "../features/framework/PasteOutlineModal";
import { ChapterDriftModal } from "../features/diagnostics/ChapterDriftModal";
import { ConsistencyCheckModal } from "../features/diagnostics/ConsistencyCheckModal";
import { fetchSyncStates } from "../features/diagnostics/diagnostics-api";
import { ForeshadowingModal } from "../features/foreshadowing/ForeshadowingModal";
import { ChapterFreedomSelector } from "../features/writing/ChapterFreedomSelector";
import { TechniqueAttachPicker } from "../features/deconstruct/TechniqueAttachPicker";
import { VirtualList, type VirtualListHandle } from "../features/scale/VirtualList";
import "../features/diagnostics/diagnostics.css";
import { FrameworkStructureEditor, isFrameworkConflictError, type StructureAction } from "./FrameworkStructureEditor";

type FrameworkChapter = Chapter & { hook?: string; fields?: Record<string, string | number | string[]> };
type DraftProposalView = Proposal & { corrupt?: boolean; corruptReason?: string };
const STANDARD_OUTLINE_FIELDS = new Set(["title", "outline", "emotion", "characters", "hook"]);

interface FrameworkResponse {
  framework: Framework;
  draftParts: DraftProposalView[];
  version: string;
  template: FrameworkTemplateMeta;
}

interface DraftFailureState {
  message: string;
  diagnostics?: string[];
  rawOutputPreview?: string;
}

interface OutlineEdit {
  chapterId: string;
  lineId: string;
  origin?: { partId: string; index: number; listTop?: number; pageTop: number };
}

interface OutlineForm {
  title: string;
  outline: string;
  emotion: string;
  characters: string;
  hook: string;
  version: string;
  fields: Record<string, string>;
}

const EMPTY_FORM: OutlineForm = { title: "", outline: "", emotion: "", characters: "", hook: "", version: "", fields: {} };

export function FrameworkPage({ bookId }: { bookId: string }): ReactNode {
  const [book, setBook] = useState<BookSummary | null>(null);
  const [framework, setFramework] = useState<Framework | null>(null);
  const [frameworkVersion, setFrameworkVersion] = useState("");
  const [template, setTemplate] = useState<FrameworkResponse["template"] | null>(null);
  const [structure, setStructure] = useState<StructureAction | null>(null);
  const [draftParts, setDraftParts] = useState<DraftProposalView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [generating, setGenerating] = useState(false);
  const [draftError, setDraftError] = useState<DraftFailureState | null>(null);
  const [draftDiagnostics, setDraftDiagnostics] = useState<string[]>([]);
  const [busyParts, setBusyParts] = useState<Record<string, "approve" | "reject" | "edit">>({});
  const [editingPartId, setEditingPartId] = useState<string | null>(null);
  const [partForm, setPartForm] = useState<DraftPart | null>(null);
  const [partFormError, setPartFormError] = useState<string | null>(null);
  const lineId = book?.activeLineId ?? "main";
  const [edit, setEdit] = useState<OutlineEdit | null>(null);
  const editingId = edit?.lineId === lineId ? edit.chapterId : null;
  const [form, setForm] = useState<OutlineForm>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [formConflict, setFormConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloadingFormVersion, setReloadingFormVersion] = useState(false);
  const [savedChapterId, setSavedChapterId] = useState<string | null>(null);
  const [syncStates, setSyncStates] = useState<ChapterSyncStateView[]>([]);
  const [fshOpen, setFshOpen] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [consistencyOpen, setConsistencyOpen] = useState(false);
  const [driftChapterId, setDriftChapterId] = useState<string | null>(null);
  const [rewriteConfirm, setRewriteConfirm] = useState<{ chapterId: string; message: string; finishPrevious?: string } | null>(null);
  const [rewriteConfirmBusy, setRewriteConfirmBusy] = useState(false);
  const [highlightedPartId, setHighlightedPartId] = useState<string | null>(null);
  const [selectedTechniqueIds, setSelectedTechniqueIds] = useState<string[]>([]);
  const [auditingWithTechniques, setAuditingWithTechniques] = useState(false);
  const [auditModal, setAuditModal] = useState<{
    open: boolean;
    kind: "framework_audit" | "part_audit" | "book_audit";
    partId?: string;
  }>({ open: false, kind: "framework_audit" });
  const { showToast } = useToast();
  const { settings } = useAiSettings();
  const configured = settings?.configured ?? false;
  const formRef = useRef<HTMLTextAreaElement>(null);
  const highlightTimerRef = useRef<number | null>(null);

  const activeEdit = useRef<OutlineEdit | null>(null);
  const partLists = useRef(new Map<string, VirtualListHandle>());
  const mountedRef = useRef(true);
  const latestRead = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionGuard.invalidate("framework-part");
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, [bookId]);

  const load = useCallback(async () => {
    const read = ++latestRead.current;
    const [bookData, frameworkData] = await Promise.all([
      api<{ book: BookSummary }>(`/api/books/${bookId}`),
      api<FrameworkResponse>(`/api/books/${bookId}/framework`),
    ]);
    const states = await fetchSyncStates(bookId, bookData.book.activeLineId ?? "main").catch(() => []);
    if (!mountedRef.current || read !== latestRead.current) return;
    setBook(bookData.book);
    setFramework(frameworkData.framework);
    setFrameworkVersion(frameworkData.version);
    setTemplate(frameworkData.template);
    setDraftParts(frameworkData.draftParts);
    setSyncStates(states);
  }, [bookId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    load()
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof Error ? caught.message : "框架读不了，请稍后再试");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [load, reloadKey]);

  useBookEvents({
    bookId,
    lineId: book?.activeLineId ?? "main",
    onEvent: (event) => {
      if (
        event.kind === "framework" ||
        event.kind === "proposal" ||
        event.kind === "diagnostics" ||
        event.kind === "manuscript" ||
        (event.kind === "presence" && event.data.action === "line_changed")
      ) {
        void load().catch(() => undefined);
      }
    },
    onResync: () => {
      void load().catch(() => undefined);
    },
  });

  const chapters = (framework?.parts.flatMap((part) => part.chapters) ?? []) as FrameworkChapter[];
  useReportPresence(book ? {
    bookId,
    lineId: book.activeLineId ?? "main",
    view: "framework",
    chapterId: null,
    selectedCardId: null,
  } : null);
  const doneCount = chapters.filter((chapter) => chapter.status === "done").length;
  const driftedMap = new Map(syncStates.filter((s) => s.drifted).map((s) => [s.chapterId, s] as const));
  const labels = getFrameworkLabels(template);
  const hasParts = labels.hasParts;
  const chapterFields = template?.chapterFields ?? [];
  const customFields = chapterFields.filter(({ id }) => !STANDARD_OUTLINE_FIELDS.has(id));
  const pendingParts = draftParts.filter((proposal) => proposal.status === "pending");

  async function generate(): Promise<void> {
    if (generating) return;
    setGenerating(true);
    setDraftError(null);
    try {
      const data = await api<FrameworkDraftResponse>(`/api/books/${bookId}/framework/draft`, {
        method: "POST",
        body: selectedTechniqueIds.length > 0 ? jsonBody({ techniqueIds: selectedTechniqueIds }) : undefined,
      });
      if (!mountedRef.current) return;
      if (!data.ok) {
        setDraftError({
          message: data.error?.message ?? "框架初稿没生成出来，请稍后再试",
          diagnostics: data.diagnostics,
          rawOutputPreview: data.rawOutputPreview,
        });
        return;
      }
      setDraftDiagnostics(data.diagnostics ?? []);
      await load();
      const count = data.parts?.length ?? 0;
      const partGroup = hasParts ? labels.partLabel : "组";
      showToast(`框架初稿好了：${count} ${partGroup}，逐${partGroup}看看再采纳`, "success");
    } catch (caught) {
      if (!mountedRef.current) return;
      const apiErr = caught instanceof ApiError ? caught : null;
      setDraftError({
        message: caught instanceof Error ? caught.message : "框架初稿没生成出来，请稍后再试",
        diagnostics: Array.isArray(apiErr?.details.diagnostics)
          ? apiErr.details.diagnostics.filter((item): item is string => typeof item === "string")
          : undefined,
        rawOutputPreview: typeof apiErr?.details.rawOutputPreview === "string"
          ? apiErr.details.rawOutputPreview
          : undefined,
      });
    } finally {
      if (mountedRef.current) setGenerating(false);
    }
  }

  async function handleOpenFrameworkAudit(): Promise<void> {
    if (selectedTechniqueIds.length === 0) {
      setAuditModal({ open: true, kind: "framework_audit" });
      return;
    }
    if (auditingWithTechniques) return;
    setAuditingWithTechniques(true);
    try {
      const qs = book?.activeLineId ? `?line=${encodeURIComponent(book.activeLineId)}` : "";
      await api(`/api/books/${bookId}/diagnostics/framework-audit${qs}`, {
        method: "POST",
        body: jsonBody({ techniqueIds: selectedTechniqueIds }),
      });
      if (!mountedRef.current) return;
      showToast(`已按 ${selectedTechniqueIds.length} 条拆书技法完成框架体检`, "success");
      setAuditModal({ open: true, kind: "framework_audit" });
    } catch (caught) {
      if (mountedRef.current) {
        showToast(caught instanceof Error ? caught.message : "框架体检运行失败，请稍后重试", "error");
      }
    } finally {
      if (mountedRef.current) setAuditingWithTechniques(false);
    }
  }

  function startPartEdit(proposal: DraftProposalView): void {
    if (!proposal.part || busyParts[proposal.id]) return;
    setEditingPartId(proposal.id);
    setPartFormError(null);
    setPartForm({
      title: proposal.part.title,
      summary: proposal.part.summary,
      climax: proposal.part.climax,
      chapters: proposal.part.chapters.map((ch) => ({ ...ch, characters: [...ch.characters] })),
    });
  }

  async function savePartEdit(proposal: DraftProposalView): Promise<void> {
    if (!partForm || busyParts[proposal.id]) return;
    const partNoun = hasParts ? `这一${labels.partLabel}` : "这一组";
    if (hasParts && !partForm.title.trim()) {
      setPartFormError(`${partNoun}要有一个标题`);
      return;
    }
    setBusyParts((prev) => ({ ...prev, [proposal.id]: "edit" }));
    setPartFormError(null);
    try {
      await api(`/api/books/${bookId}/proposals/${proposal.id}`, {
        method: "PUT",
        body: JSON.stringify({ part: partForm, revision: proposal.revision }),
      });
      if (!mountedRef.current) return;
      await load();
      setEditingPartId(null);
      setPartForm(null);
      showToast(`已保存「${partForm.title || partNoun}」的修改`, "success");
    } catch (caught) {
      if (!mountedRef.current) return;
      setPartFormError(caught instanceof Error ? caught.message : "修改没有保存，请稍后再试");
    } finally {
      if (mountedRef.current) {
        setBusyParts((prev) => {
          const next = { ...prev };
          delete next[proposal.id];
          return next;
        });
      }
    }
  }

  async function handlePart(
    proposal: DraftProposalView,
    action: "approve" | "reject",
    event?: MouseEvent<HTMLButtonElement>,
  ): Promise<void> {
    if (busyParts[proposal.id]) return;
    const round = actionGuard.begin(
      { scope: "framework-part", objectId: proposal.id },
      event?.detail ? { clientX: event.clientX, clientY: event.clientY } : undefined,
    );
    if (!round) return;
    setBusyParts((prev) => ({ ...prev, [proposal.id]: action }));
    try {
      await api(`/api/books/${bookId}/proposals/${proposal.id}/${action}`, { method: "POST" });
      if (!mountedRef.current || !actionGuard.isCurrent(round)) return;
      await load();
      if (editingPartId === proposal.id) setEditingPartId(null);
      const partNoun = hasParts ? `这一${labels.partLabel}` : "这一组";
      showToast(
        action === "approve"
          ? `已采纳「${proposal.part?.title ?? partNoun}」，${labels.chapterUnit}进入框架`
          : `已否决「${proposal.part?.title ?? partNoun}」`,
        action === "approve" ? "success" : "info",
      );
    } catch (caught) {
      if (!mountedRef.current || !actionGuard.isCurrent(round)) return;
      showToast(caught instanceof Error ? caught.message : "这一步没有成功，请稍后再试", "error");
    } finally {
      actionGuard.finish(round);
      if (mountedRef.current) {
        setBusyParts((prev) => {
          const next = { ...prev };
          delete next[proposal.id];
          return next;
        });
      }
    }
  }

  // Each editor instance owns its async work, even when the same chapter is reopened.
  useLayoutEffect(() => {
    const previous = activeEdit.current;
    activeEdit.current = edit?.lineId === lineId ? edit : null;
    if (edit) {
      if (edit.lineId !== lineId) return;
      // A jump from the audit dialog first releases that dialog's focus trap.
      const frame = requestAnimationFrame(() => {
        if (dialogStack.size || activeEdit.current !== edit) return;
        const input = formRef.current ?? document.getElementById(`title-${edit.chapterId}`);
        input?.focus({ preventScroll: true });
        input?.scrollIntoView({ block: "center", behavior: "instant" });
      });
      return () => cancelAnimationFrame(frame);
    }
    // A dialog opened while a save was in flight now owns focus and scrolling.
    if (!previous || previous.lineId !== lineId || dialogStack.size) return;

    // Editing replaces this part's virtual list. Restore both scroll containers,
    // then find the *new* button after VirtualList has rendered the requested range.
    const { chapterId, origin } = previous;
    const part = framework?.parts.find(p => p.chapters.some(c => c.id === chapterId));
    if (!part) return;
    const index = part.chapters.findIndex(c => c.id === chapterId);
    const list = partLists.current.get(part.id);
    const samePosition = origin?.partId === part.id && origin.index === index
      && (!list || origin.listTop !== undefined);
    if (samePosition) {
      list?.scrollToOffset(origin.listTop ?? 0);
      window.scrollTo({ top: origin.pageTop, behavior: "instant" });
    } else {
      list?.scrollToIndex(index, "center");
    }
    const frame = requestAnimationFrame(() => {
      if (dialogStack.size || activeEdit.current) return;
      const button = document.querySelector<HTMLButtonElement>(
        `[data-framework-chapter-id="${CSS.escape(chapterId)}"] [data-edit-outline]`,
      );
      button?.focus({ preventScroll: true });
      button?.scrollIntoView({ block: samePosition ? "nearest" : "center", inline: "nearest", behavior: "instant" });
    });
    return () => cancelAnimationFrame(frame);
  }, [edit, lineId]);

  function startEdit(chapterId: string, origin?: OutlineEdit["origin"]): void {
    const chapter = chapters.find((item) => item.id === chapterId);
    if (!chapter) return;
    setEdit({ chapterId, lineId, origin });
    setForm({
      title: chapter.title,
      outline: chapter.outline,
      emotion: chapter.emotion,
      characters: chapter.characters.join("、"),
      hook: chapter.hook ?? "",
      version: chapter.updatedAt,
      fields: Object.fromEntries(Object.entries(chapter.fields ?? {}).map(([key, value]) =>
        [key, Array.isArray(value) ? value.join("、") : String(value)])),
    });
    setFormError(null);
    setFormConflict(false);
  }

  async function moveChapterDirection(part: Framework["parts"][number], index: number, delta: -1 | 1): Promise<void> {
    const chapter = part.chapters[index];
    const target = index + delta;
    if (!chapter || target < 0 || target >= part.chapters.length) return;
    const beforeChapterId = delta === -1
      ? part.chapters[index - 1]!.id
      : part.chapters[index + 2]?.id ?? null;
    try {
      await api(`/api/books/${bookId}/chapters/${chapter.id}/order`, {
        method: "PUT",
        body: JSON.stringify({ partId: part.id, beforeChapterId, version: frameworkVersion }),
      });
      await load();
      showToast(`${labels.chapterUnit}顺序已更新`, "success");
    } catch (caught) {
      showToast(caught instanceof Error ? caught.message : "调序没有成功，请再试一次", "error");
    }
  }

  function cancelEdit(): void {
    setEdit(null);
    setFormError(null);
    setFormConflict(false);
  }

  async function saveOutline(): Promise<void> {
    if (!editingId || saving || reloadingFormVersion) return;
    const savingChapterId = editingId;
    if (!form.title.trim()) {
      setFormError(`${labels.chapterUnit}要有一个标题`);
      setFormConflict(false);
      return;
    }
    setSaving(true);
    setFormError(null);
    setFormConflict(false);
    try {
      await api(`/api/books/${bookId}/chapters/${savingChapterId}/outline`, {
        method: "PUT",
        body: JSON.stringify({
          title: form.title,
          outline: form.outline,
          emotion: form.emotion,
          hook: form.hook,
          version: form.version,
          fields: Object.fromEntries(customFields.flatMap(({ id, type }) => {
            const value = form.fields[id]?.trim();
            if (!value) return [];
            return [[id, type === "number" ? Number(value) : type === "names" ? value.split(/[、,，\s]+/).filter(Boolean) : value]];
          })),
          characters: form.characters
            .split(/[、,，\s]+/)
            .map((name) => name.trim())
            .filter(Boolean),
        }),
      });
      if (!mountedRef.current || activeEdit.current !== edit) return;
      await load();
      if (!mountedRef.current || activeEdit.current !== edit) return;
      setEdit(null);
      setSavedChapterId(savingChapterId);
      showToast(`${labels.outlineUnit}已保存`, "success");
    } catch (caught) {
      if (!mountedRef.current || activeEdit.current !== edit) return;
      setFormError(caught instanceof Error ? caught.message : "保存没有成功，请稍后再试");
      setFormConflict(isFrameworkConflictError(caught));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }

  async function reloadOutlineVersion(): Promise<void> {
    if (!editingId || saving || reloadingFormVersion) return;
    setReloadingFormVersion(true);
    try {
      const frameworkData = await api<FrameworkResponse>(`/api/books/${bookId}/framework`);
      if (!mountedRef.current || activeEdit.current !== edit) return;
      setFramework(frameworkData.framework);
      setFrameworkVersion(frameworkData.version);
      setTemplate(frameworkData.template);
      setDraftParts(frameworkData.draftParts);
      const latestChapter = frameworkData.framework.parts
        .flatMap((part) => part.chapters)
        .find((item) => item.id === editingId);
      if (!latestChapter) {
        setFormError(`这一${labels.chapterLabel}已从目录移除，请取消后查看最新目录`);
        setFormConflict(false);
        return;
      }
      setForm((previous) => ({ ...previous, version: latestChapter.updatedAt }));
      setFormError(null);
      setFormConflict(false);
      showToast("已载入最新版本，可以重新保存", "info");
    } catch (caught) {
      if (!mountedRef.current || activeEdit.current !== edit) return;
      setFormError(caught instanceof Error ? caught.message : "重新载入失败，请稍后再试");
    } finally {
      if (mountedRef.current) setReloadingFormVersion(false);
    }
  }

  const headerBook = book ?? getCachedBook(bookId);

  return (
    <div className="app-frame">
      <TopBar
        book={headerBook}
        section="framework"
        pendingCount={(headerBook?.pendingDraftCount ?? 0) + (headerBook?.pendingFrameworkCount ?? 0)}
        onLineChanged={() => {
          ++latestRead.current;
          activeEdit.current = null;
          setEdit(null);
          setEditingPartId(null);
          setSavedChapterId(null);
          setReloadKey((key) => key + 1);
        }}
      />
      <main className="app-main">
        <div className="page page-workbench page-framework">
          <div className="row row-wrap">
            <div className="stack-sm">
              <span className="eyebrow">{headerBook?.title ?? "本书"}</span>
              <h1 className="page-title page-title-sm">框架</h1>
            </div>
            <span className="spacer" />
            <span className="chip">
              {chapters.length > 0
                ? `${chapters.length} ${labels.chapterLabel} · 已写完 ${doneCount} ${labels.chapterLabel}`
                : `还没有${labels.chapterLabel}`}
            </span>
            {(framework || loading) && !error ? (
              <div className="framework-head-actions row row-wrap">
                {hasParts ? (
                  <button type="button" className="btn btn-sm btn-outline" disabled={!framework || loading} onClick={() => setStructure({ kind: "part", part: null })}>
                    {labels.createPartButton}
                  </button>
                ) : null}
                <button type="button" className="btn btn-sm btn-quiet" disabled={!framework || loading} onClick={() => setStructure({ kind: "insert" })}>
                  <PlusIcon size="sm" />{labels.addChapterButton}
                </button>
                <div className="framework-tools" role="group" aria-label="大纲工具与体检">
                    {chapters.length > 0 && (
                      <button type="button" className="btn btn-sm btn-quiet export-dropdown-item"
                        disabled={!framework || loading} onClick={() => setPasteOpen(true)}>
                        粘贴大纲整理
                      </button>
                    )}
                    {template?.foreshadowingEnabled !== false ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet export-dropdown-item"
                        disabled={!framework || loading}
                        onClick={() => { setFshOpen(true); }}
                      >
                        {template?.foreshadowingLabel || "伏笔与呼应"}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet export-dropdown-item"
                      disabled={!framework || loading}
                      onClick={() => { setConsistencyOpen(true); }}
                    >
                      一致性检查
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet export-dropdown-item"
                      disabled={!framework || loading || auditingWithTechniques}
                      onClick={() => { void handleOpenFrameworkAudit(); }}
                    >
                      {auditingWithTechniques ? "体检中…" : selectedTechniqueIds.length > 0 ? `框架体检（${selectedTechniqueIds.length} 条技法）` : "框架体检"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-quiet export-dropdown-item"
                      disabled={!framework || loading}
                      onClick={() => {
                        setAuditModal({ open: true, kind: "book_audit" });
                      }}
                    >
                      全书体检
                    </button>
                    {chapters.length > 0 ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet export-dropdown-item"
                        onClick={() => { void generate(); }}
                        disabled={generating || !configured}
                        title={configured ? undefined : "先去设置填写中转站"}
                      >
                        {generating ? <span className="spinner" /> : <SparkleIcon size="sm" />}
                        {generating ? "正在生成…" : "再生成一版框架初稿"}
                      </button>
                    ) : null}
                </div>
              </div>
            ) : null}
          </div>

          <TechniqueAttachPicker
            selectedIds={selectedTechniqueIds}
            onChange={setSelectedTechniqueIds}
            genreId={book?.genre}
            disabled={generating || auditingWithTechniques}
            compact
          />

          {!configured ? (
            <div className="ai-gate">
              <WarningIcon size="lg" />
              <span>
                还没有配置中转站，AI 生成框架暂时不可用。{" "}
                <Link to="/settings">先去设置填写中转站</Link>
              </span>
            </div>
          ) : null}

          {error ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <div className="stack-sm">
                <span>{error}</span>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => setReloadKey((key) => key + 1)}
                >
                  重新加载
                </button>
              </div>
            </div>
          ) : null}

          {draftError ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <div className="stack-sm">
                <span>{draftError.message}</span>
                {draftError.diagnostics?.length ? (
                  <ul className="diagnostic-list">
                    {draftError.diagnostics.map((item, idx) => <li key={idx}>{item}</li>)}
                  </ul>
                ) : null}
                {draftError.rawOutputPreview ? (
                  <details className="raw-preview-details">
                    <summary>查看模型原始输出预览</summary>
                    <pre className="raw-output-preview">{draftError.rawOutputPreview}</pre>
                  </details>
                ) : null}
                <div className="row row-wrap">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => void generate()}
                    disabled={generating}
                  >
                    <RefreshIcon size="md" />
                    再试一次
                  </button>
                  <button type="button" className="btn btn-sm btn-quiet" onClick={() => setDraftError(null)}>
                    关闭
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {draftDiagnostics.length > 0 ? (
            <div className="alert alert-warning" role="status">
              <WarningIcon size="md" className="alert-icon" />
              <ul className="diagnostic-list">
                {draftDiagnostics.map((item, idx) => <li key={idx}>{item}</li>)}
              </ul>
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => setDraftDiagnostics([])}>
                知道了
              </button>
            </div>
          ) : null}

          {loading ? (
            <div className="stack">
              <div className="skeleton skeleton-md" />
              <div className="skeleton skeleton-sm" />
            </div>
          ) : (framework?.parts.length ?? 0) === 0 && pendingParts.length === 0 ? (
            <section className="framework-empty glass">
              <span className="deco deco-branch" aria-hidden="true" />
              <div className="framework-empty-copy">
                <span className="eyebrow">全书目录板</span>
                <h2 className="empty-title">框架还没有搭起来</h2>
                <p className="empty-text">
                  {hasParts && labels.isDefaultPart && labels.isDefaultChapter
                    ? "这里会按部、章排开：每一部写本部讲什么、高潮和结尾停在哪；每一章写必须发生的事和本章情绪走向。进入写作室后会创建第一部和第一章，可以先试写。"
                    : hasParts
                      ? `这里会按${labels.partLabel}、${labels.chapterLabel}排开：每一${labels.partLabel}写${labels.partSummaryLabel}与${labels.partClimaxLabel}；每一${labels.chapterLabel}写${labels.chapterOutlineLabel}和${labels.chapterEmotionLabel}。进入写作室后会创建第一${labels.partLabel}和第一${labels.chapterLabel}，可以先试写。`
                      : `这里会按${labels.chapterLabel}排开：每一${labels.chapterLabel}写${labels.chapterOutlineLabel}和${labels.chapterEmotionLabel}。进入写作室后会创建第一${labels.chapterLabel}，可以先试写。`}
                </p>
                <div className="row row-wrap">
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void generate()}
                    disabled={generating || !configured}
                    title={configured ? undefined : "先去设置填写中转站"}
                  >
                    {generating ? <span className="spinner" /> : <SparkleIcon size="lg" />}
                    {generating ? "AI 正在搭框架…" : "让 AI 生成框架初稿"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-outline"
                    onClick={() => setPasteOpen(true)}
                  >
                    粘贴大纲整理
                  </button>
                  <Link to={`/books/${bookId}/lore`} className="btn btn-outline">
                    先看资料库
                    <ArrowRightIcon size="md" />
                  </Link>
                </div>
                <div className="framework-note">
                  <FrameIcon size="md" />
                  <span>
                    {hasParts
                      ? `AI 会按资料库把全书分成几${labels.partLabel}、每${labels.partLabel}几${labels.chapterLabel}，一${labels.partLabel}一条等你审批。采纳之前，框架不会变。`
                      : `AI 会按资料库规划全书${labels.chapterLabel}目，整理成初稿等你审批。采纳之前，框架不会变。`}
                  </span>
                </div>
              </div>
            </section>
          ) : null}

          {pendingParts.length > 0 ? (
            <section className="stack-sm" aria-label="框架初稿">
              <div className="row">
                <span className="eyebrow">框架初稿</span>
                <span className="hint">
                  {pendingParts.length} {hasParts ? labels.partLabel : "组"}等你决定 · 采纳后进入下面的框架
                </span>
              </div>
              {pendingParts.map((proposal) => {
                const part = proposal.part;
                const busyAction = busyParts[proposal.id] ?? null;
                const busy = busyAction !== null;
                if (!part || proposal.corrupt) {
                  return (
                    <article className="draft-part" key={proposal.id} data-part-id={proposal.id}>
                      <div className="row row-wrap">
                        <span className="chip chip-danger">数据损坏</span>
                        <span className="spacer" />
                        <button
                          type="button"
                          className="btn btn-sm btn-quiet"
                          disabled={busy}
                          onClick={(event) => void handlePart(proposal, "reject", event)}
                        >
                          {busy ? <span className="spinner" /> : <CloseIcon size="md" />}
                          否决损坏初稿
                        </button>
                      </div>
                      <p className="part-note">{proposal.corruptReason ?? "这一部的框架初稿数据损坏，请否决后重新生成。"}</p>
                    </article>
                  );
                }
                const editingThisPart = editingPartId === proposal.id && partForm !== null;
                return (
                  <article className="draft-part" key={proposal.id} data-part-id={proposal.id} aria-busy={busy}>
                    <div className="row row-wrap">
                      <h2 className="part-title">{part.title}</h2>
                      <span className="chip chip-warning">待审批</span>
                      <span className="chip">{labels.formatChapterCount(part.chapters.length)}</span>
                      <span className="spacer" />
                      {busy ? (
                        <span className="proposal-loading">
                          <span className="spinner" />
                          {busyAction === "edit" ? "正在保存…" : "正在处理…"}
                        </span>
                      ) : !editingThisPart ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            onClick={(event) => void handlePart(proposal, "approve", event)}
                          >
                            <CheckIcon size="md" />
                            采纳这一{hasParts ? labels.partLabel : "组"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={() => startPartEdit(proposal)}
                          >
                            <PenIcon size="md" />
                            编辑
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-quiet"
                            onClick={(event) => void handlePart(proposal, "reject", event)}
                          >
                            <CloseIcon size="md" />
                            否决
                          </button>
                        </>
                      ) : null}
                    </div>
                    {editingThisPart && partForm ? (
                      <form
                        className="outline-form"
                        onSubmit={(event) => {
                          event.preventDefault();
                          void savePartEdit(proposal);
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== "Escape" || isImeComposing(event.nativeEvent)) return;
                          event.preventDefault();
                          event.stopPropagation();
                          setEditingPartId(null);
                          setPartForm(null);
                        }}
                      >
                        <label className="field">
                          <span className="label">{labels.partTitleLabel}</span>
                          <input
                            className="input"
                            value={partForm.title}
                            onChange={(event) => setPartForm((prev) => prev ? { ...prev, title: event.target.value } : prev)}
                          />
                        </label>
                        <label className="field">
                          <span className="label">{labels.partSummaryLabel}</span>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={partForm.summary}
                            onChange={(event) => setPartForm((prev) => prev ? { ...prev, summary: event.target.value } : prev)}
                          />
                        </label>
                        <label className="field">
                          <span className="label">{labels.partClimaxLabel}</span>
                          <textarea
                            className="textarea"
                            rows={2}
                            value={partForm.climax}
                            onChange={(event) => setPartForm((prev) => prev ? { ...prev, climax: event.target.value } : prev)}
                          />
                        </label>
                        <div className="draft-chapter-list">
                          {partForm.chapters.map((chapter, index) => (
                            <div className="draft-chapter stack-sm" key={`${proposal.id}-edit-${index}`}>
                              <span className="chapter-number">{labels.formatChapterNumber(index + 1)}</span>
                              <input
                                className="input"
                                aria-label={`第 ${index + 1} ${labels.chapterLabel}标题`}
                                value={chapter.title}
                                onChange={(event) => {
                                  const value = event.target.value;
                                  setPartForm((prev) => prev ? {
                                    ...prev,
                                    chapters: prev.chapters.map((item, idx) => idx === index ? { ...item, title: value } : item),
                                  } : prev);
                                }}
                              />
                              <textarea
                                className="textarea"
                                rows={2}
                                aria-label={`第 ${index + 1} ${labels.chapterLabel}${labels.outlineUnit}`}
                                value={chapter.outline}
                                onChange={(event) => {
                                  const value = event.target.value;
                                  setPartForm((prev) => prev ? {
                                    ...prev,
                                    chapters: prev.chapters.map((item, idx) => idx === index ? { ...item, outline: value } : item),
                                  } : prev);
                                }}
                              />
                            </div>
                          ))}
                        </div>
                        {partFormError ? (
                          <div className="alert alert-error" role="alert">
                            <WarningIcon size="md" />
                            <span>{partFormError}</span>
                          </div>
                        ) : null}
                        <div className="row row-wrap">
                          <button type="button" className="btn btn-sm btn-quiet" onClick={() => { setEditingPartId(null); setPartForm(null); }}>
                            取消
                          </button>
                          <button type="submit" className="btn btn-sm btn-primary" disabled={busy}>
                            {busyAction === "edit" ? <span className="spinner" /> : <CheckIcon size="md" />}
                            保存修改
                          </button>
                        </div>
                      </form>
                    ) : (
                      <>
                        {part.summary ? <p className="part-note part-summary">{part.summary}</p> : null}
                        {part.climax ? (
                          <p className="part-note">
                            <span className="part-label">{labels.partClimaxLabel}</span>
                            {part.climax}
                          </p>
                        ) : null}
                        <div className="draft-chapter-list">
                          {part.chapters.map((chapter, index) => (
                            <div className="draft-chapter" key={`${proposal.id}-${index}`}>
                              <span className="chapter-number">{labels.formatChapterNumber(index + 1)}</span>
                              <div className="stack-sm">
                                <span className="draft-chapter-title">{chapter.title}</span>
                                {chapter.outline ? (
                                  <span className="draft-chapter-outline">{chapter.outline}</span>
                                ) : null}
                                {chapter.emotion ? (
                                  <span className="hint">{labels.chapterEmotionLabel === "本章情绪走向" ? "情绪" : labels.chapterEmotionLabel}：{chapter.emotion}</span>
                                ) : null}
                                {chapter.characters.length > 0 ? (
                                  <span className="hint">{labels.chapterCharactersLabel === "出场人物" ? "出场" : labels.chapterCharactersLabel}：{chapter.characters.join("、")}</span>
                                ) : null}
                              </div>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                  </article>
                );
              })}
            </section>
          ) : null}

          {framework && framework.parts.length > 0 ? (
            <section className="framework-panel glass" data-mobile-detail={editingId !== null}>
              {framework?.parts.map((part) => {
                const partStart = chapters.findIndex(
                  (item) => item.id === part.chapters[0]?.id,
                );
                return (
                  <div
                    className={`part-block${highlightedPartId === part.id ? " is-highlighted" : ""}`}
                    key={part.id}
                    data-framework-part-id={part.id}
                  >
                    <div className="part-head">
                      <div className="part-head-row">
                        <h2 className="part-title">{hasParts ? part.title : "目录"}</h2>
                        <span className="part-note part-count">{labels.formatChapterCount(part.chapters.length)}</span>
                        <span className="spacer" />
                        {hasParts ? <button className="btn btn-sm btn-quiet" type="button" onClick={() => setStructure({ kind: "part", part })}>{labels.editPartButton}</button> : null}
                        {hasParts ? <button className="btn btn-sm btn-outline" type="button" onClick={() => setStructure({ kind: "insert", partId: part.id })}>{labels.addChapterToPartButton}</button> : null}
                        <button className="btn btn-sm btn-quiet" type="button" onClick={() => setAuditModal({ open: true, kind: "part_audit", partId: part.id })}>{labels.partLabel}体检</button>
                      </div>
                      {part.summary ? <p className="part-summary">{part.summary}</p> : null}
                      {part.climax ? <p className="part-note">{labels.partClimaxLabel} · {part.climax}</p> : null}
                    </div>
                    {(() => {
                      const renderChapterCard = (chapter: Chapter, index: number, virtualized = false) => {
                      const editing = editingId === chapter.id;
                      const drifted = driftedMap.has(chapter.id);
                      const number = partStart + index + 1;
                      const frameworkChapter = chapter as FrameworkChapter;
                      const clampLineStyle = virtualized
                        ? { overflow: "hidden" as const, textOverflow: "ellipsis" as const, whiteSpace: "nowrap" as const }
                        : undefined;
                      return (
                        <div
                          key={chapter.id}
                          data-framework-chapter-id={chapter.id}
                          style={virtualized ? { maxHeight: 128, overflow: "hidden" } : undefined}
                        >
                          <div className={`chapter-row${virtualized ? " is-virtualized" : ""}${editing ? " is-editing" : ""}${drifted ? " is-drifted" : ""}`}>
                            <span className="chapter-number">{labels.formatChapterNumber(number)}</span>
                            <div
                              className="chapter-row-main"
                              style={virtualized ? { minWidth: 0, maxHeight: 108, overflow: "hidden" } : undefined}
                            >
                              <span className="chapter-row-title" style={clampLineStyle}>{chapter.title}</span>
                              {chapter.outline ? (
                                <span
                                  className="chapter-row-outline"
                                  style={
                                    virtualized
                                      ? {
                                          display: "-webkit-box",
                                          WebkitLineClamp: 2,
                                          WebkitBoxOrient: "vertical",
                                          overflow: "hidden",
                                        }
                                      : undefined
                                  }
                                >
                                  {chapter.outline}
                                </span>
                              ) : (
                                <span className="chapter-row-outline is-empty" style={clampLineStyle}>
                                  还没有{labels.outlineUnit}，AI 不会写这一{labels.chapterLabel}
                                </span>
                              )}
                              {chapter.emotion ? (
                                <span className="chapter-row-emotion" style={clampLineStyle}>
                                  {labels.chapterEmotionLabel === "本章情绪走向" ? "情绪" : labels.chapterEmotionLabel}：{chapter.emotion}
                                </span>
                              ) : null}
                              {frameworkChapter.hook ? (
                                <span className="chapter-row-emotion" style={clampLineStyle}>{labels.chapterHookLabel} · {frameworkChapter.hook}</span>
                              ) : null}
                              {chapter.characters.length > 0 ? (
                                <span className="chapter-row-emotion" style={clampLineStyle}>
                                  {labels.chapterCharactersLabel === "出场人物" ? "出场" : labels.chapterCharactersLabel}：{chapter.characters.join("、")}
                                </span>
                              ) : null}
                              {customFields.map(({ id, label }) => {
                                const val = frameworkChapter.fields?.[id];
                                if (val === undefined || val === "") return null;
                                const formatted = Array.isArray(val) ? val.join("、") : String(val);
                                return formatted ? (
                                  <span className="chapter-row-emotion" key={id} style={clampLineStyle}>{label}：{formatted}</span>
                                ) : null;
                              })}
                            </div>
                            <span
                              className={`chip chapter-row-status${
                                chapter.status === "done" ? " chip-success" : ""
                              }`}
                            >
                              {chapter.status === "done" ? "已写完" : "未写完"}
                            </span>
                            <div className="chapter-row-controls">
                              {savedChapterId === chapter.id ? (
                                <span className="chip chip-success">
                                  <CheckIcon size="xs" />
                                  已保存
                                </span>
                              ) : null}
                              {drifted ? (
                                <button
                                  type="button"
                                  className="chapter-drift-badge"
                                  onClick={() => setDriftChapterId(chapter.id)}
                                >
                                  需同步确认
                                </button>
                              ) : null}
                              <button
                                type="button"
                                className="btn btn-sm btn-quiet"
                                data-edit-outline
                                onClick={() => editing ? cancelEdit() : startEdit(chapter.id, {
                                  partId: part.id, index, pageTop: window.scrollY,
                                  listTop: partLists.current.get(part.id)?.getScrollElement()?.scrollTop,
                                })}
                              >
                                {editing ? "收起" : labels.editOutlineButton}
                              </button>
                              <details className="chapter-actions">
                                <summary className="btn btn-sm btn-quiet">调整</summary>
                                <div className="chapter-actions-menu">
                                  {index > 0 ? (
                                    <button type="button" className="btn btn-quiet" onClick={() => void moveChapterDirection(part, index, -1)}>{labels.moveUpAction}</button>
                                  ) : null}
                                  {index + 1 < part.chapters.length ? (
                                    <button type="button" className="btn btn-quiet" onClick={() => void moveChapterDirection(part, index, 1)}>{labels.moveDownAction}</button>
                                  ) : null}
                                  <button type="button" className="btn btn-quiet" onClick={() => setStructure({ kind: "insert", partId: part.id, before: chapter })}>{labels.insertBeforeAction}</button>
                                  <button type="button" className="btn btn-quiet" onClick={() => setStructure({ kind: "move", partId: part.id, chapter })}>{labels.moveOrderAction}</button>
                                  <button type="button" className="btn btn-quiet" onClick={() => setStructure({ kind: "delete", chapter })}>{labels.deleteAction}</button>
                                </div>
                              </details>
                              <ChapterFreedomSelector
                                bookId={bookId}
                                chapterId={chapter.id}
                                lineId={book?.activeLineId}
                                value={chapter.freedom ?? "medium"}
                                compact
                                onChange={(nextFreedom) => {
                                  setFramework((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          parts: prev.parts.map((p) => ({
                                            ...p,
                                            chapters: p.chapters.map((c) =>
                                              c.id === chapter.id ? { ...c, freedom: nextFreedom } : c,
                                            ),
                                          })),
                                        }
                                      : prev,
                                  );
                                }}
                                onError={(msg) => showToast(msg, "error")}
                              />
                              <Link
                                to={`/books/${bookId}/write?chapter=${chapter.id}`}
                                className="btn btn-sm btn-outline"
                              >
                                去写这一章
                                <ArrowRightIcon size="md" />
                              </Link>
                            </div>
                          </div>
                          {editing ? (
                            <form
                              className="outline-form"
                              onSubmit={(event) => {
                                event.preventDefault();
                                void saveOutline();
                              }}
                              onKeyDown={(event) => {

                                if (event.key !== "Escape" || isImeComposing(event.nativeEvent)) return;
                                event.preventDefault();
                                event.stopPropagation();
                                if (!saving) cancelEdit();
                              }}
                            >
                              <MobileDetailBack onBack={cancelEdit} disabled={saving || reloadingFormVersion}>
                                返回{labels.chapterUnit}列表
                              </MobileDetailBack>
                              <div className="field">
                                <label className="label" htmlFor={`title-${chapter.id}`}>
                                  {labels.chapterTitleLabel}
                                  <span className="label-note">
                                    {form.title.length}/{FRAMEWORK_LIMITS.chapterTitle}
                                  </span>
                                </label>
                                <input
                                  id={`title-${chapter.id}`}
                                  className="input"
                                  value={form.title}
                                  maxLength={FRAMEWORK_LIMITS.chapterTitle}
                                  onChange={(event) =>
                                    setForm((previous) => ({ ...previous, title: event.target.value }))
                                  }
                                />
                              </div>
                              {chapterFields.some(({ id }) => id === "outline") ? (
                              <div className="field">
                                <label className="label" htmlFor={`outline-${chapter.id}`}>
                                  {labels.chapterOutlineLabel}
                                  <span className="label-note">
                                    {form.outline.length}/{FRAMEWORK_LIMITS.outline}
                                  </span>
                                </label>
                                <textarea
                                  id={`outline-${chapter.id}`}
                                  ref={formRef}
                                  className="textarea"
                                  value={form.outline}
                                  maxLength={FRAMEWORK_LIMITS.outline}
                                  onChange={(event) =>
                                    setForm((previous) => ({
                                      ...previous,
                                      outline: event.target.value,
                                    }))
                                  }
                                />
                              </div>
                              ) : null}
                              {chapterFields.some(({ id }) => id === "emotion") ? (
                              <div className="field">
                                <label className="label" htmlFor={`emotion-${chapter.id}`}>
                                  {labels.chapterEmotionLabel}
                                  <span className="label-note">
                                    {form.emotion.length}/{FRAMEWORK_LIMITS.emotion}
                                  </span>
                                </label>
                                <input
                                  id={`emotion-${chapter.id}`}
                                  className="input"
                                  value={form.emotion}
                                  maxLength={FRAMEWORK_LIMITS.emotion}
                                  onChange={(event) =>
                                    setForm((previous) => ({
                                      ...previous,
                                      emotion: event.target.value,
                                    }))
                                  }
                                />
                              </div>
                              ) : null}
                              {chapterFields.some(({ id }) => id === "characters") ? (
                              <div className="field">
                                <label className="label" htmlFor={`characters-${chapter.id}`}>
                                  {labels.chapterCharactersLabel}
                                  <span className="label-note">用顿号隔开</span>
                                </label>
                                <input
                                  id={`characters-${chapter.id}`}
                                  className="input"
                                  value={form.characters}
                                  onChange={(event) =>
                                    setForm((previous) => ({
                                      ...previous,
                                      characters: event.target.value,
                                    }))
                                  }
                                />
                              </div>
                              ) : null}
                              {chapterFields.some(({ id }) => id === "hook") ? (
                                <label className="field">
                                  <span className="label">{labels.chapterHookLabel}</span>
                                  <textarea className="textarea" value={form.hook}
                                    onChange={(event) => setForm((current) => ({ ...current, hook: event.target.value }))} />
                                </label>
                              ) : null}
                              {customFields.map(({ id, label, type }) => {
                                const props = {
                                  value: form.fields[id] ?? "",
                                  onChange: (event: { target: { value: string } }) => {
                                    const value = event.target.value;
                                    setForm((current) => ({ ...current, fields: { ...current.fields, [id]: value } }));
                                  },
                                };
                                return <label className="field" key={id}>
                                  <span className="label">{label}</span>
                                  {type === "long-text" ? <textarea className="textarea" {...props} /> : <input className="input" type={type === "number" ? "number" : "text"} {...props} />}
                                </label>;
                              })}
                              {formError ? (
                                <div className="alert alert-error" role="alert">
                                  <WarningIcon size="md" className="alert-icon" />
                                  <div className="stack-sm">
                                    <span>{formError}</span>
                                    {formConflict ? (
                                      <div className="row row-wrap">
                                        <button
                                          type="button"
                                          className="btn btn-sm btn-outline"
                                          disabled={saving || reloadingFormVersion}
                                          onClick={() => void reloadOutlineVersion()}
                                        >
                                          <RefreshIcon size="md" />
                                          {reloadingFormVersion ? "正在载入…" : "重新载入最新版本"}
                                        </button>
                                      </div>
                                    ) : null}
                                  </div>
                                </div>
                              ) : null}
                              <div className="outline-actions">
                                <button
                                  type="button"
                                  className="btn btn-sm btn-quiet"
                                  onClick={cancelEdit}
                                  disabled={saving || reloadingFormVersion}
                                >
                                  取消
                                </button>
                                <button type="submit" className="btn btn-sm btn-primary" disabled={saving || reloadingFormVersion}>
                                  {saving ? <span className="spinner" /> : <CheckIcon size="md" />}
                                  {saving ? "正在保存…" : labels.saveOutlineButton}
                                </button>
                              </div>
                            </form>
                          ) : null}
                        </div>
                      );
                      };
                      const shouldVirtualize = chapters.length > 40 && !part.chapters.some((c) => c.id === editingId);
                      if (shouldVirtualize) {
                        const rowHeight = 128;
                        return (
                          <VirtualList
                            ref={(list) => {
                              if (list) partLists.current.set(part.id, list);
                              else partLists.current.delete(part.id);
                            }}
                            items={part.chapters}
                            itemHeight={rowHeight}
                            height={Math.min(part.chapters.length * rowHeight, 640)}
                            getItemKey={(chapter) => chapter.id}
                            ariaLabel={`${part.title}章节列表`}
                            renderItem={(chapter, index) => renderChapterCard(chapter, index, true)}
                          />
                        );
                      }
                      return part.chapters.map((chapter, index) => renderChapterCard(chapter, index));
                    })()}
                  </div>
                );
              })}
              <div className="framework-note">
                <FrameIcon size="md" />
                <span>
                  点“{labels.editOutlineButton}”改这一{labels.chapterLabel}的{labels.chapterOutlineLabel}；点“去写”进写作室，让 AI 按{labels.outlineUnit}写这一{labels.chapterLabel}。
                </span>
              </div>
            </section>
          ) : null}

          {(framework?.parts.length ?? 0) === 0 && pendingParts.length === 0 ? (
            <div className="row row-wrap">
              <Link to={`/books/${bookId}/write`} className="btn btn-quiet btn-sm">
                <PenIcon size="md" />
                先去写作室手写一{labels.chapterLabel}
              </Link>
            </div>
          ) : null}
        </div>
      </main>
      {structure && framework ? (
        <FrameworkStructureEditor action={structure} bookId={bookId} framework={framework} version={frameworkVersion} template={template}
          onClose={() => setStructure(null)}
          onVersionReloaded={(nextFramework, nextVersion) => {
            setFramework(nextFramework);
            setFrameworkVersion(nextVersion);
          }}
          onSaved={(message) => {
            setStructure(null);
            showToast(message, "success");
            void load().catch((caught: unknown) => setError(caught instanceof Error ? caught.message : "框架读不了，请重新加载"));
          }} />
      ) : null}
      {framework ? (
        <ForeshadowingModal
          open={fshOpen}
          label={template?.foreshadowingLabel || "伏笔与呼应"}
          chapterLabel={labels.chapterLabel}
          bookId={bookId}
          lineId={book?.activeLineId}
          framework={framework}
          onJumpChapter={(targetChId) => {
            setFshOpen(false);
            navigate(`/books/${bookId}/write?chapter=${targetChId}`);
          }}
          onClose={() => setFshOpen(false)}
        />
      ) : null}
      <ConsistencyCheckModal
        open={consistencyOpen}
        bookId={bookId}
        lineId={book?.activeLineId}
        onJumpChapter={(targetChId) => navigate(`/books/${bookId}/write?chapter=${targetChId}`)}
        onChanged={() => void load().catch(() => undefined)}
        onClose={() => setConsistencyOpen(false)}
      />
      <ChapterDriftModal
        open={Boolean(driftChapterId)}
        bookId={bookId}
        lineId={book?.activeLineId}
        chapterId={driftChapterId}
        onClose={() => setDriftChapterId(null)}
        onResolved={() => void load().catch(() => undefined)}
        onRewriteFromOutline={(targetChId) => {
          void api<StartWritingResponse>(`/api/books/${bookId}/chapters/${targetChId}/write`, {
            method: "POST",
            body: JSON.stringify({ fresh: true }),
          })
            .then((res) => {
              if (!mountedRef.current) return;
              if (res.ok) {
                navigate(`/books/${bookId}/write?chapter=${targetChId}`);
                return;
              }
              if (res.needsConfirm && res.message) {
                setRewriteConfirm({ chapterId: targetChId, finishPrevious: res.finishPrevious, message: `${res.message}。仍要按新章纲重写吗？` });
                return;
              }
              showToast(res.error?.message || res.message || "无法按新章纲重写，请检查章纲或写作任务状态", "error");
            })
            .catch((err) => {
              showToast(err instanceof Error ? err.message : "发起重写失败", "error");
            });
        }}
        onOpenConsistencyCheck={() => setConsistencyOpen(true)}
      />
      <Modal
        open={Boolean(rewriteConfirm)}
        title="确认按新章纲重写"
        onClose={() => { if (!rewriteConfirmBusy) setRewriteConfirm(null); }}
      >
        {rewriteConfirm ? (
          <div className="diag-panel">
            <p className="diag-summary">{rewriteConfirm.message}</p>
            <div className="diag-choice-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={rewriteConfirmBusy}
                onClick={() => {
                  const targetChId = rewriteConfirm.chapterId;
                  setRewriteConfirmBusy(true);
                  void api<StartWritingResponse>(`/api/books/${bookId}/chapters/${targetChId}/write`, {
                    method: "POST",
                    body: JSON.stringify({ fresh: true, confirm: true, finishPrevious: rewriteConfirm.finishPrevious }),
                  })
                    .then((res) => {
                      if (!mountedRef.current) return;
                      if (res.ok) {
                        setRewriteConfirm(null);
                        navigate(`/books/${bookId}/write?chapter=${targetChId}`);
                        return;
                      }
                      if (res.needsConfirm && res.message) {
                        setRewriteConfirm({ chapterId: targetChId, finishPrevious: res.finishPrevious, message: `${res.message}。仍要按新章纲重写吗？` });
                        return;
                      }
                      setRewriteConfirm(null);
                      showToast(res.error?.message || res.message || "无法发起按新章纲重写", "error");
                    })
                    .catch((err) => {
                      if (!mountedRef.current) return;
                      setRewriteConfirm(null);
                      showToast(err instanceof Error ? err.message : "发起重写失败", "error");
                    })
                    .finally(() => {
                      if (mountedRef.current) setRewriteConfirmBusy(false);
                    });
                }}
              >
                {rewriteConfirmBusy ? "正在发起…" : rewriteConfirm.finishPrevious ? "确认完稿并重写" : "确认继续重写"}
              </button>
              <button
                type="button"
                className="btn btn-quiet"
                disabled={rewriteConfirmBusy}
                onClick={() => setRewriteConfirm(null)}
              >
                取消
              </button>
            </div>
          </div>
        ) : null}
      </Modal>
      <PasteOutlineModal
        open={pasteOpen}
        bookId={bookId}
        partLabel={labels.partLabel}
        chapterLabel={labels.chapterLabel}
        onClose={() => setPasteOpen(false)}
        onProposed={() => {
          setReloadKey((key) => key + 1);
        }}
      />
      {framework ? (
        <AuditReportModal
          open={auditModal.open}
          bookId={bookId}
          lineId={book?.activeLineId}
          framework={framework}
          initialKind={auditModal.kind}
          initialPartId={auditModal.partId}
          partLabel={labels.partLabel}
          onJumpPart={(targetPartId) => {
            setHighlightedPartId(targetPartId);
            if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
            highlightTimerRef.current = window.setTimeout(() => {
              if (mountedRef.current) setHighlightedPartId((curr) => (curr === targetPartId ? null : curr));
            }, 6000);
            window.setTimeout(() => {
              const el = document.querySelector<HTMLElement>(`[data-framework-part-id="${CSS.escape(targetPartId)}"]`);
              el?.scrollIntoView({ behavior: preferredScrollBehavior(), block: "start" });
            }, 30);
          }}
          onJumpChapter={(targetChId, auditKind) => {
            if (auditKind === "framework_audit") {
              startEdit(targetChId);
              return;
            }
            navigate(`/books/${bookId}/write?chapter=${targetChId}`);
          }}
          onClose={() => setAuditModal((prev) => ({ ...prev, open: false }))}
        />
      ) : null}
    </div>
  );
}
