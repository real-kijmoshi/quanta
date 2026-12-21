import { chromium } from "playwright-core";
const [,,out,port]=process.argv, base=`http://localhost:${port}`, b=await chromium.launch(process.env.CHROMIUM ? {} : {channel:"chrome"});
const mk=async n=>{const p=await (await b.newContext({viewport:{width:1280,height:860}})).newPage();p.on("pageerror",e=>console.log(n,"PAGEERR",e.message));p.on("console",m=>m.type()==="error"&&console.log(n,"CONSOLE",m.text().slice(0,160)));return p;};
const a=await mk("A"),g=await mk("B"); await a.goto(base);
const J=(m,u,d)=>a.request.fetch(base+u,{method:m,data:d}).then(r=>r.json());
const bd=await J("POST","/api/boards",{name:"Workshop"}); const now=Date.now();
await J("POST",`/api/boards/${bd.id}/ops`,{ops:{objects:Object.fromEntries([0,1,2].map(i=>["n"+i,{id:"n"+i,type:"note",x:60+i*230,y:120,w:200,h:120,text:"Idea "+i,z:i,updatedAt:now}]))}});
for(const p of [a,g]){await p.goto(`${base}/?board=${bd.id}`);await p.waitForSelector(".obj");await p.waitForTimeout(900);await p.locator("#nameOverlay button",{hasText:"Skip"}).click({timeout:1500}).catch(()=>{});}
const w=ms=>a.waitForTimeout(ms);
await a.click("#sessionBtn"); await w(300); await a.screenshot({path:out+"/s1-panel.png"});
await a.locator(".timer-presets button").first().click(); await w(1500);
console.log("timer A",await a.locator("#timerPill").innerText(),"| B",await g.locator("#timerPill").innerText());
await a.getByRole("button",{name:"Pause"}).click(); await w(500); console.log("paused B",await g.locator("#timerPill").getAttribute("class"));
await g.evaluate(()=>{window.__r=0;new MutationObserver(m=>m.forEach(x=>x.addedNodes.forEach(n=>{if(n.classList?.contains("reaction-bubble"))window.__r++}))).observe(document.body,{childList:true,subtree:true})});
await a.locator(".reaction-btn").first().click(); await w(500); console.log("reactions seen by B",await g.evaluate(()=>window.__r));
console.log("vote html",(await a.locator("#sessionVote").innerText()).replace(/\n+/g," | "));
await a.locator("#sessionVote button.solid-btn").first().click(); await w(700);
const bx=await g.locator('.obj[data-id="n1"]').boundingBox(); await g.mouse.click(bx.x+80,bx.y+60); await g.mouse.click(bx.x+80,bx.y+60); await w(300);
const ax=await a.locator('.obj[data-id="n0"]').boundingBox(); await a.mouse.click(ax.x+80,ax.y+60); await w(500);
console.log("badges A",await a.locator(".vote-badge").allInnerTexts(),"B",await g.locator(".vote-badge").allInnerTexts());
await a.screenshot({path:out+"/s2-vote.png"});
console.log("vote buttons",await a.locator("#sessionVote button:visible").allInnerTexts());
console.log("B vote text",(await g.locator("#sessionVote .vote-active").textContent())); await a.getByRole("button",{name:"End voting"}).click(); await w(700); console.log("results B",(await g.locator("#sessionVote .vote-results").textContent())); await a.screenshot({path:out+"/s3-results.png"});
// laser
await a.locator('[data-close="sessionPanel"]').click(); await a.keyboard.press("z"); await a.mouse.move(400,450); await a.mouse.down(); for(let i=0;i<14;i++){await a.mouse.move(400+i*12,450+i*5);await w(40);} 
const lit=p=>p.evaluate(()=>{const c=document.querySelector("#laserCanvas"),d=c.getContext("2d").getImageData(0,0,c.width,c.height).data;let n=0;for(let i=3;i<d.length;i+=4)if(d[i])n++;return n;});
console.log("laser pixels A",await lit(a),"B",await lit(g)); await a.mouse.up(); await w(1500); console.log("after fade A",await lit(a),"B",await lit(g),"strokes",Object.keys((await J("GET",`/api/boards/${bd.id}`)).strokes).length);
// spotlight
await a.keyboard.press("v"); await a.click("#sessionBtn"); await a.click("#bringEveryoneBtn"); await w(500); await g.screenshot({path:out+"/s4-spot.png"}); console.log("banner B",await g.locator(".session-spotlight").innerText());
await g.setViewportSize({width:390,height:844}); await w(500); await g.screenshot({path:out+"/s5-phone.png"});
await b.close();
