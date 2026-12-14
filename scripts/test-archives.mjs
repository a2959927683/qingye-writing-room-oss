import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { sandbox } from "./test-kit.mjs";

await sandbox(async ({ sample, api, request, getDb, dir }) => {
  const { readChapterBody } = await import("../server/src/modules/manuscript.ts");
  const { lineDir, recoverArchiveRestores, readArchivedPath } = await import("../server/src/modules/storage.ts");
  const { runGit } = await import("../server/src/git.ts");
  const { countWords } = await import("../shared/text.ts");
  const db = getDb();
  async function save(book, chapterId, text, targetLineId = "main") {
    const baseVersion = (await readChapterBody(book.bookId, chapterId, targetLineId)).version;
    const operation = { chapterId, targetLineId, clientMutationId: randomUUID(), editSessionId: randomUUID() };
    const { chapter } = await api(book.base + "/chapters/" + chapterId, { ...operation, baseVersion, text, clear: true }, "PUT");
    assert.equal(chapter.text, text);
    return { ...operation, version: chapter.version };
  }
  async function rejected(route, body, code, status = 409) {
    const response = await request(route, body);
    const result = await response.json();
    assert.equal(response.status, status, result?.error?.code ?? route);
    assert.equal(result.error.code, code);
  }
  const book = await sample(1);
  const { bookId, base, chapters: [chapter] } = book;
  const cwd = lineDir(bookId, "main");
  const first = "　　纸船。\n\n\n尾行 \n";
  const later = "归来。\n\n末字终";
  const file = id => "manuscript/" + id + ".txt";
  const at = (hash, chapterId = chapter) => readArchivedPath(bookId, "main", hash, file(chapterId));
  const body = () => readFile(path.join(cwd, file(chapter)), "utf8");
  const current = await save(book, chapter, first);
  const old = await api(base + "/archives", { ...current, name: "快捷存档 10:42" });
  assert.equal(await at(old.archive), first);
  const { chapter: extra } = await api(base + "/chapters", { title: "另一章", outline: "仅作测试", characters: [] });
  await save(book, extra.id, "只在新版");
  const updated = await save(book, chapter, later);
  const restore = base + "/archives/" + old.archive + "/restore";
  await rejected(base + "/archives", { ...current, name: "过期" }, "archive_stale");
  await rejected(restore, current, "archive_stale");
  const named = await api(base + "/archives", { ...updated, name: "命名存档" });
  assert.equal(await at(named.archive), later);
  const final = await save(book, chapter, later + "。");
  db.prepare("INSERT INTO memory_runs(book_id,line_id,chapter_id,status,updated_at) VALUES(?,'main',?,'complete',?)")
    .run(bookId, extra.id, new Date().toISOString());
  const restored = await api(restore, final);
  assert.equal(await at(restored.safetyArchive), later + "。");
  assert.equal(await body(), first);
  assert.equal(await at(restored.archive), first);
  assert.equal(await at(restored.archive, extra.id), null);
  assert.equal(await runGit(cwd, ["diff", "--name-only", old.archive, "HEAD"]), "");
  assert.equal(await runGit(cwd, ["status", "--porcelain", "--", ".", ":(exclude).gitattributes"]), "");
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_runs WHERE book_id=?").get(bookId).n, 0);
  const counts = db.prepare("SELECT chapter_id,word_count FROM chapter_word_counts WHERE book_id=? AND line_id='main'");
  assert.deepEqual(counts.all(bookId).map(r => [r.chapter_id, r.word_count]), [[chapter, countWords(first)]]);
  console.log("ok: exact archives, stale guards, safety snapshot, Git/disk additions + removals, counts and memory");

  {
    const { cp, readdir } = await import("node:fs/promises");
    const { purgeExpiredTrash } = await import("../server/src/modules/trash.ts");
    const fixture = await sample(2);
    const id = fixture.chapters[0];
    await save(fixture, id, "回收后应保留的正文。");
    const { archive } = await api(fixture.base + "/archives", { name: "回收前" });
    const { line } = await api(fixture.base + "/lines/fork-archive", { commitHash: archive, switchTo: false });
    const { work } = await api("deconstruct/works/import", { filename: "灯塔.txt", text: "第一章 灯塔\n" + "船靠了岸。".repeat(100) });
    const location = db.prepare("SELECT snapshot_dir FROM trash_items WHERE id=?");
    const relocate = db.prepare("UPDATE trash_items SET snapshot_dir=? WHERE id=?");
    const afterExpiry = "2999-01-01T00:00:00.000Z";
    for (const route of [fixture.base + "/chapters/" + id, fixture.base + "/lines/" + line.id, "deconstruct/works/" + work.id]) {
      const { trashItem } = await api(route, { confirmed: true }, "DELETE");
      const current = location.get(trashItem.id).snapshot_dir;
      const previous = path.join(path.dirname(current), "旧书库", trashItem.id);
      // Both snapshots exist, but the copied database still names the old library.
      await cp(current, previous, { recursive: true });
      relocate.run(previous, trashItem.id);
      assert.equal(await purgeExpiredTrash(afterExpiry), 0);
      const item = "trash/" + trashItem.id;
      await rejected(item + "/restore", {}, "trash_snapshot_location");
      const res = await request(item, { confirmed: true }, "DELETE");
      assert.equal(res.status, 409);
      assert.equal((await res.json()).error.code, "trash_snapshot_location");
      assert.equal(location.get(trashItem.id).snapshot_dir, previous);
      const entries = await readdir(current);
      assert.deepEqual(await readdir(previous), entries);

      relocate.run(current, trashItem.id);
      assert.equal((await api(item + "/restore", {})).restored.targetId, trashItem.targetId);
      if (trashItem.kind === "chapter") {
        assert.equal((await readChapterBody(fixture.bookId, id, trashItem.lineId)).text, "回收后应保留的正文。");
      } else {
        if (trashItem.kind === "deconstruct") assert.equal((await api(route)).work.id, work.id);
        const again = (await api(route, { confirmed: true }, "DELETE")).trashItem;
        if (again.kind === "line") await api("trash/" + again.id, { confirmed: true }, "DELETE");
        else assert.equal(await purgeExpiredTrash(afterExpiry), 1);
        assert.equal(location.get(again.id), undefined);
      }
      assert.equal(location.get(trashItem.id), undefined);
      assert.deepEqual(await readdir(previous), entries);
    }
    console.log("ok: relocated trash never restores or purges old chapter, line or deconstruction snapshots");
  }

  const journal = () => db.prepare("SELECT COUNT(*) n FROM created_records WHERE kind='archive_restore'").get().n;
  db.exec("CREATE TEMP TRIGGER fixture_fail BEFORE INSERT ON chapter_word_counts BEGIN SELECT RAISE(ABORT,'fixture'); END;");
  await rejected(base + "/archives/" + named.archive + "/restore", {}, "restore_pending", 500);
  assert.equal(journal(), 1);
  await rejected(base + "/archives", { name: "阻止后续编辑" }, "restore_pending");
  db.exec("DROP TRIGGER fixture_fail");
  await recoverArchiveRestores();
  await recoverArchiveRestores();
  assert.equal(journal(), 0);
  assert.equal(counts.all(bookId).length, 2);
  assert.equal(await body(), later);
  const safety = await runGit(cwd, ["rev-parse", "HEAD"]);
  db.prepare("INSERT INTO created_records VALUES(?,?,?, 'archive_restore',?,?)")
    .run("archive_restore:" + bookId, bookId, "main", JSON.stringify({ safety, target: old.archive, token: randomUUID() }), new Date().toISOString());
  await writeFile(path.join(cwd, file(chapter)), first, "utf8");
  await runGit(cwd, ["add", "--", file(chapter)]);
  await recoverArchiveRestores();
  assert.equal(await body(), later);
  assert.equal(await runGit(cwd, ["status", "--porcelain", "--", ".", ":(exclude).gitattributes"]), "");
  assert.equal(await runGit(cwd, ["rev-parse", "HEAD"]), safety);
  assert.equal(journal(), 0);
  console.log("ok: pre-commit interrupted write rolled back; post-commit SQLite failure recovered idempotently");

  const forkBook = await sample(2);
  const [a,b] = forkBook.chapters;
  const oldText = "灯下的旧船泊在北岸。".repeat(10);
  const changed = "远方的白鸟飞向南海。".repeat(10);
  const seed = await save(forkBook, a, oldText);
  const before = await api(forkBook.base + "/archives", { ...seed, name: "分线前" });
  await save(forkBook, b, "后文已写完。");
  await api(forkBook.base + "/chapters/" + b + "/finish", {});
  const large = await save(forkBook, a, changed);
  await rejected(forkBook.base + "/archives/" + before.archive + "/restore", large, "archive_fork_required");
  const forked = await api(forkBook.base + "/archives", { ...large, name: "分线后" });
  assert.notEqual(forked.lineId, "main");
  assert.equal((await readChapterBody(forkBook.bookId, a, "main")).text, oldText);
  assert.equal(await readArchivedPath(forkBook.bookId, forked.lineId, forked.archive, file(a)), changed);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM created_records WHERE book_id=? AND kind='chapter_departure'").get(forkBook.bookId).n, 0);
  console.log("ok: archive detects large edits before advancing HEAD; original and new line both intact");

  const { testWorktreeRelocation } = await import("./test-worktree-relocation.mjs");
  await testWorktreeRelocation({ api, request, db, dir, book: forkBook, forked, changed });
});
