import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
  type UIEvent,
} from "react";
import { SCALE_BUDGETS } from "../../../shared/scale";
import "./scale.css";

export type VirtualScrollAlign = "auto" | "start" | "center" | "end";

export interface VirtualListHandle {
  scrollToIndex: (index: number, align?: VirtualScrollAlign) => void;
  scrollToOffset: (offset: number) => void;
  getScrollElement: () => HTMLDivElement | null;
}

export interface VirtualListProps<T> {
  items: readonly T[];
  itemHeight: number;
  overscan?: number;
  getItemKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => ReactNode;
  height?: number | string;
  className?: string;
  innerClassName?: string;
  itemClassName?: string;
  role?: string;
  itemRole?: string;
  ariaLabel?: string;
  empty?: ReactNode;

  threshold?: number;
  onVisibleRangeChange?: (startIndex: number, endIndex: number) => void;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function VirtualListInner<T>(
  {
    items,
    itemHeight,
    overscan = SCALE_BUDGETS.virtualListOverscan,
    getItemKey,
    renderItem,
    height,
    className,
    innerClassName,
    itemClassName,
    role = "list",
    itemRole = "listitem",
    ariaLabel,
    empty = null,
    threshold = 0,
    onVisibleRangeChange,
  }: VirtualListProps<T>,
  ref: Ref<VirtualListHandle>,
): ReactNode {
  const safeItemHeight = Math.max(1, itemHeight);
  const safeOverscan = Math.max(0, Math.floor(overscan));
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof height === "number" && height > 0 ? height : Math.max(safeItemHeight * 10, 480),
  );

  const shouldVirtualize = items.length > threshold;
  const totalHeight = items.length * safeItemHeight;

  useLayoutEffect(() => {
    const node = viewportRef.current;
    if (!node) return;

    const measure = () => {
      const measured = node.clientHeight;
      if (measured > 0) {
        setViewportHeight((prev) => (prev === measured ? prev : measured));
      }
    };
    measure();

    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }

    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [height, shouldVirtualize]);

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const nextTop = event.currentTarget.scrollTop;
    setScrollTop((prev) => (prev === nextTop ? prev : nextTop));
  }, []);

  const scrollToOffset = useCallback(
    (offset: number) => {
      const node = viewportRef.current;
      if (!node) return;
      const maxOffset = Math.max(0, totalHeight - (node.clientHeight || viewportHeight));
      const next = clamp(offset, 0, maxOffset);
      node.scrollTop = next;
      setScrollTop((prev) => (prev === next ? prev : next));
    },
    [totalHeight, viewportHeight],
  );

  const scrollToIndex = useCallback(
    (index: number, align: VirtualScrollAlign = "auto") => {
      if (items.length === 0) return;
      const node = viewportRef.current;
      if (!node) return;
      const clampedIndex = clamp(Math.floor(index), 0, items.length - 1);
      const itemTop = clampedIndex * safeItemHeight;
      const itemBottom = itemTop + safeItemHeight;
      const currentHeight = node.clientHeight || viewportHeight;
      const currentTop = node.scrollTop;
      const currentBottom = currentTop + currentHeight;

      let targetTop = currentTop;
      if (align === "start") {
        targetTop = itemTop;
      } else if (align === "end") {
        targetTop = itemBottom - currentHeight;
      } else if (align === "center") {
        targetTop = itemTop - (currentHeight - safeItemHeight) / 2;
      } else {
        if (itemTop < currentTop) {
          targetTop = itemTop;
        } else if (itemBottom > currentBottom) {
          targetTop = itemBottom - currentHeight;
        } else {
          return;
        }
      }

      scrollToOffset(targetTop);
    },
    [items.length, safeItemHeight, scrollToOffset, viewportHeight],
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToIndex,
      scrollToOffset,
      getScrollElement: () => viewportRef.current,
    }),
    [scrollToIndex, scrollToOffset],
  );

  const range = useMemo(() => {
    if (items.length === 0) return { start: 0, end: -1 };
    if (!shouldVirtualize) return { start: 0, end: items.length - 1 };

    const visibleStart = Math.floor(scrollTop / safeItemHeight);
    const visibleEnd = Math.ceil((scrollTop + viewportHeight) / safeItemHeight) - 1;
    const start = clamp(visibleStart - safeOverscan, 0, items.length - 1);
    const end = clamp(visibleEnd + safeOverscan, 0, items.length - 1);
    return { start, end };
  }, [items.length, safeItemHeight, safeOverscan, scrollTop, shouldVirtualize, viewportHeight]);

  useEffect(() => {
    if (!onVisibleRangeChange || range.end < range.start) return;
    onVisibleRangeChange(range.start, range.end);
  }, [onVisibleRangeChange, range.end, range.start]);

  const viewportStyle: CSSProperties | undefined =
    height !== undefined ? { height } : undefined;
  const viewportClassName = className
    ? `v5-vlist-viewport ${className}`
    : "v5-vlist-viewport";

  if (items.length === 0) {
    return (
      <div
        ref={viewportRef}
        className={viewportClassName}
        style={viewportStyle}
        role={role}
        aria-label={ariaLabel}
      >
        {empty ? <div className="v5-vlist-empty">{empty}</div> : null}
      </div>
    );
  }

  if (!shouldVirtualize) {
    const plainClassName = innerClassName
      ? `v5-vlist-plain ${innerClassName}`
      : "v5-vlist-plain";
    const rowClassName = itemClassName
      ? `v5-vlist-plain-item ${itemClassName}`
      : "v5-vlist-plain-item";
    return (
      <div
        ref={viewportRef}
        className={viewportClassName}
        style={viewportStyle}
        role={role}
        aria-label={ariaLabel}
        onScroll={handleScroll}
      >
        <div className={plainClassName}>
          {items.map((item, index) => (
            <div
              key={getItemKey(item, index)}
              className={rowClassName}
              role={itemRole}
              aria-setsize={items.length}
              aria-posinset={index + 1}
              data-virtual-index={index}
              style={{ minHeight: safeItemHeight }}
            >
              {renderItem(item, index)}
            </div>
          ))}
        </div>
      </div>
    );
  }

  const spacerClassName = innerClassName
    ? `v5-vlist-spacer ${innerClassName}`
    : "v5-vlist-spacer";
  const rowClassName = itemClassName
    ? `v5-vlist-item ${itemClassName}`
    : "v5-vlist-item";

  const rendered: ReactNode[] = [];
  for (let index = range.start; index <= range.end; index += 1) {
    const item = items[index];
    rendered.push(
      <div
        key={getItemKey(item, index)}
        className={rowClassName}
        role={itemRole}
        aria-setsize={items.length}
        aria-posinset={index + 1}
        data-virtual-index={index}
        style={{
          height: safeItemHeight,
          transform: `translateY(${index * safeItemHeight}px)`,
        }}
      >
        {renderItem(item, index)}
      </div>,
    );
  }

  return (
    <div
      ref={viewportRef}
      className={viewportClassName}
      style={viewportStyle}
      role={role}
      aria-label={ariaLabel}
      onScroll={handleScroll}
    >
      <div className={spacerClassName} style={{ height: totalHeight }}>
        {rendered}
      </div>
    </div>
  );
}

export const VirtualList = forwardRef(VirtualListInner) as <T>(
  props: VirtualListProps<T> & { ref?: Ref<VirtualListHandle> },
) => ReactNode;
