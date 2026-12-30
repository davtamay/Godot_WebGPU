import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source=fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js',import.meta.url),'utf8');
const body={modules:['compute source'],bgls:[[{binding:0,visibility:4,buffer:{type:'storage'}}]],pls:[[{g:0}]],pipelines:[{kind:'compute',desc:{layout:{p:0},compute:{module:{m:0},entryPoint:'main',constants:{m:7,p:3}}}}]};
const header={version:1,engine:'test',features:[],canvas:'bgra8unorm'};
function fixture(data=body,head=header,status=200,extra='',search=''){
    const window={__godotWebGPUStartup:{},location:{search}},calls=[],waiting=[],moduleCalls=[];
    let lose,blocked=true;
    const device={features:new Set(),lost:new Promise(r=>lose=r)};
    for(const name of ['createShaderModule','createBindGroupLayout','createPipelineLayout'])device[name]=desc=>({name,desc});
    device.createShaderModule=desc=>{
        const module={desc,label:desc.label===undefined?'':String(desc.label)};
        moduleCalls.push(module);return module;
    };
    for(const name of ['createRenderPipeline','createComputePipeline','createRenderPipelineAsync','createComputePipelineAsync'])device[name]=desc=>{
        const row={name,desc,pipeline:{name,desc}};calls.push(row);
        if(!name.endsWith('Async'))return row.pipeline;
        if(!blocked)return Promise.resolve(row.pipeline);
        return new Promise((resolve,reject)=>waiting.push({resolve:()=>resolve(row.pipeline),reject}));
    };
    const context={window,performance,console:{log(){},warn(){}},navigator:{gpu:{getPreferredCanvasFormat:()=> 'bgra8unorm'}},DecompressionStream,Response,URLSearchParams,
        fetch:async()=>new Response(data===null?'':JSON.stringify(head)+'\n'+JSON.stringify(data)+extra,{status})};
    vm.runInNewContext(source+'\nthis.Pack=WebGPUPipelinePack;',context);
    const descriptor=()=>({layout:device.createPipelineLayout({bindGroupLayouts:[device.createBindGroupLayout({entries:body.bgls[0]})]}),compute:{module:device.createShaderModule({code:body.modules[0]}),entryPoint:'main',constants:{m:7,p:3}}});
    return {context,window,device,calls,moduleCalls,descriptor,release(reject=false){blocked=false;for(const row of waiting.splice(0))reject?row.reject(new Error('preparation failed')):row.resolve();},lose};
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

// A third line replaces shaders by versions the exporter trimmed.
const drawBody={modules:['full vertex','full fragment','shared vertex'],bgls:body.bgls,pls:body.pls,pipelines:[
    {kind:'render',desc:{layout:{p:0},vertex:{module:{m:0},entryPoint:'main',constants:{0:5}},fragment:{module:{m:1},entryPoint:'main',constants:{0:5},targets:[]}}},
    {kind:'render',desc:{layout:{p:0},vertex:{module:{m:2},entryPoint:'main'},fragment:{module:{m:1},entryPoint:'main',constants:{0:6},targets:[]}}}]};
const trimLine='\n'+JSON.stringify({modules:['small vertex','small fragment','other fragment'],pipelines:[{vertex:{m:0,entryPoint:'v'},fragment:{m:1,entryPoint:'f'}},{fragment:{m:2,entryPoint:'g'}}]});
const draw=(x,vertex,value,first)=>({layout:x.device.createPipelineLayout({bindGroupLayouts:[x.device.createBindGroupLayout({entries:body.bgls[0]})]}),vertex:{module:x.device.createShaderModule({code:vertex}),entryPoint:'main',...(first?{constants:{0:value}}:{})},fragment:{module:x.device.createShaderModule({code:'full fragment'}),entryPoint:'main',constants:{0:value},targets:[]}});
const codeOf=(call,stage)=>call.desc[stage].module.desc.code;
{
    const t=fixture(drawBody,header,200,trimLine);await t.context.Pack.compile(t.device,'pack');
    assert.deepEqual(t.calls.map(c=>[codeOf(c,'vertex'),codeOf(c,'fragment'),c.desc.fragment.entryPoint]),[['small vertex','small fragment','f'],['shared vertex','other fragment','g']],'Trimmed stages replace the full ones, the rest stay');
    assert.deepEqual(JSON.parse(JSON.stringify(t.calls[0].desc.fragment.constants)),{},'Their constants are compiled in');
    const first=t.device.createRenderPipelineAsync(draw(t,'full vertex',5,true)),second=t.device.createRenderPipelineAsync(draw(t,'shared vertex',6,false));
    t.release();assert.equal(await first,t.calls[0].pipeline);assert.equal(await second,t.calls[1].pipeline);assert.equal(t.calls.length,2,'The requests for the full shaders get the trimmed pipelines');
    assert.ok(!t.moduleCalls.some(m=>/full/.test(m.desc.code)),'The browser never sees full code nothing uses');
    await t.device.createRenderPipelineAsync(draw(t,'full vertex',7,true));
    assert.deepEqual([codeOf(t.calls[2],'vertex'),codeOf(t.calls[2],'fragment')],['full vertex','full fragment'],'Settings the recording does not have get the full shaders');
    assert.equal(t.device.createRenderPipeline(draw(t,'full vertex',8,true)).desc.vertex.module.desc.code,'full vertex');
    const bad=fixture(drawBody,header,200,trimLine);await bad.context.Pack.compile(bad.device,'pack');
    const wanted=bad.device.createRenderPipelineAsync(draw(bad,'full vertex',5,true));bad.release(true);
    assert.equal((await wanted).desc.vertex.module.desc.code,'full vertex','A trimmed shader the browser rejects falls back to the full one');
    assert.equal(bad.window.__godotWebGPUPackStats.trim_failed,2);assert.equal(bad.window.__godotWebGPUPackStats.failed,0);
    for(const search of ['?notrim','?recordpipelines=prepare']){
        const full=fixture(drawBody,header,200,trimLine,search);await full.context.Pack.compile(full.device,'pack');
        assert.equal(codeOf(full.calls[0],'fragment'),'full fragment',search+' compiles what the engine asks for');
    }
}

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

const modules=fixture();await modules.context.Pack.compile(modules.device,'pack');
const preparedModule=modules.moduleCalls[0];
assert.notEqual(modules.device.createShaderModule({code:body.modules[0]}),preparedModule,'Pending module validation keeps the native path');
modules.release();await Promise.resolve();
assert.equal(modules.device.createShaderModule({code:body.modules[0]}),preparedModule,'Successful preparation validates the reused module');
assert.equal(modules.device.createShaderModule({code:body.modules[0],label:'',compilationHints:[]}),preparedModule);
assert.equal(modules.window.__godotWebGPUPackStats.modules_reused,2);
preparedModule.label='changed after creation';
assert.notEqual(modules.device.createShaderModule({code:body.modules[0]}),preparedModule,'A renamed cached module cannot satisfy an unnamed request');
preparedModule.label='';
for(const extra of [{label:'named'},{label:false},{compilationHints:[{entryPoint:'main'}]},{compilationHints:(function*(){})()},{futureMember:true}]){
    assert.notEqual(modules.device.createShaderModule({code:body.modules[0],...extra}),preparedModule,'Non-default descriptors keep their native path');
}
assert.notEqual(modules.device.createShaderModule({code:'different source'}),preparedModule);
const independent=fixture();await independent.context.Pack.compile(independent.device,'pack');
assert.notEqual(independent.device.createShaderModule({code:body.modules[0]}),preparedModule,'Modules never cross devices');
modules.release();independent.release();

const invalidModule=fixture();await invalidModule.context.Pack.compile(invalidModule.device,'pack');
invalidModule.release(true);await Promise.resolve();
assert.notEqual(invalidModule.device.createShaderModule({code:body.modules[0]}),invalidModule.moduleCalls[0],'Failed preparation cannot validate a reusable module');
const lostModule=fixture();await lostModule.context.Pack.compile(lostModule.device,'pack');
const originalLost=lostModule.moduleCalls[0];lostModule.lose({reason:'destroyed'});await Promise.resolve();
lostModule.release();await Promise.resolve();
assert.notEqual(lostModule.device.createShaderModule({code:body.modules[0]}),originalLost,'Late pipeline completion cannot resurrect lost-device cache entries');
const lostDownload=fixture();let deliver;
lostDownload.context.fetch=()=>new Promise(resolve=>deliver=resolve);
const downloading=lostDownload.context.Pack.compile(lostDownload.device,'pack');
lostDownload.lose({reason:'destroyed'});await Promise.resolve();
deliver(new Response(JSON.stringify(header)+'\n'+JSON.stringify(body)));await downloading;
assert.equal(lostDownload.moduleCalls.length,0,'A late download does not prepare work on a lost device');
assert.equal(lostDownload.window.__godotWebGPUPackPending,0);
// The engine starts after the pack is with the device, but not much later than without one.
const none=fixture();await none.context.Pack.ready(1e6);
const slow=fixture();let arrive;slow.context.setTimeout=(f,ms)=>ms<1000&&setTimeout(f,ms);slow.context.fetch=()=>new Promise(resolve=>arrive=resolve);
slow.context.Pack.compile(slow.device,'pack');
await slow.context.Pack.ready(20);assert.equal(slow.calls.length,0,'A pack that takes too long does not hold up the start');
const waited=slow.context.Pack.ready(500).then(()=>slow.calls.length);
arrive(new Response(JSON.stringify(header)+'\n'+JSON.stringify(body)));
assert.equal(await waited,1,'The start waits until the pipelines are submitted, not until they are compiled');slow.release();
// A pack the game no longer asks for only makes its start slower, so the console says so.
for(const [asked,warned] of [[1,true],[2,false],[0,false]]){
    const u=fixture(drawBody);const later=[],said=[];
    u.context.setTimeout=work=>later.push(work);u.context.console.warn=text=>said.push(text);
    await u.context.Pack.compile(u.device,'pack');
    const wanted=[draw(u,'full vertex',5,true),draw(u,'shared vertex',6,false)].slice(0,asked).map(d=>u.device.createRenderPipelineAsync(d));
    u.release();await Promise.all(wanted);await new Promise(r=>setTimeout(r));
    assert.equal(later.length,1);later[0]();
    assert.equal(u.window.__godotWebGPUPackStats.unused,2-asked);
    assert.equal(said.length===1&&/did not ask for 1 of the 2/.test(said[0]),warned);
}
console.log('PASS: pipeline and validated-module reuse, descriptor isolation, pending/error validation fallback, device loss, late download, auto-layout isolation and unavailable packs');
