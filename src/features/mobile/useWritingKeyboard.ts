import { useEffect, type RefObject } from "react";

const MIN_KEYBOARD_OVERLAP = 80;
const PHONE_VIEWPORT = "(width < 768px)";
const TEXT_ENTRY = 'textarea, input:not([type]), input[type="text"], input[type="search"], [contenteditable="true"]';

function caretRect(element: HTMLElement): DOMRect {
  const selection = window.getSelection();
  const focusNode = selection?.focusNode;
  if (element.isContentEditable && selection?.rangeCount && focusNode && element.contains(focusNode)) {
    const range = document.createRange();
    range.setStart(focusNode, selection.focusOffset);
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    if (rect.height > 0) return rect;
    if (focusNode instanceof HTMLElement) return focusNode.getBoundingClientRect();
  }

  return element.getBoundingClientRect();
}

export function useWritingKeyboard(layoutRef: RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const layout = layoutRef.current;
    const frame = layout?.closest<HTMLElement>(".app-frame");
    const viewport = window.visualViewport;
    if (!layout || !frame || !viewport) return;

    const phone = window.matchMedia(PHONE_VIEWPORT);
    let updateId = 0;
    let listening = false;

    const clear = (): void => {
      frame.removeAttribute("data-writing-keyboard");
      frame.style.removeProperty("--writing-viewport-height");
    };

    const sync = (): void => {
      const active = document.activeElement;
      if (!phone.matches || viewport.scale !== 1 ||
        !(active instanceof HTMLElement) || !active.matches(TEXT_ENTRY) || !layout.contains(active) ||
        window.innerHeight - viewport.height < MIN_KEYBOARD_OVERLAP) {
        clear();
        return;
      }

      frame.dataset.writingKeyboard = "open";
      frame.style.setProperty("--writing-viewport-height", `${viewport.height}px`);
      const scroller = active.closest<HTMLElement>(".paper-scroll, .writing-references-pane");
      if (!scroller) return;

      const visible = scroller.getBoundingClientRect();
      const top = Math.max(visible.top, viewport.offsetTop);
      const bottom = Math.min(visible.bottom, viewport.offsetTop + viewport.height);
      const caret = caretRect(active);
      if (caret.bottom > bottom) scroller.scrollTop += caret.bottom - bottom;
      else if (caret.top < top) scroller.scrollTop -= top - caret.top;
    };

    function schedule(): void {
      window.cancelAnimationFrame(updateId);
      updateId = window.requestAnimationFrame(sync);
    }

    const attach = (): void => {
      if (listening) return;
      listening = true;
      viewport.addEventListener("resize", schedule);
      viewport.addEventListener("scroll", schedule);
      document.addEventListener("focusin", schedule);
      document.addEventListener("focusout", schedule);
      document.addEventListener("selectionchange", schedule);
      schedule();
    };

    const detach = (): void => {
      if (!listening) return;
      listening = false;
      viewport.removeEventListener("resize", schedule);
      viewport.removeEventListener("scroll", schedule);
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
      document.removeEventListener("selectionchange", schedule);
      window.cancelAnimationFrame(updateId);
      clear();
    };

    const syncPhoneMode = (): void => {
      if (phone.matches) attach();
      else detach();
    };

    syncPhoneMode();
    phone.addEventListener("change", syncPhoneMode);

    return () => {
      phone.removeEventListener("change", syncPhoneMode);
      detach();
    };
  }, [layoutRef]);
}
