// Two people fill in one table and one kanban board at the same moment, then undo. Also the
// keyboard in tables, the comments panel and the board switcher.
// Usage: node together.mjs <folder> <port>
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
const [, , out, port] = process.argv;
const base = `http://localhost:${port}`;
const browser = await chromium.launch(process.env.CHROMIUM ? {} : { channel: "chrome" });
const problems = [];
try {
  const pages = [];
  for (const name of ["ann", "bob"]) {
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
    page.on("pageerror", (error) => problems.push(`${name}: ${error.message}`));
    pages.push(page);
  }
  const [ann, bob] = pages;
  await ann.goto(base);
  const id = await ann.evaluate(async () => {
    const send = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
    const board = await send("/api/boards", { name: "Together" });
    const rows = ["1", "2", "3", "4", "5", "6"].map((id) => ({ id, cells: { a: "", b: "" } }));
    const at = { updatedAt: Date.now(), text: "", z: 1 };
    await send(`/api/boards/${board.id}/ops`, { ops: { objects: {
      t: { ...at, id: "t", type: "table", x: 0, y: 0, w: 560, h: 420, props: { header: true, columns: [{ id: "a", title: "A", width: 200 }, { id: "b", title: "B", width: 200 }], rows } },
      k: { ...at, id: "k", type: "kanban", x: 620, y: 0, w: 620, h: 420, props: { columns: [{ id: "todo", title: "To do", color: "blue", cards: ["1", "2", "3", "4"].map((id) => ({ id: `k${id}`, text: "", done: false })) }] } },
      c: { ...at, id: "c", type: "comment", x: 0, y: 500, w: 30, h: 30, props: { thread: [] } },
    } } });
    return board.id;
  });
  for (const page of pages) { await page.goto(`${base}/?board=${id}`); await page.waitForSelector(".obj-kanban"); await page.keyboard.press("Shift+Digit1"); await page.waitForTimeout(600); }
  const cell = (page, row, col) => page.locator(`.tb-cell-input[data-row-id="${row}"][data-col-id="${col}"]`);
  const values = (page) => page.evaluate(() => [...document.querySelectorAll(".tb-cell-input")].map((input) => input.value));
  const cards = (page) => page.evaluate(() => [...document.querySelectorAll(".kb-card-text")].map((input) => input.value));

  // Both type at once, straight down their own column, as in a workshop.
  await Promise.all([[ann, "a"], [bob, "b"]].map(async ([page, col]) => {
    for (const row of ["1", "2", "3", "4", "5", "6"]) {
      await cell(page, row, col).click();
      await page.keyboard.type(`${col}${row}`);
      await page.keyboard.press("Enter");
    }
  }));
  await Promise.all([[ann, [0, 2]], [bob, [1, 3]]].map(async ([page, mine]) => {
    for (const i of mine) { await page.locator(".kb-card-text").nth(i).click(); await page.keyboard.type(`card ${i}`); await page.keyboard.press("Enter"); }
  }));
  await ann.waitForTimeout(2500);
  const full = ["1", "2", "3", "4", "5", "6"].flatMap((row) => [`a${row}`, `b${row}`]);
  for (const page of pages) {
    assert.deepEqual(await values(page), full, "every cell from both people is there");
    assert.deepEqual(await cards(page), ["card 0", "card 1", "card 2", "card 3"]);
  }
  await ann.screenshot({ path: `${out}/together.png` });

  // Undo takes back only one's own last entry.
  await ann.evaluate(() => document.activeElement?.blur());
  await ann.keyboard.press("Control+z");
  await ann.waitForTimeout(1200);
  for (const page of pages) assert.deepEqual(await cards(page), ["card 0", "card 1", "", "card 3"]);

  // Escape leaves a cell as it was; Tab in the last cell adds a row.
  await cell(ann, "1", "a").click();
  await ann.keyboard.type("oops");
  await ann.keyboard.press("Escape");
  await ann.waitForTimeout(400);
  assert.equal((await values(ann))[0], "a1");
  await cell(ann, "6", "b").click();
  await ann.keyboard.press("Tab");
  await ann.keyboard.type("new row");
  await ann.keyboard.press("Enter");
  await ann.waitForTimeout(800);
  assert.equal((await values(bob)).length, 14);
  assert.equal((await values(bob))[12], "new row");

  // The reply box keeps the cursor while others work.
  await ann.evaluate(() => document.activeElement?.blur());
  await ann.locator("#commentsBtn").click();
  await ann.locator("#commentList textarea").first().click();
  await cell(bob, "2", "a").click();
  await bob.keyboard.type("!");
  await bob.keyboard.press("Enter");
  await ann.waitForTimeout(1000);
  await ann.keyboard.type("still here");
  assert.equal(await ann.locator("#commentList textarea").first().inputValue(), "still here");
  await ann.keyboard.press("Enter");
  await ann.waitForTimeout(600);
  assert.match(await ann.locator("#commentList").innerText(), /still here/);

  // The switcher keeps the keyboard inside.
  await bob.evaluate(() => document.activeElement?.blur());
  await bob.keyboard.press("Control+b");
  await bob.waitForSelector(".switcher:not([hidden])");
  await bob.keyboard.up("Control");
  for (const key of ["Shift+Tab", "Shift+Tab", "Tab", "Tab", "Tab", "ArrowDown"]) {
    await bob.keyboard.press(key);
    if (await bob.locator(".switcher").isVisible()) assert.equal(await bob.evaluate(() => Boolean(document.activeElement.closest(".switcher"))), true, `${key} stayed inside`);
  }

  // Bob loses the connection; both go on in the same table and Bob's edits are the newer ones.
  // Once Bob's line just comes back, once the page is reloaded first.
  await bob.keyboard.press("Escape");
  for (const reload of [false, true]) {
    const mark = reload ? "r" : "o";
    await bob.context().setOffline(true);
    await cell(ann, "3", "a").fill(`ann-${mark}`);
    await ann.keyboard.press("Enter");
    await ann.waitForTimeout(2500);
    await cell(bob, "4", "b").fill(`bob-${mark}`);
    await bob.keyboard.press("Enter");
    await bob.waitForTimeout(600);
    if (reload) await Promise.all([bob.context().setOffline(false), bob.reload()]);
    else await bob.context().setOffline(false);
    await bob.waitForSelector(".tb-cell-input");
    await bob.waitForTimeout(6000);
    for (const page of pages) {
      const now = await values(page);
      assert.deepEqual([now[4], now[7]], [`ann-${mark}`, `bob-${mark}`], reload ? "after a reload" : "after reconnecting");
    }
  }
  assert.deepEqual(problems, []);
  console.log("PASS: two people at once lose nothing, offline or not; undo, Escape, Tab, comments and the switcher behave");
} finally {
  await browser.close();
}
