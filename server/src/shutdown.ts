export type ShutdownDrainer = () => Promise<void> | void;

const drainers = new Map<string, ShutdownDrainer>();

export function registerShutdownDrainer(name: string, fn: ShutdownDrainer): () => void {
  drainers.set(name, fn);
  return () => {
    if (drainers.get(name) === fn) {
      drainers.delete(name);
    }
  };
}

function defaultShutdownTimeoutMs(): number {
  const raw = Number(process.env.WRITE_SHUTDOWN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
}

export async function drainRegisteredJobs(options: { timeoutMs?: number | null } = {}): Promise<{
  timedOut: boolean;
  errors: Array<{ name: string; error: unknown }>;
}> {
  const timeoutMs = options.timeoutMs ?? defaultShutdownTimeoutMs();
  const entries = [...drainers.entries()];
  const errors: Array<{ name: string; error: unknown }> = [];
  if (entries.length === 0) return { timedOut: false, errors };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const allWork = Promise.allSettled(
    entries.map(async ([name, fn]) => {
      try {
        await fn();
      } catch (error) {
        errors.push({ name, error });
      }
    }),
  ).then(() => false);
  if (options.timeoutMs === null) {
    await allWork;
    return { timedOut: false, errors };
  }
  const timedOutPromise = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs);
  });

  const timedOut = await Promise.race([allWork, timedOutPromise]);
  if (timer) clearTimeout(timer);
  return { timedOut, errors };
}

export interface ShutdownControllerOptions {
  timeoutMs?: number;
  onBegin?: () => Promise<void> | void;
  onCleanupResources: () => Promise<void> | void;
  onForceCleanup?: () => void;
  onExit?: (code: number) => void;
}

export function createShutdownController(options: ShutdownControllerOptions): {
  trigger: (signal?: string) => Promise<void>;
} {
  let phase: "idle" | "draining" | "done" = "idle";
  const exitFn = options.onExit ?? ((code: number) => process.exit(code));
  let deadline: ReturnType<typeof setTimeout> | undefined;
  function exitOnce(code: number, force = false): void {
    if (phase === "done") return;
    phase = "done";
    clearTimeout(deadline);
    if (force) {
      try { options.onForceCleanup?.(); }
      catch (error) { console.error("[shutdown] 强制清理失败", error); }
    }
    exitFn(code);
  }

  const finished = () => phase === "done";
  async function trigger(signal?: string): Promise<void> {
    if (phase === "draining") {
      exitOnce(130, true);
      return;
    }
    if (phase === "done") return;
    phase = "draining";
    const timeout = options.timeoutMs ?? defaultShutdownTimeoutMs();
    // One deadline includes outstanding HTTP handlers, background jobs and final
    // resource cleanup. A timeout must not masquerade as a successful desktop exit.
    const expired = new Promise<void>(resolve => {
      deadline = setTimeout(() => {
        console.warn(`[shutdown] ${signal ?? "shutdown"} 等待 ${timeout}ms 后仍有未完成操作`);
        exitOnce(1, true);
        resolve();
      }, timeout);
    });
    const draining = async () => {
      let failed = false;
      try { await options.onBegin?.(); }
      catch (error) { failed = true; console.error("[shutdown] 停止接收请求失败", error); }
      if (finished()) return;
      const { errors } = await drainRegisteredJobs({ timeoutMs: null });
      for (const item of errors) console.error(`[shutdown] 排空器 ${item.name} 异常`, item.error);
      if (finished()) return;
      try { await options.onCleanupResources(); }
      catch (error) { failed = true; console.error("[shutdown] 退出清理失败", error); }
      exitOnce(failed || errors.length ? 1 : 0);
    };
    await Promise.race([draining(), expired]);
  }

  return { trigger };
}
