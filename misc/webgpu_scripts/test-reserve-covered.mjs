import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import assert from 'node:assert/strict';
const src=readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js',import.meta.url),'utf8');
const a=src.indexOf("const host = window['__godotPrimeFrames']");
const b=src.indexOf('// These are emdawnwebgpu port internals',a);
assert(a>0 && b>a);
function create({active=true,desktop=true,watch=false}={}){
 const state={normal:0,prime:0,actual:0};
 const original=()=>{state.normal++};
 const MainLoop={requestAnimationFrame:original,timingValue:1,runner:()=>{state.actual++}};
 const host=(device,run)=>{state.prime++;state.run=run;return true};
 host.warmBudget=()=>true;
 const startup={desktopQueue:desktop},device={},owner={watch,stats:{}};
 const window={__godotReserveCovered:active,__godotWebGPUStartup:startup,__godotWebGPUWarmOwners:new Map([[device,owner]]),__godotWebGPUPackStats:owner.stats,__godotPrimeFrames:host};
 const ctx={MainLoop,window,device,owner,startup,document:{hidden:false},GodotWebGPUHold:{timer:1,hold:7},GodotWebGPUStream:{waiting:false}};
 runInNewContext(src.slice(a,b),ctx);
 const poll=()=>MainLoop.requestAnimationFrame(MainLoop.runner);
 return Object.assign(state,{poll,ctx,original});
}
for(const active of [true,false]){
 const g=create({active});
 for(let i=0;i<32;i++)g.poll();
 assert.equal(g.prime,active?0:32);
 g.ctx.GodotWebGPUHold.hold=0;
 for(let i=0;i<12;i++){g.poll();if(active)g.run()}
 assert.equal(g.actual,active?12:0);
 for(let i=0;i<64;i++)g.poll();
 assert.equal(g.prime,32);
 assert.equal(g.ctx.MainLoop.requestAnimationFrame,g.original);
}
const stalled=create();for(let i=0;i<91;i++)stalled.poll();
assert.equal(stalled.prime,32);
assert.equal(stalled.ctx.MainLoop.requestAnimationFrame,stalled.original);
for(const edit of [
 c=>c.document.hidden=true,c=>c.window.__godotXRSession={},c=>c.owner.stats.failed=1,
 c=>c.GodotWebGPUHold.timer=0,c=>c.window.__godotWebGPUStartup={},c=>c.window.__godotWebGPUWarmOwners.clear(),
 c=>c.window.__godotPrimeFrames.warmBudget=()=>false,c=>c.GodotWebGPUStream.waiting=true
]){
 const g=create();g.ctx.GodotWebGPUHold.hold=0;g.poll();edit(g.ctx);g.run();
 assert.equal(g.actual,0);assert.equal(g.normal,1);
}
const phone=create({desktop:false});phone.poll();assert.equal(phone.prime,0);
const watch=create({watch:true});watch.poll();assert.equal(watch.prime,1);
console.log('PASS held callback budget, finite limit, ordinary path, watch, mobile and cancellation');
