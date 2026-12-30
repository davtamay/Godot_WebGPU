import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const read=k=>readFileSync(new URL(k,import.meta.url),'utf8');
const U={STORAGE:128,INDIRECT:256,COPY_DST:8,UNIFORM:64};
const attach=vm.runInNewContext(read('anchored_indirect.js')+'\ngodotAnchoredIndirect',{GPUBufferUsage:U});
const code=read('anchored_indirect.wgsl');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const eye=[1,0,0,1,-1,0,0,1,0,1,0,1,0,-1,0,1,0,0,1,1,0,0,-1,1];
const buffers=[
 null,{size:480,usage:128},{size:480,usage:128},{size:40,usage:384},
 {size:64,usage:128},{size:40,usage:128},{size:480,usage:128},{size:20,usage:384},
];
let closed=0,writes=0,dispatches=0,submitted=0;
let reject=false;
const device={
 limits:{maxStorageBuffersPerShaderStage:8},
 lost:new Promise(()=>{}),
 queue:{writeBuffer(b,at,x){assert.equal(x.length,52);writes++;}, submit(){submitted++;}},
 createShaderModule(x){assert.equal(x.code,code);return {};},
 createComputePipelineAsync:async()=>({getBindGroupLayout(){return {};}}),
 createBuffer({size}){return {size,getMappedRange:()=>new ArrayBuffer(size),unmap(){},destroy(){closed++;}}},
 createBindGroup(d){assert.equal(d.entries.length,5);return {};},
 pushErrorScope(){},popErrorScope:async()=>reject?new Error('invalid'):null,
 createCommandEncoder(){return {beginComputePass:()=>({setPipeline(){},setBindGroup(){},dispatchWorkgroups(n){assert.equal(n,1);dispatches++;},end(){}}),finish(){return {};}}}
};
assert.equal(attach(null,x=>x,code),null);
const create=()=>attach(device,i=>buffers[i],code);
const f=create();
assert(!f.ready());
await settle();
assert(f.ready());
const add=(s,o,c,n=10,b=18)=>f.add(s,o,c,n,60,b,0,1,0,1,2,3);
for(const bad of [[0,2,3],[1,1,3],[1,4,3],[1,2,5],[1,2,3,2049],[1,2,3,10,4]])assert(!add(...bad));
assert(add(1,2,3));
assert(!add(1,2,3));
assert(add(1,6,7,10,0));
for(const bad of [[],[1,2,3],eye.slice(0,-1),[...eye,...eye,...eye],eye.map(x=>x*3)])assert(!f.run(JSON.stringify(bad)));
assert.equal(writes,0);
assert(!f.run(JSON.stringify(eye))); // Warmup always leaves direct draws in use.
await settle();
assert(f.run(JSON.stringify([...eye,...eye])));
assert.equal(f.stats.views,2);
assert.equal(dispatches,4);
assert.equal(submitted,2);
assert(!f.ready());
f.close(); f.close();
assert(f.failed());
assert.equal(closed,3);
const bad=create();
await settle();
reject=true;
assert(bad.add(1,2,3,10,60,18,0,1,0,1,2,3));
await settle();
assert(bad.failed());
bad.close();
console.log('PASS bridge validation, ownership, warmup, stereo union, invalid groups and release');

reject=false;
const cached=create();
await settle();
assert(cached.add(1,2,3,10,60,18,0,0,0,.1,.1,.1,0,0,0,.1,.1,.1));
assert(!cached.run(JSON.stringify(eye)));
await settle();
assert(cached.run(JSON.stringify(eye)));
assert.equal(cached.stats.dispatches,1);
assert.equal(cached.stats.skips,1);
const out=eye.slice();
out[3]=-1;
assert(cached.run(JSON.stringify(out)));
assert(cached.run(JSON.stringify(out)));
assert.equal(cached.stats.dispatches,2);
assert.equal(cached.stats.skips,2);
const partial=eye.slice();partial[3]=0;
assert(cached.run(JSON.stringify(partial)));
assert(cached.run(JSON.stringify(partial)));
assert.equal(cached.stats.dispatches,4);
assert(cached.run(JSON.stringify([...out,...eye])));
assert(cached.run(JSON.stringify([...out,...eye])));
assert.equal(cached.stats.dispatches,6);
assert(cached.run(JSON.stringify(eye)));
assert.equal(cached.stats.dispatches,7);
cached.close();
console.log("PASS cached full/empty, only complete outputs reused, edge and stereo forced refresh");
