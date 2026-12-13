// Offline by default. Opt in with --live AND all three explicit environment variables.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sandbox, until, fakeStream } from "./test-kit.mjs";

const live = process.argv.includes("--live");
const key = live ? process.env.QINGYE_TEST_API_KEY?.trim() : "";
delete process.env.QINGYE_TEST_API_KEY; // Never pass to Git, app settings, or child processes.
const model = live ? process.env.QINGYE_TEST_MODEL?.trim() : "fixture";
const baseUrl = live ? process.env.QINGYE_TEST_BASE_URL?.trim() : "https://fixture.invalid/v1";
if (live && (!key || !model || !/^https:\/\/[a-z0-9.-]+(:\d+)?\/v1$/i.test(baseUrl ?? ""))) {
  throw Error("Set QINGYE_TEST_API_KEY, QINGYE_TEST_MODEL and QINGYE_TEST_BASE_URL (HTTPS ending in /v1).");
}
const upstream = globalThis.fetch;
const records = [];
let stage = 0;
const labels = ["write", "prewrite", "batch_write"];
const topics = ["小灯下的纸船", "石桥边的纸船", "雨后的纸船"];
async function transport(input, init) {
  const req = new Request(input, init);
  if (req.url !== baseUrl + "/chat/completions" || req.method !== "POST") throw Error("Unexpected destination");
  const body = await req.json();
  const prompt = body.messages?.at(-1)?.content ?? "";
  // Exclude automated reviews, memory and other background traffic. One paid call per stage at most.
  if (!prompt.includes("现在开始写这一章") || !prompt.includes("青野测试纸船" + (stage + 1))) {
    return Response.json({ error: { message: "Ancillary inference disabled in fixture" } }, { status: 400 });
  }
  if (records.length !== stage || stage >= 3 || body.model !== model || body.stream !== true) {
    throw Error("Duplicate request, wrong model or non-streaming call");
  }
  const record = { kind: labels[stage], requests: 1 };
  records.push(record);
  // Keep the app's Chat/SSE path, replace the long generated instruction with a bounded synthetic prompt.
  const payload = {
    model, stream: true, messages: [{ role: "user", content: "仅写一句十五字以内的中文小说正文：" + topics[stage] + "。不要解释。" }],
    ...(/^(gpt-5|o[134])/.test(model) ? { max_completion_tokens: 512 } : { max_tokens: 512 }),
  };
  const res = live ? await upstream(req.url, {
    method: "POST", redirect: "error",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]),
  }) : fakeStream(topics[stage] + "漂向远方。");
  record.http = res.status;
  record.sse = res.headers.get("content-type")?.includes("text/event-stream") ?? false;
  if (!res.ok) console.error("Relay HTTP status:", res.status);
  return res;
}

await sandbox(async ({ api, getDb, sample }) => {
  await api("ai/settings", { baseUrl, model, protocol: "openai-chat", apiKey: "non-secret-test-placeholder" }, "PUT");
  const { base, bookId, chapters } = await sample(3);
  const db = getDb();
  for (stage = 0; stage < labels.length; stage += 1) {
    const chapterId = chapters[stage];
    if (stage === 0) {
      const result = await api(base + "/chapters/" + chapterId + "/write", {});
      assert.equal(result.ok, true);
    } else if (stage === 1) {
      await api(base + "/chapters/" + chapters[0] + "/prewrite/touch?line=main", {});
    } else {
      await api(base + "/batch-write?line=main", { startChapterId: chapterId, endChapterId: chapterId });
    }
    const kind = labels[stage];
    const row = await until(() => db.prepare(
      "SELECT * FROM tasks WHERE book_id=? AND chapter_id=? AND kind=? AND status NOT IN ('queued','running')"
    ).get(bookId, chapterId, kind), kind, live ? 105_000 : 10_000);
    assert.equal(row.status, "complete", kind + " failed: " + (row.error_code ?? row.stop_reason));
    if (stage === 1) {
      await until(async () => (await api(base + "/prewrite/status?anchorChapterId=" + chapters[0])).prewrite.state === "ready", "prewrite ready");
      await api(base + "/chapters/" + chapters[0] + "/prewrite/touch?line=main", {});
    } else if (stage === 2) {
      await until(async () => (await api(base + "/batch-write/active?line=main")).recentJobs[0]?.status === "completed", "batch done");
    }
    const view = await api(base + "/chapters/" + chapterId + "?line=main&includeArchives=0");
    const drafts = view.draft.versions.filter(d => d.id === row.proposal_id);
    assert.equal(drafts.length, 1);
    const text = drafts[0].draft.text;
    assert.ok(text.trim() && drafts[0].draft.status === "complete");
    assert.equal(view.chapter.text, "", "Generation must not overwrite the manuscript");
    assert.equal(records.length, stage + 1);
    assert.ok(records[stage].http === 200 && records[stage].sse);
    Object.assign(records[stage], { chars: [...text].length, digest: createHash("sha256").update(text).digest("hex").slice(0, 16),
      firstTokenMs: row.first_token_ms, status: row.status, draftCount: drafts.length });
    console.log(JSON.stringify(records[stage]));
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM tasks WHERE kind IN ('write','prewrite','batch_write')").get().n, 3);
}, { transport });
console.log(JSON.stringify({ mode: live ? "live" : "offline", protocol: "openai-chat", model, requests: records.length, passed: true }));
