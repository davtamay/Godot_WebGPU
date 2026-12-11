import {createRequire} from 'node:module';
import fs from 'node:fs';
import assert from 'node:assert/strict';
const {chromium}=createRequire('C:/ws/xr/testbed/package.json')('playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
const origin='https://ws-01.tail95ea1d.ts.net:48005/',oldHash='4ff2acc447a7be83df01e68ab593449495a51f9f123bd127fada02e9cccbbd2d',newHash='cf6cb42466f73c16d2efee5956e5fde229d08d4c387fc512896d43922aa2b4e8';
const report={passed:false,results:[]};
try{
 const context=await browser.newContext(),page=await context.newPage();page.setDefaultTimeout(60000);
 await page.goto(origin+'stormbreak-pacing-20261211/native/game.offline.html');
 await page.evaluate(async({origin,oldHash})=>{const r=await fetch(origin+'stormbreak-pacing-20261211/native/game.wasm');const cache=await caches.open('godot-runtime-v1');await cache.put(origin+'.godot-runtime/'+oldHash,r);},{origin,oldHash});
 for(const [folder,expected] of [['stormbreak-bundle-diagnostic-20261211',oldHash],['stormbreak-bundle-verified-20261211',newHash]]){
  await page.goto(origin+folder+'/native/game.offline.html');
  await page.evaluate(async()=>{await navigator.serviceWorker.register('game.service.worker.js');await navigator.serviceWorker.ready;});
  await page.reload();await page.waitForFunction(()=>!!navigator.serviceWorker.controller);
  const observed=await page.evaluate(async()=>{const r=await fetch('game.wasm');const b=await r.arrayBuffer();return {bytes:b.byteLength,sha256:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join(''),controller:navigator.serviceWorker.controller.scriptURL};});
  assert.equal(observed.sha256,expected);report.results.push({folder,...observed});
 }
 report.passed=true;
}finally{await browser.close();fs.writeFileSync('C:/Users/davta/work/s25-sprint-20261211/gpu-stall/warm-runtime-regression.json',JSON.stringify(report,null,2));console.log(JSON.stringify(report));}
