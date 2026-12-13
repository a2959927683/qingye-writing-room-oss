import { useState } from "react";
import type { Chapter } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { VirtualList } from "./VirtualList";

interface Props {
  chapters: Chapter[];
  activeId?: string;
  onSelect: (id: string) => Promise<void>;
}

export function ChapterFinder({ chapters, activeId, onSelect }: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  function close() {
    setOpen(false);
    setQuery("");
  }

  const term = query.trim().toLocaleLowerCase();
  const ordinal = /^(?:第\s*)?(\d+)(?:\s*章)?$/.exec(term);
  const matches = open ? chapters.map((chapter, i) => ({ chapter, number: i + 1 }))
    .filter(({ chapter, number }) => ordinal ? number === Number(ordinal[1]) :
      chapter.title.toLocaleLowerCase().includes(term)) : [];

  return (
    <>
      <button type="button" className="btn btn-sm btn-quiet chapter-find-trigger"
        aria-label="查找章节" aria-haspopup="dialog" onClick={() => setOpen(true)}>查找</button>
      <Modal open={open} onClose={close} title="查找章节">
        <div className="chapter-find-body">
          <input type="search" className="input" aria-label="章节名或章号" placeholder="输入章节名或章号"
            value={query} onChange={event => setQuery(event.target.value)} />
          <VirtualList key={term} items={matches} itemHeight={48} height="min(48dvh, 24rem)"
            ariaLabel="章节搜索结果" empty={<p className="hint">没有匹配的章节</p>}
            getItemKey={({ chapter }) => chapter.id}
            renderItem={({ chapter, number }) => (
              <button type="button" className="btn btn-quiet chapter-find-result"
                aria-current={chapter.id === activeId ? "page" : undefined} onClick={() => {
                  close();
                  void onSelect(chapter.id);
                }}>
                <span>第 {number} 章</span>
                <strong>{chapter.title}</strong>
              </button>
            )} />
        </div>
      </Modal>
    </>
  );
}
