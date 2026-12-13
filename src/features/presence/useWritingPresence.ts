import { useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import type { TextAnchor } from "../../../shared/types";
import { firstVisibleReadingParagraph, makeReadingAnchor, type ReadingParagraph } from "../reading/anchors";
import { matchPresenceParagraph } from "./anchors";
import { useReportPresence } from "./PresenceProvider";

interface WritingPresence {
  bookId: string;
  lineId: string;
  chapterId: string | null;
  textRef: RefObject<string>;
  textVersion?: string | number;
  bodyVisible: boolean;
}

function editorParagraphs(text: string): ReadingParagraph[] {
  const blocks: ReadingParagraph[] = [];
  let offset = 0;

  for (const boundary of text.matchAll(/(?:\r\n|\r(?!\n)|\n){2}/g)) {
    blocks.push({ offset, text: text.slice(offset, boundary.index) });
    offset = boundary.index + boundary[0].length;
  }
  blocks.push({ offset, text: text.slice(offset) });
  return blocks;
}

const paragraphsIn = (scroller: HTMLElement) => scroller.querySelector(".tiptap")?.getElementsByTagName("p");

export function useWritingPresence({ bookId, lineId, chapterId, textRef, textVersion, bodyVisible }: WritingPresence) {
  const paperScrollRef = useRef<HTMLDivElement>(null);
  const restoredScroll = useRef<{ element: HTMLElement; top: number } | null>(null);
  const { reportAnchor, restored } = useReportPresence(chapterId
    ? { bookId, lineId, chapterId, view: "write", selectedCardId: null }
    : null);
  const anchor = restored?.position.anchor;
  const applied = useRef<TextAnchor | null>(null);
  const anchorMissing = useMemo(() => {
    if (!anchor || textVersion === undefined) return false;
    const text = textRef.current;
    return matchPresenceParagraph(text, anchor, editorParagraphs(text)) === null;
  }, [anchor, textRef, textVersion]);

  useLayoutEffect(() => {
    if (!anchor || !bodyVisible || restored?.anchorMissing || applied.current === anchor) return;
    const frame = requestAnimationFrame(() => {
      const scroller = paperScrollRef.current;
      if (!scroller) return;
      const text = textRef.current;
      const blocks = editorParagraphs(text);
      const offset = matchPresenceParagraph(text, anchor, blocks);
      if (offset === null) return;
      const paragraph = paragraphsIn(scroller)?.[blocks.findIndex((block) => block.offset === offset)];
      if (paragraph) {
        applied.current = anchor;
        scroller.scrollTop += paragraph.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        restoredScroll.current = { element: scroller, top: scroller.scrollTop };
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [anchor, bodyVisible, restored?.anchorMissing, textRef, textVersion]);

  useEffect(() => {
    const scroller = paperScrollRef.current;
    if (!scroller || !chapterId || !bodyVisible) return;
    let previousText: string | undefined;
    let blocks: ReadingParagraph[] = [];
    const track = () => {
      if (!scroller.clientHeight || scroller.scrollHeight <= scroller.clientHeight) return;

      const restored = restoredScroll.current;
      if (restored?.element === scroller && Math.abs(restored.top - scroller.scrollTop) < 1) return;
      restoredScroll.current = null;
      const viewport = scroller.getBoundingClientRect();
      const nodes = paragraphsIn(scroller);
      if (!nodes?.length) return;
      let firstVisible = firstVisibleReadingParagraph(nodes, viewport.top);

      for (; firstVisible < nodes.length; firstVisible++) {
        const node = nodes[firstVisible]!;
        const rect = node.getBoundingClientRect();
        if (rect.top >= viewport.bottom) return;
        if (rect.bottom > viewport.top && node.textContent?.trim()) break;
      }
      if (firstVisible === nodes.length) return;
      const text = textRef.current;
      if (text !== previousText) {
        blocks = editorParagraphs(text);
        previousText = text;
      }
      const block = blocks[firstVisible];
      if (nodes.length !== blocks.length || !block?.text.trim()) return;
      reportAnchor({ ...makeReadingAnchor(chapterId, text, block), paragraphIndex: firstVisible });
    };
    scroller.addEventListener("scroll", track, { passive: true });
    return () => scroller.removeEventListener("scroll", track);
  }, [bodyVisible, chapterId, reportAnchor, textRef]);

  return { paperScrollRef, anchorMissing: anchorMissing || Boolean(restored?.anchorMissing) };
}
