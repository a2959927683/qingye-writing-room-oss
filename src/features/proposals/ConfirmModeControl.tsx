import { useId, type ReactNode } from "react";
import type { BookConfirmMode } from "../../../shared/writing-review";
import "../writing/writing-actions.css";

export interface ConfirmModeControlProps {
  value?: BookConfirmMode;
  disabled?: boolean;
  busy?: boolean;
  compact?: boolean;
  onChange: (next: BookConfirmMode) => Promise<void> | void;
}

const MODE_OPTIONS: ReadonlyArray<{
  value: BookConfirmMode;
  label: string;
  compactLabel: string;
  tooltip: string;
}> = [
  {
    value: "checklist",
    label: "先看再采纳（默认）",
    compactLabel: "先看再采纳",
    tooltip: "正文与设定修改先进入待审批清单，由你逐项查看对比后再采纳。",
  },
  {
    value: "auto_with_checkpoint",
    label: "自动采纳并留存档点",
    compactLabel: "自动采纳",
    tooltip:
      "AI 修改后先自动创建 git 存档点再直接生效，可一键回退；删除操作、后台预写、版本冲突与截断失败稿永不自动采纳。",
  },
];

export function ConfirmModeControl({
  value = "checklist",
  disabled = false,
  busy = false,
  compact = false,
  onChange,
}: ConfirmModeControlProps): ReactNode {
  const hintId = useId();
  const activeOption = MODE_OPTIONS.find((item) => item.value === value) ?? MODE_OPTIONS[0]!;

  return (
    <div className={`confirm-mode-wrap${compact ? " is-compact" : ""}`}>
      <div
        className="confirm-mode-group"
        role="radiogroup"
        aria-label="提案确认档位"
        aria-describedby={!compact ? hintId : undefined}
        aria-busy={busy}
      >
        {MODE_OPTIONS.map((option) => {
          const checked = value === option.value;
          const isAuto = option.value === "auto_with_checkpoint";
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={disabled || busy}
              title={option.tooltip}
              className={`confirm-mode-option${isAuto ? " is-auto" : ""}${checked ? " is-active" : ""}`}
              onClick={() => {
                if (!checked && !disabled && !busy) {
                  void onChange(option.value);
                }
              }}
            >
              {compact ? option.compactLabel : option.label}
            </button>
          );
        })}
      </div>
      {!compact ? (
        <p id={hintId} className="field-hint">
          {activeOption.tooltip}
        </p>
      ) : null}
    </div>
  );
}
