// Run the shipping production closure with real SHA-256 and a mock WebGPU device.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash,webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';
const src=readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js',import.meta.url),'utf8');
const hash=data=>createHash('sha256').update(data).digest('hex');
function row(v){
 return {kind:'render',desc:{layout:{p:0},vertex:{entryPoint:'main',module:{m:0},constants:{'1':v}}}};
}
const header={version:1,engine:'a'.repeat(40),features:[],canvas:'bgra8unorm'};
const body={modules:['test source'],bgls:[[]],pls:[[{g:0}]],pipelines:[row(1)]};
const text=[header,body,{modules:[],pipelines:[null]}].map(v=>JSON.stringify(v)).join('\n');
const base=hash(text);
async function test(mode){
 const calls=[],device={features:new Set(),lost:new Promise(()=>{})};
 for(const n of ['createShaderModule','createBindGroupLayout','createPipelineLayout'])device[n]=desc=>({desc,label:''});
 for(const n of ['createRenderPipeline','createComputePipeline','createRenderPipelineAsync','createComputePipelineAsync']){
  device[n]=desc=>{
   const output={n,desc};calls.push(output);
   if(mode==='error' && calls.length===1)return Promise.reject(new Error('intentional'));
   return n.endsWith('Async')?Promise.resolve(output):output;
  };
 }
 const spec={v:1,base,count:1,rows:[row(2)]};
 if(mode==='duplicate')spec.rows=[row(1)];
 if(mode==='repeat')spec.rows.push(row(2));
 if(mode==='index')spec.rows[0].desc.vertex.module.m=1;
 if(mode==='layout')spec.rows[0].desc.layout.p=-1;
 if(mode==='auto')spec.rows[0].desc.layout='auto';
 if(mode==='extra')spec.rows[0].desc.unknown=true;
 if(mode==='count')spec.count=2;
 if(mode==='length')spec.rows=Array.from({length:17},(_,i)=>row(i+2));
 if(mode==='base')spec.base='0'.repeat(64);
 const data=JSON.stringify(spec);
 const window={location:{search:'?pack_groups=1&group_exact=1'+(mode==='record'?'&recordpipelines':'')},
  __godotWebGPUStartup:{desktopQueue:mode!=='phone',imageQueueOwner:new WeakSet(mode==='owner'?[]:[device])},
  __godotRenderGroups:{v:1,groups:{},base:mode==='stale'?'1'.repeat(64):base},
  document:{hidden:mode==='hidden'},crypto:webcrypto};
 if(mode!=='default')window.__godotCoveredDemand={data,sha:mode==='pin'?'a'.repeat(64):hash(data)};
 if(mode==='xr')window.__godotXRSession={};
 if(mode==='plan')window.__godotReadyPlan={};
 if(mode==='change')window.crypto={subtle:{async digest(k,b){
  if(b.length===data.length)window.__godotCoveredDemand=null;
  return webcrypto.subtle.digest(k,b);
 }}};
 const ctx={window,document:window.document,console:{log(){},warn(){}},performance,
  navigator:{gpu:{getPreferredCanvasFormat:()=>mode==='canvas'?'rgba8unorm':header.canvas}},
  URLSearchParams,TextEncoder,TextDecoder,fetch:async()=>new Response(text),setTimeout:(f,n)=>setTimeout(f,n).unref(),clearTimeout};
 const api=runInNewContext(src+'\nWebGPUPipelinePack',ctx);
 await api.compile(device,'pack',null,null,mode!=='xrpack',null,mode==='xrpack'?base:null);
 await new Promise(done=>setImmediate(done));
 const ok=mode==='on'||mode==='error';
 assert.equal(calls.length,ok?2:1,mode);
 const stats=window.__godotWebGPUPackStats;
 assert.equal(stats.coveredDemand||0,ok?1:0,mode);
 assert.equal(stats.failed,mode==='error'?1:0,mode);
 if(!ok)return;
 const layout=device.createPipelineLayout({bindGroupLayouts:[device.createBindGroupLayout({entries:[]})]});
 const module=device.createShaderModule({code:body.modules[0]});
 const request=await device.createRenderPipelineAsync({layout,vertex:{entryPoint:'main',module,constants:{1:2}}});
 assert.equal(window.__godotWebGPUWarmOwners.get(device).expected,2);
 assert.equal(calls.length,mode==='error'?3:2,mode);
 assert.equal(request,mode==='error'?calls[2]:calls[0],mode);
}
const modes=['on','error','default','duplicate','repeat','index','layout','auto','extra','count','length','base','stale','pin','owner','phone','canvas','plan','xr','xrpack','record','change','hidden'];
for(const mode of modes)await test(mode);
console.log('PASS',modes.length,'native lookup, fallback, original ordinals, invalid plans, recording, ownership, XR and phone cases');
