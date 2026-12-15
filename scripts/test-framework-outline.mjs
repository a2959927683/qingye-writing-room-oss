// Optional: run after npm run build, with playwright-core and a Chromium browser.
// Playwright routes requests to the in-memory application. No listener or real user profile.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { sandbox } from "./test-kit.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const dist = resolve("dist");
const origin = "http://127.0.0.1";

await sandbox(async ({ sample, api, request }) => {
  const { newId, readFramework, writeFramework } = await import("../server/src/modules/framework.ts");
  const browser = await chromium.launch({ executablePath: process.env.QINGYE_TEST_BROWSER });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 930 }, reducedMotion: "reduce" });
    page.setDefaultTimeout(10_000);
    const writes = [];
    await page.route("**/*", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.endsWith("/events")) return route.fulfill({ status: 204 });
      if (!url.pathname.startsWith("/api/")) {
        const path = req.isNavigationRequest() ? "index.html" : url.pathname.slice(1);
        if (!/^[\w-][\w./-]*$/.test(path) || path.includes("..")) return route.abort();
        return route.fulfill({ path: resolve(dist, path) });
      }
      const path = url.pathname.slice(5) + url.search;
      const res = await request(path, req.postData() ? req.postDataJSON() : undefined, req.method());
      if (req.method() === "PUT" && url.pathname.endsWith("/outline")) writes.push(res.status);
      await route.fulfill({ status: res.status, contentType: "application/json", body: await res.text() });
    });

    async function fixture(sizes) {
      const { bookId, base } = await sample(1);
      const framework = await readFramework(bookId);
      const original = framework.parts[0];
      let n = 0;
      framework.parts = sizes.map((size, i) => ({
        ...original, id: newId("part"), title: "第" + (i + 1) + "卷",
        chapters: Array.from({ length: size }, () => ({
          ...original.chapters[0], id: newId("ch"), title: "纸船" + (++n), outline: "原章纲" + n,
        })),
      }));
      await writeFramework(bookId, framework);
      return { bookId, base, part: framework.parts.at(-1), virtual: n > 40 };
    }

    // Inspect layout without locator clicks, scrolling or focus that could hide a regression.
    function geometry(partId, id) {
      return page.evaluate(([partId, id]) => {
        const part = document.querySelector('[data-framework-part-id="' + partId + '"]');
        const viewport = part.querySelector(".v5-vlist-viewport");
        const row = part.querySelector('[data-framework-chapter-id="' + id + '"]');
        const button = [...(row?.querySelectorAll("button") ?? [])].find(b => b.textContent === "编辑章纲");
        const box = button?.getBoundingClientRect();
        const clip = viewport?.getBoundingClientRect();
        return {
          visible: !!box && box.height > 0 && box.top >= Math.max(0, clip?.top ?? 0)
            && box.bottom <= Math.min(innerHeight, clip?.bottom ?? innerHeight)
            && box.left >= 0 && box.right <= innerWidth
            && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
          focused: !!button && document.activeElement === button,
          y: scrollY, top: viewport?.scrollTop, h: viewport?.clientHeight, total: viewport?.scrollHeight,
          other: [...document.querySelectorAll(".v5-vlist-viewport")].filter(el => el !== viewport).map(el => el.scrollTop),
          text: row?.querySelector(".chapter-row-outline")?.textContent,
        };
      }, [partId, id]);
    }

    async function check({ bookId, base, part, virtual }, index, action) {
      const { id } = part.chapters[index];
      const chapter = async () => (await api(base + "/framework")).framework.parts.at(-1).chapters[index];
      const before = await chapter();
      writes.length = 0;
      await page.goto(origin + "/" + base + "/framework");
      const block = page.locator('[data-framework-part-id="' + part.id + '"]');
      await block.waitFor();
      const lists = page.locator(".v5-vlist-viewport");
      if (virtual) {
        await lists.evaluateAll(els => els.forEach(el => { el.scrollTop = 145; }));
        await block.locator(".v5-vlist-viewport").evaluate((el, i) => {
          el.scrollTop = i * el.querySelector("[data-virtual-index]").offsetHeight - 181;
        }, index);
      }
      const row = block.locator('[data-framework-chapter-id="' + id + '"]');
      const opener = row.getByRole("button", { name: "编辑章纲", exact: true });
      await opener.evaluate(btn => window.scrollBy(0, btn.getBoundingClientRect().top - innerHeight * 0.45));
      const start = await geometry(part.id, id);
      assert.ok(start.visible, "edit button not visible at start: " + JSON.stringify(start));
      assert.equal(start.top !== undefined, virtual);
      if (virtual && start.total > start.h) assert.ok(start.top > 0);
      await opener.click();
      const field = page.locator("#outline-" + id);
      await page.waitForFunction(id => {
        const box = document.activeElement?.getBoundingClientRect();
        return document.activeElement?.id === "outline-" + id && box.top >= 0 && box.bottom <= innerHeight;
      }, id);
      const marker = "测试章纲 " + action;
      const save = page.locator(".outline-actions button[type=submit]");
      await field.fill(marker);
      if (action === "conflict") {
        await api(base + "/chapters/" + id + "/outline", {
          ...before, outline: "并行修改", version: before.updatedAt,
        }, "PUT");
        await save.click();
        const reload = page.getByRole("button", { name: "重新载入最新版本" });
        await reload.waitFor();
        assert.equal(await field.inputValue(), marker);
        assert.equal((await chapter()).outline, "并行修改");
        assert.deepEqual(writes, [409]);
        await reload.click();
        await reload.waitFor({ state: "detached" });
        assert.equal(await field.inputValue(), marker);
        await save.click();
      } else if (action === "dialog") {
        // Open a different focus owner before allowing this save to finish.
        const gate = Promise.withResolvers();
        await page.route("**/outline", async route => { await gate.promise; await route.fallback(); }, { times: 1 });
        try {
          await save.click();
          await page.getByRole("button", { name: "框架体检", exact: true }).click();
          await page.waitForFunction(() => document.activeElement?.closest('[role="dialog"]'));
        } finally {
          gate.resolve();
        }
      } else if (action === "escape") await field.press("Escape");
      else if (action === "back") await page.locator(".outline-form .mobile-detail-back").click();
      else if (action === "collapse") await row.getByRole("button", { name: "收起", exact: true }).click();
      else if (action === "save") await save.click();
      else await page.locator(".outline-actions button[type=button]").click();
      await field.waitFor({ state: "detached" });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      const end = await geometry(part.id, id);
      const saved = ["save", "dialog", "conflict"].includes(action);
      const expected = saved ? marker : before.outline;
      assert.deepEqual(writes, action === "conflict" ? [409, 200] : saved ? [200] : []);
      assert.equal((await chapter()).outline, expected);
      if (action === "dialog") {
        assert.ok(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]')));
        return;
      }
      assert.ok(end.focused && end.visible, action + " lost chapter: " + JSON.stringify({ start, end }));
      assert.equal(end.text, expected);
      assert.ok(Math.abs(end.y - start.y) <= 2, "page offset");
      if (virtual) assert.ok(Math.abs(end.top - start.top) <= 2, "part offset");
      assert.deepEqual(end.other, start.other);
    }

    const long = await fixture([100]);
    for (const [book, index] of [[long, 79], [await fixture([20, 21]), 17], [await fixture([20, 20]), 17]]) {
      for (const action of ["save", "cancel", "collapse"]) await check(book, index, action);
    }
    await check(long, 79, "escape");
    await check(long, 79, "conflict");
    await check(long, 79, "dialog");
    await page.setViewportSize({ width: 390, height: 844 });
    await check(long, 79, "back");
    console.log("ok: outline return, focus, persisted text, conflict retry, dialog and mobile back");
  } finally {
    await browser.close();
  }
});
