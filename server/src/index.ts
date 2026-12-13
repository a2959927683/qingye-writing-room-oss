import { serveStatic } from "@hono/node-server/serve-static";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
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
import { drainBookOperations, recoverArchiveRestores, recoverBookGitLocks } from "./modules/storage.js";
import { purgeExpiredTrash } from "./modules/trash.js";
import { recoverInterruptedBetaRuns } from "./modules/beta-reader.js";
import { initInsightsRuntime } from "./modules/insights-routes.js";
import { recoverInterruptedChapterWrites } from "./modules/writing.js";
import { listKnownTenantIds, runWithTenant } from "./tenant.js";

// Only the Windows launcher supplies a one-use secret through its private child environment.
const desktopSecret = process.env.QINGYE_DESKTOP_NONCE;
delete process.env.QINGYE_DESKTOP_NONCE;
if (desktopSecret && (HOST !== "127.0.0.1" || !/^[0-9a-f]{64}$/.test(desktopSecret))) {
  throw new Error("安装版启动参数不正确");
}
const api = createApi();
const requests = new Set<Promise<unknown>>();
let stoppingHttp = false;
const apiListener = getRequestListener(async (request, env) => {
  if (stoppingHttp) return new Response("Server shutting down", { status: 503 });
  // A disconnected browser can close its socket while its save is still in Git.
  const work = Promise.resolve(api.fetch(request, env));
  requests.add(work);
  try { return await work; } finally { requests.delete(work); }
});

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
  if (desktopSecret) {
    const host = `127.0.0.1:${req.socket.localPort}`;
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== "http://" + host)) {
      res.writeHead(403).end();
      return;
    }
    const challenge = req.headers["x-qingye-challenge"];
    if (url === "/api/health" && typeof challenge === "string" && /^[0-9a-f]{64}$/.test(challenge)) {
      res.setHeader("X-Qingye-Proof", createHmac("sha256", desktopSecret).update(challenge).digest("hex"));
    }
  }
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
    await recoverBookGitLocks();
    await recoverArchiveRestores();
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
    runRetentionSweep();
    const interruptedBeta = recoverInterruptedBetaRuns();
    if (interruptedBeta.runs > 0 || interruptedBeta.reports > 0) {
      console.log(
        `  [${tenantId}] 有 ${interruptedBeta.runs} 个试读任务、${interruptedBeta.reports} 份试读报告上次未跑完，已标为中断`,
      );
    }
    await purgeExpiredTrash();
  });
}

server.once("listening", () => {
  startRetentionScheduler();
  const address = server.address();
  const port = address && typeof address !== "string" ? address.port : PORT;
  if (desktopSecret) console.log("QINGYE_READY " + port);
  console.log("");
  console.log("  青野 · 长文写作室");
  console.log(`  打开 http://${HOST}:${port}`);
  console.log(`  数据目录 ${DATA_DIR}`);
  console.log("");
});

let retried = false;
server.on("error", (error: NodeJS.ErrnoException) => {
  if (desktopSecret && !retried && (error.code === "EADDRINUSE" || error.code === "EACCES")) {
    retried = true;
    server.listen(0, HOST);
    return;
  }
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
  onBegin: async () => {
    stoppingHttp = true;
    stopRetentionScheduler();
    const closed = new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    closeActiveSseStreams();
    server.closeIdleConnections();
    const results = await Promise.allSettled([closed, ...requests]);
    if (results.some(result => result.status === "rejected")) throw new Error("服务还有未正常完成的请求");
  },
  onCleanupResources: async () => {
    await drainBookOperations();
    closeDb();
    instanceLock?.release();
  },
  onForceCleanup: () => {
    server.closeAllConnections();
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
if (desktopSecret) {
  // EOF also cleans up if the tray process unexpectedly closes. No HTTP shutdown route.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void shutdownController.trigger("desktop");
  };
  process.stdin.on("data", stop).on("end", stop).on("error", stop);
}
server.listen(PORT, HOST);
