import assert from "node:assert/strict";
import { launchBrowser, startStaticServer } from "./harness.mjs";

const browser = await launchBrowser();
const site = await startStaticServer();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(20000);
  await page.goto(site.origin + "/app/");
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const currentBoard = async () => (await import("./src/doc.js")).state.board?.id;
  // waitForFunction takes the promise itself for an answer, so ask until there is a board.
  const openedBoard = async () => {
    for (let tries = 0; tries < 100; tries++) {
      const id = await page.evaluate(currentBoard).catch(() => null);
      if (id) return id;
      await page.waitForTimeout(100);
    }
    throw new Error("No board opened");
  };
  const before = await openedBoard();
  await page.context().setOffline(true);
  await page.reload();
  assert.equal(await openedBoard(), before);
  console.log("PASS offline reload recovered the same board");
} finally {
  await browser.close();
  await site.close();
}
