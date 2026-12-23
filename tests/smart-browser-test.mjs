// Select it and it works, in the server edition: the real binary, a stand-in model and the real page.
// Typed formulas are solved and plotted on the page; handwriting goes through the assistant's
// reader first; the assistant's own answers can carry a live graph.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createPort } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePlaywright } from "./study-browser-helper.mjs";
import { launch, stop } from "./server-under-test.mjs";

const KEY = "sk-good-openai-key-1234";
const asked = [];
let answer = () => "";
const mock = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  const send = (data) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
  if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "Incorrect API key" } })); }
  if (req.url.endsWith("/models")) return send({ data: [{ id: "gpt-5" }] });
  const request = JSON.parse(body);
  asked.push(request);
  send({ choices: [{ message: { role: "assistant", content: answer(request), tool_calls: [] } }] });
});
await new Promise((done) => mock.listen(0, "127.0.0.1", done));
const port = await new Promise((done) => { const probe = createPort().listen(0, "127.0.0.1", () => { const { port: free } = probe.address(); probe.close(() => done(free)); }); });
const work = await mkdtemp(join(tmpdir(), "quanta-smart-"));
const home = join(work, "home");
const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(QUANTA|ANTHROPIC|OPENAI|OPENROUTER|OLLAMA)_/.test(name)));
const child = launch({ env: { ...clean, PORT: String(port), HOST: "127.0.0.1", QUANTA_HOME: home, QUANTA_DATA: join(home, "data"), QUANTA_OPENAI_URL: `http://127.0.0.1:${mock.address().port}`, OLLAMA_HOST: "http://127.0.0.1:9", QUANTA_COMPATIBLE_URL: "http://127.0.0.1:9/v1", QUANTA_CLAUDE_BIN: join(work, "none"), QUANTA_CODEX_BIN: join(work, "none"), QUANTA_SKIP_UPDATE: "1", QUANTA_NO_OPEN: "1" } });
let log = "";
child.stdout.on("data", (chunk) => { log += chunk; });
child.stderr.on("data", (chunk) => { log += chunk; });
const base = `http://localhost:${port}`;
const { chromium } = resolvePlaywright();
const browser = await chromium.launch();
try {
  for (let i = 0; i < 200 && !log.includes("MCP endpoint"); i += 1) await new Promise((done) => setTimeout(done, 100));
  const put = await fetch(`${base}/api/connections/providers/openai`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: KEY }) });
  assert.equal(put.status, 200);

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.stack));
  page.setDefaultTimeout(12000);
  await page.goto(base);
  await page.waitForFunction(async () => (await import("/src/doc.js")).state.board);
  await page.waitForFunction(() => /connected|ready|openai/i.test(document.querySelector("#aiState")?.textContent ?? ""), null, { timeout: 15000 }).catch(() => {});

  const cards = (type) => page.evaluate(async (kind) => (await import("/src/doc.js")).objectList().filter((o) => o.type === kind).map((o) => ({ id: o.id, text: o.text, props: o.props })), type);
  const addCard = (type, text, x = 100, y = 100) => page.evaluate(async ([kind, body, left, top]) => {
    const doc = await import("/src/doc.js");
    const objects = await import("/src/objects.js");
    const card = doc.addObject({ type: kind, x: left, y: top, w: 320, h: 140, text: body });
    objects.select([card.id]);
    return card.id;
  }, [type, text, x, y]);
  const toolbarButton = (name) => page.locator("#objectToolbar button.tb-smart", { hasText: name });

  // A typed equation: Solve, Plot and Ask are all there, and Solve needs no assistant at all.
  await addCard("text", "x^2 - 5x + 6 = 0");
  for (const name of ["Solve", "Plot"]) await toolbarButton(name).waitFor();
  await toolbarButton("Solve").click();
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().some((o) => o.type === "math"));
  assert.match(await page.locator("#toast").textContent(), /x1 = 2, x2 = 3/);
  assert.equal(asked.length, 0, "typed maths never needs the model");

  // Handwriting: the assistant only reads it; the board's own engine does the maths.
  answer = () => JSON.stringify({ lines: ["3x = 25 - 4"], unsure: false, note: "" });
  await page.evaluate(async () => {
    const doc = await import("/src/doc.js");
    const ink = await import("/src/ink.js");
    const objects = await import("/src/objects.js");
    objects.select([]);
    const stroke = (id, points) => ({ id, tool: "pen", color: "#1f2328", size: 3, style: "ballpoint", points: points.map(([x, y]) => [x, y, 0.5]) });
    doc.addStrokes([stroke("w1", [[300, 420], [340, 460], [380, 420]]), stroke("w2", [[400, 420], [440, 460]])]);
    ink.selectInk(["w1", "w2"]);
  });
  const lasso = (name) => page.locator("#lassoBar button.tb-smart", { hasText: name });
  await lasso("Solve").click();
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().filter((o) => o.type === "math").length === 2, null, { timeout: 20000 })
    .catch(async (error) => { throw new Error(`${error.message}\ntoast: ${await page.locator("#toast").textContent()}\nerrors: ${errors.join("\n")}\nasked: ${asked.length}`); });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].tools, undefined, "reading sends no tools");
  assert.match(asked[0].messages[0].content, /You read handwriting/);
  assert.match(asked[0].messages.at(-1).content[1].image_url.url, /^data:image\/(png|jpeg);base64,/);
  const worked = (await cards("math")).find((card) => card.text.includes("3x = 25 - 4"));
  assert.ok(worked, JSON.stringify(await cards("math")));
  assert.match(await page.locator("#toast").textContent(), /x = 7/);
  // The handwriting stays selected, with its own bar only, so Plot works on it next without reading it again.
  assert.equal(await page.locator("#objectToolbar:not([hidden]) button.tb-smart").count(), 0, "one bar, not two");
  await lasso("Plot").click();
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().filter((o) => o.type === "plot").length === 1);
  assert.equal(asked.length, 1, "the reading is remembered");

  // Ask opens the assistant with the selection in view; what was read and calculated goes with the question.
  answer = () => "Check the sign: 25 - 4 is 21, so x is 7.";
  await lasso("Ask").click();
  await page.locator("#aiPanel:not([hidden])").waitFor();
  await page.fill("#aiInput", "Is this right?");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#aiChat")?.textContent.includes("x is 7"), null, { timeout: 20000 })
    .catch(async (error) => { throw new Error(`${error.message}\nchat: ${await page.locator("#aiChat").textContent()}\nasked: ${asked.length}`); });
  const asking = asked.at(-1);
  assert.match(JSON.stringify(asking.messages[0].content), /3x = 25 - 4/, "the reading goes to the tutor");
  assert.match(JSON.stringify(asking.messages[0].content), /x = 7|7/, "and so does the calculator's answer");

  // An answer with a graph in it draws the graph, live, and can put it on the board.
  answer = () => "Here it is:\n```plot\nf(x) = x^2 - 5x + 6\n```\nThe curve crosses zero at 2 and 3.";
  await page.fill("#aiInput", "Show me the graph");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#aiChat .ai-live.plot svg, #aiChat .ai-plot svg", { timeout: 20000 });
  await page.locator("#aiChat .ai-live button", { hasText: /add to board/i }).first().click();
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().some((o) => o.type === "plot" && o.text.includes("x^2 - 5x + 6")));

  assert.deepEqual(errors, []);
  console.log("PASS server edition: typed solve without the model, handwriting read by the assistant then solved, ask with what was read, live graph in the answer");
} catch (error) {
  console.error(log.slice(-1500));
  throw error;
} finally {
  await browser.close();
  await stop(child);
  mock.close();
  await rm(work, { recursive: true, force: true });
}
