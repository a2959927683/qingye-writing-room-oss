import { useEffect, useRef } from "react";
import { dialogStack, isImeComposing } from "../../lib/dialog";
import {
  DESKTOP_SHORTCUTS,
  type DesktopShortcutItem,
} from "./shortcut-rules";

export { DESKTOP_SHORTCUTS, type DesktopShortcutItem };

export interface DesktopShortcutHandlers {
  enabled?: boolean;
  onSearch?: () => void;
  onSaveArchive?: () => void;
  onStopOrClose?: () => void;
  onSwitchPanel?: (index: number) => void;
  onAcceptProposal?: () => void;
}

let activeComposition = false;
let compositionListenerCount = 0;

function handleCompositionStart(): void {
  activeComposition = true;
}

function handleCompositionEnd(): void {
  activeComposition = false;
}

function handleDocumentBlur(): void {
  activeComposition = false;
}

function retainShortcutCompositionListeners(): () => void {
  if (typeof document === "undefined") return () => {};
  if (compositionListenerCount === 0) {
    document.addEventListener("compositionstart", handleCompositionStart, true);
    document.addEventListener("compositionend", handleCompositionEnd, true);
    document.addEventListener("blur", handleDocumentBlur, true);
  }
  compositionListenerCount += 1;
  return () => {
    compositionListenerCount = Math.max(0, compositionListenerCount - 1);
    if (compositionListenerCount === 0) {
      activeComposition = false;
      document.removeEventListener("compositionstart", handleCompositionStart, true);
      document.removeEventListener("compositionend", handleCompositionEnd, true);
      document.removeEventListener("blur", handleDocumentBlur, true);
    }
  };
}

export function shouldIgnoreShortcutEvent(
  event: { isComposing?: boolean; keyCode?: number },
  compositionOverride?: boolean,
): boolean {
  if (compositionOverride !== undefined) {
    return isImeComposing(event, compositionOverride);
  }
  return isImeComposing(event, activeComposition) || isImeComposing(event);
}

function isFocusInProposalArea(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) return false;
  if (
    target.closest(
      '[data-shortcut-scope="proposals"], .proposal-checklist, .proposal-panel, [data-panel="proposals"], [data-proposals-area]',
    )
  ) {
    return true;
  }
  const dialog = target.closest('[role="dialog"]');
  return Boolean(dialog?.querySelector('[data-shortcut-scope="proposals"], .proposal-checklist'));
}

function canSwitchPanelAcrossDialogs(): boolean {
  if (dialogStack.size === 0) return true;
  return (
    dialogStack.size === 1 &&
    typeof document !== "undefined" &&
    Boolean(document.querySelector('[role="dialog"] [data-panel-dialog="checklist"]'))
  );
}

function matchPanelShortcutIndex(event: KeyboardEvent): number | null {
  if (event.key === "1" || event.code === "Digit1") return 0;
  if (event.key === "2" || event.code === "Digit2") return 1;
  if (event.key === "3" || event.code === "Digit3") return 2;
  return null;
}

export function useDesktopShortcuts(handlers: DesktopShortcutHandlers): void {
  const { enabled = true } = handlers;
  const handlersRef = useRef<DesktopShortcutHandlers>(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;

    const releaseComposition = retainShortcutCompositionListeners();

    const handleKeyDown = (event: KeyboardEvent): void => {

      if (shouldIgnoreShortcutEvent(event, activeComposition)) return;
      if (event.defaultPrevented) return;

      const current = handlersRef.current;
      const mod = event.ctrlKey || event.metaKey;
      const lowerKey = event.key.toLowerCase();

      if (event.key === "Escape" && !mod && !event.altKey && !event.shiftKey) {
        if (dialogStack.size > 0) return;
        if (current.onStopOrClose) {
          event.preventDefault();
          current.onStopOrClose();
        }
        return;
      }

      if (mod && !event.altKey && !event.shiftKey && event.key === "Enter") {
        if (current.onAcceptProposal && isFocusInProposalArea(event.target)) {
          event.preventDefault();
          current.onAcceptProposal();
        }
        return;
      }

      if (event.altKey && !mod && !event.shiftKey) {
        const panelIndex = matchPanelShortcutIndex(event);
        if (panelIndex !== null && canSwitchPanelAcrossDialogs() && current.onSwitchPanel) {
          event.preventDefault();
          current.onSwitchPanel(panelIndex);
        }
        return;
      }

      if (dialogStack.size > 0) return;

      if (mod && !event.altKey && !event.shiftKey && (lowerKey === "k" || lowerKey === "f")) {
        if (current.onSearch) {
          event.preventDefault();
          current.onSearch();
        }
        return;
      }

      if (mod && !event.altKey && !event.shiftKey && lowerKey === "s") {
        if (current.onSaveArchive) {
          event.preventDefault();
          current.onSaveArchive();
        }
        return;
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      releaseComposition();
    };
  }, [enabled]);
}
