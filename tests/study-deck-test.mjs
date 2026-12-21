import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { studyDeckHtml } from "../packages/client/src/study-deck.js";
import { chromiumExecutable, resolvePlaywright } from "./study-browser-helper.mjs";

assert.equal(studyDeckHtml(null), null);
assert.equal(studyDeckHtml({ objects: { blank: { props: { studyCard: true }, text: "No answer" } } }), null);

const malicious = '</sCrIpT><img src="https://invalid.example/" onerror="window.injected=true">';
const flashcard = (question, answer, z) => ({
  text: `**${question}**\n\n${answer}`,
  z,
  props: { studyCard: true },
});
const firstAnswer = `First line\n${malicious}\nSecond line`;
const html = studyDeckHtml({
  name: malicious,
  objects: {
    second: flashcard("Second question", "Second answer", 2),
    note: { text: "Ordinary note" },
    first: flashcard("First question " + malicious, firstAnswer, 1),
  },
});
assert.ok(html.startsWith("<!doctype html>"));
assert.equal(html.includes(malicious), false);
assert.deepEqual(JSON.parse(html.match(/<script id="deck-data" type="application\/json">([^]*?)<\/script>/)[1]), {
  title: malicious,
  cards: [
    { question: "First question " + malicious, answer: firstAnswer },
    { question: "Second question", answer: "Second answer" },
  ],
});
console.log("PASS deck data selection, ordering, and safe JSON serialization");

const playwright = resolvePlaywright();
if (!playwright) {
  console.log("NOT TESTED Chromium playback. Playwright is unavailable.");
} else {
  const dir = await mkdtemp(join(tmpdir(), "quanta-study-deck-"));
  let browser;
  try {
    const file = join(dir, "study-deck.html");
    await writeFile(file, html);
    browser = await playwright.chromium.launch({ executablePath: chromiumExecutable(playwright.chromium) || undefined });
    const page = await browser.newPage({ offline: true, viewport: { width: 320, height: 600 } });
    const remoteRequests = [];
    const errors = [];
    page.on("request", (request) => { if (/^https?:/.test(request.url())) remoteRequests.push(request.url()); });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(pathToFileURL(file).href);
    assert.equal(await page.locator("h1").textContent(), malicious);
    assert.equal(await page.locator("h2").textContent(), "First question " + malicious);
    assert.equal(await page.locator("#answer").textContent(), "");
    assert.equal(await page.getByRole("button", { name: "Previous" }).isDisabled(), true);
    await page.keyboard.press("r");
    assert.equal(await page.locator("#answer").textContent(), firstAnswer);
    assert.equal(await page.getByRole("button", { name: "Hide answer" }).getAttribute("aria-expanded"), "true");
    assert.equal(await page.locator("img").count(), 0);
    assert.equal(await page.evaluate(() => window.injected), undefined);
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.locator("#count").textContent(), "Card 2 of 2");
    assert.equal(await page.locator("#answer").isHidden(), true);
    assert.equal(await page.locator("#answer").textContent(), "");
    assert.equal(await page.getByRole("button", { name: "Next" }).isDisabled(), true);
    await page.getByRole("button", { name: "Previous" }).click();
    assert.equal(await page.locator("#count").textContent(), "Card 1 of 2");
    await page.evaluate(() => { Math.random = () => 0; });
    await page.keyboard.press("s");
    assert.equal(await page.locator("h2").textContent(), "Second question");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(remoteRequests, []);
    assert.deepEqual(errors, []);
    console.log("PASS Chromium offline file playback at 320px, including keyboard, shuffle, and malicious text");
  } finally {
    await browser?.close();
    await rm(dir, { recursive: true, force: true });
  }
}
