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
    timer.unref?.();
  });

  const timedOut = await Promise.race([allWork, timedOutPromise]);
  if (timer) clearTimeout(timer);
  return { timedOut, errors };
}

export interface ShutdownControllerOptions {
  timeoutMs?: number;
  onBegin?: () => void;
  onCleanupResources: () => Promise<void> | void;
  onForceCleanup?: () => void;
  onExit?: (code: number) => void;
}

export function createShutdownController(options: ShutdownControllerOptions): {
  trigger: (signal?: string) => Promise<void>;
} {
  let phase: "idle" | "draining" | "done" = "idle";
  const exitFn = options.onExit ?? ((code: number) => process.exit(code));

  async function trigger(signal?: string): Promise<void> {
    if (phase === "draining") {
      try {
        options.onForceCleanup?.();
      } catch (error) {
        console.error(`[shutdown] 二次信号(${signal ?? "unknown"}) 强制清理失败`, error);
      }
      phase = "done";
      exitFn(130);
      return;
    }
    if (phase === "done") return;
    phase = "draining";
    try {
      options.onBegin?.();
      const { timedOut, errors } = await drainRegisteredJobs({ timeoutMs: options.timeoutMs });
      if (timedOut) {
        console.warn(`[shutdown] 部分后台任务超过 ${options.timeoutMs ?? defaultShutdownTimeoutMs()}ms 未完成，继续释放锁与数据库`);
      }
      for (const item of errors) {
        console.error(`[shutdown] 排空器 ${item.name} 异常`, item.error);
      }
      await options.onCleanupResources();
    } finally {
      phase = "done";
      exitFn(0);
    }
  }

  return { trigger };
}
