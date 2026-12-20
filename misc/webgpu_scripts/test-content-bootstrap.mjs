// Real worker control, one-pass caching, offline restart and transport failures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const here=path.dirname(fileURLToPath(import.meta.url));
const {chromium}=createRequire(path.join(path.resolve(process.argv[2]),'package.json'))('playwright');
const bootstrap=fs.readFileSync(path.join(here,'content_runtime/content-bootstrap.js'),'utf8');
const worker=fs.readFileSync(path.join(here,'content_runtime/content-service-worker.js'),'utf8');
const config={version:'fixture',page:'game.html',offline:'offline.html',isolation:true,files:['game.html','bootstrap.js','core.bin','bad.bin','cut.bin','offline.html','pool.js'],shell:['game.html','bootstrap.js','offline.html']};
config.runtime={file:'runtime.wasm',bytes:65536,sha256:createHash('sha256').update(Buffer.alloc(65536,17)).digest('hex')};
config.files.push('runtime.wasm');
const counts=new Map();let browser;
const html=`<script src="bootstrap.js"></script><script>
window.order=[];const engine={async startGame(){order.push('core');const r=await fetch('core.bin');window.bytes=(await r.arrayBuffer()).byteLength;order.push('ready');}};
installGodotContentBootstrap(engine,{serviceWorker:'worker.js'},{prefetchStartup(){order.push('early');return new Promise(()=>{});},prefetchPlan(){order.push('prefetch');}});
window.done=false;engine.startGame().then(()=>window.done=true);
</script>`;
const poolHTML=`<script src="bootstrap.js"></script><script>
// Workers start 60 ms apart, as on a slow machine, so late starters arrive
// after a fast answer (a 404) and must still share it.
const engine={async startGame(){await Promise.all(Array.from({length:8},(_,i)=>new Promise(resolve=>setTimeout(()=>{
const worker=new Worker('pool.js');worker.onmessage=()=>{worker.terminate();resolve();};
},i*60))));}};
installGodotContentBootstrap(engine,{serviceWorker:'worker.js'},{prefetchPlan(){}});
engine.startGame().then(()=>window.done=true,error=>window.failure=String(error));
</script>`;
const server=http.createServer((req,res)=>{
 const name=new URL(req.url,'http://local').pathname;counts.set(name,(counts.get(name)||0)+1);
 res.setHeader('Cache-Control','no-store');res.setHeader('Cross-Origin-Opener-Policy','same-origin');res.setHeader('Cross-Origin-Embedder-Policy','require-corp');
 if(name==='/parent.html'){res.setHeader('Content-Type','text/html');res.end('<script>window.ready=navigator.serviceWorker.register("parent.js").then(()=>navigator.serviceWorker.ready)</script>');return;}
 if(name==='/parent.js'){res.setHeader('Content-Type','text/javascript');res.end("self.addEventListener('install',e=>e.waitUntil(self.skipWaiting()));self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));");return;}
 if(name.endsWith('/game.html')){res.setHeader('Content-Type','text/html');res.end(name.includes('/pool-')?poolHTML:html);return;}
 if(name.endsWith('/bootstrap.js')){res.setHeader('Content-Type','text/javascript');res.end(bootstrap);return;}
 if(name.endsWith('/worker.js')){res.setHeader('Content-Type','text/javascript');res.end(worker.replace('__CONFIG__',JSON.stringify(config)).replace('const SCRIPT_IDLE_MS = 30000;','const SCRIPT_IDLE_MS = 500;').replace('const SCRIPT_RETRY_DELAY_MS = 1000;','const SCRIPT_RETRY_DELAY_MS = 20;').replace('const SCRIPT_RETRY_DELAY_MAX_MS = 30000;','const SCRIPT_RETRY_DELAY_MAX_MS = 40;'));return;}
 if(name.endsWith('/pool.js')){
  const attempt=counts.get(name),body='/*'+'x'.repeat(8192)+'*/postMessage("ready");';
  // Flaky transport: the first six attempts drop before a byte arrives.
  if(name.includes('pool-flaky')&&attempt<=6){res.destroy();return;}
  if(name.includes('pool-missing')){res.writeHead(404).end();return;}
  res.writeHead(200,{'Content-Type':'text/javascript','Content-Length':Buffer.byteLength(body)});
  if(name.includes('pool-permanent')||name.includes('pool-hang')||attempt===1){res.write(body.slice(0,64));if(!name.includes('pool-stall')&&!name.includes('pool-hang'))setTimeout(()=>res.destroy(),30);return;}
  res.end(body);return;
 }
 if(name.endsWith('/core.bin')){res.end(Buffer.alloc(65536,17));return;}
 if(name.endsWith('/runtime.wasm')){res.setHeader('Content-Type','application/wasm');res.end(Buffer.alloc(65536,17));return;}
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
 assert.deepEqual(await page.evaluate(()=>window.order),['early','core','ready','prefetch']);
 assert.equal(await page.evaluate(()=>window.bytes),65536);
 assert.equal(await page.evaluate(()=>navigator.serviceWorker.controller.scriptURL),base+'/fixture/worker.js');
 await page.waitForFunction(async()=>{for(const name of ['game.html','bootstrap.js','core.bin','offline.html'])if(!await caches.match(new URL(name,location.href)))return false;return true;});
 assert.equal(counts.get('/fixture/core.bin'),1);
 // Complete HTTP errors and interrupted bodies must not be retained.
 assert.equal(await page.evaluate(async()=> (await fetch('bad.bin')).status),503);
 assert.equal(await page.evaluate(async()=>{try{await (await fetch('cut.bin')).arrayBuffer();return false;}catch(_){return true;}}),true);
 assert.equal(await page.evaluate(async()=>!!await caches.match(new URL('bad.bin',location.href))),false);
 assert.equal(await page.evaluate(async()=>!!await caches.match(new URL('cut.bin',location.href))),false);
 // An unchanged engine migrates from an older immutable export only after
 // exact length/hash verification, then survives a new release and offline.
 await page.evaluate(async()=>{
  const old=await caches.open('godot-app-legacy');
  await old.put('/old/wrong.wasm',new Response(new Uint8Array(65536).fill(18)));
  await old.put('/old/engine.wasm',new Response(new Uint8Array(65536).fill(17)));
 });
 assert.equal(await page.evaluate(async()=> (await (await fetch('runtime.wasm')).arrayBuffer()).byteLength),65536);
 assert.equal(counts.get('/fixture/runtime.wasm')||0,0,'verified legacy runtime must avoid the network');
 await page.evaluate(async digest=>{
  await caches.delete('godot-app-legacy');
  const cache=await caches.open('godot-runtime-v1');
  await cache.put('/.godot-runtime/'+digest,new Response('corrupt'));
 },config.runtime.sha256);
 assert.equal(await page.evaluate(async()=> (await (await fetch('runtime.wasm')).arrayBuffer()).byteLength),65536);
 assert.equal(counts.get('/fixture/runtime.wasm'),1,'corrupt shared entry must be repaired online');
 await page.waitForFunction(async digest=>{
  const hit=await (await caches.open('godot-runtime-v1')).match('/.godot-runtime/'+digest);
  return hit&&(await hit.arrayBuffer()).byteLength===65536;
 },config.runtime.sha256);
 await context.setOffline(true);await page.goto(base+'/fixture/game.html?offline');await page.waitForFunction(()=>window.done);
 assert.equal(await page.evaluate(async()=> (await (await fetch('runtime.wasm')).arrayBuffer()).byteLength),65536);
 assert.equal(counts.get('/fixture/runtime.wasm'),1,'offline runtime must use the verified shared entry');
 assert.equal(await page.evaluate(()=>window.bytes),65536);assert.equal(counts.get('/fixture/core.bin'),1);
 assert.equal(await page.evaluate(()=>crossOriginIsolated),true);
 await context.close();
 const blocked=await browser.newContext({serviceWorkers:'block'});const online=await blocked.newPage();
 await online.goto(base+'/blocked/game.html');await online.waitForFunction(()=>window.done);
 assert.equal(await online.evaluate(()=>window.bytes),65536);await blocked.close();
 for(const mode of ['recover','stall','flaky','permanent','hang','missing']){
  const pool=await browser.newContext(),view=await pool.newPage();
  await view.goto(base+'/pool-'+mode+'/game.html');
  await view.waitForFunction(()=>window.done||window.failure,null,{timeout:30000});
  // Let every staggered worker ask before counting requests.
  await view.waitForTimeout(1000);
  const result=await view.evaluate(()=>({done:!!window.done,failure:window.failure}));
  const fails=mode==='permanent'||mode==='hang'||mode==='missing';
  assert.equal(result.done,!fails,JSON.stringify(result));
  // One request per attempt however many pool workers ask: recover/stall
  // retry once; flaky survives six drops; permanent gives up after eight
  // attempts in a row bring no new byte; a 404 is not retried.
  const expected={recover:2,stall:2,flaky:7,permanent:9,hang:9,missing:1}[mode];
  assert.equal(counts.get('/pool-'+mode+'/pool.js'),expected,'eight workers share bounded script retries');
  if(mode==='hang')assert.match(result.failure,/stalled: no data/,'a stall names itself, not a bare AbortError');
  if(fails){
   assert.match(result.failure,/startup script could not download/);
   assert.equal(await view.evaluate(async()=>!!await caches.match(new URL('pool.js',location.href))),false);
  }else{
   // startGame schedules the small shell backfill asynchronously. Core/worker
   // completion is not an offline-ready signal: wait for all reload inputs,
   // just as the earlier core-cache scenario does, before cutting transport.
   await view.waitForFunction(async()=>{
    for(const name of ['game.html','bootstrap.js','pool.js'])if(!await caches.match(new URL(name,location.href)))return false;
    return true;
   });
   await pool.setOffline(true);await view.reload();await view.waitForFunction(()=>window.done);
   assert.equal(counts.get('/pool-'+mode+'/pool.js'),expected,'offline worker pool uses the complete cached script');
  }
  await pool.close();
 }
 // An update to the engine: when a new app version takes over, engines no
 // stored app version runs leave the shared runtime cache. One that another
 // app on the same origin still records stays.
 {
  const ctx=await browser.newContext(),view=await ctx.newPage();
  await view.goto(base+'/parent.html');await view.evaluate(()=>window.ready);
  await view.evaluate(async digest=>{
   const runtimes=await caches.open('godot-runtime-v1');
   for(const hash of ['e'.repeat(64),'d'.repeat(64),digest])await runtimes.put('/.godot-runtime/'+hash,new Response('engine '+hash));
   await (await caches.open('godot-app-other')).put('/.godot-runtime-ref',new Response('d'.repeat(64)));
  },config.runtime.sha256);
  await view.goto(base+'/prune/game.html');await view.waitForFunction(()=>window.done);
  // The worker prunes while activating, before it controls the page.
  const left=await view.evaluate(async()=>(await (await caches.open('godot-runtime-v1')).keys()).map(k=>new URL(k.url).pathname.split('/').pop()).sort());
  assert.deepEqual(left,['d'.repeat(64),config.runtime.sha256].sort(),'only engines a stored app version records stay');
  await ctx.close();
 }
 console.log('CONTENT_BOOTSTRAP_TEST passed: exact child worker, one core transfer, offline/query restart, headers, failed/truncated response exclusion, worker-disabled online fallback, engine cache pruning on update');
} finally {await browser?.close();server.closeAllConnections();await new Promise(r=>server.close(r));}
