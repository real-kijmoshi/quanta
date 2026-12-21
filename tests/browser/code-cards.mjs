// Code cards under the app's security rules: JavaScript works but has no network, Python
// asks before it runs a stranger's code on this computer, and edits made on a device
// with a slow clock still count. Usage: node code-cards.mjs <port>
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const [, , port] = process.argv;
const base = `http://localhost:${port}`;
const browser = await chromium.launch(process.env.CHROMIUM ? {} : { channel: "chrome" });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(base);
  const now = Date.now();
  const card = (id, type, x, y, text, props = {}) => ({ id, type, x, y, w: 420, h: 260, z: 1, text, props, author: "", createdAt: now, updatedAt: now });
  const ahead = card("ahead", "note", 900, 0, "from a fast clock");
  ahead.updatedAt = now + 3_600_000;
  const id = await page.evaluate(async (list) => {
    const send = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    const board = await send("/api/boards", { name: "Code cards" });
    await send(`/api/boards/${board.id}/ops`, { ops: { objects: Object.fromEntries(list.map((o) => [o.id, o])) } });
    return board.id;
  }, [
    card("js", "code", 0, 0, "const a = [1, 2, 3];\na.map((x) => x * 2)", { lang: "javascript" }),
    card("net", "code", 0, 300, "try { await 0 } catch {}\nfetch('/api/workspace').then(() => 'reached', () => 'blocked')".replace("try { await 0 } catch {}\n", ""), { lang: "javascript" }),
    card("py", "code", 450, 0, "print(6 * 7)", { lang: "python" }),
    card("tex", "note", 450, 300, "$x^2 + 1$"),
    ahead,
  ]);
  await page.goto(`${base}/?board=${id}`);
  await page.waitForSelector('.obj[data-id="py"]');
  await page.keyboard.press("Shift+Digit1");
  const output = (card) => page.locator(`.obj[data-id="${card}"] .out-text`);
  const until = (card, pattern, timeout = 15000) => page.waitForFunction(([card, source]) => new RegExp(source).test(document.querySelector(`.obj[data-id="${card}"] .out-text`)?.textContent ?? ""), [card, pattern], { timeout });
  const run = (card) => page.locator(`.obj[data-id="${card}"] .run-btn`).click();
  await run("js");
  await until("js", "2, 4, 6");
  await run("net");
  await until("net", "blocked|reached");
  assert.match(await output("net").textContent(), /blocked/, "a JavaScript card must not reach the server");
  assert.ok(await page.locator('.obj[data-id="tex"] .katex').count(), "maths is drawn");

  const local = await page.evaluate(() => fetch("/health").then((r) => r.json()).then((h) => h.runtimes.python));
  if (local) {
    await run("py");
    await page.waitForSelector("#confirmOverlay[open]");
    await page.locator("#confirmCancel").click();
    await page.waitForTimeout(300);
    assert.match(await output("py").textContent(), /Not run yet/, "Cancel runs nothing");
    await run("py");
    await page.locator("#confirmOk").click();
    await until("py", "42");
    await run("py");
    await page.waitForTimeout(500);
    assert.equal(await page.locator("#confirmOverlay[open]").count(), 0, "approved code is not asked about again");
    console.log("local Python: asked once, then ran");
  } else console.log("local Python: not installed here, skipped");

  // Python in the browser needs the internet for its first download.
  if (process.env.PYODIDE) {
    const ok = await page.evaluate(async () => (await import("/src/run.js")).runPythonInBrowser("import numpy as np\nprint(int(np.arange(5).sum()))", () => {}));
    assert.equal(ok.stdout.trim(), "10", JSON.stringify(ok).slice(0, 300));
    console.log("Python in the browser: works");
  }

  // This browser's clock is an hour behind the card it edits.
  const saved = await page.evaluate(async (board) => {
    const { updateObject, removeObjects, undo, flushSave } = await import("/src/doc.js");
    updateObject("ahead", { text: "edited later" });
    await flushSave();
    const read = () => fetch(`/api/boards/${board}`).then((r) => r.json()).then((b) => b.objects.ahead?.text ?? null);
    await new Promise((r) => setTimeout(r, 800));
    const edited = await read();
    removeObjects(["ahead"]);
    await new Promise((r) => setTimeout(r, 1200));
    const removed = await read();
    undo();
    await new Promise((r) => setTimeout(r, 1200));
    return [edited, removed, await read()];
  }, id);
  assert.deepEqual(saved, ["edited later", null, "edited later"], "edits count even from a slow clock");
  await page.evaluate((board) => fetch(`/api/boards/${board}`, { method: "DELETE" }), id);
  assert.deepEqual(problems, []);
  console.log("PASS: code cards, maths and edits from a slow clock");
} finally {
  await browser.close();
}
