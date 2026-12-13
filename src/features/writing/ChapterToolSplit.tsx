import { useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronDownIcon } from "../../components/icons";
import "./chapter-tool-split.css";

const STORAGE_KEY = "qingye.writing.chapterToolSplit";
const DEFAULT = 34, MIN = 15, MAX = 66, SNAP = 8;
type Preference = { open: boolean; size: number };
const clamp = (size: number) => Math.round(Math.max(MIN, Math.min(MAX, size)));
function readPreference(): Preference {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<Preference> | null;
    if (saved && typeof saved.open === "boolean" && typeof saved.size === "number" && Number.isFinite(saved.size)) {
      return { open: saved.open, size: clamp(saved.size) };
    }
  } catch {   }
  return { open: true, size: DEFAULT };
}

export function ChapterToolSplit({ directory, tools }: { directory: ReactNode; tools: ReactNode }) {
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; y: number; start: number; height: number } | null>(null);
  const [pref, setPref] = useState(readPreference);
  const [preview, setPreview] = useState<number | null>(null);
  const id = useId();
  const size = preview ?? (pref.open ? pref.size : 0);
  const open = size > 0;

  useEffect(() => {
    try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pref)); } catch {   }
  }, [pref]);

  function apply(size: number) {

    setPref(prev => size === 0 ? { ...prev, open: false } : { open: true, size: clamp(size) });
  }
  function toggle() { setPref(prev => ({ ...prev, open: !prev.open })); }
  function begin(e: PointerEvent<HTMLDivElement>) {
    const height = frame.current?.clientHeight;
    if (!height || drag.current || !e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, y: e.clientY, start: size, height };
    setPreview(size);
  }
  function pointerSize(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return null;
    const requested = d.start + (d.y - e.clientY) * 100 / d.height;
    return requested < SNAP ? 0 : clamp(requested);
  }
  function cancel(e: PointerEvent<HTMLDivElement>) {
    if (drag.current?.id !== e.pointerId) return;
    drag.current = null;
    setPreview(null);
  }
  function finish(e: PointerEvent<HTMLDivElement>) {
    const next = pointerSize(e);
    if (next === null) return;
    apply(next);
    cancel(e);
  }
  function onKey(e: KeyboardEvent) {
    const step = e.shiftKey ? 10 : 5;
    switch (e.key) {
      case "ArrowUp": apply(open ? size + step : MIN); break;
      case "ArrowDown": apply(size <= MIN ? 0 : size - step); break;
      case "Home": apply(0); break;
      case "End": apply(MAX); break;
      case "Enter": case " ": toggle(); break;
      default: return;
    }
    e.preventDefault();
  }

  return <div className="chapter-tool-split" ref={frame}
    style={{ "--chapter-tool-size": size + "%" } as CSSProperties} data-resizing={preview !== null || undefined}>
    {directory}
    <div className="chapter-tool-divider" data-open={open}>
      <div className="chapter-tool-grip" role="separator" tabIndex={0} aria-orientation="horizontal"
        aria-label="调整章节工具区高度" aria-controls={id} aria-valuemin={0} aria-valuemax={MAX}
        aria-valuenow={size} aria-valuetext={open ? `工具区占 ${size}%` : "工具区已收起"}
        title="上下拖动调节高度，拖到底收起。也可用方向键调节，回车收起或展开。"
        onKeyDown={onKey} onPointerDown={begin} onPointerMove={e => {
          const next = pointerSize(e); if (next !== null) setPreview(next);
        }} onPointerUp={finish} onPointerCancel={cancel} onLostPointerCapture={cancel}>
        <svg className="chapter-tool-grip-mark" aria-hidden="true" viewBox="0 0 16 12" fill="currentColor">
          {[3, 8, 13].map(x => <g key={x}><circle cx={x} cy="4" r="1.3" /><circle cx={x} cy="8" r="1.3" /></g>)}
        </svg>
        <span>章节工具</span>
      </div>
      <button type="button" className="chapter-tool-toggle" aria-label={open ? "收起章节工具" : "展开章节工具"}
        aria-expanded={open} aria-controls={id} onClick={toggle}>
        {open ? "收起" : "展开工具"}<ChevronDownIcon size="sm" />
      </button>
    </div>
    <div id={id} className="chapter-tool-slot" hidden={!open}>{tools}</div>
  </div>;
}
