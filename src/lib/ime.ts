import type { KeyboardEvent } from "react";

export function isImeComposing(event: KeyboardEvent<HTMLElement>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export function isSubmitEnter(event: KeyboardEvent<HTMLElement>): boolean {
  return event.key === "Enter" && !isImeComposing(event);
}
