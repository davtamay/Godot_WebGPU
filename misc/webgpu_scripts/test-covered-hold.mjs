import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
const api = new URL('./covered-ready.js',import.meta.url);
const source=readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js',import.meta.url),'utf8');
const from=source.indexOf('covered_frame: function (device, now)');
const to=source.indexOf('finish: function ()',from);
assert(from>0 && to>from);
function scene(enable=true,limit=5) {
 const device={},stats={compiled:55,reused:4},owner={stats,expected:55,requested:4};
 let now=100,n=0,box=true;
 const host={document:{hidden:false,getElementById:()=>box},performance:{now:()=>now},
  __godotWebGPUWarmOwners:new WeakMap([[device,owner]]),__godotWebGPUPackStats:stats,
  __godotWebGPUCompilesPending:0,__godotWebGPUPackPending:0,__godotWebGPUWarmPending:0};
 const stream={waiting:0};
 const world=vm.createContext({window:host,document:host.document,performance:host.performance,Module:{preinitializedWebGPUDevice:device},GodotWebGPUStream:stream});
 vm.runInContext(readFileSync(api,'utf8'),world);
 const hold=world.GodotWebGPUHold=vm.runInContext('({'+source.slice(from,to)+'})',world);
 Object.assign(hold,{ID:'box',timer:1,peak:0,shown_at:25,hold:0,compiles:0,seen_hold:false,clean_frames:0,one_time:0,GAP_MS:50,SMOOTH_FRAMES:20,FLIGHT_FRAMES:4,FIRST_HOLD_MS:2000,finish(){this.timer=0}});
 const sample=host.GodotCoveredFrames(limit,enable);
 function frame(stable=true) {now+=10;sample(device,1,n++,device,stable);hold.frame();}
 for(let i=0;i<4;i++)frame();
 function ticket(){sample(device,1,n++,device,true);}
 return {frame,ticket,hold,device,owner,stats,stream,host,check:()=>hold.covered_frame(device,now),advance:ms=>now+=ms,remove:()=>box=false};
}
const scenarios=[
 s=>s.hold.long=true,s=>s.hold.seen_hold=true,s=>s.hold.compiles=1,s=>s.hold.hold=1,
 s=>s.hold.timer=0,s=>s.owner.watch={},s=>s.host.document.hidden=true,s=>s.remove(),
 s=>s.stats.failed=1,s=>s.stats.trim_failed=1,s=>s.stats.compiled--,s=>s.owner.requested=0,
 s=>s.owner.expected=0,s=>s.host.__godotWebGPUPackStats={...s.stats},s=>s.host.__godotXRSession={},
 s=>s.host.__godotWebGPUWarmPending=1,s=>s.host.__godotWebGPUPackPending=1,
 s=>s.host.__godotWebGPUCompilesPending=1,s=>s.host.__godotWebGPUHoldPending=1,
 s=>s.stream.waiting=1,s=>s.advance(51),s=>s.advance(-1),s=>s.owner.coveredFrame=Infinity,
 s=>s.host.__godotWebGPUWarmOwners.delete(s.device),s=>s.frame(false)
];
for(const change of scenarios){
 const s=scene();s.ticket();change(s);assert.equal(s.check(),false,change.toString());
}
for(const s of [scene(false),scene(true,1),scene(true,4)]){s.ticket();assert.equal(s.check(),false);}
const a=scene();a.ticket();assert.equal(a.check(),true);assert.equal(a.check(),false);
const b=scene();for(let i=0;i<4;i++)b.frame();assert.equal(b.hold.timer,1);
b.frame();assert.equal(b.hold.timer,0);assert.equal(b.hold.clean_reveal,true);
const c=scene(false);for(let i=0;i<12;i++)c.frame();assert.equal(c.hold.timer,1);
c.advance(2001);for(let i=0;i<5;i++)c.frame();assert.equal(c.hold.timer,0);
const d=scene();d.frame();d.frame();d.frame(false);assert.equal(d.hold.clean_frames,0);
console.log('PASS '+scenarios.length+' denials, opt-in, one use, smooth frames, interruption and ordinary timeout');
