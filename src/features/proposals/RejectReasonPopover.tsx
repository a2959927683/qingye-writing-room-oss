import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { isImeComposing, isSubmitEnter } from "../../lib/ime";
import { CloseIcon, WarningIcon } from "../../components/icons";
import "../writing/writing-actions.css";

export interface RejectReasonPopoverProps {
  open: boolean;
  title?: string;
  presetReasons?: readonly string[];
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onSubmit: (reason?: string) => Promise<void> | void;
}

const DEFAULT_PRESET_REASONS = [
  "节奏太拖沓",
  "人物性格不符",
  "偏离章纲安排",
  "文风不够自然",
  "细节与前文矛盾",
] as const;

export function RejectReasonPopover({
  open,
  title = "说明拒绝原因（可选）",
  presetReasons = DEFAULT_PRESET_REASONS,
  busy = false,
  error = null,
  onCancel,
  onSubmit,
}: RejectReasonPopoverProps): ReactNode {
  const [reason, setReason] = useState("");

  useEffect(() => {
    if (!open) setReason("");
  }, [open]);

  if (!open) return null;

  const trimmed = reason.trim();

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (isImeComposing(event)) return;
    if (isSubmitEnter(event)) {
      event.preventDefault();
      if (!busy) void onSubmit(trimmed || undefined);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!busy) onCancel();
    }
  }

  return (
    <section
      className="reject-reason-popover"
      role="dialog"
      aria-label={title}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape" && !busy) {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <div className="row row-wrap">
        <strong className="reject-reason-title">{title}</strong>
        <span className="spacer" />
        <button
          type="button"
          className="btn btn-icon btn-sm btn-quiet"
          aria-label="取消拒绝"
          disabled={busy}
          onClick={onCancel}
        >
          <CloseIcon size="sm" />
        </button>
      </div>

      <p className="hint">
        写下不喜欢的原因后，系统会自动记住并写入「本书写作偏好」，后续写章与对话都会避开。
      </p>

      <div className="reject-reason-presets" role="group" aria-label="快捷原因">
        {presetReasons.map((preset) => {
          const selected = trimmed === preset;
          return (
            <button
              key={preset}
              type="button"
              className={`reject-chip-btn${selected ? " is-selected" : ""}`}
              aria-pressed={selected}
              disabled={busy}
              onClick={() => setReason(selected ? "" : preset)}
            >
              {preset}
            </button>
          );
        })}
      </div>

      <input
        className="input"
        value={reason}
        maxLength={240}
        disabled={busy}
        aria-label="拒绝原因"
        placeholder="或输入自定义原因（按 Enter 提交，Esc 取消）…"
        onChange={(event) => setReason(event.target.value)}
        onKeyDown={handleKeyDown}
      />

      {error ? (
        <p className="error-text" role="alert">
          <WarningIcon size="sm" />
          <span>{error}</span>
        </p>
      ) : null}

      <div className="reject-reason-actions">
        <button
          type="button"
          className="btn btn-sm btn-quiet"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="btn btn-sm btn-outline"
          disabled={busy}
          onClick={() => void onSubmit(undefined)}
        >
          跳过并拒绝
        </button>
        <button
          type="button"
          className="btn btn-sm btn-danger"
          disabled={busy || !trimmed}
          onClick={() => void onSubmit(trimmed)}
        >
          {busy ? "保存中…" : "拒绝并记住偏好"}
        </button>
      </div>
    </section>
  );
}
