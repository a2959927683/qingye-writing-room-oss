import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DeconstructWorkSummary, StyleBlendView } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { useToast } from "../../context/Toast";
import { ApiError, api, jsonBody } from "../../lib/api";
import { navigate } from "../../lib/router";
import { listDeconstructWorks } from "../deconstruct/deconstruct-api";
import {
  ProposalChecklistPanel,
  type ChecklistAcceptInput,
  type ChecklistAcceptResult,
  type ChecklistView,
} from "../proposals/ProposalChecklistPanel";
import {
  createStyleBlend,
  deleteStyleBlend,
  generateStyleBlend,
  listStyleBlends,
  proposeStyleBlendForBook,
  updateStyleBlend,
} from "../insights-api";
import "./style-lab.css";

export interface StyleBlendModalProps {
  open: boolean;
  bookId?: string;
  lineId?: string;
  onClose: () => void;
  onProposed?: (checklist: ChecklistView) => void;
  onApplied?: () => void;
}

interface DraftWeightItem {
  workId: string;
  weight: number;
}

function workModeLabel(work: DeconstructWorkSummary): string {
  if (work.analysisMode === "none") return "仅统计";
  if (work.status === "complete") return work.analysisMode === "full" ? "完整拆解" : "快速拆解";
  return `已拆 ${work.analyzedChapters}/${work.chapterCount}`;
}

