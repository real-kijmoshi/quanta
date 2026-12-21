// Somebody with a "Can view" link sees a kanban board and a table, follows live edits and
// gets no tools that would change anything. Usage: node view-only-guest.mjs <folder> <port>
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const [, , out, port] = process.argv;
const base = `http://localhost:${port}`;
const browser = await chromium.launch(process.env.CHROMIUM ? {} : { channel: "chrome" });
const problems = [];
const person = async (name) => {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
  page.on("pageerror", (error) => problems.push(`${name}: ${error.message}`));
  return page;
};
try {
  const owner = await person("owner");
  await owner.goto(base);
  const made = await owner.evaluate(async () => {
    const send = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    const { defaultKanbanProps, kanbanText } = await import("/src/kanban.js");
    const props = defaultKanbanProps();
    const kanban = { id: "k", type: "kanban", x: 0, y: 0, w: 760, h: 520, z: 1, text: kanbanText(props), updatedAt: Date.now(), props };
    const board = await send("/api/boards", { name: "For viewers", doc: { objects: { k: kanban }, strokes: {}, settings: { background: "dots" } } });
    await send(`/api/boards/${board.id}/ops`, { ops: { objects: { t: { id: "t", type: "table", x: 0, y: 700, w: 600, h: 260, z: 1, text: "", updatedAt: Date.now(), props: { header: true, columns: [{ id: "a", title: "Name", width: 200 }], rows: [{ id: "r", cells: { a: "Ada" } }] } } } } });
    return { id: board.id, token: (await send(`/api/boards/${board.id}/invitations`, { name: "Viewer", role: "view" })).token };
  });
  const guest = await person("guest");
  await guest.goto(`${base}/#invite=${made.token}`);
  await guest.waitForSelector(".obj-kanban", { timeout: 15000 });
  await guest.locator(".join-dialog .primary-btn").click({ timeout: 4000 });
  await guest.waitForTimeout(800);
  assert.equal(await guest.evaluate(() => document.body.classList.contains("read-only")), true);
  await guest.locator(".obj-kanban").hover();
  await guest.waitForTimeout(250);
  const tools = guest.locator(".kb-add-card:visible, .kb-add-col:visible, .kb-col-tools:visible, .kb-grip:visible, .tb-actions:visible, .tb-col-tools:visible, .insert-panel:visible");
  assert.equal(await tools.count(), 0, "no editing tools for a viewer");
  await guest.locator(".kb-check").first().click({ force: true }).catch(() => {});
  await guest.keyboard.press("i");
  await guest.waitForTimeout(400);
  assert.equal(await tools.count(), 0);
  const status = await guest.evaluate((id) => fetch(`/api/boards/${id}/ops`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ops: { deleted: { t: Date.now() } } }) }).then((r) => r.status), made.id);
  assert.equal(status, 403);
  const before = await guest.locator(".obj").count();
  await owner.evaluate((id) => fetch(`/api/boards/${id}/ops`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ops: { objects: { n: { id: "n", type: "note", x: 700, y: 700, w: 200, h: 120, text: "live", updatedAt: Date.now() } } } }) }), made.id);
  await guest.waitForFunction((n) => document.querySelectorAll(".obj").length > n, before, { timeout: 5000 });
  await guest.screenshot({ path: `${out}/view-only.png` });
  assert.deepEqual(problems, []);
  console.log("PASS: a view-only guest sees everything live and can change nothing");
} finally {
  await browser.close();
}
