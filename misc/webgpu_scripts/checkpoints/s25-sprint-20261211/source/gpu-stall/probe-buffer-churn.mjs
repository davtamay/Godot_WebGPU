import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium}=createRequire('C:/ws/xr/testbed/package.json')('playwright');
const browser=await chromium.launch({channel:'chrome',headless:true});
const report={errors:[],status:[],epochs:[]};
try {
 const mobile=process.argv[4]==='mobile';
 const page=await browser.newPage({viewport:{width:807,height:269},deviceScaleFactor:mobile?2.625:2,hasTouch:mobile,isMobile:mobile,...(mobile?{userAgent:'Mozilla/5.0 (Linux; Android 17; SM-S938U1) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.8154.58 Mobile Safari/537.36'}:{})});
 page.setDefaultTimeout(120000);
 page.on('pageerror',e=>report.errors.push(String(e)));
 page.on('console',m=>{const s=m.text();if(m.type()==='error')report.errors.push(s);if(s.startsWith('WGPUBUNDLE_EPOCH '))report.epochs.push(s);if(s.startsWith('STORMBREAK_STATUS '))report.status.push(JSON.parse(s.slice(18)));if(s.startsWith('ENGINE_STREAM_WORLD '))report.world=JSON.parse(s.slice(20));});
 await page.addInitScript(()=>{
  const created=GPUDevice.prototype.createBuffer,destroyed=GPUBuffer.prototype.destroy,infos=new WeakMap(),bundled=new WeakSet();
  for(const name of ['setVertexBuffer','setIndexBuffer','drawIndirect','drawIndexedIndirect']){const original=GPURenderBundleEncoder.prototype[name];GPURenderBundleEncoder.prototype[name]=function(...a){const b=name==='setVertexBuffer'?a[1]:a[0];if(b)bundled.add(b);return original.apply(this,a);};}
  window.__buffers={active:false,creates:{},destroys:{},samples:{},frame:0};
  GPUDevice.prototype.createBuffer=function(d){const b=created.call(this,d),key=JSON.stringify({label:d.label||'',size:d.size,usage:d.usage,mapped:!!d.mappedAtCreation});infos.set(b,key);
   if(__buffers.active){__buffers.creates[key]=(__buffers.creates[key]||0)+1;if(!__buffers.samples['create:'+key])__buffers.samples['create:'+key]=new Error().stack;}
   return b;};
  GPUBuffer.prototype.destroy=function(){if(__buffers.active){const key=(bundled.has(this)?'bundled:':'direct:')+(infos.get(this)||JSON.stringify({label:this.label,size:this.size,usage:this.usage}));__buffers.destroys[key]=(__buffers.destroys[key]||0)+1;if(!__buffers.samples['destroy:'+key])__buffers.samples['destroy:'+key]=new Error().stack;}return destroyed.call(this);};
  const tick=()=>{if(__buffers.active)__buffers.frame++;requestAnimationFrame(tick);};requestAnimationFrame(tick);
 });
 const url=process.argv[2]||'https://ws-01.tail95ea1d.ts.net:48005/stormbreak-pacing-20261211/native/game.html?touch&stats&quick&stress4&shadowpassmerge=0&perfcounters';
 await page.goto(url);
 await page.waitForFunction(()=>window.__godotWebGPUCompilesPending===0&&!document.getElementById('status')&&!document.getElementById('godot-webgpu-preparing')&&window.__godotWebGPUPackPending===0);
 await page.locator('canvas').focus();await page.keyboard.press('Enter');
 const deadline=Date.now()+120000;
 while(!report.world?.view?.ready||report.world.preparing!==0){assert.ok(Date.now()<deadline);await page.waitForTimeout(250);}
 await page.waitForTimeout(2000);await page.evaluate(()=>__buffers.active=true);
 await page.keyboard.down('Shift');await page.keyboard.down('w');await page.waitForTimeout(3000);await page.keyboard.up('w');await page.keyboard.up('Shift');
 report.buffers=await page.evaluate(()=>{__buffers.active=false;return __buffers;});
 report.driver=await page.evaluate(()=>window.__godotWebGPUPerf);
 console.log(JSON.stringify({frames:report.buffers.frame,destroys:report.buffers.destroys,driver:report.driver,errors:report.errors,epochs:report.epochs.slice(-3)},null,2));
}finally{await browser.close();fs.writeFileSync(process.argv[3]||'C:/Users/davta/work/s25-sprint-20261211/gpu-stall/buffer-churn-dependencies.json',JSON.stringify(report,null,2));}
