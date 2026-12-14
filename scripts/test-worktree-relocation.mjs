// Called only inside test-archives' offline sandbox, with a real fork and a saved chapter.
import assert from "node:assert/strict";
import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { backup } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { runGit } from "../server/src/git.ts";
import { runWithTenant, tenantBooksDir, tenantDbFile } from "../server/src/tenant.ts";
import {
  bookDir, createManualArchive, lineDir, listArchives, recoverArchiveRestores, recoverBookGitLocks, restoreBookDirectoryFromTrash,
} from "../server/src/modules/storage.ts";

export async function testWorktreeRelocation({ api, request, db, dir, book, forked, changed }) {
  const { bookId, base, chapters: [chapter] } = book;
  const { lineId, archive } = forked;
  const source = bookDir(bookId);
  const file = "manuscript/" + chapter + ".txt";
  const marker = root => path.join(root, ".lines", lineId, ".git");
  const body = root => readFile(path.join(root, ".lines", lineId, file), "utf8");
  const refs = root => runGit(root, ["show-ref"]);
  const before = await readFile(marker(source), "utf8");
  await recoverBookGitLocks();
  assert.equal(await readFile(marker(source), "utf8"), before);
  await api(base + "/lines/" + lineId + "/switch", {});
  const route = base + "/archives";
  assert.equal((await api(route)).archives[0].hash, archive);

  // Two independent data roots, with separate SQLite files and Git object stores.
  const copies = ["usr_copyhere", "usr_copyaway"];
  for (const tenant of copies) {
    await mkdir(tenantBooksDir(tenant), { recursive: true });
    await backup(db, tenantDbFile(tenant));
    await cp(source, path.join(tenantBooksDir(tenant), bookId), { recursive: true });
  }
  const original = await api(route, { name: "仅在原库继续写", targetLineId: lineId });
  assert.notEqual(original.archive, archive);
  const baseline = await refs(source);
  const offline = path.join(dir, "offline");
  for (const tenant of copies) {
    const moveAway = tenant === copies[1];
    if (moveAway) await rename(source, offline);
    await runWithTenant(tenant, async () => {
      const copy = bookDir(bookId);
      await recoverBookGitLocks();
      const latest = async () => (await listArchives(bookId, lineId))[0]?.hash;
      assert.equal(await latest(), archive, "a later source archive must not appear in the copy");
      assert.equal(await body(copy), changed);
      const text = "副本另写：" + tenant;
      await writeFile(path.join(lineDir(bookId, lineId), file), text);
      const saved = await createManualArchive(bookId, "副本新存档", lineId);
      assert.equal(await runGit(copy, ["rev-parse", "refs/heads/" + lineId]), saved.archive);
      assert.equal(await runGit(copy, ["show", lineId + ":" + file]), text);
      await recoverBookGitLocks();
      assert.equal(await latest(), saved.archive);
      // Interrupt between the two atomic replacements: only the backlink was updated.
      await writeFile(marker(copy), before);
      await recoverBookGitLocks();
      assert.equal(await latest(), saved.archive);
    });
    if (moveAway) await rename(offline, source);
    assert.equal(await refs(source), baseline);
    assert.equal(await body(source), changed);
    assert.equal(await readFile(marker(source), "utf8"), before);
  }

  // Restoring a whole book from the trash happens after startup. Check it too.
  const trash = path.join(dir, "snapshot");
  const copy = path.join(tenantBooksDir(copies[0]), bookId);
  const copyRefs = await refs(copy);
  await cp(copy, trash, { recursive: true });
  await rename(source, offline);
  await restoreBookDirectoryFromTrash(trash, bookId);
  const saved = await api(route, { name: "整书还原后", targetLineId: lineId });
  assert.equal(await runGit(source, ["rev-parse", "refs/heads/" + lineId]), saved.archive);
  assert.equal(await refs(copy), copyRefs);

  // Never guess between duplicate owners, fall back to main or return a cached list.
  const admin = (await readFile(marker(source), "utf8")).trim().slice(8);
  await cp(admin, admin + "2", { recursive: true });
  const kept = await refs(source);
  async function blocked() {
    await recoverBookGitLocks();
    for (const data of [undefined, { name: "不能保存", targetLineId: lineId }]) {
      const res = await request(route, data);
      assert.equal(res.status, 409);
      const { error } = await res.json();
      assert.equal(error.code, "line_worktree_needs_repair");
      const name = db.prepare("SELECT name FROM lines WHERE book_id=? AND id=?").get(bookId, lineId).name;
      assert.ok(error.message.includes(name));
    }
    assert.equal(await refs(source), kept);
  }
  await blocked();
  await rename(admin + "2", path.join(dir, "duplicate"));
  await rename(marker(source), path.join(dir, "missing"));
  await blocked();
  const pending = "archive_restore:" + bookId;
  db.prepare("INSERT INTO created_records VALUES(?,?,?, 'archive_restore',?,?)")
    .run(pending, bookId, lineId, JSON.stringify({ safety: saved.archive, target: archive, token: randomUUID() }), new Date().toISOString());
  await recoverArchiveRestores();
  assert.ok(db.prepare("SELECT 1 FROM created_records WHERE request_id=?").get(pending));
  assert.equal(await refs(source), kept);
  db.prepare("DELETE FROM created_records WHERE request_id=?").run(pending);
  await api(base + "/lines/main/switch", {});
  assert.ok((await api(route)).archives.length);
  console.log("ok: relocated line archives, original retained/offline, restart, trash, ambiguous and missing links");
}
