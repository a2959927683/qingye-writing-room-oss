import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToastProvider } from "../src/context/Toast.tsx";
import { parseZip } from "../server/src/lib/zip.ts";
import { sandbox } from "./test-kit.mjs";

// Render the same React controls as both pages, without a browser or a CSS loader.
const css = registerHooks({
  load(url, context, next) {
    return url.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(url, context);
  },
});
const { ExportBookPanel, exportPlan } = await import("../src/features/export/ExportBookPanel.tsx");
css.deregister();

await sandbox(async ({ sample, api, request }) => {
  const { base, bookId, chapters: [chapterId] } = await sample(1);
  const chapter = base + "/chapters/" + chapterId;
  const a = "姐姐把信寄了出去。";
  const b = "姐姐把信留在抽屉里。";
  async function save(line, text) {
    const { chapter: current } = await api(chapter + "?line=" + line);
    await api(chapter, { targetLineId: line, baseVersion: current.version, text }, "PUT");
  }
  const { archive } = await api(base + "/archives", { name: "寄信前" });
  await save("main", a);
  await api(chapter + "/finish", {});
  await api(base + "/official-line", { lineId: "main" }, "PUT");
  const { line } = await api(base + "/lines/fork-archive", { commitHash: archive, name: "信没寄", switchTo: true });
  await save(line.id, b);
  const { book } = await api(base);
  assert.equal(book.activeLineId, line.id);
  assert.equal(book.doneChapterCount, 0);

  const entries = {
    epub: "OEBPS/chapter-001.xhtml", docx: "word/document.xml",
    txt: "001-纸船1.txt", backup: "manuscript/" + chapterId + ".txt",
  };
  async function verify(lines, selectedLineId, expected, done) {
    for (const variant of ["full", "compact"]) {
      const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(ExportBookPanel, {
        bookId, bookTitle: book.title, deviceLineId: book.activeLineId, lines, selectedLineId, variant,
        onSelectLine: () => {},
      })));
      const disabled = Array.from(html.matchAll(/<button\b([^>]*)>/g), m => m[1].includes("disabled"));
      assert.deepEqual(disabled, [!done, !done, !done, !expected]);
      if (expected) {
        assert.ok(html.includes(`value="${expected}" selected=""`), "shown selection must match download");
        assert.ok(html.includes(`已写完 ${done} 章`));
      }
    }
    const { target, actions } = exportPlan(bookId, lines, book.activeLineId, selectedLineId);
    assert.equal(target?.id, expected);
    const formats = !expected ? [] : done ? Object.keys(entries) : ["backup"];
    assert.deepEqual(actions.filter(item => item.url).map(item => item.format), formats);
    for (const { format, url } of actions) {
      if (!url) continue;
      assert.equal(new URL(url, "http://localhost").searchParams.get("line"), expected);
      const res = await request(url.slice("/api/".length));
      assert.equal(res.status, 200);
      const files = parseZip(Buffer.from(await res.arrayBuffer()));
      const text = files.find(file => file.name === entries[format])?.content.toString();
      assert.ok(text?.includes(expected === "main" ? a : b), format + " missing selected text");
      assert.ok(!text.includes(expected === "main" ? b : a), format + " included another line");
    }
  }

  const before = (await api(base + "/lines")).lines;
  await verify(before, null, "main", 1);
  await verify(before, line.id, line.id, 0);
  await api(chapter + "/finish", {});
  const preview = await api(base + "/reading?line=" + line.id);
  assert.equal(preview.chapter.text, b);
  await verify(preview.lines, null, "main", 1);
  await verify(preview.lines, line.id, line.id, 1);
  const history = await api(base + "/reading?commit=" + archive);
  assert.equal(history.book.doneChapterCount, 0);
  await verify(history.lines, null, "main", 1);
  assert.equal((await api(base)).book.activeLineId, line.id);
  assert.equal((await api(base + "/reading")).officialLineId, "main");

  await api(base + "/lines/main", { confirmed: true }, "DELETE");
  const after = (await api(base + "/lines")).lines;
  await verify(after, null, line.id, 1); // No official line: use the device's line.
  await verify(after, "main", undefined, 0); // Never silently substitute a different manuscript.
  const stale = await request(base + "/export?format=backup&line=main");
  assert.equal(stale.status, 404);
  console.log("ok: export selection, preview and archive isolation, four formats, unfinished backup and stale target");
});
