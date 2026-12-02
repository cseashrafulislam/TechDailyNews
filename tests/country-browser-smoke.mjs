import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {spawn} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
const root=process.cwd();
const chrome=[process.env.CHROME_BIN,"/usr/bin/google-chrome","/usr/bin/google-chrome-stable","/usr/bin/chromium"].filter(Boolean).find(fs.existsSync);
if(!chrome)throw Error("Chrome is required for browser QA.");
const feed=JSON.parse(fs.readFileSync(path.join(root,"data/news.json"),"utf8"));
if(feed.status!=="live"||!Array.isArray(feed.articles)||!feed.articles.length)throw Error("Expected a non-empty live news feed.");
const types={".html":"text/html;charset=utf-8",".js":"text/javascript;charset=utf-8",".css":"text/css;charset=utf-8",".json":"application/json;charset=utf-8"};
let fixture=null;
const server=http.createServer((req,res)=>{
 try{
  const urlPath=decodeURIComponent(new URL(req.url,"http://localhost").pathname);
  if(urlPath==="/data/news.json"&&fixture){
   res.writeHead(200,{"Content-Type":types[".json"],"Cache-Control":"no-store"});res.end(JSON.stringify(fixture));return;
  }
  const file=path.resolve(root,"."+urlPath+(urlPath.endsWith("/")?"index.html":""));
  if(!file.startsWith(root+path.sep)){res.writeHead(400);res.end();return;}
  const body=fs.readFileSync(file);
  res.writeHead(200,{"Content-Type":types[path.extname(file)]||"application/octet-stream","Cache-Control":"no-store"});res.end(body);
 }catch{res.writeHead(404);res.end("Not found");}
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const url="http://127.0.0.1:"+server.address().port;
const profile=fs.mkdtempSync(path.join(os.tmpdir(),"tdn-country-"));
const chromeProcess=spawn(chrome,["--headless=new","--no-sandbox","--disable-gpu","--disable-dev-shm-usage","--remote-allow-origins=*","--remote-debugging-port=0","--user-data-dir="+profile,"about:blank"],{stdio:"ignore"});
let ws,number=0,error=null,stage="Chrome startup",chromeError=null;const pending=new Map(),browserErrors=[];
chromeProcess.on("error",e=>{chromeError=e;});
function cmd(method,params={}){
 const id=++number;
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{pending.delete(id);reject(Error("Chrome timed out: "+method));},12000);
  pending.set(id,{resolve,reject,timer});
  try{ws.send(JSON.stringify({id,method,params}));}
  catch(e){clearTimeout(timer);pending.delete(id);reject(e);}
 });
}
async function js(expression){
 const r=await cmd("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
 if(r.exceptionDetails)throw Error("Browser JS: "+(r.exceptionDetails.exception?.description||r.exceptionDetails.text));
 return r.result?.value;
}
async function eventually(label,fn,max=15000){
 const start=Date.now();
 while(Date.now()-start<max){if(chromeError)throw chromeError;const v=await fn();if(v)return v;await sleep(100);}
 throw Error("Timed out waiting for "+label);
}
let navigation=0;
async function page(route){
 stage="Navigate "+route;
 const token=String(++navigation);
 const nav=await cmd("Page.navigate",{url:url+route+"?__qa="+token});
 if(nav.errorText)throw Error(nav.errorText);
 // A unique navigation token prevents a stale document satisfying the next wait.
 await eventually(stage,async()=>{
  try{return await js('location.pathname==='+JSON.stringify(route)+'&&new URLSearchParams(location.search).get("__qa")==='+JSON.stringify(token)+'&&document.readyState!=="loading"&&!!document.querySelector("#country-edition-select")');}
  catch(e){if(/execution context|context with specified id|inspected target navigated/i.test(e.message))return false;throw e;}
 });
}
async function homepageReady(){
 stage="Homepage news render";
 await eventually(stage,()=>js('document.querySelector("#status-label")?.textContent==="AUTOMATED NEWS LIVE"&&!document.querySelector("#news-grid .loading")'));
}
async function choose(country){
 stage="Select "+country;
 await js('(()=>{const s=document.querySelector("#country-edition-select");s.value='+JSON.stringify(country)+';s.dispatchEvent(new Event("change",{bubbles:true}));})()');
 await eventually(stage,()=>js('document.documentElement.dataset.countryEdition==='+JSON.stringify(country)));
}
async function verifyHome(country,data){
 stage="Verify homepage "+country;
 const expected=data.articles.filter(a=>{
  if(!a?.title)return false;
  try{if(!["http:","https:"].includes(new URL(a.url).protocol))return false;}catch{return false;}
  return country==="WORLD"||(Array.isArray(a.countries)&&a.countries.includes(country));
 }).sort((a,b)=>new Date(b.publishedAt)-new Date(a.publishedAt));
 const result=await js('({titles:[...document.querySelectorAll("#news-grid .story-title a")].map(a=>a.textContent),lead:document.querySelector("#lead-title")?.textContent,radar:[...document.querySelectorAll("#radar-list .radar-item b")].map(a=>a.textContent),count:document.querySelector("#result-count")?.textContent,empty:!!document.querySelector("#news-grid .empty")})');
 const want={titles:expected.slice(0,12).map(a=>String(a.title)),lead:expected.length?String(expected[0].title):"No verified country headlines available",radar:expected.slice(1,5).map(a=>String(a.title)),count:expected.length+" STORIES",empty:expected.length===0};
 if(JSON.stringify(result)!==JSON.stringify(want))throw Error("Country homepage mismatch: "+country+" expected "+JSON.stringify(want)+" received "+JSON.stringify(result));
 console.log("PASS: "+country+" homepage: "+expected.length+" matching stories"+(expected.length?"":" (correct empty state)")+".");
}
try{
 await eventually("Chrome DevTools port",()=>fs.existsSync(path.join(profile,"DevToolsActivePort")));
 const debuggerPort=fs.readFileSync(path.join(profile,"DevToolsActivePort"),"utf8").split("\n")[0];
 const tabs=await (await fetch("http://127.0.0.1:"+debuggerPort+"/json/list")).json();
 const tab=tabs.find(x=>x.type==="page");if(!tab)throw Error("No browser page target.");
 ws=new WebSocket(tab.webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{ws.onopen=resolve;ws.onerror=reject;});
 ws.onmessage=event=>{
  const m=JSON.parse(event.data);
  if(m.id&&pending.has(m.id)){const p=pending.get(m.id);pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(Error(m.error.message)):p.resolve(m.result);}
  if(m.method==="Runtime.exceptionThrown"){const d=m.params.exceptionDetails;browserErrors.push(d.exception?.description||d.text);}
 };
 await cmd("Page.enable");await cmd("Runtime.enable");await cmd("Network.enable");
 // This QA checks local application behavior. Third-party media/fonts must not gate it.
 await cmd("Network.setBlockedURLs",{urls:["https://*"]});
 await page("/");await homepageReady();
 if((await js('document.querySelectorAll("#country-edition-select option").length'))!==11)throw Error("Expected Worldwide plus ten countries.");
 await verifyHome("WORLD",feed);
 await choose("BD");await verifyHome("BD",feed);
 await page("/category/ai/");
 stage="Verify category persistence and filtering";
 const category=await js('({country:document.querySelector("#country-edition-select").value,edition:document.documentElement.dataset.countryEdition,container:!!document.querySelector(".seo-headlines"),cards:[...document.querySelectorAll("[data-edition-story]")].map(x=>({matches:x.dataset.editionStory.split(",").includes("BD"),hidden:x.hidden}))})');
 if(category.country!=="BD"||category.edition!=="BD"||!category.container||category.cards.some(x=>x.hidden===x.matches))throw Error("Category country filtering or preference failed: "+JSON.stringify(category));
 console.log("PASS: Country choice is preserved on category pages.");
 await page("/");await homepageReady();
 await verifyHome("BD",feed);
 await choose("JP");await verifyHome("JP",feed);
 // Guaranteed positive and negative filtering cases independent of today's RSS coverage.
 const sample=(id,title,countries,day)=>({id,title,countries,category:"AI",source:"QA fixture",url:"https://example.com/"+id,publishedAt:"2026-01-0"+day+"T00:00:00Z"});
 fixture={status:"live",generatedAt:new Date().toISOString(),articles:[sample("world","Global QA",[],4),sample("bd","Bangladesh QA",["BD"],3),sample("jp","Japan QA",["JP"],2),sample("both","Shared QA",["BD","JP"],1)]};
 await page("/");await homepageReady();
 await verifyHome("JP",fixture);
 await choose("BD");await verifyHome("BD",fixture);
 await choose("SG");await verifyHome("SG",fixture);
 await choose("WORLD");await verifyHome("WORLD",fixture);
 if(browserErrors.length)throw Error("Uncaught browser exceptions: "+browserErrors.join(" | "));
 console.log("PASS: Country browser QA completed.");
}catch(e){
 error=e;console.error("TechDaily country browser QA failed ["+stage+"]:",e.stack||e);
 if(ws?.readyState===WebSocket.OPEN){
  try{console.error("Browser state:",JSON.stringify(await js('({url:location.href,ready:document.readyState,status:document.querySelector("#status-label")?.textContent,country:document.querySelector("#country-edition-select")?.value,body:document.body?.innerText.slice(0,700)})')));}catch(d){console.error("Browser diagnostics unavailable:",d.message);}
 }
 if(browserErrors.length)console.error("Browser exceptions:",browserErrors);
}finally{
 for(const p of pending.values()){clearTimeout(p.timer);p.reject(Error("Browser closed"));}pending.clear();
 try{ws?.close();}catch{}
 chromeProcess.kill("SIGTERM");server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
 try{fs.rmSync(profile,{recursive:true,force:true});}catch{}
}
if(error)process.exitCode=1;
