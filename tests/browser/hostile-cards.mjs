// A guest with an edit link may send anything to the API. Whatever a card holds, it must
// never become script in somebody else's browser: the owner's page can run code here.
// Usage: node hostile-cards.mjs <port>   (CHROMIUM=1 for Playwright's own browser)
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const [, , port] = process.argv;
const base = `http://localhost:${port}`;
const browser = await chromium.launch(process.env.CHROMIUM ? {} : { channel: "chrome" });
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
  const refused = [];
  page.on("console", (message) => /Content Security Policy/i.test(message.text()) && refused.push(message.text().slice(0, 160)));
  const evil = '"/><img src="/nothing" onerror="window.__owned=(window.__owned||0)+1"><svg x="';
  const cards = [
    ["shape", { kind: "rect", stroke: evil }],
    ["shape", { kind: "star", strokeWidth: evil }],
    ["shape", { kind: evil, fill: evil, color: evil }],
    ["arrow", { color: evil, width: evil, dash: true }],
    ["arrow", { color: evil, startHead: "dot", endHead: "arrow", route: evil }],
    ["link", { url: "javascript:window.__owned=1", title: evil, host: evil, letter: evil, color: evil }],
    ["code", { lang: evil, output: { ok: true, text: evil, series: { type: evil, values: [1, evil, 3], points: [[1, evil]], labels: [evil] }, images: [evil, "javascript:window.__owned=1"] } }],
    ["note", { color: evil }, `<img src=x onerror="window.__owned=1"> [a](javascript:alert(1)) $\\href{javascript:window.__owned=1}{x}$ \`${evil}\``],
    ["math", {}, `x = ${evil}`],
    ["plot", { sliders: { a: [evil, evil] } }, `y = a*x\na = 2\n${evil}`],
    ["sticker", { kind: "svg", id: evil, value: evil, label: evil }],
    ["kanban", { columns: [{ id: "a", title: evil, color: evil }], cards: [{ id: "b", columnId: "a", text: evil, color: evil }] }],
    ["table", { columns: [{ id: "a", title: evil, width: evil }], rows: [{ id: "b", cells: { a: evil } }] }],
    ["image", { src: "javascript:window.__owned=1" }],
    ["frame", { paper: evil }],
    ["comment", { thread: [{ author: evil, text: evil, at: 1, color: "red;position:fixed;inset:0" }] }],
    [evil, { color: evil }],
  ];
  const objects = {};
  const now = Date.now();
  cards.forEach(([type, props, text], i) => {
    const id = `evil_${i}`;
    objects[id] = { id, type, x: (i % 5) * 320, y: Math.floor(i / 5) * 260, w: 280, h: 200, z: i, text: text ?? evil, props, author: evil, createdAt: now, updatedAt: now };
  });
  await page.goto(base);
  const id = await page.evaluate(async ({ objects, evil }) => {
    const json = { "content-type": "application/json" };
    const board = await fetch("/api/boards", { method: "POST", headers: json, body: JSON.stringify({ name: evil }) }).then((r) => r.json());
    const saved = await fetch(`/api/boards/${board.id}/ops`, { method: "POST", headers: json, body: JSON.stringify({ ops: { objects, settings: { background: evil } } }) });
    if (!saved.ok) throw new Error(await saved.text());
    return board.id;
  }, { objects, evil });
  for (const theme of ["paper", "studio"]) {
    await page.goto(`${base}/?board=${id}`);
    await page.waitForSelector(".obj");
    await page.evaluate(async (name) => (await import("/src/theme.js")).setTheme(name), theme);
    await page.keyboard.press("Shift+Digit1");
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => window.__owned), undefined, `a card ran script (${theme})`);
    assert.equal(await page.locator('img[src="/nothing"], [onerror]').count(), 0, "a card added markup of its own");
    assert.equal(await page.locator('a[href^="javascript:"]').count(), 0, "a script link was shown");
  }
  // Second line of defence: the page itself refuses script that was not shipped with it.
  await page.evaluate(() => {
    const box = document.createElement("div");
    box.innerHTML = '<img src="/nothing" onerror="window.__owned=1">';
    document.body.append(box);
  });
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.__owned), undefined, "the page allows injected script");
  assert.ok(refused.length, "the browser reports the refused script");
  await page.evaluate((board) => fetch(`/api/boards/${board}`, { method: "DELETE" }), id);
  console.log("PASS: hostile cards stay text, and injected script is refused");
} finally {
  await browser.close();
}
