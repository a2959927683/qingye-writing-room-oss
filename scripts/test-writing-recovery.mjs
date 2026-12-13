import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fakeStream, sandbox, until } from "./test-kit.mjs";

let calls = 0, hold;
async function transport(input, init) {
  const body = await new Request(input, init).json();
  if (body.messages?.at(-1)?.content?.includes("先按以上材料写这一章的前半段")) {
    calls++;
    return fakeStream('纸船到了岔口。<branch_choices>[{"title":"向东","summary":"东去"},{"title":"向西","summary":"西去"}]</branch_choices>');
  }
  if (!body.messages?.at(-1)?.content?.includes("现在开始写这一章")) {
    return Response.json({ error: { message: "fixture ignores ancillary requests" } }, { status: 400 });
  }
  const sequence = ++calls;
  if (hold) await hold;
  return fakeStream("纸船在灯下。第" + sequence + "份");
}

await sandbox(async ({ api, sample, getDb, prewrite, batch }) => {
  const { writeChapterBody } = await import("../server/src/modules/manuscript.ts");
  const { getProposalRow, insertTask, interruptRunningTasks, closeDb } = await import("../server/src/db.ts");
  const { createChapterDraftProposal } = await import("../server/src/modules/proposals.ts");
  const { runRetentionSweep } = await import("../server/src/db-retention.ts");
  const { recoverInterruptedChapterWrites, runQueuedChapterWrite } = await import("../server/src/modules/writing.ts");
  const { allChapters, readFramework } = await import("../server/src/modules/framework.ts");
  await api("ai/settings", { baseUrl: "https://fixture.invalid/v1", model: "fixture", protocol: "openai-chat", apiKey: "synthetic" }, "PUT");
  let db = getDb();
  const task = (book, kind) => db.prepare("SELECT * FROM tasks WHERE book_id=? AND kind=? ORDER BY rowid DESC LIMIT 1").get(book.bookId, kind);
  const taskDone = async (book, kind) => until(() => {
    const row = task(book, kind);
    return row && !["queued","running"].includes(row.status) ? row : null;
  }, kind + " settled");
  const draft = (id) => JSON.parse(getProposalRow(id).payload_json).draft;
  const pre = (book, anchor = 0) => api(book.base + "/chapters/" + book.chapters[anchor] + "/prewrite/touch", {});
  const state = (book, anchor = 0) => prewrite.getPrewriteStatus(book.bookId, "main", book.chapters[anchor]).state;
  const startBatch = async (book, i = 2) => (await api(book.base + "/batch-write", { startChapterId: book.chapters[i], endChapterId: book.chapters[i] })).job;
  const jobState = (id) => db.prepare("SELECT status FROM batch_write_jobs WHERE id=?").get(id)?.status;
  const itemState = (id) => db.prepare("SELECT status FROM batch_write_items WHERE job_id=?").get(id)?.status;
  const status = async (book) => allChapters(await readFramework(book.bookId, "main"))[0].status;
  const kinds = ["write", "prewrite", "batch_write"];
  const later = new Date(Date.now() + 31 * 86400000);
  async function restart() {
    await prewrite.drainPrewrites();
    await batch.drainBatchWrites();
    closeDb();
    db = getDb();
    interruptRunningTasks();
    recoverInterruptedChapterWrites();
    prewrite.recoverInterruptedPrewrites();
    batch.recoverInterruptedBatchWrites();
    runRetentionSweep({ now: later });
  }

  for (const fault of ["draft_save_failed", "context_snapshot_failed"]) {
    const book = await sample(3);
    const [a] = book.chapters;
    await writeChapterBody(book.bookId, a, "前文手稿。", "main");
    const before = calls;
    const trigger = fault === "draft_save_failed"
      ? "UPDATE OF payload_json ON proposals WHEN OLD.kind='chapter_draft'"
      : "INSERT ON context_snapshots";
    db.exec("CREATE TEMP TRIGGER fixture_fault BEFORE " + trigger + " BEGIN SELECT RAISE(ABORT,'fixture'); END;");
    assert.equal((await api(book.base + "/chapters/" + a + "/write", {})).ok, true);
    await taskDone(book, "write");
    await pre(book);
    await until(() => state(book) === "failed", "prewrite terminal " + fault);
    await pre(book);
    const batchJob = await startBatch(book);
    await until(() => jobState(batchJob.id) === "failed", "batch terminal " + fault);
    assert.equal(itemState(batchJob.id), "failed");
    db.exec("DROP TRIGGER fixture_fault");
    const rows = kinds.map(kind => task(book, kind));
    for (const row of rows) {
      assert.equal(row.status, "failed");
      assert.equal(row.error_code, fault);
      assert.ok(row.text.trim());
      assert.ok(row.proposal_id);
    }
    assert.equal(await status(book), "draft", "Background generation must not finish the author’s previous chapter");
    assert.equal(calls, before + 3);
    // Simulate an overdue online sweep before a restart. A sole copy may not be removed.
    runRetentionSweep({ now: later });
    for (const row of rows) {
      assert.equal(task(book, row.kind).text || draft(row.proposal_id).text, row.text);
    }
    await restart();
    await restart();
    for (const [i,row] of rows.entries()) {
      const view = await api(book.base + "/chapters/" + book.chapters[i] + "?line=main&includeArchives=0");
      const versions = view.draft.versions.filter(item => item.id === row.proposal_id);
      assert.equal(versions.length, 1, "Recovery must not duplicate a draft");
      assert.equal(versions[0].draft.text, row.text);
      assert.equal(versions[0].draft.status, fault === "draft_save_failed" ? "incomplete" : "complete");
      assert.equal(task(book, row.kind).text, "", "Durable text can be pruned after 30 days");
    }
    await pre(book);
    assert.equal(calls, before + 3);
    console.log("ok: " + fault + " across all three writing paths, 31-day retention and two DB reopens");
  }

  const book = await sample(3);
  const [a,b,c] = book.chapters;
  const before = calls;
  await writeChapterBody(book.bookId, a, "几行手稿。", "main");
  const next = book.base + "/chapters/" + b + "/write";
  const warning = await api(next, {});
  assert.equal(warning.needsConfirm, true);
  assert.ok(warning.finishPrevious);
  assert.equal(await status(book), "draft");
  assert.equal(calls, before);
  await writeChapterBody(book.bookId, a, "手稿又有改动。", "main");
  const updated = await api(next, { confirm: true, finishPrevious: warning.finishPrevious });
  assert.equal(updated.needsConfirm, true);
  assert.notEqual(updated.finishPrevious, warning.finishPrevious);
  assert.equal(await status(book), "draft");
  assert.equal(calls, before);
  const confirmed = await api(next, { confirm: true, finishPrevious: updated.finishPrevious });
  assert.equal(confirmed.ok, true);
  const saved = await taskDone(book, "write");
  assert.equal(saved.status, "complete");
  assert.equal(await status(book), "done");
  assert.equal(calls, before + 1);
  const future = new Date(Date.now() + 10000).toISOString();
  for (let i=0; i<51; i++) {
    db.prepare("INSERT INTO context_snapshots VALUES(?,?,'main',?,'{}',?)").run("dummy-" + i, book.bookId, b, future);
  }
  runRetentionSweep({ now: later });
  assert.ok(db.prepare("SELECT 1 FROM context_snapshots WHERE proposal_id=?").get(saved.proposal_id));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM context_snapshots WHERE book_id=?").get(book.bookId).n, 51);
  console.log("ok: explicit previous-chapter confirmation bound to version; pending context survives 51 newer snapshots");

  for (const mode of ["prewrite","batch_write"]) {
    let checks = 0;
    await assert.rejects(runQueuedChapterWrite({ bookId: book.bookId, lineId: "main", chapterId: c, mode,
      canStart: () => ++checks < 3 }), { code: "queued_write_canceled" });
    assert.equal(calls, before + 1, "Cancel before model start must not generate");
  }
  const canceled = await startBatch(book);
  await api(book.base + "/batch-write/" + canceled.id + "/cancel", {});
  await batch.drainBatchWrites();
  assert.equal(jobState(canceled.id), "canceled");
  assert.equal(itemState(canceled.id), "canceled");
  assert.equal(calls, before + 1);
  const complete = await startBatch(book);
  await until(() => jobState(complete.id) === "completed", "second batch");
  db.prepare("UPDATE batch_write_jobs SET status='running' WHERE id=?").run(complete.id);
  db.prepare("UPDATE batch_write_items SET status='writing',proposal_id=NULL,draft_id=NULL WHERE job_id=?").run(complete.id);
  await restart();
  assert.equal(itemState(complete.id), "draft_ready");
  assert.equal(jobState(complete.id), "completed");
  assert.equal(calls, before + 2);
  console.log("ok: canceled during preparation, next batch succeeds, completed draft not regenerated on restart");

  const queue = await sample(8);
  for (const index of [0,2,4,6]) await writeChapterBody(queue.bookId, queue.chapters[index], "前章手稿。" + index, "main");
  const initial = calls;
  let release;
  hold = new Promise(resolve => { release = resolve; });
  try {
    await pre(queue);
    await until(() => calls === initial + 1, "first prewrite held");
    for (const index of [2,4,4,6]) await pre(queue, index);
    await api(queue.base + "/prewrite/" + queue.chapters[7] + "/cancel", {});
  } finally { hold = null; release(); }
  await until(() => [0,2,4].every(i => state(queue, i) === "ready"), "queued prewrites ready");
  assert.equal(state(queue, 6), "canceled");
  assert.equal(calls, initial + 3);
  db.prepare("UPDATE chapter_prewrites SET state='writing', proposal_id=NULL, draft_id=NULL WHERE book_id=? AND state='ready'").run(queue.bookId);
  await restart();
  for (const index of [0,2,4]) {
    assert.equal(state(queue,index), "ready");
    await pre(queue,index);
  }
  await delay(150);
  assert.equal(calls, initial + 3);
  console.log("ok: 3 distinct targets, duplicate touch and queue cancellation, no repeated requests on restart");

  // Reconstruct the durable state just after streaming a delta and before onFinish.
  const interrupted = [];
  for (const kind of kinds) {
    const row = task(kind === "prewrite" ? queue : book, kind);
    const id = "task_" + randomBytes(10).toString("hex");
    const original = draft(row.proposal_id);
    const partial = "　　尚未写完。" + kind + "\n\n";
    const proposal = createChapterDraftProposal(row.book_id, {
      ...original, text: "", status: "writing", taskId: id,
    }, row.line_id);
    insertTask({ ...row, id, status: "running", proposal_id: proposal.id,
      text: partial, finished_at: null, stop_reason: null });
    interrupted.push({ id, proposalId: proposal.id, partial });
  }
  await restart();
  await restart();
  for (const { id, proposalId, partial } of interrupted) {
    assert.equal(db.prepare("SELECT status FROM tasks WHERE id=?").get(id).status, "interrupted");
    assert.equal(draft(proposalId).text, partial);
    assert.equal(draft(proposalId).status, "incomplete");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM proposal_items WHERE proposal_id=?").get(proposalId).n, 1);
  }
  assert.equal(calls, initial + 3);
  console.log("ok: all three interrupted streams recover exactly once, preserving raw partial text");

  for (const endpoint of ["write", "write-branch"]) {
    const fixture = await sample(2);
    const [first, next] = fixture.chapters;
    const path = fixture.base + "/chapters/" + next + "/" + endpoint;
    const start = calls;
    await writeChapterBody(fixture.bookId, first, "第一版手稿", "main");
    const notice = await api(path, { fresh: true });
    assert.ok(notice.needsConfirm && notice.finishPrevious);
    assert.ok((await api(path, { fresh: true, confirm: true })).needsConfirm);
    await writeChapterBody(fixture.bookId, first, "第二版手稿", "main");
    const revised = await api(path, { fresh: true, confirm: true, finishPrevious: notice.finishPrevious });
    assert.ok(revised.needsConfirm && revised.finishPrevious !== notice.finishPrevious);
    assert.equal(await status(fixture), "draft");
    assert.equal(calls, start);
    const accepted = await api(path, { fresh: true, confirm: true, finishPrevious: revised.finishPrevious });
    assert.equal(accepted.ok, true);
    assert.equal((await taskDone(fixture, "write")).status, "complete");
    assert.equal(calls, start + 1);
    assert.equal(await status(fixture), "done");
    console.log("ok: fresh " + endpoint + " requires current previous-version confirmation and generates once");
  }
}, { transport });
