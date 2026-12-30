import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const src=fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js',import.meta.url),'utf8');
const factory=vm.runInNewContext(src.slice(src.indexOf('function orderedDemand('),src.indexOf('function initialSchedule('))+'\norderedDemand');
const canonical=vm.runInNewContext(src.slice(src.indexOf('function canonical('),src.indexOf('function wrapMethod('))+'\ncanonical');
const pack={modules:['v','f'],bgls:[[{binding:0,visibility:1}]],pls:[[{g:0}]],pipelines:Array.from({length:94},(_,i)=>({
 kind:i===58?'compute':'render',desc:{layout:{p:0},vertex:{module:{m:0},constants:{'1':i}},
 fragment:{module:{m:1},targets:i===5?[{format:'rgba8unorm'}]:[{format:'rgb10a2unorm'}]}}
}))};
const raw=JSON.stringify(pack);
const order=Array.from({length:24},(_,i)=>i+70);
const base=createHash('sha256').update(raw).digest('hex');
const indices=new Map(pack.modules.map((k,i)=>[k,i]));
const frames=[],env={document:{hidden:false},navigator:{gpu:{getPreferredCanvasFormat:()=>'rgba8unorm'}},__godotWebGPUStartup:{poolSizes:[4,8]},requestAnimationFrame:f=>frames.push(f)};
const stats={},device={},sent=[];
const hint=Object.freeze({order:Object.freeze(order),count:94,canvas:'rgba8unorm',base,workers:4,cool:()=>true});
const go=overrides=>factory(env,device,Object.freeze({...hint,...overrides}),base,pack,canonical,indices,()=>true,(row,i)=>{sent.push(i);return Promise.resolve({})},stats);
for(const bad of [{workers:8},{base:'x'},{count:92},{order:[]},{order:Object.freeze([70,70])},{order:Object.freeze([58])},{order:Object.freeze([5])},{order:Object.freeze([95])}])assert.equal(go(bad),undefined);
const controller=go({});
env.__godotBeginOrderedDemand({});
assert.equal(frames.length,0);
env.__godotBeginOrderedDemand(device);
async function step(i){frames.shift()(i*16);await new Promise(ok=>setImmediate(ok))}
env.__godotWebGPUCompilesPending=1;
for(let i=0;i<12;i++)await step(i);
assert.equal(sent.length,0);
for(const i of order.slice(2)){
 const d=structuredClone(pack.pipelines[i].desc);
 const ref=new Map();
 ref.set(d.layout,'l'+JSON.stringify(pack.pls[d.layout.p].map(v=>canonical(pack.bgls[v.g],()=>undefined))));
 for(const k of ['vertex','fragment'])ref.set(d[k].module,'m'+indices.get(pack.modules[d[k].module.m]));
 const key='render'+JSON.stringify(canonical(d,v=>ref.get(v)));
 controller.demand(key+'bad');controller.demand(key);controller.demand(key);
}
assert.deepEqual(sent,order.slice(2));
env.__godotWebGPUCompilesPending=0;
env.document.hidden=true;
for(let i=12;i<24;i++)await step(i);
assert.equal(sent.length,22);
env.document.hidden=false;
for(let i=24;i<30;i++)await step(i);
assert.equal(sent.length,24);
assert.equal(stats.followDemand,22);
assert.equal(frames.length,0);
assert.equal(env.__godotBeginOrderedDemand,undefined);
console.log('PASS',stats);
