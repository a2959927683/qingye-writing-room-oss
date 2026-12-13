import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

const STORAGE_KEY = "qingye.writing.railWidths";
export const RAIL_DEFAULTS = { left: 252, right: 348 } as const;
const LIMITS = { left: [190, 360], right: [280, 560] } as const;
const MIN_PAPER = 420;
const GRID_CHROME_PX = 56;
type Side = keyof typeof RAIL_DEFAULTS;
type RailWidths = Record<Side, number>;

function clampWidth(side: Side, value: number, available: number = Infinity): number {
  const [min, max] = LIMITS[side];
  return Math.round(Math.max(min, Math.min(value, max, available)));
}

function resizeTo(current: RailWidths, side: Side, requested: number, containerWidth: number): RailWidths {
  const opposite = current[side === "left" ? "right" : "left"];
  const available = (containerWidth || 1280) - MIN_PAPER - GRID_CHROME_PX - opposite;
  const width = clampWidth(side, requested, available);
  return width === current[side] ? current : { ...current, [side]: width };
}

function readStoredWidths(): RailWidths {
  try {
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<RailWidths>;
    return {
      left: Number.isFinite(saved.left) ? clampWidth("left", saved.left!) : RAIL_DEFAULTS.left,
      right: Number.isFinite(saved.right) ? clampWidth("right", saved.right!) : RAIL_DEFAULTS.right,
    };
  } catch {
    return { ...RAIL_DEFAULTS };
  }
}

export function useResizableRails() {
  const [widths, setWidths] = useState<RailWidths>(readStoredWidths);
  const [draggingSide, setDraggingSide] = useState<Side | null>(null);
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  useEffect(() => {
    if (draggingSide) return;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(widths));
    } catch {

    }
  }, [draggingSide, widths]);

  const startResize = useCallback((side: Side, event: ReactPointerEvent<HTMLDivElement>, containerWidth: number) => {
    if (event.button !== 0 || !event.isPrimary || endDrag.current) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const initialWidth = widths[side];
    let latestX = startX;
    let frame: number | null = null;

    const prevSelect = document.body.style.userSelect;
    const prevCursor = document.body.style.cursor;
    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    setDraggingSide(side);

    function applyWidth() {
      frame = null;
      const delta = side === "left" ? latestX - startX : startX - latestX;
      setWidths((current) => resizeTo(current, side, initialWidth + delta, containerWidth));
    }

    function move(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      latestX = event.clientX;
      frame ??= requestAnimationFrame(applyWidth);
    }

    function finish() {
      if (frame !== null) cancelAnimationFrame(frame);
      applyWidth();
      endDrag.current = null;
      setDraggingSide(null);
      document.body.style.userSelect = prevSelect;
      document.body.style.cursor = prevCursor;
      window.removeEventListener("blur", finish);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    }

    function end(event: PointerEvent) {
      if (event.pointerId !== pointerId) return;
      if (event.type === "pointerup") latestX = event.clientX;
      finish();
    }

    endDrag.current = finish;
    window.addEventListener("blur", finish);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  }, [widths]);

  const nudgeSide = useCallback((side: Side, delta: number, containerWidth: number) => {
    const change = side === "left" ? delta : -delta;
    setWidths((current) => resizeTo(current, side, current[side] + change, containerWidth));
  }, []);

  const resetSide = useCallback((side: Side) => {
    setWidths((current) => ({ ...current, [side]: RAIL_DEFAULTS[side] }));
  }, []);

  return { leftWidth: widths.left, rightWidth: widths.right, draggingSide, startResize, nudgeSide, resetSide };
}
