import assert from "node:assert/strict";
import { launchBrowser, startStaticServer } from "./harness.mjs";
import { demoBoards } from "../../scripts/demo-boards.mjs";

const browser = await launchBrowser();
const site = await startStaticServer();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  // Boards open in a panel that closes again when a board is chosen.
  const showBoards = async (row = ".board-item.active") => {
    if (await page.getAttribute("#sidebarToggle", "aria-expanded") !== "true") await page.click("#sidebarToggle");
    await page.waitForSelector(row);
  };
  await page.goto(site.origin + "/app/");
  await page.waitForSelector(".board-item.active", { state: "attached" });
  await showBoards();
  assert.equal(await page.locator(".board-item").count(), 1);
  assert.equal(await page.locator('[data-board-filter="notebooks"]').count(), 0);

  await page.evaluate(async samples => {
    const { createBoard } = await import("./src/doc.js");
    for (const sample of samples) await createBoard(sample.name, null, sample);
  }, demoBoards().slice(0, 2).map((sample, index) =>
    index ? { ...sample, name: "My edited example" } : sample));
  await page.reload();
  await page.waitForSelector(".board-item.active", { state: "attached" });
  await showBoards();
  assert.equal(await page.locator(".board-item").count(), 2);
  assert.match(await page.locator("#boardList").innerText(), /My edited example/);

  await page.click("#newFolderBtn");
  await page.fill('dialog[open] [aria-label="Folder name"]', "Physics");
  await page.click("dialog[open] [type=submit]");
  await page.click('[aria-label="New board in Physics"]');
  await page.waitForSelector(".folder-children .board-item.active", { state: "attached" });
  await showBoards(".folder-children .board-item.active");
  await page.selectOption("#boardSort", "name");
  await page.reload();
  await page.waitForSelector(".folder-children .board-item", { state: "attached" });
  await showBoards(".folder-children .board-item");
  assert.equal(await page.inputValue("#boardSort"), "name");
  assert.deepEqual(errors, []);
  console.log("PASS blank library, preserved edited examples, folders and sorting");
} finally {
  await browser.close();
  await site.close();
}
