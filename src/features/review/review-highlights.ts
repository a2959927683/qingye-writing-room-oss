import { preferredScrollBehavior } from "../../lib/motion";
import { useCallback, useEffect, useRef } from "react";
import type { TextAnchor } from "../../../shared/types";
import type { ReviewAnnotation } from "../../../shared/writing-review";

const highlightName = "chapter-review-annotation";
const focusHighlightName = "chapter-review-focus";
const focusClearDelayMs = 3600;

function textPosition(paragraph: Element, offset: number): [Node, number] {
  const walker = paragraph.ownerDocument.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
  let remaining = offset;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    const length = node.textContent?.length ?? 0;
    if (remaining <= length) return [node, remaining];
    remaining -= length;
  }
  return [paragraph, paragraph.childNodes.length];
}

function anchorRange(root: HTMLElement, target: "body" | "draft", anchor: TextAnchor): Range | null {
  const selector = target === "draft" ? ".draft-paragraph" : ".tiptap > p";
  const paragraphs = [...root.querySelectorAll(selector)];
  const text = paragraphs.map((paragraph) => paragraph.textContent ?? "").join("\n\n");
  const exact = anchor.before + anchor.quote + anchor.after;
  const index = text.indexOf(exact);
  if (index < 0 || text.indexOf(exact, index + 1) >= 0) return null;
  const start = index + anchor.before.length;
  const end = start + anchor.quote.length;
  let at = 0;
  let startPosition: [Node, number] | undefined;
  for (const paragraph of paragraphs) {
    const paragraphEnd = at + (paragraph.textContent?.length ?? 0);
    if (start >= at && start <= paragraphEnd) startPosition = textPosition(paragraph, start - at);
    if (startPosition && end <= paragraphEnd) {
      const range = document.createRange();
      range.setStart(...startPosition);
      range.setEnd(...textPosition(paragraph, end - at));
      return range;
    }
    at = paragraphEnd + 2;
  }
  return null;
}

export function useReviewHighlights(
  target: "body" | "draft",
  annotations: readonly ReviewAnnotation[],
  active: boolean,
  contentKey?: string | number,
) {
  const ref = useRef<HTMLDivElement>(null);
  const focusTimerRef = useRef<number | undefined>(undefined);
  const focusMarkRef = useRef<Highlight | null>(null);

  const clearFocus = useCallback(() => {
    window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = undefined;
    const registry = globalThis.CSS?.highlights;
    if (registry && focusMarkRef.current && registry.get(focusHighlightName) === focusMarkRef.current) {
      registry.delete(focusHighlightName);
    }
    focusMarkRef.current = null;
  }, []);

  useEffect(() => {
    const root = ref.current;
    if (!active || !root || !globalThis.CSS?.highlights || !globalThis.Highlight) return;
    if (annotations.length === 0) {
      globalThis.CSS.highlights.delete(highlightName);
      return;
    }
    const marks = new Highlight();
    marks.priority = 2;
    let frame = 0;
    const refresh = () => {
      frame = 0;
      marks.clear();
      for (const annotation of annotations) {
        if (annotation.ignored) continue;
        const range = anchorRange(root, target, annotation.anchor);
        if (range) marks.add(range);
      }
      globalThis.CSS.highlights.set(highlightName, marks);
    };
    const observer = new MutationObserver(() => {
      if (!frame) frame = window.requestAnimationFrame(refresh);
    });
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    refresh();
    frame = window.requestAnimationFrame(refresh);
    return () => {
      observer.disconnect();
      if (frame) window.cancelAnimationFrame(frame);
      if (globalThis.CSS.highlights.get(highlightName) === marks) {
        globalThis.CSS.highlights.delete(highlightName);
      }
    };
  }, [active, annotations, contentKey, target]);

  useEffect(() => () => clearFocus(), [clearFocus]);

  const locate = useCallback((anchor: TextAnchor): boolean => {
    const range = ref.current ? anchorRange(ref.current, target, anchor) : null;
    if (!range) return false;
    if (!range.startContainer.parentElement) return false;
    range.startContainer.parentElement.scrollIntoView({ behavior: preferredScrollBehavior(), block: "center" });

    if (globalThis.CSS?.highlights && globalThis.Highlight) {
      clearFocus();
      const focusMark = new Highlight(range);
      focusMark.priority = 3;
      focusMarkRef.current = focusMark;
      globalThis.CSS.highlights.set(focusHighlightName, focusMark);
      focusTimerRef.current = window.setTimeout(clearFocus, focusClearDelayMs);
      return true;
    }

    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
    return true;
  }, [clearFocus, target]);

  return { ref, locate, clearFocus };
}
