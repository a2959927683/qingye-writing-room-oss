import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";
import { AppError } from "./errors.js";

export interface InstanceLockHandle {
  lockPath: string;
  pid: number;
  release: () => void;
}

interface LockPayload {
  pid?: unknown;
  startedAt?: unknown;
  cwd?: unknown;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function readLockPayload(lockPath: string): LockPayload | null {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as LockPayload;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isStaleLock(lockPath: string): boolean {
  const payload = readLockPayload(lockPath);
  const pid = typeof payload?.pid === "number" ? payload.pid : NaN;
  if (Number.isSafeInteger(pid) && pid > 0) {
    return !isPidAlive(pid);
  }
  try {
    const stat = fs.statSync(lockPath);
    return Date.now() - stat.mtimeMs > 2_000;
  } catch {
    return true;
  }
}

export function acquireInstanceLock(dataDir: string = DATA_DIR): InstanceLockHandle {
  const resolvedDir = path.resolve(dataDir);
  fs.mkdirSync(resolvedDir, { recursive: true });
  const lockPath = path.join(resolvedDir, ".lock");

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        const body = JSON.stringify({
          pid: process.pid,
          startedAt: new Date().toISOString(),
          cwd: process.cwd(),
        });
        fs.writeFileSync(fd, `${body}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        pid: process.pid,
        release() {
          if (released) return;
          released = true;
          const current = readLockPayload(lockPath);
          if (current?.pid === process.pid) {
            fs.rmSync(lockPath, { force: true });
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (isStaleLock(lockPath)) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
      const holder = readLockPayload(lockPath);
      const holderPid = typeof holder?.pid === "number" ? String(holder.pid) : "未知";
      throw new AppError(
        "data_dir_locked",
        `数据目录 ${resolvedDir} 已被另一个青野写作室实例占用（PID ${holderPid}），请先关闭原实例再启动`,
        409,
      );
    }
  }

  throw new AppError(
    "data_dir_locked",
    `数据目录 ${resolvedDir} 正被其他实例占用，无法获取独占锁`,
    409,
  );
}
