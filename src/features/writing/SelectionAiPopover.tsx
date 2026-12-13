import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CloseIcon, PenIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import type { EditorSelectionInfo } from "../../components/ChapterEditor";
import { api, jsonBody } from "../../lib/api";
import { isSubmitEnter } from "../../lib/ime";
import "./selection-ai.css";

interface SelectionRewriteResponse {
  checklist: { id: string };
}

interface PopoverCoords {
  top: number;
  left: number;
  placement: "top" | "bottom";
  hidden: boolean;
}

export function SelectionAiPopover({
  bookId,
  chapterId,
  getBaseVersion,
  baseVersion,
  selection,
  configured,
  ensureSaved,
  onClearSelection,
  onChecklistCreated,
}: {
  bookId: string;
  chapterId: string;
  getBaseVersion?: () => string;
  baseVersion?: string;
  selection: EditorSelectionInfo | null;
  configured: boolean;
  ensureSaved: () => Promise<boolean>;
  onClearSelection: () => void;
  onChecklistCreated: (checklistId: string) => void;
}): ReactNode {
  const [instruction, setInstruction] = useState("");
  const [busyMode, setBusyMode] = useState<"expand" | "rewrite" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawPreview, setRawPreview] = useState<string | null>(null);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const busyRef = useRef(false);
  const bubbleRef = useRef<HTMLElement>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  const dismiss = useCallback(() => {
    if (bubbleRef.current?.contains(document.activeElement)) {
      document.querySelector<HTMLElement>('.paper-scroll .tiptap[contenteditable="true"]')?.focus({ preventScroll: true });
    }
    onClearSelection();
  }, [onClearSelection]);

  const updatePosition = useCallback(() => {
    const active = selectionRef.current;
    if (!active) {
      setCoords(null);
      return;
    }
    const bubble = bubbleRef.current;
    const scroller = document.querySelector(".paper-scroll");
    const scrollerRect = scroller?.getBoundingClientRect();
    const live = active.getRect?.() ?? active;
    const margin = 12;
    const gap = 12;
    const width = bubble?.offsetWidth ?? Math.min(460, window.innerWidth - margin * 2);
    const height = bubble?.offsetHeight ?? 48;

    const viewport = window.visualViewport;
    const topEdge = viewport?.offsetTop ?? 0;
    const bottomEdge = topEdge + (viewport?.height ?? window.innerHeight);
    const minY = Math.max(topEdge + margin, (scrollerRect?.top ?? topEdge) + 4);
    const maxY = Math.min(bottomEdge - margin, (scrollerRect?.bottom ?? bottomEdge) - 4);
    const minX = scrollerRect ? Math.max(margin, scrollerRect.left + margin) : margin;
    const maxX = scrollerRect ? Math.min(window.innerWidth - margin, scrollerRect.right - margin) : window.innerWidth - margin;
    const editing = bubble?.contains(document.activeElement);
    const hidden = !editing && Boolean(scrollerRect && (live.bottom <= scrollerRect.top + 8 || live.top >= scrollerRect.bottom - 8));

    const canFitTop = live.top - height - gap >= minY;
    const canFitBottom = live.bottom + gap + height <= maxY;
    let placement: "top" | "bottom";
    let rawTop: number;
    if (canFitTop) {
      placement = "top";
      rawTop = live.top - height - gap;
    } else if (canFitBottom) {
      placement = "bottom";
      rawTop = live.bottom + gap;
    } else if (minY - live.top <= live.bottom - maxY) {

      placement = "top";
      rawTop = minY;
    } else {
      placement = "bottom";
      rawTop = maxY - height;
    }

    const fallbackCenter = (live.left + live.right) / 2;
    const anchorX =
      placement === "top"
        ? (live.topCenterX ?? fallbackCenter)
        : (live.bottomCenterX ?? fallbackCenter);
    const availableWidth = maxX - minX;
    const clampedLeft =
      availableWidth <= width
        ? Math.max(margin, Math.min(window.innerWidth - margin - width, minX + (availableWidth - width) / 2))
        : Math.max(minX, Math.min(maxX - width, anchorX - width / 2));
    const maxTop = Math.max(minY, maxY - height);
    const clampedTop = Math.max(minY, Math.min(maxTop, rawTop));
    setCoords({ top: Math.round(clampedTop), left: Math.round(clampedLeft), placement, hidden });
  }, []);

  useLayoutEffect(() => {
    updatePosition();
  }, [selection, error, rawPreview, updatePosition]);

  useEffect(() => {
    if (!selection) return;
    let rafId = 0;
    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        updatePosition();
      });
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !busyRef.current) {
        dismiss();
      }
    };
    const handlePointerDown = (event: MouseEvent) => {
      if (busyRef.current) return;
      const target = event.target as HTMLElement | null;
      if (!target) return;
      if (bubbleRef.current?.contains(target)) return;
      if (target.closest(".ProseMirror")) return;
      onClearSelection();
    };
    window.addEventListener("keydown", handleKey);
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("resize", scheduleUpdate);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", scheduleUpdate);
    viewport?.addEventListener("scroll", scheduleUpdate);
    const scroller = document.querySelector(".paper-scroll");
    scroller?.addEventListener("scroll", scheduleUpdate, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("resize", scheduleUpdate);
      viewport?.removeEventListener("resize", scheduleUpdate);
      viewport?.removeEventListener("scroll", scheduleUpdate);
      scroller?.removeEventListener("scroll", scheduleUpdate);
    };
  }, [dismiss, onClearSelection, selection, updatePosition]);

  if (!selection) return null;

  async function run(mode: "expand" | "rewrite"): Promise<void> {
    if (!selection || busyRef.current) return;
    if (!configured) {
      setError("还没有配置 AI 中转站，请先在设置中配置后再试");
      return;
    }
    busyRef.current = true;
    setBusyMode(mode);
    setError(null);
    setRawPreview(null);
    try {
      const saved = await ensureSaved();
      if (!saved) {
        setError("正文还有未保存的修改，请稍等自动保存完成再发起划段改写");
        return;
      }
      const latestBaseVersion = getBaseVersion ? getBaseVersion() : baseVersion;
      const res = await api<SelectionRewriteResponse>(
        `/api/books/${bookId}/chapters/${chapterId}/selection-rewrite`,
        {
          method: "POST",
          body: jsonBody({
            mode,
            quote: selection.quote,
            before: selection.before,
            after: selection.after,
            instruction: instruction.trim(),
            baseVersion: latestBaseVersion,
          }),
        },
      );
      setInstruction("");
      onClearSelection();
      onChecklistCreated(res.checklist.id);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : "划段 AI 修改失败，原稿已保留，请重试";
      setError(message);
      const preview = (caught as { details?: { rawOutputPreview?: string } })?.details?.rawOutputPreview;
      if (typeof preview === "string" && preview.trim()) setRawPreview(preview);
    } finally {
      setBusyMode(null);
      busyRef.current = false;
    }
  }

  return createPortal(
    <section
      ref={bubbleRef}
      className="selection-ai-bubble"
      role="region"
      aria-label="划段 AI 修改"
      data-placement={coords?.placement ?? "top"}
      data-hidden={coords?.hidden ? "true" : "false"}
      style={{
        top: `${coords?.top ?? Math.max(12, Math.round(selection.top - 60))}px`,
        left: `${coords?.left ?? Math.max(12, Math.round(selection.left))}px`,
      }}
      onMouseDown={(event) => {
        if (!(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
        }
      }}
    >
      <div className="selection-ai-row">
        <div className="selection-ai-caption"><span>选中修改</span><small>{Array.from(selection.quote).length} 字</small></div>
        <button
          type="button"
          className="btn btn-sm btn-quiet selection-ai-btn"
          onClick={() => void run("rewrite")}
          disabled={busyMode !== null}
        >
          <PenIcon size="sm" />
          {busyMode === "rewrite" ? "改写中…" : "AI 改写"}
        </button>
        <button
          type="button"
          className="btn btn-sm btn-quiet selection-ai-btn"
          onClick={() => void run("expand")}
          disabled={busyMode !== null}
        >
          <SparkleIcon size="sm" />
          {busyMode === "expand" ? "扩写中…" : "AI 扩写"}
        </button>
        <button
          type="button"
          className="btn btn-icon btn-sm btn-quiet selection-ai-close"
          onClick={() => {
            setError(null);
            setRawPreview(null);
            dismiss();
          }}
          aria-label="取消选区"
          title="取消选区 (Esc)"
          disabled={busyMode !== null}
        >
          <CloseIcon size="sm" />
        </button>
      </div>
      <div className="selection-ai-field">
        <input
          className="selection-ai-input"
          value={instruction}
          maxLength={200}
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            if (isSubmitEnter(event)) {
              event.preventDefault();
              void run("rewrite");
            }
          }}
          placeholder="补充修改要求（选填）"
          aria-label="划段改写要求"
          disabled={busyMode !== null}
        />
      </div>
      {error ? (
        <div className="alert alert-error selection-ai-error" role="alert">
          <WarningIcon size="md" className="alert-icon" />
          <div className="stack-xs">
            <span>{error}</span>
            {rawPreview ? <pre className="selection-ai-preview">{rawPreview}</pre> : null}
          </div>
        </div>
      ) : null}
    </section>,
    document.body,
  );
}
