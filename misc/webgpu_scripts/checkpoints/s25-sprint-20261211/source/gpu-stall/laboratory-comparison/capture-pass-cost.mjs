import fs from 'node:fs';
import assert from 'node:assert/strict';
import {AndroidBrowserSession} from '../android-browser-session.mjs';
import {chromium,configureOwnedAndroidTab} from '../owned-tab-cdp.mjs';
import {installKeyboardRoute} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/keyboard-route.mjs';
import {installRenderPassProfile} from 'file:///C:/ws/xr/engine/Godot_WebGPU/misc/webgpu_scripts/profile-render-passes.mjs';
const root=import.meta.dirname,config=JSON.parse(fs.readFileSync(process.argv[3]||root+'/cache-fixed-v2-config.json','utf8'));
const outputName=process.argv[2]||'pass-cost';assert.match(outputName,/^[a-z0-9-]+$/);
const output=root+'/'+outputName;assert.ok(!fs.existsSync(output));fs.mkdirSync(output);
fs.writeFileSync(root+'/pass-cost-latest.json',JSON.stringify({directory:outputName}));
const report={config,passed:false,scope:'Sampled S25 in-pass GPU costs. Diagnostic overhead; not an engine performance A/B.',errors:[],status:[],events:[],cooldown:[]};
const save=()=>fs.writeFileSync(output+'/report.json',JSON.stringify(report,null,2));
const device=new AndroidBrowserSession(config.device,save);report.device=device.report;configureOwnedAndroidTab(config.device);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const health=()=>{const s=device.adb('shell','dumpsys battery; dumpsys thermalservice');return {at:Date.now(),battery_c:Number(s.match(/temperature: (\d+)/)?.[1])/10,thermal_status:Number(s.match(/Thermal Status: (\d+)/)?.[1]),charging:/^\s*(AC|USB|Wireless|Dock) powered: true/m.test(s)};};
try{
 const page=await device.open(chromium);page.setDefaultTimeout(120000);
 const coolStart=Date.now();
 for(;;){const h=health();report.cooldown.push(h);save();console.log(JSON.stringify({stage:'cooldown',...h}));if(h.battery_c<=35.5&&h.thermal_status===0&&!h.charging)break;assert.ok(Date.now()-coolStart<600000);await sleep(15000);}
 page.on('pageerror',e=>report.errors.push(String(e)));
 page.on('console',m=>{const s=m.text();fs.appendFileSync(output+'/console.jsonl',JSON.stringify({at:Date.now(),text:s})+'\n');
  if(m.type()==='error'||/GPUValidationError|device was lost|SCRIPT ERROR|^ERROR:/.test(s))report.errors.push(s);
  if(s.startsWith('STORMBREAK_STATUS '))report.status.push(JSON.parse(s.slice(18)));
  if(s.startsWith('STORMBREAK_EVENT '))report.events.push(JSON.parse(s.slice(17)));
  if(s.startsWith('STORMBREAK_READY '))report.metadata=JSON.parse(s.slice(17));
  if(s.startsWith('ENGINE_STREAM_WORLD '))report.world=JSON.parse(s.slice(20));
  if(s.includes('WGPUBUNDLE_EPOCH diagnostic=references-v2'))report.native_identity='references-v2';
 });
 await page.addInitScript(installKeyboardRoute);await page.addInitScript(installRenderPassProfile);
 await page.goto(config.runs[0].url);await page.bringToFront();
 await page.waitForFunction(()=>window.__godotWebGPUCompilesPending===0&&window.__godotWebGPUPackPending===0&&!document.getElementById('status')&&!document.getElementById('godot-webgpu-preparing'));
 report.layout=await page.evaluate(()=>({width:innerWidth,height:innerHeight,canvas:[document.querySelector('canvas').width,document.querySelector('canvas').height],hidden:document.hidden}));
 assert.ok(report.layout.width>report.layout.height);assert.equal(report.metadata.msaa,4);assert.equal(report.metadata.profile.multiplier,4);assert.equal(report.metadata.quality,'high');
 await page.locator('canvas').focus();
 await page.evaluate(()=>document.querySelector('canvas').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true})));
 await sleep(150);await page.evaluate(()=>document.querySelector('canvas').dispatchEvent(new KeyboardEvent('keyup',{key:'Enter',code:'Enter',bubbles:true,cancelable:true})));
 const deadline=Date.now()+120000;
 while(!report.events.some(e=>e.event==='mission_start')||!report.world?.view?.ready||report.world.preparing!==0){assert.ok(Date.now()<deadline);assert.deepEqual(report.errors,[]);await sleep(250);}
 assert.equal(report.native_identity,'references-v2');report.before=health();assert.equal(report.before.thermal_status,0);assert.equal(report.before.charging,false);save();
 console.log(JSON.stringify({stage:'pass-sampling',health:report.before}));
 report.route=await page.evaluate(async route=>{
  const inputs=[],visibility=[];const observe=e=>{if(e.isTrusted)inputs.push({type:e.type,at:performance.now()});};
  window.addEventListener('pointerdown',observe,{capture:true});window.addEventListener('keydown',observe,{capture:true});document.addEventListener('visibilitychange',()=>visibility.push(document.hidden));
  const timers=[2000,6500,8200,9800,13000,20000,24000].map(at=>setTimeout(()=>__godotRenderPassProfile.capture('route-'+at,4),at));
  try{const input=await __godotKeyboardRoute.run(route);return {input,inputs,visibility,hidden:document.hidden,passes:__godotRenderPassProfile};}finally{timers.forEach(clearTimeout);}
 },config.input_route);
 report.after=health();await page.screenshot({path:output+'/extraction.jpg',type:'jpeg',quality:70});
 assert.deepEqual(report.errors,[]);assert.deepEqual(report.route.inputs,[]);assert.deepEqual(report.route.visibility,[]);assert.equal(report.route.hidden,false);assert.deepEqual(report.route.passes.errors,[]);
 assert.equal(report.route.passes.inFlight,0);assert.equal(report.route.passes.results.length,28);
 assert.ok(report.events.some(e=>e.event==='crew_rallied'));assert.ok(report.status.some(s=>s.stage===2&&Math.abs(s.position[2]+88)<5));
 report.passed=true;
}catch(e){report.failure=String(e);process.exitCode=1;console.error(e);}
finally{save();await device.close();if(device.report.cleanup_errors.length){report.passed=false;process.exitCode=1;}save();console.log(JSON.stringify({passed:report.passed,failure:report.failure,before:report.before,after:report.after}));}
