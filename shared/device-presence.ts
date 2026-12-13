import type { TextAnchor } from "./types.js";

export const PRESENCE_VIEWS = [
  "write", "read", "lore", "framework", "approval", "book-settings", "memory", "context", "insights",
] as const;

export type PresenceView = (typeof PRESENCE_VIEWS)[number];

export interface DevicePositionInput {
  bookId: string;
  lineId: string;
  view: PresenceView;
  chapterId: string | null;
  anchor: TextAnchor | null;
  selectedCardId: string | null;
  unsentChatText: string;
}

export interface DevicePosition extends DevicePositionInput {
  deviceId: string;
  updatedAt: string;
}

export type DevicePresenceAction = "line_changed" | "position_changed";
