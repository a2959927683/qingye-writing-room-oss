import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Chapter, Framework, FrameworkPart } from "../../shared/types";
import { Modal } from "../components/Modal";
import { RefreshIcon, WarningIcon } from "../components/icons";
import { useToast } from "../context/Toast";
import { getFrameworkLabels, type FrameworkTemplateMeta } from "../features/framework/template-labels";
import { ApiError, api, jsonBody } from "../lib/api";

export type StructureAction =
  | { kind: "part"; part: FrameworkPart | null }
  | { kind: "insert"; partId?: string; before?: Chapter }
  | { kind: "move"; chapter: Chapter; partId: string }
  | { kind: "delete"; chapter: Chapter };

export function isFrameworkConflictError(error: unknown): boolean {
  return error instanceof ApiError && (
    error.status === 409 ||
    error.code === "version_conflict" ||
    error.code === "framework_conflict"
  );
}

interface Props {
  bookId: string;
  framework: Framework;
  version: string;
  template?: FrameworkTemplateMeta | null;
  action: StructureAction;
  onClose: () => void;
  onSaved: (message: string) => void;
  onVersionReloaded?: (framework: Framework, version: string) => void;
}

export function FrameworkStructureEditor({
  bookId,
  framework,
  version,
  template,
  action,
  onClose,
  onSaved,
  onVersionReloaded,
}: Props): ReactNode {
  const labels = getFrameworkLabels(template);
  const part = action.kind === "part" ? action.part : null;
  const [title, setTitle] = useState(part?.title ?? "");
  const [summary, setSummary] = useState(part?.summary ?? "");
  const [climax, setClimax] = useState(part?.climax ?? "");
  const [partId, setPartId] = useState("partId" in action ? action.partId ?? "" : "");
  const [beforeChapterId, setBeforeChapterId] = useState(action.kind === "insert" ? action.before?.id ?? "" : "");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const { showToast } = useToast();
  const closedRef = useRef(false);
  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
    };
  }, [action]);
  const [baseVersion, setBaseVersion] = useState(version);
  const [currentFramework, setCurrentFramework] = useState(framework);
  const knownPartChapterIdsRef = useRef(new Set(part?.chapters.map(({ id }) => id) ?? []));
  const [members, setMembers] = useState(() => new Set(part?.chapters.map(({ id }) => id) ?? []));
  const [destination, setDestination] = useState("");
  const currentPart = part ? currentFramework.parts.find(({ id }) => id === part.id) ?? part : null;
  const removedFromPart = currentPart?.chapters.some(({ id }) => !members.has(id)) ?? false;
  const chapters = currentFramework.parts.flatMap((item) => item.chapters);
  const choices = currentFramework.parts.find(({ id }) => id === partId)?.chapters ?? [];
  const base = `/api/books/${bookId}`;

  function handleClose(): void {
    closedRef.current = true;
    onClose();
  }

  async function reloadVersion(): Promise<void> {
    if (reloading || saving) return;
    setReloading(true);
    try {
      const data = await api<{ framework?: Framework; version: string }>(`${base}/framework`);
      if (closedRef.current) return;
      if (typeof data.version === "string") setBaseVersion(data.version);
      const nextFramework = data.framework ?? currentFramework;
      if (data.framework) {
        setCurrentFramework(data.framework);
        onVersionReloaded?.(data.framework, data.version);
      }
      if (action.kind === "part" && part) {
        const latestPart = nextFramework.parts.find((item) => item.id === part.id);
        if (!latestPart) {
          setError(`这一${labels.partLabel}已从目录移除，请取消后查看最新目录`);
          setConflict(false);
          return;
        }
        const newlyAdded = latestPart.chapters
          .map(({ id }) => id)
          .filter((id) => !knownPartChapterIdsRef.current.has(id));
        if (newlyAdded.length > 0) {
          setMembers((current) => {
            const next = new Set(current);
            for (const id of newlyAdded) next.add(id);
            return next;
          });
          for (const id of newlyAdded) knownPartChapterIdsRef.current.add(id);
        }
      } else if ((action.kind === "move" || action.kind === "delete") &&
        !nextFramework.parts.some((item) => item.chapters.some((ch) => ch.id === action.chapter.id))) {
        setError(`这一${labels.chapterLabel}已从目录移除，请取消后查看最新目录`);
        setConflict(false);
        return;
      }
      setError(null);
      setConflict(false);
      showToast("已载入最新版本，可以重新保存", "info");
    } catch (caught) {
      if (!closedRef.current) {
        setError(caught instanceof Error ? caught.message : "重新载入失败，请稍后再试");
      }
    } finally {
      if (!closedRef.current) setReloading(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || reloading) return;
    setSaving(true);
    setError(null);
    setConflict(false);
    try {
      switch (action.kind) {
        case "part":
          await api(`${base}/framework/part`, { method: "PUT", body: jsonBody({
            partId: part?.id, title, summary, climax, version: baseVersion,
            chapterIds: chapters.filter(({ id }) => members.has(id)).map(({ id }) => id),
            moveUnlistedToPartId: destination || undefined,
          }) });
          if (!closedRef.current) onSaved(`${labels.partUnit}已保存`);
          break;
        case "insert":
          await api(`${base}/framework/chapters`, { method: "POST", body: jsonBody({
            partId: partId || undefined, beforeChapterId: beforeChapterId || undefined, title, version: baseVersion,
          }) });
          if (!closedRef.current) onSaved(`${labels.chapterUnit}已添加`);
          break;
        case "move":
          await api(`${base}/chapters/${action.chapter.id}/order`, { method: "PUT", body: jsonBody({
            partId, beforeChapterId: beforeChapterId || null, version: baseVersion,
          }) });
          if (!closedRef.current) onSaved(`${labels.chapterUnit}顺序已更新`);
          break;
        case "delete":
          await api(`${base}/chapters/${action.chapter.id}`, { method: "DELETE", body: jsonBody({
            confirmed: true, version: baseVersion,
          }) });
          if (!closedRef.current) onSaved(`已从目录删除${labels.chapterUnit}，正文已保留在存档里`);
          break;
      }
    } catch (caught) {
      if (!closedRef.current) {
        setError(caught instanceof Error ? caught.message : "修改没有完成，请再试一次");
        setConflict(isFrameworkConflictError(caught));
      }
    } finally {
      if (!closedRef.current) setSaving(false);
    }
  }

  const modalTitle = action.kind === "part" ? (part ? labels.editPartModalTitle : labels.createPartModalTitle)
    : action.kind === "insert" ? (action.before ? labels.insertBeforeModalTitle : labels.addChapterButton)
    : action.kind === "move" ? labels.moveChapterModalTitle : labels.deleteChapterModalTitle;

  return (
    <Modal open title={modalTitle} onClose={handleClose}>
      <form className="stack" onSubmit={(event) => void save(event)}>
        {action.kind === "part" || action.kind === "insert" ? (
          <label className="field">
            <span className="label">{action.kind === "part" ? labels.partTitleLabel : labels.chapterTitleLabel}</span>
            <input className="input" value={title} onChange={(event) => setTitle(event.target.value)} required />
          </label>
        ) : null}
        {action.kind === "part" ? (
          <>
            <label className="field">
              <span className="label">{labels.partSummaryLabel}</span>
              <textarea className="textarea" rows={3} value={summary} onChange={(event) => setSummary(event.target.value)} />
            </label>
            <label className="field">
              <span className="label">{labels.partClimaxLabel}</span>
              <textarea className="textarea" rows={3} value={climax} onChange={(event) => setClimax(event.target.value)} />
            </label>
            {chapters.length ? (
              <details className="part-chapter-picker">
                <summary className="btn btn-outline">{labels.includeChaptersSummary(members.size)}</summary>
                <div className="stack-sm">
                  {chapters.map(({ id, title }, index) => (
                    <label className="part-chapter-option" key={id}>
                      <input type="checkbox" checked={members.has(id)} onChange={(event) => {
                        const checked = event.target.checked;
                        setMembers((current) => {
                          const next = new Set(current);
                          if (checked) next.add(id); else next.delete(id);
                          return next;
                        });
                      }} />
                      <span>{labels.formatChapterNumber(index + 1)} · {title}</span>
                    </label>
                  ))}
                </div>
              </details>
            ) : null}
            {removedFromPart ? (
              <label className="field">
                <span className="label">{labels.removedFromPartLabel}</span>
                <select className="select" value={destination} onChange={(event) => setDestination(event.target.value)} required>
                  <option value="">{labels.chooseOtherPartOption}</option>
                  {currentFramework.parts.filter(({ id }) => id !== part?.id).map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
                </select>
              </label>
            ) : null}
          </>
        ) : null}
        {action.kind === "insert" && action.before ? <p>将新{labels.chapterLabel}放在「{action.before.title}」前。</p> : null}
        {action.kind === "move" ? (
          <>
            <p>移动「{action.chapter.title}」</p>
            {currentFramework.parts.length > 1 ? (
              <label className="field">
                <span className="label">{labels.moveTargetPartLabel}</span>
                <select className="select" value={partId} onChange={(event) => {
                  setPartId(event.target.value);
                  setBeforeChapterId("");
                }}>
                  {currentFramework.parts.map((part) => <option key={part.id} value={part.id}>{part.title}</option>)}
                </select>
              </label>
            ) : null}
            <label className="field">
              <span className="label">{labels.placeBeforeLabel}</span>
              <select className="select" value={beforeChapterId} onChange={(event) => setBeforeChapterId(event.target.value)}>
                <option value="">{labels.partEndOption}</option>
                {choices.filter(({ id }) => id !== action.chapter.id).map(({ id, title }) => (
                  <option key={id} value={id}>{labels.formatChapterNumber(chapters.findIndex((x) => x.id === id) + 1)} · {title}</option>
                ))}
              </select>
            </label>
          </>
        ) : null}
        {action.kind === "delete" ? <p>从目录删除「{action.chapter.title}」？正文仍会留在存档里。</p> : null}
        {error ? (
          <div role="alert" className="alert alert-error">
            <WarningIcon size="md" className="alert-icon" />
            <div className="stack-sm">
              <span>{error}</span>
              {conflict ? (
                <div className="row row-wrap">
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    disabled={saving || reloading}
                    onClick={() => void reloadVersion()}
                  >
                    <RefreshIcon size="md" />
                    {reloading ? "正在载入…" : "重新载入最新版本"}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
        <div className="row row-wrap">
          <button className="btn btn-quiet" type="button" onClick={handleClose}>取消</button>
          <button className="btn btn-primary" type="submit" disabled={saving || reloading}>
            {saving ? "正在保存…" : action.kind === "delete" ? "确认删除" : "保存"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
