import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {installKeyboardRoute} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/keyboard-route.mjs';
const root=import.meta.dirname;
const steps=[];
const key=(at_ms,type,key,code)=>steps.push({at_ms,action:{type,key,code}});
key(0,'keydown','Shift','ShiftLeft');key(0,'keydown','w','KeyW');
key(6900,'keyup','w','KeyW');
key(7300,'keydown','d','KeyD');key(7550,'keyup','d','KeyD');
key(7900,'keydown','e','KeyE');key(8050,'keyup','e','KeyE');
key(8300,'keydown','a','KeyA');key(8950,'keyup','a','KeyA');
key(9300,'keydown','e','KeyE');key(9450,'keyup','e','KeyE');
key(9700,'keydown','d','KeyD');key(10100,'keyup','d','KeyD');
key(10400,'keydown','w','KeyW');key(16300,'keyup','w','KeyW');
key(16300,'keyup','Shift','ShiftLeft');
steps.push({at_ms:17000,mark:'extraction_hold'});
const route={duration_ms:27000,mark_prefix:'INPUT_ROUTE',steps};
fs.writeFileSync(root+'/extraction-route.json',JSON.stringify(route,null,2));
const {chromium}=createRequire('C:/ws/xr/testbed/package.json')('playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
const report={passed:false,errors:[],status:[],events:[],retired:[],epochs:[]};
try{
 const page=await browser.newPage({viewport:{width:807,height:269},deviceScaleFactor:2});page.setDefaultTimeout(120000);
 page.on('pageerror',e=>report.errors.push(String(e)));
 page.on('console',m=>{const s=m.text();
  if(m.type()==='error')report.errors.push(s);
  for(const [prefix,field] of [['STORMBREAK_STATUS ','status'],['STORMBREAK_EVENT ','events'],['WGPUBUNDLE_EPOCH ','epochs']])if(s.startsWith(prefix)){const r=field==='epochs'?s:JSON.parse(s.slice(prefix.length));report[field].push(r);if(field!=='epochs')console.log(JSON.stringify({field,...r}));}
  if(s.startsWith('ENGINE_STREAM_WORLD '))report.world=JSON.parse(s.slice(20));
  if(s.startsWith('ENGINE_RESIDENCY ')){const r=JSON.parse(s.slice(17));if(r.event==='released')report.retired.push({at:Date.now(),id:r.id});}
 });
 await page.addInitScript(installKeyboardRoute);
 await page.goto('https://ws-01.tail95ea1d.ts.net:48005/stormbreak-bundle-verified-20261211/native/game.html?touch&stats&quick&stress4&shadowpassmerge=0&perfcounters');
 await page.waitForFunction(()=>window.__godotWebGPUCompilesPending===0&&!document.getElementById('status')&&!document.getElementById('godot-webgpu-preparing')&&window.__godotWebGPUPackPending===0);
 await page.locator('canvas').focus();await page.keyboard.press('Enter');
 const deadline=Date.now()+120000;
 while(!report.world?.view?.ready||report.world.preparing!==0){assert.ok(Date.now()<deadline);await page.waitForTimeout(250);}
 report.route=await page.evaluate(route=>__godotKeyboardRoute.run(route),route);
 await page.screenshot({path:root+'/extraction-route-desktop.png'});
 assert.deepEqual(report.errors,[]);
 assert.ok(report.events.some(e=>e.event==='crew_rallied'),'Crew interaction must succeed');
 assert.ok(report.status.some(s=>s.stage===2&&Math.abs(s.position[2]+88)<5),'Must reach extraction');
 assert.ok(report.retired.some(r=>r.id.startsWith('lab_')),'Must exercise lab retirement');
 report.passed=true;
}catch(e){report.failure=String(e);process.exitCode=1;console.error(e);}
finally{await browser.close();fs.writeFileSync(root+'/extraction-route-desktop.json',JSON.stringify(report,null,2));}
