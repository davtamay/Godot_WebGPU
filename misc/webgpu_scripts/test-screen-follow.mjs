// Exercise the actual compiler, coverage counters and asynchronous lookup.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
const src = readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js', import.meta.url), 'utf8');
const hash = data => createHash('sha256').update(data).digest('hex');
const row = n => ({kind:'render', desc:{layout:{p:0}, vertex:{entryPoint:'main',module:{m:0},constants:{1:n}},
 fragment:{entryPoint:'main',module:{m:1},targets:[{format:'rgb10a2unorm'}]}}});
const header = {version:1,engine:'a'.repeat(40),features:[],canvas:'bgra8unorm'};
const body = {modules:['vert','frag'], bgls:[[]], pls:[[{g:0}]], pipelines:Array.from({length:6},(_,i)=>row(i))};
const text = [header,body,{modules:[],pipelines:body.pipelines.map(()=>null)}].map(x=>JSON.stringify(x)).join('\n');
const base = hash(text);
const settle = () => new Promise(done=>setImmediate(done));

for (const mode of ['idle','early','demand only','loss','late setup','disabled','cold','wrong pool','wrong format','bounds','repeat','oversized','no predicate']) {
 test('repeat screen scheduling / '+mode, async () => {
  const after = {workers:8,canvas:header.canvas,order:[4,5]};
  if(mode==='demand only') after.demandOnly=true;
  if(mode==='wrong pool') after.workers=4;
  if(mode==='wrong format') after.canvas='rgba8unorm';
  if(mode==='bounds') after.order=[4,6];
  if(mode==='repeat') after.order=[5,5];
  if(mode==='oversized') after.order=[3,4,5];
  const data = JSON.stringify({v:1,base,count:6,rows:[row(6)],after});
  const calls=[], frames=[];
  let lose, cool=false;
  const device = {features:new Set(),lost:new Promise(resolve=>{lose=resolve;})};
  for (const n of ['createShaderModule','createBindGroupLayout','createPipelineLayout']) device[n]=desc=>({desc,label:''});
  for (const n of ['createRenderPipeline','createComputePipeline','createRenderPipelineAsync','createComputePipelineAsync']) {
   device[n]=desc=>{
    const value=desc.vertex.constants[1];
    calls.push(value);
    return n.endsWith('Async')?Promise.resolve({value}):{value};
   };
  }
  const startup={poolSizes:[8,12],desktopQueue:true,launchWorker:mode!=='cold',imageQueueOwner:new WeakSet([device])};
  const navigator={gpu:{getPreferredCanvasFormat:()=>header.canvas}};
  const window={navigator,requestAnimationFrame:f=>frames.push(f),
   addEventListener(){if(mode==='late setup')throw new Error('late setup');},removeEventListener(){},
   location:{search:'?pack_groups=1&group_exact=1'+(mode==='disabled'?'&no_screen_follow':'')},
   __godotOrderedDemand:mode==='no predicate'?null:{cool:()=>cool},
   __godotWebGPUStartup:startup,__godotRenderGroups:{v:1,groups:{},base},
   __godotCoveredDemand:{data,sha:hash(data)},document:{hidden:false},crypto:webcrypto};
  const warnings=[];
  const api = runInNewContext(src+'\nWebGPUPipelinePack',{
   window, document:window.document, console:{log(){},warn:s=>warnings.push(s)},performance,
   navigator,URLSearchParams,TextEncoder,TextDecoder,fetch:async()=>new Response(text),
   setTimeout:(f,n)=>setTimeout(f,n).unref(),clearTimeout,
  });
  await api.compile(device,'pack',null,null,true,null,null);
  await settle();
  const stats=window.__godotWebGPUPackStats, proof=window.__godotWebGPUWarmOwners.get(device);
  assert.equal(stats.coveredDemand,1);
  assert.equal(window.__godotWebGPUPackPending,0);
  assert.equal(warnings.length,mode==='late setup'?1:0);
  if(!['idle','early','demand only','loss','late setup'].includes(mode)){
   assert.equal(stats.screenFollow,undefined);
   assert.equal(proof.expected,7);
   assert.equal(stats.compiled,7);
   return;
  }
  assert.equal(stats.screenFollow,2);
  assert.deepEqual(calls,[6,0,1,2,3]);
  assert.equal(proof.expected,5);
  assert.equal(frames.length,0);
  if(mode==='late setup') return;
  if(mode==='early'||mode==='demand only'){
   const layout=device.createPipelineLayout({bindGroupLayouts:[device.createBindGroupLayout({entries:[]})]});
   const desc=row(5).desc;
   desc.layout=layout;
   desc.vertex.module=device.createShaderModule({code:'vert'});
   desc.fragment.module=device.createShaderModule({code:'frag'});
   const r=await device.createRenderPipelineAsync(desc);
   assert.equal(r.value,5);
   assert.equal(stats.followDemand,1);
   assert.equal(stats.reused,1);
   assert.equal(proof.expected,6);
   if(mode==='demand only'){
    assert.equal(window.__godotBeginOrderedDemand,undefined);
    assert.equal(frames.length,0);
    const again=await device.createRenderPipelineAsync(desc);
    assert.equal(again,r);
    assert.equal(calls.length,6);
    assert.equal(stats.followSubmitted,1);
    assert.equal(stats.compiled,6);
    assert.equal(window.__godotWebGPUPackPending,0);
    return;
   }
  }
  window.__godotBeginOrderedDemand(device);
  for(let i=1;i<=4;i++){frames.shift()(i*17);await settle();}
  assert.equal(stats.compiled,proof.expected);
  if(mode==='loss'){
   lose();await settle();
   assert.equal(proof.expected,0);
   assert.equal(window.__godotBeginOrderedDemand,undefined);
   return;
  }
  cool=true;
  for(let i=5;i<=12 && frames.length;i++){frames.shift()(i*17);await settle();}
  assert.equal(new Set(calls).size,7);
  assert.equal(calls.length,7);
  assert.equal(proof.expected,7);
  assert.equal(stats.compiled,7);
  assert.equal(window.__godotWebGPUPackPending,0);
 });
}
