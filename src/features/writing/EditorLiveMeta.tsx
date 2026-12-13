import { useSyncExternalStore } from "react";
import type { LiveValue } from "../../lib/live-value";

interface EditorWordCountLabelProps {
  store: LiveValue<number>;
  formatCount: (count: number) => string;
}

export function EditorWordCountLabel({ store, formatCount }: EditorWordCountLabelProps) {
  const wordCount = useSyncExternalStore(store.subscribe, store.get, store.get);
  return <>{formatCount(wordCount)} 字 · 一段一行，段间空行</>;
}
