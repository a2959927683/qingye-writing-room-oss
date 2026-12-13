export const DECONSTRUCT_CHANNEL = "__global__";

export type BookEventKind =
  | "manuscript"
  | "framework"
  | "lore"
  | "proposal"
  | "task"
  | "archive"
  | "memory"
  | "review"
  | "settings"
  | "line"
  | "presence"
  | "foreshadowing"
  | "diagnostics"
  | "sources"
  | "trash"
  | "prewrite"
  | "batch_write"
  | "deconstruct"
  | "beta_reader"
  | "series";

export type BookEventScope =
  | { type: "line"; lineId: string }
  | { type: "book" }
  | { type: "device"; deviceId: string }
  | { type: "global" };

export interface BookEvent {
  seq: number;
  bookId: string;
  kind: BookEventKind;
  scope: BookEventScope;

  data: Record<string, unknown>;
  at: string;
}
