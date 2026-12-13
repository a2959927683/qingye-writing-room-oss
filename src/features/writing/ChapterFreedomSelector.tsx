import { useState, type ReactNode } from "react";
import type { Chapter, ChapterFreedom } from "../../../shared/types";
import { api, errorMessage, jsonBody } from "../../lib/api";
import "./writing-actions.css";

export interface ChapterFreedomSelectorProps {
  bookId: string;
  chapterId: string;
  lineId?: string;
  value?: ChapterFreedom;
  disabled?: boolean;
  compact?: boolean;
  onChange?: (next: ChapterFreedom, chapter?: Chapter) => void;
  onError?: (message: string) => void;
}

const FREEDOM_OPTIONS: ReadonlyArray<{
  value: ChapterFreedom;
  label: string;
  title: string;
  hint: string;
}> = [
  {
    value: "tight",
    label: "紧",
    title: "紧：严格遵循章纲节点与先后顺序，不擅自添加人物或支线",
    hint: "严格贴合章纲，不扩写新人物或新支线",
  },
  {
    value: "medium",
    label: "中",
    title: "中（默认）：按章纲推进核心事件，在细节与氛围上自然展开",
    hint: "按章纲推进核心剧情，自然润色场景细节",
  },
  {
    value: "loose",
    label: "松",
    title: "松：章纲作大方向指引，允许即兴加人物/支线并生成待确认标记",
    hint: "允许即兴发挥新细节与人物，完成后逐条交你确认",
  },
];

export function ChapterFreedomSelector({
  bookId,
  chapterId,
  lineId,
  value = "medium",
  disabled = false,
  compact = false,
  onChange,
  onError,
}: ChapterFreedomSelectorProps): ReactNode {
  const [saving, setSaving] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const current = FREEDOM_OPTIONS.find((item) => item.value === value) ?? FREEDOM_OPTIONS[1]!;

  async function selectFreedom(next: ChapterFreedom): Promise<void> {
    if (disabled || saving || next === value) return;
    setSaving(true);
    setLocalError(null);
    try {
      const query = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
      const { chapter } = await api<{ chapter: Chapter }>(
        `/api/books/${encodeURIComponent(bookId)}/framework/chapters/${encodeURIComponent(chapterId)}/freedom${query}`,
        {
          method: "PATCH",
          body: jsonBody({ freedom: next }),
        },
      );
      onChange?.(next, chapter);
    } catch (caught) {
      const msg = errorMessage(caught, "切换章节自由度失败");
      setLocalError(msg);
      onError?.(msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={`freedom-selector-wrap${compact ? " is-compact" : ""}`}>
      <div
        className="freedom-selector"
        role="radiogroup"
        aria-label="本章写作自由度"
        aria-busy={saving}
      >
        <span className="freedom-label">自由度</span>
        {FREEDOM_OPTIONS.map((option) => {
          const checked = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={checked}
              disabled={disabled || saving}
              title={option.title}
              data-freedom={option.value}
              className={`freedom-option${checked ? " is-active" : ""}`}
              onClick={() => void selectFreedom(option.value)}
            >
              {option.label}
            </button>
          );
        })}
      </div>
      {!compact ? <span className="freedom-hint">{current.hint}</span> : null}
      {localError ? (
        <span className="error-text" role="alert">
          {localError}
        </span>
      ) : null}
    </div>
  );
}
