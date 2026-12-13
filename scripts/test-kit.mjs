// Start the real Hono routes in memory. No listening port, user database or configured relay.
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function until(check, label, timeout = 10_000) {
  const end = Date.now() + timeout;
  do {
    const result = await check();
    if (result) return result;
    await delay(35);
  } while (Date.now() < end);
  throw new Error("Timeout: " + label);
}

export async function sandbox(run, { transport = async () => { throw Error("Network forbidden"); } } = {}) {
  const parent = await realpath(os.tmpdir());
  const dir = await mkdtemp(path.join(parent, "qingye-fixture-"));
  process.env.WRITE_DATA_DIR = dir;
  process.env.WRITE_AUTH_ENABLED = "0"; // No listener: app.request only, in this dedicated process.
  process.env.PREWRITE_DEBOUNCE_MS = "600000";
  delete process.env.QINGYE_DESKTOP_NONCE;
  const original = globalThis.fetch;
  globalThis.fetch = transport;
  try {
    const { DATA_DIR } = await import("../server/src/config.ts");
    assert.equal(DATA_DIR, dir);
    const { createApi } = await import("../server/src/modules/api.ts");
    const { getDb, closeDb } = await import("../server/src/db.ts");
    const { drainRegisteredJobs } = await import("../server/src/shutdown.ts");
    const prewrite = await import("../server/src/modules/prewrite.ts");
    const batch = await import("../server/src/modules/batch-write.ts");
    const app = createApi();
    prewrite.init();
    batch.init();
    const device = randomUUID();
    const request = (route, body, method = body === undefined ? "GET" : "POST", deviceId = device) =>
      app.request("/api/" + route, {
        method, headers: { "X-Device-Id": deviceId, "Content-Type": "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    async function api(...args) {
      const res = await request(...args);
      const result = await res.json();
      if (!res.ok) throw Error(args[0] + ": " + res.status + " " + result?.error?.code);
      return result;
    }
    async function sample(n = 3) {
      const { book } = await api("books", { title: "合成测试", synopsis: "纸船灯下", skipAi: true });
      const base = "books/" + book.id;
      const chapters = [];
      for (let i = 1; i <= n; i += 1) {
        const { chapter } = await api(base + "/chapters", {
          title: "纸船" + i, outline: "青野测试纸船" + i + "：灯光照着纸船。仅写一句。", emotion: "静", characters: [],
        });
        chapters.push(chapter.id);
      }
      return { bookId: book.id, base, chapters };
    }
    try {
      return await run({ api, request, sample, device, getDb, dir, prewrite, batch });
    } finally {
      const status = await drainRegisteredJobs({ timeoutMs: 5000 });
      closeDb();
      assert.equal(status.timedOut, false, "A job did not settle on shutdown");
      assert.equal(status.errors.length, 0, "A shutdown routine failed");
    }
  } finally {
    globalThis.fetch = original;
    // Never remove a supplied path, symlink or project directory.
    if (path.dirname(dir) === parent && /^qingye-fixture-[a-z0-9]{6}$/i.test(path.basename(dir)) &&
        await realpath(dir) === dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 160 });
  }
}

export function fakeStream(text = "纸船轻轻碰上了岸。") {
  const data = { id: "chatcmpl-fixture", model: "fixture", object: "chat.completion.chunk", created: 1 };
  const frame = (delta, finish_reason = null) => "data: " + JSON.stringify({
    ...data, choices: [{ index: 0, delta, finish_reason }],
  }) + "\n\n";
  return new Response(frame({ role: "assistant", content: text }) + frame({}, "stop") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}
