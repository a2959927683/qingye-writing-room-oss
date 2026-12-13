import { serveStatic } from "@hono/node-server/serve-static";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { createServer } from "node:http";
import path from "node:path";
import { DATA_DIR, HOST, PORT, PROJECT_ROOT } from "./config.js";
import { closeDb, getDb, interruptMemoryRuns, interruptRunningTasks } from "./db.js";
import { runRetentionSweep, startRetentionScheduler, stopRetentionScheduler } from "./db-retention.js";
import { acquireInstanceLock, type InstanceLockHandle } from "./instance-lock.js";
import { createShutdownController, registerShutdownDrainer } from "./shutdown.js";
import { closeActiveSseStreams, createApi } from "./modules/api.js";
import * as batchWrite from "./modules/batch-write.js";
import { drainConversationJobs } from "./modules/conductor.js";
import { drainDeconstructJobs, interruptDeconstructJobs } from "./modules/deconstruct-jobs.js";
import { recoverStoryLineOperations } from "./modules/lines.js";
import * as prewrite from "./modules/prewrite.js";
import { recoverProposalAcceptOperations } from "./modules/proposals.js";
import { recoverBookGitLocks } from "./modules/storage.js";
import { purgeExpiredTrash } from "./modules/trash.js";
import { recoverInterruptedBetaRuns } from "./modules/beta-reader.js";
import { initInsightsRuntime } from "./modules/insights-routes.js";
import { recoverInterruptedChapterWrites } from "./modules/writing.js";
import { listKnownTenantIds, runWithTenant } from "./tenant.js";

const api = createApi();
const apiListener = getRequestListener(api.fetch);

const STATIC_ASSET_RE =
  /^\/(?:assets|fonts)\/|\.(?:js|mjs|css|map|woff2?|ttf|otf|png|jpe?g|webp|svg|ico|json|txt)$/i;

const staticApp = new Hono();
staticApp.use("*", async (c, next) => {
  await next();
  if (!c.res.ok) return;
  const reqPath = c.req.path;
  const contentType = c.res.headers.get("content-type") ?? "";
  if (
    /^\/assets\/.+-[A-Za-z0-9_-]{6,}\.(?:js|css)$/.test(reqPath) ||
    (reqPath.startsWith("/fonts/") && reqPath.endsWith(".woff2"))
  ) {
    c.header("Cache-Control", "public, max-age=31536000, immutable");
  } else if (!contentType.includes("text/html") && /\.(?:webp|png|css|svg)$/.test(reqPath)) {
    c.header("Cache-Control", "public, max-age=604800, stale-while-revalidate=86400");
  } else {
    c.header("Cache-Control", "no-cache, must-revalidate");
  }
});
staticApp.use("*", serveStatic({ root: path.join(PROJECT_ROOT, "dist") }));

staticApp.get("*", (c, next) => {
  if (STATIC_ASSET_RE.test(c.req.path)) {
    return c.text("Not Found", 404);
  }
  return next();
});
staticApp.get("*", serveStatic({ path: path.join(PROJECT_ROOT, "dist", "index.html") }));
const staticListener = getRequestListener(staticApp.fetch);

const server = createServer((req, res) => {
  const url = req.url ?? "/";
  if (url === "/api" || url.startsWith("/api/")) {
    apiListener(req, res);
    return;
  }
  staticListener(req, res);
});

server.requestTimeout = 0;
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

let instanceLock: InstanceLockHandle | null = null;
try {
  instanceLock = acquireInstanceLock(DATA_DIR);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
process.on("exit", () => instanceLock?.release());

prewrite.init();
batchWrite.init();
initInsightsRuntime();

for (const tenantId of listKnownTenantIds()) {
  await runWithTenant(tenantId, async () => {
    getDb();
    runRetentionSweep();
    await recoverBookGitLocks();
    const interrupted = interruptRunningTasks();
    if (interrupted.length > 0) {
      console.log(`  [${tenantId}] 有 ${interrupted.length} 个上次没跑完的写作任务，已标为中断，文字保留`);
    }
    const interruptedMemory = interruptMemoryRuns();
    if (interruptedMemory > 0) {
      console.log(`  [${tenantId}] 有 ${interruptedMemory} 个上次没跑完的记忆任务，已标为中断`);
    }
    const interruptedDeconstruct = interruptDeconstructJobs();
    if (interruptedDeconstruct > 0) {
      console.log(`  [${tenantId}] 有 ${interruptedDeconstruct} 个上次没跑完的拆书任务，已暂停在断点`);
    }
    await recoverProposalAcceptOperations();
    await recoverStoryLineOperations();
    recoverInterruptedChapterWrites();
    prewrite.recoverInterruptedPrewrites();
    batchWrite.recoverInterruptedBatchWrites();
    const interruptedBeta = recoverInterruptedBetaRuns();
    if (interruptedBeta.runs > 0 || interruptedBeta.reports > 0) {
      console.log(
        `  [${tenantId}] 有 ${interruptedBeta.runs} 个试读任务、${interruptedBeta.reports} 份试读报告上次未跑完，已标为中断`,
      );
    }
    await purgeExpiredTrash();
  });
}

server.listen(PORT, HOST, () => {
  startRetentionScheduler();
  console.log("");
  console.log("  青野 · 长文写作室");
  console.log(`  打开 http://localhost:${PORT}`);
  console.log(`  数据目录 ${DATA_DIR}`);
  console.log("");
});

server.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EADDRINUSE") {
    console.error(`端口 ${PORT} 被占用，请先关掉占用它的进程`);
  } else {
    console.error("服务器启动失败", error);
  }
  process.exit(1);
});

registerShutdownDrainer("conversation", drainConversationJobs);
registerShutdownDrainer("deconstruct", () => drainDeconstructJobs());

const shutdownController = createShutdownController({
  onBegin: () => {
    closeActiveSseStreams();
    server.close();
  },
  onCleanupResources: async () => {
    stopRetentionScheduler();
    closeDb();
    instanceLock?.release();
  },
  onForceCleanup: () => {
    try {
      stopRetentionScheduler();
      closeDb();
    } catch {

    }
    instanceLock?.release();
  },
});

process.on("SIGINT", () => void shutdownController.trigger("SIGINT"));
process.on("SIGTERM", () => void shutdownController.trigger("SIGTERM"));
