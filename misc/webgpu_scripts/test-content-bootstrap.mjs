// Real worker control, one-pass caching, offline restart and transport failures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));
const {chromium}=createRequire(path.join(path.resolve(process.argv[2]),'package.json'))('playwright');
const bootstrap=fs.readFileSync(path.join(here,'content_runtime/content-bootstrap.js'),'utf8');
const worker=fs.readFileSync(path.join(here,'content_runtime/content-service-worker.js'),'utf8');
const config={version:'fixture',page:'game.html',offline:'offline.html',isolation:true,files:['game.html','bootstrap.js','core.bin','bad.bin','cut.bin','offline.html'],shell:['game.html','bootstrap.js','offline.html']};
const counts=new Map();let browser;
const html=`<script src="bootstrap.js"></script><script>
window.order=[];const engine={async startGame(){order.push('core');const r=await fetch('core.bin');window.bytes=(await r.arrayBuffer()).byteLength;order.push('ready');}};
installGodotContentBootstrap(engine,{serviceWorker:'worker.js'},{prefetchPlan(){order.push('prefetch');}});
window.done=false;engine.startGame().then(()=>window.done=true);
</script>`;
const server=http.createServer((req,res)=>{
 const name=new URL(req.url,'http://local').pathname;counts.set(name,(counts.get(name)||0)+1);
 res.setHeader('Cache-Control','no-store');res.setHeader('Cross-Origin-Opener-Policy','same-origin');res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
 if(name==='/parent.html'){res.setHeader('Content-Type','text/html');res.end('<script>window.ready=navigator.serviceWorker.register("parent.js").then(()=>navigator.serviceWorker.ready)</script>');return;}
 if(name==='/parent.js'){res.setHeader('Content-Type','text/javascript');res.end("self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));");return;}
 if(name.endsWith('/game.html')){res.setHeader('Content-Type','text/html');res.end(html);return;}
 if(name.endsWith('/bootstrap.js')){res.setHeader('Content-Type','text/javascript');res.end(bootstrap);return;}
 if(name.endsWith('/worker.js')){res.setHeader('Content-Type','text/javascript');res.end(worker.replace('__CONFIG__',JSON.stringify(config)));return;}
 if(name.endsWith('/core.bin')){res.end(Buffer.alloc(65536,17));return;}
 if(name.endsWith('/bad.bin')){res.writeHead(503).end('unavailable');return;}
 if(name.endsWith('/cut.bin')){res.writeHead(200,{'Content-Length':1000});res.write('partial');setTimeout(()=>res.destroy(),20);return;}
 if(name.endsWith('/offline.html')){res.setHeader('Content-Type','text/html');res.end('offline');return;}
 res.writeHead(404).end();
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
try {
 browser=await chromium.launch({headless:true,...(process.argv[3]==='chromium'?{}:{channel:'chrome'})});
 const context=await browser.newContext();const page=await context.newPage();
 await page.goto(base+'/parent.html');await page.evaluate(()=>window.ready);
 await page.goto(base+'/fixture/game.html');await page.waitForFunction(()=>window.done);
 assert.deepEqual(await page.evaluate(()=>window.order),['core','ready','prefetch']);
 assert.equal(await page.evaluate(()=>window.bytes),65536);
 assert.equal(await page.evaluate(()=>navigator.serviceWorker.controller.scriptURL),base+'/fixture/worker.js');
 await page.waitForFunction(async()=>{for(const name of ['game.html','bootstrap.js','core.bin','offline.html'])if(!await caches.match(new URL(name,location.href)))return false;return true;});
 assert.equal(counts.get('/fixture/core.bin'),1);
 // Complete HTTP errors and interrupted bodies must not be retained.
 assert.equal(await page.evaluate(async()=> (await fetch('bad.bin')).status),503);
 assert.equal(await page.evaluate(async()=>{try{await (await fetch('cut.bin')).arrayBuffer();return false;}catch(_){return true;}}),true);
 assert.equal(await page.evaluate(async()=>!!await caches.match(new URL('bad.bin',location.href))),false);
 assert.equal(await page.evaluate(async()=>!!await caches.match(new URL('cut.bin',location.href))),false);
 await context.setOffline(true);await page.goto(base+'/fixture/game.html?offline');await page.waitForFunction(()=>window.done);
 assert.equal(await page.evaluate(()=>window.bytes),65536);assert.equal(counts.get('/fixture/core.bin'),1);
 assert.equal(await page.evaluate(()=>crossOriginIsolated),true);
 await context.close();
 const blocked=await browser.newContext({serviceWorkers:'block'});const online=await blocked.newPage();
 await online.goto(base+'/blocked/game.html');await online.waitForFunction(()=>window.done);
 assert.equal(await online.evaluate(()=>window.bytes),65536);await blocked.close();
 console.log('CONTENT_BOOTSTRAP_TEST passed: exact child worker, one core transfer, offline/query restart, headers, failed/truncated response exclusion, worker-disabled online fallback');
} finally {await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