export function StyleBlendModal({
  open,
  bookId,
  lineId,
  onClose,
  onProposed,
  onApplied,
}: StyleBlendModalProps): ReactNode {
  const { showToast } = useToast();
  const [works, setWorks] = useState<DeconstructWorkSummary[]>([]);
  const [blends, setBlends] = useState<StyleBlendView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeBlendId, setActiveBlendId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [items, setItems] = useState<DraftWeightItem[]>([]);
  const [focusNote, setFocusNote] = useState("");

  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [proposing, setProposing] = useState(false);
  const [checklist, setChecklist] = useState<ChecklistView | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [worksRes, blendsRes] = await Promise.all([
        listDeconstructWorks(),
        listStyleBlends(),
      ]);
      setWorks(worksRes.works);
      setBlends(blendsRes.blends);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "读取拆书列表或混合配方失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setChecklist(null);
    void loadAll();
  }, [loadAll, open]);

  const activeBlend = useMemo(
    () => blends.find((item) => item.id === activeBlendId) ?? null,
    [activeBlendId, blends],
  );

  const workById = useMemo(() => {
    const map = new Map<string, DeconstructWorkSummary>();
    for (const work of works) map.set(work.id, work);
    return map;
  }, [works]);

  const normalizedItems = useMemo(() => {
    const total = items.reduce((sum, item) => sum + Math.max(1, item.weight), 0);
    if (total <= 0) return [];
    const rawPcts = items.map((item) => (Math.max(1, item.weight) / total) * 100);
    const floored = rawPcts.map((pct) => Math.floor(pct));
    let remainder = 100 - floored.reduce((s, v) => s + v, 0);
    const order = rawPcts
      .map((pct, idx) => ({ idx, frac: pct - Math.floor(pct) }))
      .sort((a, b) => b.frac - a.frac);
    for (let i = 0; i < order.length && remainder > 0; i++) {
      floored[order[i].idx] += 1;
      remainder -= 1;
    }
    return items.map((item, idx) => ({
      ...item,
      pct: floored[idx],
    }));
  }, [items]);

  function selectBlend(blend: StyleBlendView): void {
    setActiveBlendId(blend.id);
    setName(blend.name);
    setItems(blend.items.map((it) => ({ workId: it.workId, weight: Math.max(1, Math.round(it.weight)) })));
    setChecklist(null);
    setError(null);
  }

  function startNewBlend(): void {
    setActiveBlendId(null);
    setName("");
    setItems([]);
    setFocusNote("");
    setChecklist(null);
    setError(null);
  }

  function toggleWork(workId: string): void {
    setItems((prev) => {
      if (prev.some((it) => it.workId === workId)) {
        return prev.filter((it) => it.workId !== workId);
      }
      if (prev.length >= 5) {
        showToast("混合文风最多选择 5 本拆书", "error");
        return prev;
      }
      return [...prev, { workId, weight: 50 }];
    });
  }

  function updateWeight(workId: string, weight: number): void {
    setItems((prev) =>
      prev.map((it) => (it.workId === workId ? { ...it, weight: Math.max(1, Math.min(100, weight)) } : it)),
    );
  }

  async function saveBlendInternal(): Promise<StyleBlendView | null> {
    const cleanName = name.trim() || `混合文风 ${blends.length + 1}`;
    if (items.length < 2 || items.length > 5) {
      setError("请选择 2–5 本已拆书作品进行混合。");
      return null;
    }
    setSaving(true);
    setError(null);
    try {
      const payloadItems = normalizedItems.map((it) => ({ workId: it.workId, weight: it.pct }));
      const res = activeBlendId
        ? await updateStyleBlend(activeBlendId, { name: cleanName, items: payloadItems })
        : await createStyleBlend({ name: cleanName, items: payloadItems });
      const saved = res.blend;
      setBlends((prev) => [saved, ...prev.filter((b) => b.id !== saved.id)]);
      setActiveBlendId(saved.id);
      setName(saved.name);
      return saved;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存混合配方失败");
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleGenerate(): Promise<void> {
    if (generating || saving) return;
    const saved = await saveBlendInternal();
    if (!saved) return;
    setGenerating(true);
    setError(null);
    try {
      const { blend } = await generateStyleBlend(saved.id, {
        focusNote: focusNote.trim() || undefined,
      });
      setBlends((prev) => [blend, ...prev.filter((b) => b.id !== blend.id)]);
      setActiveBlendId(blend.id);
      showToast("混合文风预览已生成", "success");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "生成混合文风预览失败");
    } finally {
      setGenerating(false);
    }
  }

  async function handleDelete(blendId: string): Promise<void> {
    try {
      await deleteStyleBlend(blendId);
      setBlends((prev) => prev.filter((b) => b.id !== blendId));
      if (activeBlendId === blendId) startNewBlend();
      showToast("已删除混合文风配方", "success");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "删除配方失败");
    }
  }

  async function handleProposeToBook(): Promise<void> {
    if (!bookId || !activeBlend || proposing) return;
    setProposing(true);
    setError(null);
    try {
      const { checklist: created } = await proposeStyleBlendForBook(bookId, activeBlend.id, lineId);
      setChecklist(created);
      onProposed?.(created);
      showToast("已生成本书设置改动清单，请确认采纳", "success");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "生成本书设置改动清单失败");
    } finally {
      setProposing(false);
    }
  }

  async function handleAcceptChecklist(input: ChecklistAcceptInput): Promise<ChecklistAcceptResult> {
    if (!bookId || !checklist) throw new Error("缺少改动清单上下文");
    const lineQuery = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
    try {
      const data = await api<{ checklist: ChecklistView; targetLineId?: string }>(
        `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(checklist.id)}/accept${lineQuery}`,
        { method: "POST", body: jsonBody(input) },
      );
      showToast("混合文风已写入本书设置", "success");
      onApplied?.();
      return data;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "proposal_conflict" && Array.isArray(caught.details.items)) {
        return { conflicts: caught.details.items as Array<{ id: string; current: unknown }> };
      }
      throw caught;
    }
  }

  async function handleRejectChecklist(ids: string[], reason?: string): Promise<ChecklistView> {
    if (!bookId || !checklist) throw new Error("缺少改动清单上下文");
    const lineQuery = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
    const { checklist: updated } = await api<{ checklist: ChecklistView }>(
      `/api/books/${encodeURIComponent(bookId)}/checklists/${encodeURIComponent(checklist.id)}/reject${lineQuery}`,
      { method: "POST", body: jsonBody(reason ? { itemIds: ids, reason } : { itemIds: ids }) },
    );
    return updated;
  }

  function handleInputEnter(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (items.length >= 2 && items.length <= 5 && !generating && !saving) {
        void handleGenerate();
      }
    }
  }

  const preview = activeBlend?.result ?? null;

  return (
    <Modal open={open} title="混合文风实验室" onClose={onClose}>
      <div className="v5-blend-modal-body">
        {loading ? (
          <div className="style-empty" role="status">
            正在载入拆书库与混合配方…
          </div>
        ) : (
          <>
            <div className="v5-blend-saved-bar">
              <div className="v5-blend-saved-list" role="group" aria-label="已有混合配方">
                <button
                  type="button"
                  className={`btn btn-sm v5-touch-btn${activeBlendId === null ? " btn-primary" : " btn-outline"}`}
                  onClick={startNewBlend}
                >
                  + 新建配方
                </button>
                {blends.map((blend) => (
                  <button
                    key={blend.id}
                    type="button"
                    className={`btn btn-sm v5-touch-btn${activeBlendId === blend.id ? " btn-primary" : " btn-outline"}`}
                    onClick={() => selectBlend(blend)}
                  >
                    {blend.name}
                  </button>
                ))}
              </div>
              {activeBlend ? (
                <button
                  type="button"
                  className="btn btn-sm btn-quiet v5-touch-btn"
                  onClick={() => void handleDelete(activeBlend.id)}
                >
                  删除此配方
                </button>
              ) : null}
            </div>

            {error ? (
              <div className="style-alert is-danger" role="alert">
                {error}
              </div>
            ) : null}

            <div className="v5-blend-field">
              <label htmlFor="v5-blend-name" className="v5-field-label">
                配方名称
              </label>
              <input
                id="v5-blend-name"
                type="text"
                className="v5-text-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                onKeyDown={handleInputEnter}
                placeholder="例如：冷峻悬疑 + 轻快对话"
              />
            </div>

            <div className="v5-blend-field">
              <span className="v5-field-label">选择 2–5 本拆书作品（已选 {items.length} / 5）</span>
              {works.length === 0 ? (
                <div className="style-empty">暂无拆书作品，请先在拆书库导入并完成拆解。</div>
              ) : (
                <div className="v5-work-picker-grid">
                  {works.map((work) => {
                    const selected = items.some((it) => it.workId === work.id);
                    return (
                      <button
                        key={work.id}
                        type="button"
                        aria-pressed={selected}
                        className={`v5-work-pick-card${selected ? " is-selected" : ""}`}
                        onClick={() => toggleWork(work.id)}
                      >
                        <div className="v5-work-pick-title">{work.title}</div>
                        <div className="v5-work-pick-meta">
                          <span>{workModeLabel(work)}</span>
                          <span>{work.chapterCount} 章</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {normalizedItems.length > 0 ? (
              <div className="v5-blend-weights" aria-label="权重滑杆自动归一化">
                <div className="style-section-head">
                  <h4>权重分配（自动归一为 100%）</h4>
                </div>
                {normalizedItems.map((item) => {
                  const title = workById.get(item.workId)?.title ?? item.workId;
                  return (
                    <div key={item.workId} className="v5-weight-row">
                      <span className="v5-weight-title" title={title}>
                        {title}
                      </span>
                      <input
                        type="range"
                        className="v5-weight-slider"
                        min={1}
                        max={100}
                        value={item.weight}
                        onChange={(event) => updateWeight(item.workId, Number(event.target.value))}
                        aria-label={`${title} 权重`}
                      />
                      <strong className="v5-weight-pct">{item.pct}%</strong>
                    </div>
                  );
                })}
              </div>
            ) : null}

            <div className="v5-blend-field">
              <label htmlFor="v5-blend-focus" className="v5-field-label">
                融合侧重说明（可选）
              </label>
              <input
                id="v5-blend-focus"
                type="text"
                className="v5-text-input"
                value={focusNote}
                onChange={(event) => setFocusNote(event.target.value)}
                onKeyDown={handleInputEnter}
                placeholder="例如：保留第一本的短句压迫感，吸收第二本的群像对话节奏"
              />
            </div>

            <div className="v5-blend-actions">
              <button
                type="button"
                className="btn btn-outline v5-touch-btn"
                disabled={saving || generating || items.length < 2}
                onClick={() => void saveBlendInternal().then((ok) => ok && showToast("配方已保存", "success"))}
              >
                {saving ? "保存中…" : "仅保存配方"}
              </button>
              <button
                type="button"
                className="btn btn-primary v5-touch-btn"
                disabled={generating || saving || items.length < 2}
                onClick={() => void handleGenerate()}
              >
                {generating ? "正在合成文风预览…" : "生成混合文风预览"}
              </button>
            </div>

            {preview ? (
              <div className="v5-blend-preview">
                <div className="style-section-head">
                  <h4>混合文风预览</h4>
                  <span className="style-hint">
                    已通过原创性复核，点击下方按钮将生成本书设置改动清单
                  </span>
                </div>

                {preview.guardWarnings.length > 0 ? (
                  <div className="style-alert is-warning" role="status">
                    {preview.guardWarnings.join("；")}
                  </div>
                ) : null}

                <div className="v5-blend-metrics">
                  <div className="v5-blend-metric-chip">
                    <span>目标均句长</span>
                    <strong>{preview.targetMetrics.avgSentenceLength.toFixed(1)} 字</strong>
                  </div>
                  <div className="v5-blend-metric-chip">
                    <span>对话占比</span>
                    <strong>{(preview.targetMetrics.dialogueRatio * 100).toFixed(0)}%</strong>
                  </div>
                  <div className="v5-blend-metric-chip">
                    <span>短段占比</span>
                    <strong>{(preview.targetMetrics.shortParagraphRatio * 100).toFixed(0)}%</strong>
                  </div>
                  <div className="v5-blend-metric-chip">
                    <span>词汇丰富度</span>
                    <strong>{(preview.targetMetrics.vocabRichness * 100).toFixed(0)}%</strong>
                  </div>
                </div>

                <div className="v5-blend-text-box">
                  <h5>文风说明（styleNotes）</h5>
                  <p>{preview.styleNotes}</p>
                </div>

                <div className="v5-blend-text-box">
                  <h5>原创演示句段（styleSample）</h5>
                  <p>{preview.styleSample}</p>
                </div>

                {bookId ? (
                  <div className="v5-blend-propose-bar">
                    <button
                      type="button"
                      className="btn btn-primary v5-touch-btn"
                      disabled={proposing}
                      onClick={() => void handleProposeToBook()}
                    >
                      {proposing ? "正在生成改动清单…" : "一键生成本书设置改动清单"}
                    </button>
                    {checklist ? (
                      <button
                        type="button"
                        className="btn btn-outline v5-touch-btn"
                        onClick={() => {
                          onClose();
                          navigate(`/books/${encodeURIComponent(bookId)}/approval`);
                        }}
                      >
                        前往审批页查看
                      </button>
                    ) : null}
                  </div>
                ) : null}

                {checklist && bookId ? (
                  <div className="v5-blend-checklist-wrap">
                    <ProposalChecklistPanel
                      checklist={checklist}
                      bookId={bookId}
                      lineId={lineId}
                      onAccept={handleAcceptChecklist}
                      onReject={handleRejectChecklist}
                      onChange={(next) => setChecklist(next)}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  );
}
