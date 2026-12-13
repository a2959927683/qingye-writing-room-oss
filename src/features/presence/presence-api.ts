import type { DevicePosition, DevicePositionInput } from "../../../shared/types";
import { api, jsonBody } from "../../lib/api";

export type DeviceRestoreTarget =
  | { kind: "position"; position: DevicePosition; chapterNumber: number | null; anchorMissing: boolean }
  | { kind: "directory"; bookId: string; lineId: string; deviceId: string; updatedAt: string }
  | { kind: "shelf"; deviceId: string | null; updatedAt: string | null };

export const PRESENCE_ENDPOINT = "/api/presence";

export async function fetchRestoreTarget(): Promise<DeviceRestoreTarget> {
  return (await api<{ target: DeviceRestoreTarget }>(PRESENCE_ENDPOINT, { cache: "no-store" })).target;
}

export async function reportPosition(
  position: DevicePositionInput,
  reporterId: string,
  reportSequence: number,
): Promise<DevicePosition> {
  const reply = await api<{ position: DevicePosition }>(PRESENCE_ENDPOINT, {
    method: "PUT",
    body: jsonBody({ ...position, reporterId, reportSequence }),
    keepalive: true,
  });
  return reply.position;
}

export function restoreRevision(target: DeviceRestoreTarget) {
  return target.kind === "position" ? target.position : target;
}

export function presencePath(target: DeviceRestoreTarget): string {
  if (target.kind === "shelf") return "/";
  if (target.kind === "directory") return `/books/${target.bookId}/framework`;
  const { bookId, view, chapterId, selectedCardId } = target.position;
  const root = `/books/${bookId}`;
  if (view === "write" || view === "read") {
    return `${root}/${view}${chapterId ? `?chapter=${chapterId}` : ""}`;
  }
  if (view === "context") return chapterId ? `${root}/context/${chapterId}` : `${root}/framework`;
  if (view === "lore" && selectedCardId) return `${root}/lore/${selectedCardId}`;
  if (view === "insights") return `${root}/insights`;
  return `${root}/${view === "book-settings" ? "settings" : view}`;
}
