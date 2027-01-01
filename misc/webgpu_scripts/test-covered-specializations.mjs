// Test the real pack compiler, including the public lookup and fallback.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';
const src=readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js',import.meta.url),'utf8');
const hash=data=>createHash('sha256').update(data).digest('hex');
const header={version:1,engine:'a'.repeat(40),features:[],canvas:'bgra8unorm'};
function row(stride){
 return {kind:'render',desc:{layout:{p:0},
  vertex:{module:{m:0},entryPoint:'main',buffers:[{arrayStride:stride,attributes:[]}],constants:{label:7}},
  fragment:{module:{m:1},entryPoint:'main',targets:[{format:'bgra8unorm'}]}}};
}
const stages={vertex:{m:0,entryPoint:'v'},fragment:{m:1,entryPoint:'f'}};
const pack={modules:['full-v','full-f'],bgls:[[]],pls:[[{g:0}]],pipelines:[row(16)]};
const table={modules:['small-v','small-f'],pipelines:[stages]};
const text=[header,pack,table].map(v=>JSON.stringify(v)).join('\n');
const base=hash(text);
async function exercise(mode){
 const calls=[],device={features:new Set(),lost:new Promise(()=>{})};
 for(const n of ['createShaderModule','createBindGroupLayout','createPipelineLayout'])device[n]=desc=>({desc,label:''});
 for(const n of ['createRenderPipeline','createComputePipeline','createRenderPipelineAsync','createComputePipelineAsync']){
  device[n]=desc=>{
   const output={n,desc};calls.push(output);
   if(mode==='retry'&&calls.length===1)return Promise.reject(new Error('driver rejection'));
   return n.endsWith('Async')?Promise.resolve(output):output;
  };
 }
 const covered=row(32);
 if(mode==='constant')covered.desc.vertex.constants.label++;
 const data=JSON.stringify({v:1,base,count:1,rows:[covered]});
 const window={location:{search:'?pack_groups=1&group_exact=1'+(mode==='off'?'&no_covered_reuse':'')},
  __godotWebGPUStartup:{desktopQueue:true,imageQueueOwner:new WeakSet([device])},
  __godotRenderGroups:{v:1,groups:{},base},__godotCoveredDemand:{data,sha:hash(data)},
  document:{hidden:false},crypto:webcrypto};
 const ctx={window,document:window.document,console:{log(){},warn(){}},performance,
  navigator:{gpu:{getPreferredCanvasFormat:()=>header.canvas}},
  URLSearchParams,TextEncoder,TextDecoder,fetch:async()=>new Response(text),setTimeout:(f,n)=>setTimeout(f,n).unref(),clearTimeout};
 const api=runInNewContext(src+'\nWebGPUPipelinePack',ctx);
 await api.compile(device,'pack',null,null,true,null,null);
 await new Promise(done=>setImmediate(done));
 const stats=window.__godotWebGPUPackStats;
 const reuse=mode==='on'||mode==='retry';
 assert.equal(stats.coveredSpecializations,Number(reuse));
 assert.equal(stats.trim_failed||0,Number(mode==='retry'));
 assert.equal(stats.failed,0);
 const [first,original,retry]=calls;
 assert.equal(first.desc.vertex.buffers[0].arrayStride,32);
 assert.equal(original.desc.vertex.buffers[0].arrayStride,16);
 assert.equal(first.desc.layout,original.desc.layout);
 for(const stage of ['vertex','fragment']){
  assert.equal(first.desc[stage].module===original.desc[stage].module,reuse);
  assert.equal(first.desc[stage].entryPoint,reuse?stages[stage].entryPoint:'main');
  if(retry)assert.equal(retry.desc[stage].module.desc.code,pack.modules[covered.desc[stage].module.m]);
 }
 if(retry)assert.equal(retry.desc.vertex.constants.label,7);
 const request=structuredClone(covered.desc);
 request.layout=device.createPipelineLayout({bindGroupLayouts:[device.createBindGroupLayout({entries:[]})]});
 for(const k of ['vertex','fragment'])request[k].module=device.createShaderModule({code:pack.modules[request[k].module.m]});
 assert.equal(await device.createRenderPipelineAsync(request),retry||first);
 assert.equal(calls.length,mode==='retry'?3:2);
}
for(const mode of ['on','off','constant','retry'])await exercise(mode);
const seam="return { 'waitForInitial': waitForInitial,";
const match=runInNewContext(src.replace(seam,"return { coveredSpecializations,")+ '\nWebGPUPipelinePack.coveredSpecializations',{});
for(const mutate of [d=>d.layout.p++,d=>d.vertex.module.m++,d=>d.vertex.entryPoint='other',d=>d.vertex.constants.label++,
 d=>d.fragment.targets[0].format='rgba8unorm',d=>d.primitive={cullMode:'back'},d=>delete d.fragment,d=>delete d.vertex.buffers]){
 const other=row(48);
 mutate(other.desc);
 assert.equal(match(pack,table,[other])[0],null);
}
for(const change of [t=>t.vertex.m=-1,t=>t.vertex.m=5,t=>delete t.fragment,t=>t.fragment.entryPoint='',t=>t.compute=t.vertex]){
 const bad=structuredClone(stages);change(bad);
 assert.equal(match(pack,{...table,pipelines:[bad]},[row(32)])[0],null);
}
const conflict={...stages,fragment:{m:0,entryPoint:'other'}};
const many={...pack,pipelines:[row(16),row(24),row(28)]};
for(const middle of [stages,conflict]){
 assert.equal(match(many,{...table,pipelines:[stages,middle,stages]},[row(32)])[0],middle===stages?stages:null);
}
console.log('PASS shared stages, distinct pipelines, exact matching, ambiguous tables, opt-out and native retry');
