import { resolvePlaywright } from "./study-browser-helper.mjs";
import { launch, stop } from "./server-under-test.mjs";
import assert from "node:assert/strict";
import net from "node:net";

const { chromium } = resolvePlaywright();
const probe = net.createServer();
await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const url = "http://127.0.0.1:" + port;
const browser = await chromium.launch();
const server = launch({env:{HOST:"127.0.0.1", PORT:String(port), QUANTA_SKIP_UPDATE:"1", QUANTA_NO_OPEN:"1"}});
const errors = [];
try {
  await assert.doesNotReject(async () => {
    for(let i=0;i<100;i++){
      if(await fetch(url).then(r=>r.ok).catch(()=>false)) return;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error("Server failed to start");
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", e => { errors.push(e.message); console.error(e.message); });
  await page.goto(url);
  await page.waitForSelector(".obj");
  const command = name => page.locator('[data-command="'+name+'"]').evaluate(button => button.click());
  await command("paste-flashcards");
  await page.getByLabel("Questions and answers").fill("One :: Uno\nTwo :: Dos\nThree :: Tres\nFour :: Cuatro");
  await page.getByText("Add cards",{exact:true}).click();
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().filter(o => o.props?.studyCard).length === 4);
  await page.reload();
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().filter(o => o.props?.studyCard).length === 4);
  await command("study-quiz");
  await page.waitForSelector(".study-quiz-question");
  await page.keyboard.press("Escape");
  await command("outline");
  await page.getByText("Try example", {exact:true}).click();
  await page.getByText("Create mind map", {exact:true}).click();
  await page.waitForFunction(async () => (await import("/src/doc.js")).objectList().some(o => o.text === "Field trip"));
  await page.keyboard.press("p");
  await page.waitForSelector('[data-quick-ink="eraser"]');
  await page.mouse.move(350,350);
  await page.mouse.down();
  await page.mouse.move(550,420,{steps:10});
  await page.mouse.up();
  const peer = await browser.newPage();
  await peer.goto(page.url());
  await page.locator("#teamBtn").click();
  await page.locator("#teamList").getByText("Join",{exact:true}).first().click();
  assert.equal(await page.locator("#followBanner").isVisible(),false);
  await page.locator("#teamBtn").click();
  await page.locator("#teamList").getByText("Follow",{exact:true}).first().click();
  await page.waitForSelector("#followBanner");
  assert.deepEqual(errors,[]);
  console.log("PASS Rust board, quiz after reload, Join and Follow");
} finally {
  await browser.close();
  await stop(server);
}
