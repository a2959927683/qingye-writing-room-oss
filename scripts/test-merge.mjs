import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sandbox } from "./test-kit.mjs";
import { buildMergeBlocks, mergeSelection } from "../src/features/conflicts/merge-blocks.ts";

for (const local of ["", "　　甲。", "　　甲。\n\n\n尾巴 \n", "首句\r\n\r\n尾句", " \t\n"]) {
  for (const remote of ["", "甲。", "甲。\n\n尾巴 \n", "首句\r\n\r\n尾句", "\n \n"]) {
    const blocks = buildMergeBlocks(local, remote);
    for (const side of ["local", "remote"]) {
      const choices = Object.fromEntries(blocks.map(b => [b.id, side]));
      assert.deepEqual(mergeSelection(local, remote, blocks, choices, side, null), { intent: side, text: side === "local" ? local : remote });
      assert.deepEqual(mergeSelection(local, remote, blocks, choices, side, ""), { intent: "custom", text: "" });
    }
  }
}
const blocks = buildMergeBlocks("　　旧\n\n中间\n我的 \n", "新\n\n中间\n他的\n");
const choices = Object.fromEntries(blocks.filter(b => b.kind === "conflict").map((b,i) => [b.id, i ? "local" : "remote"]));
assert.deepEqual(mergeSelection("", "", blocks, choices, "local", null), { intent: "custom", text: "新\n\n中间\n我的 \n" });
console.log("ok: original text, explicit local/remote intent, empty and mixed custom merges");

await sandbox(async ({ sample, api, request, getDb }) => {
  const { readChapterBody, writeChapterBody } = await import("../server/src/modules/manuscript.ts");
  const { readFramework, writeFramework, allChapters } = await import("../server/src/modules/framework.ts");
  const { recoverStoryLineOperations } = await import("../server/src/modules/lines.ts");
  const { isLineActive, lineDir, readArchivedPath } = await import("../server/src/modules/storage.ts");
  const { runGit } = await import("../server/src/git.ts");
  const { bookId, base, chapters: [a,b,c,d] } = await sample(4);
  const db = getDb();
  const body = async (chapter, line = "main") => (await readChapterBody(bookId, chapter, line)).text;
  await writeChapterBody(bookId, a, "原文", "main");
  const before = await api(base + "/archives", { name: "基线" });
  const { line } = await api(base + "/lines/fork-archive", { commitHash: before.archive, switchTo: false, name: "异文" });
  const target = line.id;
  const route = base + "/lines/" + target;
  const preview = () => api(route + "/stay-conflict");
  const commit = route + "/stay/resolve";
  const key = id => "manuscript/" + id + ".txt";
  const local = "　　分岔\n\n\n末行 \n";
  const remote = "　　主线未定稿\n";
  await writeChapterBody(bookId, a, local, target);
  await writeChapterBody(bookId, a, remote, "main");
  await writeChapterBody(bookId, b, "额外章节乙", target);
  await writeChapterBody(bookId, c, "额外章节丙", target);
  for (const [id, idx] of [["main",0], [target,1]]) {
    const framework = await readFramework(bookId, id);
    allChapters(framework)[idx].outline = "各自修改" + idx;
    await writeFramework(bookId, framework, id);
    const settings = path.join(lineDir(bookId, id), "book-settings.json");
    await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, "utf8")), fixture: id }) + "\n");
  }
  const verifyRejected = async (path, data, code, status = 409) => {
    const response = await request(path, data);
    const error = (await response.json()).error;
    assert.equal(response.status, status, error?.code ?? path);
    assert.equal(error.code, code);
    assert.equal(await body(a), remote);
    assert.equal(await body(a, target), local);
    assert.ok(isLineActive(bookId, target));
  };
  await verifyRejected(route + "/stay", {}, "line_stay_conflict");
  const first = await preview();
  assert.deepEqual(first.files.map(f => f.path).sort(), ["book-settings.json", key(a)].sort());
  assert.equal(first.files.find(f => f.path === key(a)).forkText, local);
  const plan = ({ opId, previewDigest }) => ({ opId, previewDigest, resolutions: {
    [key(a)]: { choice:"use_fork" }, "book-settings.json": { choice:"keep_source" },
  } });
  const oldPlan = plan(first);
  await verifyRejected(commit, { ...oldPlan, resolutions: {} }, "line_stay_incomplete", 400);
  await verifyRejected(commit, { ...oldPlan, resolutions: { ...oldPlan.resolutions, [key(a)]: { choice: "unknown" } } }, "line_stay_incomplete", 400);
  await verifyRejected(commit, { ...oldPlan, resolutions: { ...oldPlan.resolutions, "book-settings.json": { choice:"merged", content:"{" } } }, "line_stay_incomplete", 400);
  await writeChapterBody(bookId, d, "预览后新章节", target);
  await verifyRejected(commit, oldPlan, "line_stay_stale");
  const second = await preview();
  const revised = "预览后另一端修改";
  await writeChapterBody(bookId, b, revised, "main");
  await verifyRejected(commit, plan(second), "line_stay_stale");
  const third = await preview();
  await verifyRejected(route + "/stay", {}, "line_stay_conflict");
  const current = await preview();
  assert.notEqual(current.opId, third.opId);
  assert.ok(current.files.some(f => f.path === key(b)));
  const latest = plan(current);
  latest.resolutions[key(b)] = { choice: "keep_source" };
  await verifyRejected(commit, { ...latest, opId: third.opId }, "line_stay_stale");
  console.log("ok: incomplete/invalid choices and stale source, fork, operation or path sets rejected");

  // Crash boundary after durable file stage and before operation completion.
  db.exec("CREATE TEMP TRIGGER fixture_memory BEFORE UPDATE ON line_stay_ops WHEN NEW.status='memory_done' BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  const interrupted = await request(commit, latest);
  assert.equal(interrupted.status, 500);
  const row = db.prepare("SELECT status,conflict_json FROM line_stay_ops WHERE op_id=?").get(current.opId);
  assert.equal(row.status, "files_written");
  assert.ok(JSON.parse(row.conflict_json).after.some(f => f.path === key(d)));
  db.exec("DROP TRIGGER fixture_memory");
  await recoverStoryLineOperations();
  await recoverStoryLineOperations();
  assert.equal(await body(a), local);
  assert.equal(await body(b), revised);
  assert.equal(await body(c), "额外章节丙");
  assert.equal(await body(d), "预览后新章节");
  const fw = await readFramework(bookId, "main");
  assert.deepEqual(allChapters(fw).slice(0,2).map(x => x.outline), ["各自修改0","各自修改1"]);
  const head = await runGit(lineDir(bookId, "main"), ["rev-parse", "HEAD"]);
  assert.equal(await readArchivedPath(bookId, "main", head, key(d)), "预览后新章节");
  assert.equal(isLineActive(bookId,target), false);
  assert.equal(db.prepare("SELECT status FROM line_stay_ops WHERE op_id=?").get(current.opId).status, "done");
  console.log("ok: nonconflicting extra chapters and independent framework edits survive conflict resolution and restart");
});
