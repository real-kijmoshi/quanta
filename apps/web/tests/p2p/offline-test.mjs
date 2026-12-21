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
  await page.waitForFunction(currentBoard);
  const before = await page.evaluate(currentBoard);
  await page.context().setOffline(true);
  await page.reload();
  await page.waitForFunction(currentBoard);
  assert.equal(await page.evaluate(currentBoard), before);
  console.log("PASS offline reload recovered the same board");
} finally {
  await browser.close();
  await site.close();
}
