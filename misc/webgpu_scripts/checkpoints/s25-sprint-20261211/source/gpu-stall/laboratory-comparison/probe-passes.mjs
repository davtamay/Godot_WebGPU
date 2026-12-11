import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {installKeyboardRoute} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/keyboard-route.mjs';
import {installRenderPassProfile} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/profile-render-passes.mjs';
const root=import.meta.dirname;
const {chromium}=createRequire('C:/ws/xr/testbed/package.json')('playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
const report={scope:'Desktop pass census; GPU costs do not represent the S25',errors:[],status:[],events:[],passed:false};
try{
 const page=await browser.newPage({viewport:{width:807,height:269},deviceScaleFactor:2});page.setDefaultTimeout(120000);
 page.on('pageerror',e=>report.errors.push(String(e)));
 page.on('console',m=>{const s=m.text();if(m.type()==='error')report.errors.push(s);
  if(s.startsWith('STORMBREAK_STATUS '))report.status.push(JSON.parse(s.slice(18)));
  if(s.startsWith('STORMBREAK_EVENT '))report.events.push(JSON.parse(s.slice(17)));
  if(s.startsWith('ENGINE_STREAM_WORLD '))report.world=JSON.parse(s.slice(20));
 });
 await page.addInitScript(installKeyboardRoute);await page.addInitScript(installRenderPassProfile);
 await page.goto('https://ws-01.tail95ea1d.ts.net:48005/stormbreak-bundle-verified-20261211/native/game.html?touch&stats&quick&stress4&shadowpassmerge=0&perfcounters');
 await page.waitForFunction(()=>window.__godotWebGPUCompilesPending===0&&!document.getElementById('status')&&!document.getElementById('godot-webgpu-preparing')&&window.__godotWebGPUPackPending===0);
 await page.locator('canvas').focus();await page.keyboard.press('Enter');
 const deadline=Date.now()+120000;
 while(!report.world?.view?.ready||report.world.preparing!==0){assert.ok(Date.now()<deadline);await page.waitForTimeout(250);}
 const route=JSON.parse(fs.readFileSync(root+'/../extraction-route.json','utf8'));
 report.route=await page.evaluate(async route=>{
  const timers=[2000,6500,8200,9800,13000,20000,24000].map(at=>setTimeout(()=>__godotRenderPassProfile.capture('route-'+at,4),at));
  try{return await __godotKeyboardRoute.run(route);}finally{timers.forEach(clearTimeout);}
 },route);
 report.passes=await page.evaluate(()=>__godotRenderPassProfile);
 assert.deepEqual(report.errors,[]);assert.deepEqual(report.passes.errors,[]);
 assert.ok(report.events.some(x=>x.event==='crew_rallied'));report.passed=true;
 console.log(JSON.stringify({passed:true,samples:report.passes.results.length,devices:report.passes.devices}));
}catch(e){report.failure=String(e);process.exitCode=1;console.error(e);}
finally{await browser.close();fs.writeFileSync(root+'/desktop-passes.json',JSON.stringify(report,null,2));}
