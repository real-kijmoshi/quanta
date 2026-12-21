import { chromium } from "playwright-core";
const [,,out,port]=process.argv, base=`http://localhost:${port}`, b=await chromium.launch(process.env.CHROMIUM ? {} : {channel:"chrome"});
const watch=(p,n)=>{p.on("pageerror",e=>console.log(n,"PAGEERR",e.message));p.on("console",m=>m.type()==="error"&&console.log(n,"CONSOLE",m.text().slice(0,160)));};
const p=await (await b.newContext({viewport:{width:1280,height:860}})).newPage(); watch(p,"owner"); await p.goto(base);
const J=(m,u,d,h={})=>p.request.fetch(base+u,{method:m,data:d,headers:h}).then(r=>r.json());
const post=(mode)=>J("POST","/api/sharing",{mode},{"x-quanta-request":"sharing"});
try{
 const f=await J("POST","/api/folders",{name:"Team"}), bd=await J("POST","/api/boards",{name:"Internet board",folderId:f.id}), hid=await J("POST","/api/boards",{name:"Private"});
 const t=Date.now(); let s=await post("tunnel"); while((s.busy||!s.url)&&!s.error&&Date.now()-t<120000){await new Promise(r=>setTimeout(r,500)); s=await J("GET","/api/sharing");}
 console.log("sharing",s.mode,"error",s.error,"ms",Date.now()-t,"https",s.service,/^https:\/\//.test(s.url||"")); if(!s.url) throw new Error("no url");
 const raw=await fetch(s.url+"/api/workspace"); console.log("stranger without invite:",raw.status);
 const inv=await J("POST",`/api/folders/${f.id}/invitations`,{name:"Guest"});
 await p.goto(`${base}/?board=${bd.id}`); await p.waitForTimeout(1000);
 const g=await (await b.newContext({viewport:{width:1280,height:860}})).newPage(); watch(g,"guest"); let t2=Date.now();
 await g.goto(`${s.url}/#invite=${inv.token}`); await g.waitForSelector("#boardName",{state:"visible",timeout:20000}); console.log("guest opened ms",Date.now()-t2);
 await g.waitForTimeout(1500); await g.locator("#nameOverlay button",{hasText:"Skip"}).click({timeout:3000}).catch(()=>{});
 await g.goto(`${s.url}/?board=${bd.id}`); await g.waitForTimeout(2500); console.log("guest before",await g.locator(".obj").count());
 t2=Date.now(); await J("POST",`/api/boards/${bd.id}/ops`,{ops:{objects:{n1:{id:"n1",type:"note",x:0,y:0,w:200,h:120,text:"hi",updatedAt:Date.now()}}}});
 await g.waitForSelector(".obj",{timeout:10000}); console.log("live owner->guest ms",Date.now()-t2);
 const ge=await g.evaluate(async id=>(await fetch(`/api/boards/${id}/ops`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ops:{objects:{n2:{id:"n2",type:"note",x:300,y:0,w:200,h:120,text:"from guest",updatedAt:Date.now()}}}})})).status,bd.id);
 await p.waitForTimeout(1500); console.log("guest edit",ge,"owner sees",await p.locator(".obj").count());
 console.log("guest opening private board:",await g.evaluate(async id=>(await fetch(`/api/boards/${id}`)).status,hid.id));
 await g.screenshot({path:out+"/t-guest.png"});
 const off=await post("local"); await new Promise(r=>setTimeout(r,3000)); console.log("after stop",off.mode,off.url);
 const dead=await fetch(s.url+"/health").then(r=>r.status,e=>"unreachable"); console.log("link now:",dead);
}finally{await post("local"); await b.close();}
