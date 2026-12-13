import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type=hidden])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

export type DialogToken = symbol | string;

export class DialogStack {
  private readonly stack: DialogToken[] = [];

  push(token: DialogToken): { becameNonEmpty: boolean } {
    const wasEmpty = this.stack.length === 0;
    const existing = this.stack.indexOf(token);
    if (existing >= 0) this.stack.splice(existing, 1);
    this.stack.push(token);
    return { becameNonEmpty: wasEmpty && this.stack.length === 1 };
  }

  remove(token: DialogToken): { becameEmpty: boolean } {
    const index = this.stack.indexOf(token);
    if (index >= 0) this.stack.splice(index, 1);
    return { becameEmpty: this.stack.length === 0 };
  }

  isTop(token: DialogToken): boolean {
    return this.stack.length > 0 && this.stack[this.stack.length - 1] === token;
  }

  top(): DialogToken | undefined {
    return this.stack[this.stack.length - 1];
  }

  get size(): number {
    return this.stack.length;
  }
}

export const dialogStack = new DialogStack();
const dialogContainers = new Map<DialogToken, RefObject<HTMLElement | null>>();
let savedBodyOverflow: string | null = null;
let imeComposing = false;
let compositionListenerRefs = 0;

function onCompositionStart(): void {
  imeComposing = true;
}

function onCompositionEnd(): void {
  imeComposing = false;
}

function onBlurCapture(): void {
  imeComposing = false;
}

function retainCompositionListeners(): () => void {
  if (compositionListenerRefs === 0) {
    document.addEventListener("compositionstart", onCompositionStart, true);
    document.addEventListener("compositionend", onCompositionEnd, true);
    document.addEventListener("blur", onBlurCapture, true);
  }
  compositionListenerRefs += 1;
  return () => {
    compositionListenerRefs = Math.max(0, compositionListenerRefs - 1);
    if (compositionListenerRefs === 0) {
      imeComposing = false;
      document.removeEventListener("compositionstart", onCompositionStart, true);
      document.removeEventListener("compositionend", onCompositionEnd, true);
      document.removeEventListener("blur", onBlurCapture, true);
    }
  };
}

export function isTopDialog(token: DialogToken): boolean {
  return dialogStack.isTop(token);
}

export function isImeComposing(
  event: { isComposing?: boolean; keyCode?: number },
  activeComposition = imeComposing,
): boolean {
  return Boolean(activeComposition || event.isComposing || event.keyCode === 229);
}

export function focusablesIn(scope: HTMLElement | null): HTMLElement[] {
  if (!scope) return [];
  return [...scope.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter((element) => {
    if (
      element.getAttribute("aria-hidden") === "true" ||
      element.hasAttribute("inert") ||
      element.closest?.('[aria-hidden="true"], [inert]')
    ) {
      return false;
    }
    if (element.offsetParent !== null) return true;
    if (typeof getComputedStyle !== "function") return false;
    const style = getComputedStyle(element);
    return style.position === "fixed" && style.display !== "none" && style.visibility !== "hidden";
  });
}

interface DialogBehavior {
  open: boolean;

  onClose: () => void;

  containerRef: RefObject<HTMLElement | null>;

  initialFocus?: () => HTMLElement | null;
}

export function useDialogBehavior({
  open,
  onClose,
  containerRef,
  initialFocus,
}: DialogBehavior): void {

  const onCloseRef = useRef(onClose);
  const initialFocusRef = useRef(initialFocus);
  const tokenRef = useRef<symbol | null>(null);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    initialFocusRef.current = initialFocus;
  }, [initialFocus]);

  useEffect(() => {
    if (!open) return;
    const token = tokenRef.current ?? (tokenRef.current = Symbol("dialog"));
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const { becameNonEmpty } = dialogStack.push(token);
    dialogContainers.set(token, containerRef);
    if (becameNonEmpty) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    const releaseComposition = retainCompositionListeners();

    const handleKey = (event: KeyboardEvent) => {
      if (!isTopDialog(token)) return;
      const panel = containerRef.current;
      if (event.key === "Escape") {
        if (isImeComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const items = focusablesIn(panel);
      if (items.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && panel.contains(active);
      if (!inside) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKey);

    const timer = window.setTimeout(() => {
      if (!isTopDialog(token)) return;
      const panel = containerRef.current;
      if (!panel) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && panel.contains(active) && active !== panel) return;
      const target =
        initialFocusRef.current?.() ??
        panel.querySelector<HTMLElement>("input:not([type=hidden]), textarea") ??
        panel.querySelector<HTMLElement>("select") ??
        panel;
      target.focus();
    }, 0);

    return () => {
      document.removeEventListener("keydown", handleKey);
      window.clearTimeout(timer);
      releaseComposition();
      dialogContainers.delete(token);
      const { becameEmpty } = dialogStack.remove(token);
      if (becameEmpty) {
        document.body.style.overflow = savedBodyOverflow ?? "";
        savedBodyOverflow = null;
      }
      const topToken = dialogStack.top();
      const topPanel = topToken !== undefined ? dialogContainers.get(topToken)?.current : null;
      if (becameEmpty) {
        if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      } else if (topPanel) {
        if (previousFocus?.isConnected && topPanel.contains(previousFocus)) {
          previousFocus.focus({ preventScroll: true });
        } else if (!(document.activeElement instanceof HTMLElement && topPanel.contains(document.activeElement))) {
          (focusablesIn(topPanel)[0] ?? topPanel).focus();
        }
      }
    };
  }, [open, containerRef]);
}
