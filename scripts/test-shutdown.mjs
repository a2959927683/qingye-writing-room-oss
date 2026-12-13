import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { createShutdownController, registerShutdownDrainer } from "../server/src/shutdown.ts";

for (const mode of ["drainer", "cleanup", "hanging", "secondSignal"]) {
  const codes = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const remove = registerShutdownDrainer("fixture", () => {
    if (mode === "drainer") throw new Error("expected fixture error");
    if (mode !== "cleanup") return blocked;
  });
  const control = createShutdownController({
    timeoutMs: 50,
    onCleanupResources: () => { if (mode === "cleanup") throw new Error("expected fixture error"); },
    onExit: (code) => codes.push(code),
  });
  const done = control.trigger();
  if (mode === "secondSignal") await control.trigger("SIGTERM");
  await done;
  release();
  await delay(5);
  remove();
  assert.deepEqual(codes, [mode === "secondSignal" ? 130 : 1]);
}
console.log("ok: drainer error, cleanup error, deadline and forced shutdown all report failure exactly once");

async function desktopFixture(stall) {
  const parent = await realpath(os.tmpdir());
  const dir = await mkdtemp(path.join(parent, "qingye-exit-"));
  const secret = randomBytes(32).toString("hex");
  const child = spawn(process.execPath, ["--import", "tsx", "server/src/index.ts"], {
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", WRITE_DATA_DIR: dir, WRITE_AUTH_ENABLED: "0",
      WRITE_SHUTDOWN_TIMEOUT_MS: stall ? "600" : "5000", QINGYE_DESKTOP_NONCE: secret },
  });
  let requestBody;
  const exited = new Promise(resolve => child.once("exit", resolve));
  const guard = setTimeout(() => child.kill(), 25_000);
  child.stderr.resume();
  try {
    const port = await new Promise((resolve, reject) => {
      let seen = "";
      child.stdout.on("data", chunk => {
        seen += chunk.toString("utf8");
        const match = /QINGYE_READY (\d+)\r?\n/.exec(seen);
        if (match) resolve(Number(match[1]));
      });
      child.on("error", reject);
      child.on("exit", code => reject(Error("Desktop child exited before readiness: " + code)));
    });
    const base = "http://127.0.0.1:" + port;
    const challenge = randomBytes(32).toString("hex");
    const health = await fetch(base + "/api/health", { headers: { "X-Qingye-Challenge": challenge }, redirect: "error" });
    assert.equal(health.headers.get("X-Qingye-Proof"), createHmac("sha256", secret).update(challenge).digest("hex"));
    await health.text();
    const payload = JSON.stringify({ baseUrl: "https://fixture.invalid/v1", model: "exit-fixture",
      apiKey: "synthetic-placeholder", protocol: "openai-chat" });
    const response = new Promise(resolve => {
      requestBody = request(base + "/api/ai/settings", { method: "PUT", agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } },
        res => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      requestBody.on("error", () => resolve(null));
    });
    // Hold back the last byte of a local settings save; never contact a model.
    await new Promise((resolve, reject) => requestBody.write(payload.slice(0,-1), err => err ? reject(err) : resolve()));
    await delay(120);
    child.stdin.end();
    await delay(160);
    assert.equal(child.exitCode, null, "Exit must wait for the pending HTTP write");
    if (!stall) requestBody.end(payload.slice(-1));
    const code = await exited;
    if (stall) {
      assert.equal(code, 1);
    } else {
      assert.equal(await response, 200);
      assert.equal(code, 0);
      const db = new DatabaseSync(path.join(dir, "app.db"), { readOnly: true });
      try {
        assert.ok(db.prepare("SELECT 1 FROM settings WHERE value LIKE '%exit-fixture%'").get());
      } finally { db.close(); }
    }
  } finally {
    clearTimeout(guard);
    requestBody?.destroy();
    if (child.exitCode === null && !child.signalCode) { child.kill(); await exited; }
    if (path.dirname(dir) === parent && /^qingye-exit-[a-z0-9]{6}$/i.test(path.basename(dir)) &&
        await realpath(dir) === dir) await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
await desktopFixture(false);
await desktopFixture(true);
console.log("ok: real desktop READY + proof + stdin EOF, HTTP write persisted before exit 0, blocked write exits 1");
