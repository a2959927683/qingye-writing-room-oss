import { preferredScrollBehavior } from "../../lib/motion";
import { useCallback, useEffect, useRef } from "react";
import type { BetaFinding, BetaFindingKind, TextAnchor } from "../../../shared/types";

export const BETA_HIGHLIGHT_NAME = "beta-reader-highlight";
export const BETA_ISSUE_HIGHLIGHT_NAME = "beta-reader-issue";
export const BETA_FOCUS_HIGHLIGHT_NAME = "beta-reader-focus";

const FOCUS_CLEAR_DELAY_MS = 3600;

const POSITIVE_KINDS = new Set<BetaFindingKind>([
  "highlight",
  "emotional_peak",
  "wants_more",
]);

export function isPositiveBetaKind(kind: BetaFindingKind): boolean {
  return POSITIVE_KINDS.has(kind);
}

function resolveEditorRoot(explicitRoot?: HTMLElement | null): HTMLElement | null {
  if (explicitRoot) return explicitRoot;
  if (typeof document === "undefined") return null;
  const tiptap = document.querySelector<HTMLElement>(".tiptap");
  return tiptap?.parentElement ?? tiptap;
}

function queryParagraphs(root: HTMLElement): Element[] {
  const tiptapParagraphs = [...root.querySelectorAll(".tiptap > p")];
  if (tiptapParagraphs.length > 0) return tiptapParagraphs;
  const directParagraphs = [...root.querySelectorAll(":scope > p")];
  if (directParagraphs.length > 0) return directParagraphs;
  const draftParagraphs = [...root.querySelectorAll(".draft-paragraph")];
  if (draftParagraphs.length > 0) return draftParagraphs;
  return [...root.querySelectorAll("p")];
}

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

export function locateBetaAnchorRange(root: HTMLElement, anchor: TextAnchor): Range | null {
  if (!anchor.quote) return null;
  const paragraphs = queryParagraphs(root);
  if (paragraphs.length === 0) return null;

  const text = paragraphs.map((paragraph) => paragraph.textContent ?? "").join("\n\n");
  const exact = `${anchor.before}${anchor.quote}${anchor.after}`;
  let start = -1;
  let end = -1;

  if (exact.length > 0) {
    const exactIndex = text.indexOf(exact);
    if (exactIndex >= 0 && text.indexOf(exact, exactIndex + 1) < 0) {
      start = exactIndex + anchor.before.length;
      end = start + anchor.quote.length;
    }
  }

  if (start < 0) {
    const quoteIndex = text.indexOf(anchor.quote);
    if (quoteIndex >= 0 && text.indexOf(anchor.quote, quoteIndex + 1) < 0) {
      start = quoteIndex;
      end = start + anchor.quote.length;
    }
  }

  if (start < 0 || end <= start) return null;

  let cursor = 0;
  let startPosition: [Node, number] | undefined;
  for (const paragraph of paragraphs) {
    const paragraphLength = paragraph.textContent?.length ?? 0;
    const paragraphEnd = cursor + paragraphLength;
    if (!startPosition && start >= cursor && start <= paragraphEnd) {
      startPosition = textPosition(paragraph, start - cursor);
    }
    if (startPosition && end <= paragraphEnd) {
      const range = paragraph.ownerDocument.createRange();
      range.setStart(...startPosition);
      range.setEnd(...textPosition(paragraph, end - cursor));
      return range;
    }
    cursor = paragraphEnd + 2;
  }
  return null;
}

export interface UseBetaHighlightsOptions {
  findings: readonly BetaFinding[];
  active: boolean;
  editorRoot?: HTMLElement | null;
  contentKey?: string | number;
}

export interface UseBetaHighlightsResult {
  locate: (anchor: TextAnchor) => boolean;
  clearFocus: () => void;
}

export function useBetaHighlights({
  findings,
  active,
  editorRoot,
  contentKey,
}: UseBetaHighlightsOptions): UseBetaHighlightsResult {
  const focusTimerRef = useRef<number | undefined>(undefined);
  const focusMarkRef = useRef<Highlight | null>(null);

  const clearFocus = useCallback(() => {
    window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = undefined;
    const registry = globalThis.CSS?.highlights;
    if (
      registry &&
      focusMarkRef.current &&
      registry.get(BETA_FOCUS_HIGHLIGHT_NAME) === focusMarkRef.current
    ) {
      registry.delete(BETA_FOCUS_HIGHLIGHT_NAME);
    }
    focusMarkRef.current = null;
  }, []);

  useEffect(() => {
    const registry = globalThis.CSS?.highlights;
    const HighlightCtor = globalThis.Highlight;
    const root = resolveEditorRoot(editorRoot);

    if (!active || !root || !registry || !HighlightCtor) {
      return;
    }

    const positiveMarks = new HighlightCtor();
    positiveMarks.priority = 2;
    const issueMarks = new HighlightCtor();
    issueMarks.priority = 2;

    let frame = 0;
    const refresh = () => {
      frame = 0;
      positiveMarks.clear();
      issueMarks.clear();

      for (const finding of findings) {
        if (finding.ignored || !finding.anchor) continue;
        const range = locateBetaAnchorRange(root, finding.anchor);
        if (!range) continue;
        if (isPositiveBetaKind(finding.kind)) {
          positiveMarks.add(range);
        } else {
          issueMarks.add(range);
        }
      }

      if (positiveMarks.size > 0) {
        registry.set(BETA_HIGHLIGHT_NAME, positiveMarks);
      } else if (registry.get(BETA_HIGHLIGHT_NAME) === positiveMarks) {
        registry.delete(BETA_HIGHLIGHT_NAME);
      }

      if (issueMarks.size > 0) {
        registry.set(BETA_ISSUE_HIGHLIGHT_NAME, issueMarks);
      } else if (registry.get(BETA_ISSUE_HIGHLIGHT_NAME) === issueMarks) {
        registry.delete(BETA_ISSUE_HIGHLIGHT_NAME);
      }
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
      if (registry.get(BETA_HIGHLIGHT_NAME) === positiveMarks) {
        registry.delete(BETA_HIGHLIGHT_NAME);
      }
      if (registry.get(BETA_ISSUE_HIGHLIGHT_NAME) === issueMarks) {
        registry.delete(BETA_ISSUE_HIGHLIGHT_NAME);
      }
    };
  }, [active, contentKey, editorRoot, findings]);

  useEffect(() => () => clearFocus(), [clearFocus]);

  const locate = useCallback(
    (anchor: TextAnchor): boolean => {
      const root = resolveEditorRoot(editorRoot);
      if (!root) return false;
      const range = locateBetaAnchorRange(root, anchor);
      if (!range) return false;
      const host =
        range.startContainer instanceof Element
          ? range.startContainer
          : range.startContainer.parentElement;
      if (!host) return false;
      host.scrollIntoView({ behavior: preferredScrollBehavior(), block: "center" });

      const registry = globalThis.CSS?.highlights;
      const HighlightCtor = globalThis.Highlight;
      if (registry && HighlightCtor) {
        clearFocus();
        const focusMark = new HighlightCtor(range);
        focusMark.priority = 3;
        focusMarkRef.current = focusMark;
        registry.set(BETA_FOCUS_HIGHLIGHT_NAME, focusMark);
        focusTimerRef.current = window.setTimeout(clearFocus, FOCUS_CLEAR_DELAY_MS);
        return true;
      }

      const selection = window.getSelection();
      if (selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
      return true;
    },
    [clearFocus, editorRoot],
  );

  return { locate, clearFocus };
}
