interface FrameScheduler {
  requestAnimationFrame(paint: () => void): number;
  cancelAnimationFrame(id: number): void;
}

export function createLiveValue<T>(initial: T, scheduler: FrameScheduler) {
  const listeners = new Set<() => void>();
  let value = initial;
  let frame: number | null = null;

  function notify() {
    frame = null;
    for (const listener of listeners) listener();
  }
  function cancelPending() {
    if (frame !== null) scheduler.cancelAnimationFrame(frame);
    frame = null;
  }

  return {
    get: () => value,
    set(next: T, delivery: "immediate" | "frame" = "immediate") {
      if (Object.is(value, next) && frame === null) return;
      value = next;
      if (delivery === "frame") {
        if (listeners.size > 0) frame ??= scheduler.requestAnimationFrame(notify);
      } else {
        cancelPending();
        notify();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) cancelPending();
      };
    },
  };
}

export type LiveValue<T> = ReturnType<typeof createLiveValue<T>>;
