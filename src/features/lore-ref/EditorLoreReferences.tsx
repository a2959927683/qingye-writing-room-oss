import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { compileLoreMatcher, type LoreNameMatch, type LoreNameMatcher, type LoreReferenceCard } from "./catalog";
import "./lore-reference.css";

const HIGHLIGHT_KEY = "lore-mentions";
const activeHighlights = new Map<HTMLElement, Range[]>();

function registerHighlights(root: HTMLElement, ranges: Range[]): void {
  if (ranges.length > 0) activeHighlights.set(root, ranges);
  else activeHighlights.delete(root);

  if (activeHighlights.size === 0) CSS.highlights.delete(HIGHLIGHT_KEY);
  else CSS.highlights.set(HIGHLIGHT_KEY, new Highlight(...[...activeHighlights.values()].flat()));
}

function textRange(block: HTMLElement, start: number, end: number): Range | null {
  const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const range = block.ownerDocument.createRange();
  let cursor = 0;
  let fromFound = false;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const next = cursor + (node.nodeValue?.length ?? 0);
    if (!fromFound && start < next) {
      range.setStart(node, start - cursor);
      fromFound = true;
    }
    if (fromFound && end <= next) {
      range.setEnd(node, end - cursor);
      return range;
    }
    cursor = next;
  }
  return null;
}

function matchCaret(
  root: HTMLElement,
  matcher: LoreNameMatcher,
  node: Node,
  offset: number,
  hit?: { x: number; y: number },
): LoreNameMatch | undefined {
  const element = node instanceof Element ? node : node.parentElement;
  const block = element?.closest<HTMLElement>("p");
  if (!block || !root.contains(block) || !block.closest("[contenteditable='true']")) return;
  const before = block.ownerDocument.createRange();
  before.setStart(block, 0);
  before.setEnd(node, offset);
  const at = before.toString().length;
  return matcher.find(block.textContent ?? "").find((match) => {
    if (at < match.start || at > match.end) return false;
    if (!hit) return at < match.end;

    const range = textRange(block, match.start, match.end);
    return Array.from(range?.getClientRects() ?? []).some(
      (rect) => hit.x >= rect.left && hit.x <= rect.right &&
        hit.y >= rect.top && hit.y <= rect.bottom,
    );
  });
}

function matchPoint(root: HTMLElement, matcher: LoreNameMatcher, x: number, y: number): LoreNameMatch | undefined {
  const doc = root.ownerDocument;
  const caret = doc.caretPositionFromPoint?.(x, y);
  if (caret) return matchCaret(root, matcher, caret.offsetNode, caret.offset, { x, y });
  const range = doc.caretRangeFromPoint?.(x, y);
  if (range) return matchCaret(root, matcher, range.startContainer, range.startOffset, { x, y });
}

export interface EditorLoreReferencesProps {
  cards: readonly LoreReferenceCard[];
  onSelect: (cardIds: readonly string[]) => void;
  children: ReactNode;
}

export function EditorLoreReferences({ cards, onSelect, children }: EditorLoreReferencesProps): ReactNode {
  const rootRef = useRef<HTMLDivElement>(null);
  const matcher = useMemo(() => compileLoreMatcher(cards), [cards]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || cards.length === 0 || typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
    let scheduled = 0;
    const repaint = () => {
      scheduled = 0;
      const ranges = [...root.querySelectorAll<HTMLElement>("[contenteditable='true'] p")].flatMap((block) =>
        matcher.find(block.textContent ?? "").flatMap((match) => {
          const range = textRange(block, match.start, match.end);
          return range ? [range] : [];
        }),
      );
      registerHighlights(root, ranges);
    };
    const observer = new MutationObserver(() => {
      if (!scheduled) scheduled = requestAnimationFrame(repaint);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    repaint();
    return () => {
      observer.disconnect();
      if (scheduled) cancelAnimationFrame(scheduled);
      registerHighlights(root, []);
    };
  }, [cards.length, matcher]);

  return (
    <div
      ref={rootRef}
      aria-keyshortcuts="Alt+Enter"
      onClick={(event) => {
        if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || event.detail !== 1) return;
        const doc = event.currentTarget.ownerDocument;
        if (doc.getSelection()?.isCollapsed === false) return;
        const match = matchPoint(event.currentTarget, matcher, event.clientX, event.clientY);
        if (match) onSelect(match.cardIds);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || !event.altKey || event.nativeEvent.isComposing) return;
        const cursor = event.currentTarget.ownerDocument.getSelection();
        if (!cursor?.isCollapsed || !cursor.anchorNode) return;
        const match = matchCaret(event.currentTarget, matcher, cursor.anchorNode, cursor.anchorOffset);
        if (!match) return;
        event.preventDefault();
        onSelect(match.cardIds);
      }}
    >
      {children}
    </div>
  );
}

export function LoreLinkedText({
  text,
  cards,
  onSelect,
}: {
  text: string;
  cards: readonly LoreReferenceCard[];
  onSelect: EditorLoreReferencesProps["onSelect"];
}): ReactNode {
  const matches = useMemo(() => compileLoreMatcher(cards).find(text), [cards, text]);
  return <>
    {matches.map((match, index) => (
      <span key={match.start}>
        {text.slice(matches[index - 1]?.end ?? 0, match.start)}
        <button
          type="button"
          className="lore-inline-mention"
          onClick={() => onSelect(match.cardIds)}
          aria-label={`查看${match.text}的资料卡`}
        >
          {match.text}
        </button>
      </span>
    ))}
    {text.slice(matches.at(-1)?.end ?? 0)}
  </>;
}
