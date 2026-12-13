import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CheckIcon, PenIcon, WarningIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { ActionGuard } from "../../lib/action-guard";
import {
  assembleMergedText,
  mergeSelection,
  buildMergeBlocks,
  type MergeBlock,
  type MergeBlockChoice,
  type MergeBlockKind,
  type MergeChoiceEntry,
  type MergeChoiceKind,
  type MergeChoices,
} from "./merge-blocks";
import "./conflicts.css";

export {
  assembleMergedText,
  buildMergeBlocks,
  type MergeBlock,
  type MergeBlockChoice,
  type MergeBlockKind,
  type MergeChoiceEntry,
  type MergeChoiceKind,
  type MergeChoices,
};

export interface ConflictMergeModalProps {
  open: boolean;
  title?: string;
  localLabel?: string;
  remoteLabel?: string;
  localText: string;
  remoteText: string;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  wholeFileOnly?: boolean;
  comparingLines?: boolean;
  onConfirm: (mergedText: string, intent: MergeChoiceKind) => Promise<void> | void;
}

function defaultCustomPrefill(block: MergeBlock, current: MergeBlockChoice): string {
  if (current.customText !== undefined) return current.customText;
  if (block.localText && block.remoteText && block.localText !== block.remoteText) {
    return block.localText + (block.localText.endsWith("\n") ? "" : "\n") + block.remoteText;
  }
  return block.localText || block.remoteText;
}

