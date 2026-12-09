import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js',import.meta.url),'utf8');
const body={modules:['compute source'],bgls:[[{binding:0,visibility:4,buffer:{type:'storage'}}]],pls:[[{g:0}]],pipelines:[{kind:'compute',desc:{layout:{p:0},compute:{module:{m:0},entryPoint:'main',constants:{m:7,p:3}}}}]};
const header={version:1,engine:'test',features:[],canvas:'bgra8unorm'};
function fixture(data=body,head=header,status=200){
    const window={__godotWebGPUStartup:{}},calls=[],waiting=[];
    let lose,blocked=true;
    const device={features:new Set(),lost:new Promise(r=>lose=r)};
    for(const name of ['createShaderModule','createBindGroupLayout','createPipelineLayout'])device[name]=desc=>({name,desc});
    for(const name of ['createRenderPipeline','createComputePipeline','createRenderPipelineAsync','createComputePipelineAsync'])device[name]=desc=>{
        const row={name,desc,pipeline:{name,desc}};calls.push(row);
        if(!name.endsWith('Async'))return row.pipeline;
        if(!blocked)return Promise.resolve(row.pipeline);
        return new Promise((resolve,reject)=>waiting.push({resolve:()=>resolve(row.pipeline),reject}));
    };
    const context={window,performance,console:{log(){},warn(){}},navigator:{gpu:{getPreferredCanvasFormat:()=> 'bgra8unorm'}},DecompressionStream,Response,
        fetch:async()=>new Response(data===null?'':JSON.stringify(head)+'\n'+JSON.stringify(data),{status})};
    vm.runInNewContext(source+'\nthis.Pack=WebGPUPipelinePack;',context);
    const descriptor=()=>({layout:device.createPipelineLayout({bindGroupLayouts:[device.createBindGroupLayout({entries:body.bgls[0]})]}),compute:{module:device.createShaderModule({code:body.modules[0]}),entryPoint:'main',constants:{m:7,p:3}}});
    return {context,window,device,calls,descriptor,release(reject=false){blocked=false;for(const row of waiting.splice(0))reject?row.reject(new Error('preparation failed')):row.resolve();},lose};
}
const f=fixture();await f.context.Pack.compile(f.device,'pack');
assert.equal(f.calls.length,1);assert.equal(f.window.__godotWebGPUPackPending,1);
assert.deepEqual(JSON.parse(JSON.stringify(f.calls[0].desc.compute.constants)),{m:7,p:3},'Constants are not object references');
const desc=f.descriptor();const joined=f.device.createComputePipelineAsync(desc);
assert.equal(f.calls.length,1,'A concurrent engine request joins the prepared promise');
f.release();const pipeline=await joined;
assert.equal(pipeline,f.calls[0].pipeline);assert.equal(f.window.__godotWebGPUPackPending,0);
assert.equal(await f.device.createComputePipelineAsync(f.descriptor()),pipeline,'A later request reuses the retained pipeline');
assert.equal(f.window.__godotWebGPUPackStats.sync_reused,0,'Async reuse is separate from synchronous cache hits');
assert.equal(f.device.createComputePipeline(f.descriptor()),pipeline,'Completed preparation also serves synchronous requests');
assert.equal(f.window.__godotWebGPUPackStats.sync_reused,1);
assert.equal(f.calls.length,1);assert.equal(f.window.__godotWebGPUPackStats.reused,3);
const timing=f.window.__godotWebGPUPipelineTimings[0];
assert.equal(timing.requests,3);assert.equal(timing.index,0);
assert.ok(timing.start_ms<=timing.submitted_ms && timing.submitted_ms<=timing.first_request_ms && timing.first_request_ms<=timing.end_ms);
assert.equal(timing.elapsed_ms,timing.end_ms-timing.start_ms);
assert.equal(f.window.__godotWebGPUStartup.pipeline_preparation,f.window.__godotWebGPUPackStats);
assert.equal(f.window.__godotWebGPUPackStats.slowest[0],timing);
await f.device.createComputePipelineAsync({...desc,compute:{...desc.compute,constants:{m:8,p:3}}});
assert.equal(f.calls.length,2,'Different specialization constants compile separately');
f.lose({reason:'destroyed'});await Promise.resolve();
await f.device.createComputePipelineAsync(desc);assert.equal(f.calls.length,3,'Device loss clears prepared entries');

const failed=fixture();await failed.context.Pack.compile(failed.device,'pack');
const fallback=failed.device.createComputePipelineAsync(failed.descriptor());failed.release(true);
const recovered=await fallback;assert.equal(failed.calls.length,2);assert.equal(recovered,failed.calls[1].pipeline);
assert.equal(failed.window.__godotWebGPUPackPending,0);assert.equal(failed.window.__godotWebGPUPackStats.failed,1);
assert.match(failed.window.__godotWebGPUPipelineTimings[0].error,/preparation failed/);
assert.equal(failed.window.__godotWebGPUPipelineTimings[0].requests,1);

const sync=fixture();await sync.context.Pack.compile(sync.device,'pack');
sync.device.createComputePipeline(sync.descriptor());assert.equal(sync.calls.length,2,'Unfinished preparation cannot block a synchronous API');sync.release();await Promise.resolve();
assert.equal(sync.window.__godotWebGPUPackStats.sync_reused,0,'A real synchronous compile must not be counted as cache reuse');

const autoBody=structuredClone(body);autoBody.pipelines[0].desc.layout='auto';
const auto=fixture(autoBody);await auto.context.Pack.compile(auto.device,'pack');auto.release();await Promise.resolve();
await auto.device.createComputePipelineAsync({...auto.descriptor(),layout:'auto'});
assert.equal(auto.calls.length,2,'Auto layouts are never shared with another pipeline request');

for(const [data,head,status] of [[null,header,404],[body,{...header,features:['shader-f16']},200],[{...body,pipelines:[]},header,200]]){
    const x=fixture(data,head,status);await x.context.Pack.compile(x.device,'pack');assert.equal(x.window.__godotWebGPUPackPending,0,'Unavailable/incompatible/empty packs settle without hanging startup');
}
const manyBody=structuredClone(body);
manyBody.pipelines=Array.from({length:12},(_,i)=>({...structuredClone(body.pipelines[0]),desc:{...structuredClone(body.pipelines[0].desc),compute:{...structuredClone(body.pipelines[0].desc.compute),constants:{m:i,p:3}}}}));
const many=fixture(manyBody);await many.context.Pack.compile(many.device,'pack');
assert.equal(many.calls.length,12,'Diagnostics preserve parallel submission');
many.release();await Promise.resolve();
assert.equal(many.window.__godotWebGPUPipelineTimings.length,12);
assert.equal(many.window.__godotWebGPUPackStats.slowest.length,8,'Startup summary stays bounded');
assert.equal(many.window.__godotWebGPUPackPending,0);
console.log('PASS: pending/completed/synchronous reuse, explicit-layout equivalence, constants, failure fallback, device loss, auto-layout isolation and unavailable packs');
