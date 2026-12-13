import type { DevicePosition, DevicePositionInput } from "../../../shared/types";
import { ApiError, newRequestId } from "../../lib/api";
import { reportPosition } from "./presence-api";

export type PresenceLocation = Omit<DevicePositionInput, "anchor" | "unsentChatText">;
type Report = { position: DevicePositionInput; key: string; sequence: number };

const REPORT_INTERVAL_MS = 2000;
const SCROLL_PAUSE_MS = 1000;

function positionKey(position: DevicePositionInput): string {
  const { bookId, lineId, view, chapterId, selectedCardId, unsentChatText, anchor } = position;
  return JSON.stringify([bookId, lineId, view, chapterId, selectedCardId, unsentChatText, anchor]);
}

export class PositionReporter {
  private reporterId: string | null = null;
  private sequence = 0;
  private acknowledgedSequence = 0;
  private savedKey: string | null = null;
  private pending: Report | null = null;
  private readonly sending = new Set<Report>();
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private earliestNext = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private paused = true;

  constructor(
    private readonly onSaved: (position: DevicePosition) => void,
    private readonly onError: (message: string | null) => void,
  ) {}

  useAsBaseline(position: DevicePositionInput | null) {
    this.pending = null;
    this.savedKey = position ? positionKey(position) : null;
    this.acknowledgedSequence = this.sequence;
    this.onError(null);
  }

  capture(position: DevicePositionInput, scrolling = false) {
    const key = positionKey(position);
    if (key === this.pending?.key) return;
    if (this.pending === null && key === this.savedKey) return;
    this.pending = { position, key, sequence: ++this.sequence };
    this.earliestNext = scrolling ? performance.now() + SCROLL_PAUSE_MS : 0;
    this.schedule();
  }

  pause() {
    this.paused = true;
    clearTimeout(this.timer);
  }

  resume() {
    this.paused = false;
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    if (this.paused || !this.pending || this.sending.size) return;
    const wait = Math.max(0, this.earliestNext - performance.now(), this.lastSentAt + REPORT_INTERVAL_MS - performance.now());
    this.timer = setTimeout(() => this.flush(), wait);
  }

  flush(leaving = false) {
    clearTimeout(this.timer);
    const report = this.pending;
    if (!report || this.paused || this.sending.has(report) || (!leaving && this.sending.size)) return;
    this.lastSentAt = performance.now();
    this.sending.add(report);
    this.reporterId ??= newRequestId();
    void reportPosition(report.position, this.reporterId, report.sequence).then((saved) => {
      if (this.pending === report) this.pending = null;
      if (report.sequence <= this.acknowledgedSequence) return;
      this.acknowledgedSequence = report.sequence;
      this.savedKey = report.key;
      this.onError(null);
      this.onSaved(saved);
    }).catch((error: unknown) => {
      if (this.pending !== report) return;
      if (error instanceof ApiError && (error.code === "presence_report_superseded" || error.code === "presence_line_changed")) {
        this.pending = null;
        return;
      }
      const message = error instanceof ApiError && error.code !== "network"
        ? error.message
        : "还没能同步当前位置，未发送的话会留在这台设备。";
      this.onError(message);
    }).finally(() => {
      this.sending.delete(report);
      if (this.pending !== report) this.schedule();
    });
  }
}
