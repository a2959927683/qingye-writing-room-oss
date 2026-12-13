import { useEffect, useRef } from "react";
import type { ReadingView } from "../../../shared/types";
import { formatCount } from "../../lib/format";
import { VirtualList, type VirtualListHandle } from "../scale/VirtualList";

interface ReadingTocProps {
  toc: ReadingView["toc"];
  activeId?: string;
  activeIndex: number;
  open: boolean;
  onSelect: (id: string) => void;
}

export function ReadingToc({ toc, activeId, activeIndex, open, onSelect }: ReadingTocProps) {
  const listRef = useRef<VirtualListHandle | null>(null);
  useEffect(() => {
    if (activeIndex >= 0) listRef.current?.scrollToIndex(activeIndex, "auto");
  }, [activeIndex, open]);

  return (
    <nav className="reading-toc-list" aria-label="章节目录">
      {toc.length === 0 ? (
        <p className="lore-rail-empty">还没有写完的章。写完的章会按顺序汇编到这里。</p>
      ) : (
        <VirtualList
          ref={listRef}
          items={toc}
          itemHeight={56}
          height="100%"
          threshold={120}
          getItemKey={(entry) => entry.id}
          ariaLabel="章节目录"
          renderItem={(entry) => (
            <button
              type="button"
              className={`reading-toc-item${entry.id === activeId ? " is-active" : ""}`}
              style={{ width: "100%", height: "100%" }}
              onClick={() => onSelect(entry.id)}
              aria-current={entry.id === activeId ? "page" : undefined}
            >
              <span className="reading-toc-num">第 {entry.number} 章</span>
              <span className="reading-toc-title">{entry.title}</span>
              <span className="reading-toc-words">{formatCount(entry.wordCount)} 字</span>
            </button>
          )}
        />
      )}
    </nav>
  );
}
