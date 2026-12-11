import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {AndroidBrowserSession} from './android-browser-session.mjs';
import {chromium,configureOwnedAndroidTab} from './owned-tab-cdp.mjs';
import {installKeyboardRoute} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/keyboard-route.mjs';
const root=import.meta.dirname,config=JSON.parse(fs.readFileSync(path.join(root,'diagnostic-config.json'),'utf8'));
const output=path.join(root,process.argv[2]||'cache-reasons-v1');assert.ok(!fs.existsSync(output));fs.mkdirSync(output);
const report={passed:false,scope:'Native cache invalidation counters; no Perfetto trace or WebGPU API wrapping; not a performance acceptance test',errors:[],events:[],status:[],epochs:[],perf:[]};
const save=()=>fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));
const device=new AndroidBrowserSession(config.device,save);report.device=device.report;configureOwnedAndroidTab(config.device);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try{
 const page=await device.open(chromium);page.setDefaultTimeout(120000);
 page.on('pageerror',e=>report.errors.push(String(e)));
 page.on('console',m=>{const text=m.text();fs.appendFileSync(path.join(output,'console.jsonl'),JSON.stringify({at:Date.now(),text})+'\n');
  if(m.type()==='error'||/GPUValidationError|device was lost|SCRIPT ERROR|^ERROR:/.test(text))report.errors.push(text);
  for(const [prefix,key] of [['STORMBREAK_EVENT ','events'],['STORMBREAK_STATUS ','status']])if(text.startsWith(prefix))report[key].push(JSON.parse(text.slice(prefix.length)));
  if(text.startsWith('STORMBREAK_READY '))report.metadata=JSON.parse(text.slice(17));
  if(text.startsWith('ENGINE_STREAM_WORLD '))report.world=JSON.parse(text.slice(20));
  if(text.startsWith('WGPUBUNDLE_EPOCH '))report.epochs.push({at:Date.now(),text});
  if(text.startsWith('WGPUPERF '))report.perf.push({at:Date.now(),text});
 });
 await page.addInitScript(installKeyboardRoute);
 report.url=process.argv[3]||'https://ws-01.tail95ea1d.ts.net:48005/stormbreak-bundle-diagnostic-20261211/native/game.html?touch&stats&quick&stress4&shadowpassmerge=0&perfcounters';
 console.log(JSON.stringify({stage:'loading',url:report.url,endpoint:device.endpoint,target:page.targetId}));
 await page.goto(report.url);await page.bringToFront();
 await page.waitForFunction(()=>window.__godotWebGPUCompilesPending===0&&window.__godotWebGPUPackPending===0&&!document.getElementById('status')&&!document.getElementById('godot-webgpu-preparing'));
 report.layout=await page.evaluate(()=>({width:innerWidth,height:innerHeight,canvas:[document.querySelector('canvas').width,document.querySelector('canvas').height],hidden:document.hidden}));
 await page.locator('canvas').focus();
 await page.evaluate(()=>document.querySelector('canvas').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true})));
 await sleep(150);await page.evaluate(()=>document.querySelector('canvas').dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',code:'Enter',bubbles:true,cancelable:true})));
 const deadline=Date.now()+120000;
 while(!report.events.some(e=>e.event==='mission_start')||!report.world?.view?.ready||report.world.preparing!==0){assert.ok(Date.now()<deadline,'Mission preparation deadline');assert.deepEqual(report.errors,[]);await sleep(250);}
 assert.ok(report.epochs.some(e=>e.text.includes('diagnostic=references-v2')),'Loaded WASM must emit the diagnostic build identity');
 await sleep(2000);report.route_started=Date.now();save();console.log(JSON.stringify({stage:'route',latest_epoch:report.epochs.at(-1)}));
 report.route=await page.evaluate(async route=>{const inputs=[];const observe=e=>{if(e.isTrusted)inputs.push({type:e.type,at:performance.now()});};window.addEventListener('pointerdown',observe,{capture:true});window.addEventListener('keydown',observe,{capture:true});const input=await __godotKeyboardRoute.run(route);return {input,inputs,hidden:document.hidden};},config.input_route);
 report.route_ended=Date.now();await sleep(2500);report.driver=await page.evaluate(()=>window.__godotWebGPUPerf);
 await page.screenshot({path:path.join(output,'returned.jpg'),type:'jpeg',quality:70});
 assert.deepEqual(report.errors,[]);assert.deepEqual(report.route.inputs,[]);assert.equal(report.route.hidden,false);
 assert.ok(report.status.some(s=>s.position[2]<-30));assert.ok(Math.abs(report.status.at(-1).position[2]-7)<3);
 report.passed=true;
}catch(e){report.failure=String(e);process.exitCode=1;console.error(String(e));}
finally{save();await device.close();if(device.report.cleanup_errors.length){report.passed=false;process.exitCode=1;}save();console.log(JSON.stringify({passed:report.passed,failure:report.failure,epochs:report.epochs.slice(-8),driver:report.driver}));}