export function ConflictMergeModal({
  open,
  title = "正文冲突逐段合并",
  localLabel = "我的版本",
  remoteLabel = "服务器最新",
  localText,
  remoteText,
  busy = false,
  wholeFileOnly = false,
  comparingLines = false,
  error = null,
  onClose,
  onConfirm,
}: ConflictMergeModalProps): ReactNode {
  const blocks = useMemo(() => buildMergeBlocks(localText, remoteText), [localText, remoteText]);
  const conflictBlocks = useMemo(
    () => blocks.filter((block) => block.kind === "conflict"),
    [blocks],
  );

  const [choices, setChoices] = useState<Record<string, MergeBlockChoice>>({});
  const [selectedSide, setSelectedSide] = useState<"local" | "remote">("local");
  const [manualPreview, setManualPreview] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const guardRef = useRef<ActionGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = new ActionGuard();
  }

  useEffect(() => {
    if (!open) {
      guardRef.current?.invalidate("conflict-merge");
      setSubmitting(false);
      return;
    }
    const initial: Record<string, MergeBlockChoice> = {};
    for (const block of blocks) {
      if (block.kind === "conflict") {
        initial[block.id] = { mode: "local" };
      }
    }
    setSelectedSide("local");
    setChoices(initial);
    setManualPreview(null);
  }, [open, blocks]);

  const { text: finalMergedText, intent } = useMemo(() =>
    mergeSelection(localText, remoteText, blocks, choices, selectedSide, manualPreview),
    [localText, remoteText, blocks, choices, selectedSide, manualPreview]);
  const isBusy = busy || submitting;

  function applyAll(mode: "local" | "remote"): void {
    const next: Record<string, MergeBlockChoice> = {};
    for (const block of conflictBlocks) {
      next[block.id] = { mode };
    }
    setSelectedSide(mode);
    setChoices(next);
    setManualPreview(null);
  }

  function selectBlockMode(block: MergeBlock, mode: MergeChoiceKind): void {
    setChoices((prev) => {
      const current = prev[block.id] ?? { mode: "local" };
      if (mode === "custom") {
        return {
          ...prev,
          [block.id]: {
            mode: "custom",
            customText: defaultCustomPrefill(block, current),
          },
        };
      }
      return {
        ...prev,
        [block.id]: {
          ...current,
          mode,
        },
      };
    });
    setManualPreview(null);
  }

  function updateCustomText(blockId: string, value: string): void {
    setChoices((prev) => ({
      ...prev,
      [blockId]: {
        mode: "custom",
        customText: value,
      },
    }));
    setManualPreview(null);
  }

  async function handleConfirm(): Promise<void> {
    if (isBusy) return;
    const guard = guardRef.current!;
    const round = guard.begin({ scope: "conflict-merge", objectId: "confirm" });
    if (!round) return;

    setSubmitting(true);
    try {
      await onConfirm(finalMergedText, intent);
    } finally {
      guard.finish(round);
      setSubmitting(false);
    }
  }

  return (
    <Modal open={open} title={title} onClose={onClose}>
      <div className="conflict-modal">
        <div className="conflict-toolbar">
          <div className="conflict-summary">
            <span className="chip chip-warning">
              共 {conflictBlocks.length} 处差异段落
            </span>
            <span className="meta-text">{wholeFileOnly ? "结构化文件请整份选择，不能逐段拼接。" : "逐段决定保留哪一侧，或在下方直接微调最终正文。"}</span>
          </div>

          <div className="conflict-quick-actions">
            <button
              type="button"
              className="btn btn-sm btn-outline"
              aria-pressed={intent === "local"}
              onClick={() => applyAll("local")}
              disabled={isBusy}
            >
              {comparingLines ? "全部采用" + localLabel : "全部保留我的"}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-outline"
              aria-pressed={intent === "remote"}
              onClick={() => applyAll("remote")}
              disabled={isBusy}
            >
              {comparingLines ? "全部采用" + remoteLabel : "全部采用服务器最新"}
            </button>
          </div>
        </div>

        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <span>{error}</span>
          </div>
        ) : null}

        <div className="conflict-sides-grid">
          <label className="field">
            <span className="label">{localLabel}</span>
            <textarea className="textarea" rows={3} value={localText} readOnly />
          </label>
          <label className="field">
            <span className="label">{remoteLabel}</span>
            <textarea className="textarea" rows={3} value={remoteText} readOnly />
          </label>
        </div>

        {!wholeFileOnly && <div className="conflict-block-list">
          {blocks.length === 0 ? (
            <div className="conflict-empty">两侧正文均为空，无冲突段落。</div>
          ) : (
            blocks.map((block, idx) => {
              if (block.kind === "unchanged") {
                return (
                  <div key={block.id} className="conflict-block-unchanged">
                    <span className="conflict-unchanged-tag">未冲突段</span>
                    <p className="conflict-para-text">{block.localText}</p>
                  </div>
                );
              }

              const choice = choices[block.id] ?? { mode: "local" };
              return (
                <article key={block.id} className="conflict-block-card">
                  <header className="conflict-block-head">
                    <span className="conflict-block-title">差异块 #{idx + 1}</span>
                    <div className="conflict-choice-group" role="group" aria-label={`差异块 ${idx + 1} 处理方式`}>
                      <button
                        type="button"
                        className={`btn btn-sm ${choice.mode === "local" ? "btn-primary" : "btn-outline"}`}
                        aria-pressed={choice.mode === "local"}
                        onClick={() => selectBlockMode(block, "local")}
                        disabled={isBusy}
                      >
                        {comparingLines ? "采用新分岔线" : "保留我的"}
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${choice.mode === "remote" ? "btn-primary" : "btn-outline"}`}
                        aria-pressed={choice.mode === "remote"}
                        onClick={() => selectBlockMode(block, "remote")}
                        disabled={isBusy}
                      >
                        {comparingLines ? "保留原线" : "采用服务器最新"}
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${choice.mode === "custom" ? "btn-primary" : "btn-outline"}`}
                        aria-pressed={choice.mode === "custom"}
                        onClick={() => selectBlockMode(block, "custom")}
                        disabled={isBusy}
                      >
                        <PenIcon size="sm" />
                        <span>手动编辑</span>
                      </button>
                    </div>
                  </header>

                  <div className="conflict-sides-grid">
                    <div
                      className={`conflict-side conflict-side-local${
                        choice.mode === "local" ? " is-picked" : ""
                      }`}
                    >
                      <div className="conflict-side-label">{localLabel}</div>
                      {block.localText ? (
                        <p className="conflict-para-text">{block.localText}</p>
                      ) : (
                        <p className="conflict-para-empty">（我的版本已删除此段）</p>
                      )}
                    </div>

                    <div
                      className={`conflict-side conflict-side-remote${
                        choice.mode === "remote" ? " is-picked" : ""
                      }`}
                    >
                      <div className="conflict-side-label">{remoteLabel}</div>
                      {block.remoteText ? (
                        <p className="conflict-para-text">{block.remoteText}</p>
                      ) : (
                        <p className="conflict-para-empty">（服务器版本已删除此段）</p>
                      )}
                    </div>
                  </div>

                  {choice.mode === "custom" ? (
                    <label className="field conflict-custom-field">
                      <span className="label">手动合并这段内容</span>
                      <textarea
                        className="textarea"
                        value={choice.customText ?? ""}
                        onChange={(event) => updateCustomText(block.id, event.target.value)}
                        disabled={isBusy}
                      />
                    </label>
                  ) : null}
                </article>
              );
            })
          )}
        </div>}

        <section className="conflict-preview-section" aria-label="最终合并预览">
          <div className="conflict-preview-head">
            <label htmlFor="conflict-final-preview" className="conflict-block-title">
              最终合并预览（{intent === "local" ? localLabel : intent === "remote" ? remoteLabel : "自定义"}）
            </label>
            {manualPreview !== null ? (
              <button
                type="button"
                className="btn btn-sm btn-quiet"
                onClick={() => setManualPreview(null)}
                disabled={isBusy}
              >
                恢复按逐段选择生成
              </button>
            ) : null}
          </div>
          <textarea
            id="conflict-final-preview"
            className="textarea conflict-preview-textarea"
            value={finalMergedText}
            readOnly={wholeFileOnly}
            onChange={(event) => setManualPreview(event.target.value)}
            disabled={isBusy}
          />
        </section>

        <div className="modal-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose} disabled={isBusy}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleConfirm()}
            disabled={isBusy}
          >
            {isBusy ? <span className="spinner" aria-hidden="true" /> : <CheckIcon size="md" />}
            <span>确认合并保存</span>
          </button>
        </div>
      </div>
    </Modal>
  );
}
