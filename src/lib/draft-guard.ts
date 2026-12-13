export interface GuardedTask {
  id: string;
  status: string;
}

function isActive(task: GuardedTask | null): boolean {
  return Boolean(task && (task.status === "running" || task.status === "queued"));
}

export class DraftGuard {
  private trackedId = "";
  private live = false;
  private stoppedId = "";
  private startPending = false;

  get trackedTaskId(): string {
    return this.trackedId;
  }

  get isLive(): boolean {
    return this.live;
  }

  adopt(task: GuardedTask | null): void {
    this.trackedId = task?.id ?? "";
    this.live = isActive(task);

    if (this.stoppedId && task?.id !== this.stoppedId) this.stoppedId = "";
  }

  finish(taskId: string): void {
    if (this.trackedId && this.trackedId !== taskId) return;
    this.live = false;
    this.stoppedId = taskId;
    if (!this.trackedId) this.trackedId = taskId;
  }

  beginStart(): void {
    this.startPending = true;
  }

  settleStart(): void {
    this.startPending = false;
  }

  allows(incoming: GuardedTask | null): boolean {
    if (this.startPending) return false;
    if (this.live && this.trackedId && incoming?.id !== this.trackedId) return false;
    if (!this.live && this.stoppedId && incoming?.id === this.stoppedId && isActive(incoming)) {
      return false;
    }
    return true;
  }

  accept(incoming: GuardedTask | null): void {
    this.adopt(incoming);
  }
}
