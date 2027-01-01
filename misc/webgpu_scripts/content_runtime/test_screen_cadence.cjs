// Run the exact scheduler snippet through normal, late, XR and stopped callbacks.
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const path=require('node:path');
const source=fs.readFileSync(path.resolve(__dirname,'../../../platform/web/js/libs/library_godot_webgpu.js'),'utf8');
const begin=source.indexOf("const screenBudget = window['godotScreenBudget'];");
const end=source.indexOf("const host = window['__godotPrimeFrames'];",begin);
assert(begin>=0 && end>begin);
const script=source.slice(begin,end);
const policy="\nwindow.godotCoveredScreen=()=>primed&&!live&&!lost&&!paused&&!done&&!loading&&current===0&&generation===1&&\n !document.hidden&&!window.__godotXRSession&&!by('veil').hidden&&window.vixEngine.getWebDeliveryProfile().godotWorkers<=4;\nwindow.godotScreenBudget=()=>live&&current===0&&!paused&&!lost&&!done&&!loading&&window.vixEngine.getWebDeliveryProfile().godotWorkers<=4;\n";
function check(options={},src=script) {
 const queue=[],seen=[];
 let now=0;
 const runner=ts=>seen.push(ts);
 const original=f=>queue.push(f);
 const env={window:{godotScreenBudget:()=>!env.suspended},MainLoop:{timingValue:1,runner,requestAnimationFrame:original},document:{hidden:false},performance:{now:()=>now},GodotWebXR:{session:null},...options};
 vm.runInNewContext(src,env);
 const push=(fn=runner)=>env.MainLoop.requestAnimationFrame(fn);
 const step=(ts,t=ts)=>{now=t;assert.equal(queue.length,1);queue.shift()(ts)};
 return {env,push,step,seen,queue,original};
}
const off=check({window:{}});
assert.equal(off.env.MainLoop.requestAnimationFrame,off.original);
for(const hz of [60,90,120]){
 const t=check();t.push();
 for(let i=0;i<hz;i++){
  const count=t.seen.length;t.step(1000*i/hz);
  if(count!==t.seen.length)t.push();
 }
 assert.ok(t.seen.length>=30&&t.seen.length<=41);
}
const t=check();t.push();t.step(0);t.push();t.step(17);assert.deepEqual(t.seen,[0]);t.step(34);t.push();t.step(99);assert.deepEqual(t.seen,[0,34,99]);
for(const mutate of [x=>x.document.hidden=true,x=>x.MainLoop.timingValue=2,x=>x.window.__godotXRSession={},x=>x.GodotWebXR.session={},x=>x.suspended=true]){
 const x=check();x.push();x.step(0);x.push();mutate(x.env);x.step(10);x.push();x.step(13);assert.deepEqual(x.seen,[0,10,13]);
}
const x=check();x.push();x.step(0);x.push(()=>x.seen.push(999));x.step(2);assert.deepEqual(x.seen,[0,999]);
const host={window:{vixEngine:{getWebDeliveryProfile:()=>({driver:'webgpu',godotWorkers:4,xrCompatible:false})}},live:true,current:0,paused:false,lost:false,done:false,loading:null,pending:()=>false};
vm.runInNewContext(policy,host);const yes=host.window.godotScreenBudget;
assert.equal(yes(),true);
for(const [k,val] of Object.entries({live:false,current:1,paused:true,lost:true,loading:{}})){
 const temp=host[k];host[k]=val;assert.equal(yes(),false,k);host[k]=temp;
}
host.window.vixEngine.getWebDeliveryProfile=()=>({driver:'webgpu',godotWorkers:8});assert.equal(yes(),false);
const marker="godot_js_webgpu_loading_shown: ";
const compile=source.indexOf(marker);
assert(compile>0);
const predicate=source.slice(compile+marker.length,source.indexOf('\n\t},',compile)+3);
const view={hidden:false};
Object.assign(host,{live:false,primed:true,generation:1,document:{hidden:false},by:()=>view,
  GodotWebGPUHold:{timer:0},GodotWebGPUStream:{waiting:false}});
const shown=vm.runInContext('('+predicate+')', host);
assert.equal(shown(),0);
host.window.vixEngine.getWebDeliveryProfile=()=>({driver:'webgpu',godotWorkers:4});
assert.equal(shown(),1);
for(const [k,v] of Object.entries({primed:false,loading:{},live:true,paused:true,lost:true,generation:2,current:1,done:true})){
 const old=host[k];host[k]=v;assert.equal(shown(),0,k);host[k]=old;
}
host.window.__godotXRSession={};assert.equal(shown(),0);delete host.window.__godotXRSession;
view.hidden=true;assert.equal(shown(),0);
host.GodotWebGPUStream.waiting=true;assert.equal(shown(),1);host.GodotWebGPUStream.waiting=false;
host.GodotWebGPUHold.timer=1;host.window.__godotPrimeFrames={warmBudget:()=>true};assert.equal(shown(),2);
host.GodotWebGPUHold.timer=0;delete host.window.godotCoveredScreen;
assert.equal(shown(),0);
console.log('PASS host handoff, original hold, desktop pump and release');
console.log('PASS 60/90/120 Hz, inactive, hidden, late, XR, pause, transitions, high worker counts');

{
 const x=check(),control=x.env.window.godotScreenCadence;
 assert.equal(control.pressured(),false);
 x.push();x.step(1);x.push();x.step(57);
 assert.equal(control.pressured(),true);
 // Give required work a finite deadline even under continued pressure.
 assert.equal(control.admit(0,55),false);
 assert.equal(control.admit(55,55),true);
 assert.equal(control.admit(-1,55),true);
 assert.equal(control.admit(5,NaN),true);
 for(let i=1;i<=12;i++){x.push();x.step(57+i*33)}
 assert.equal(control.pressured(),false);
 control.setThermalPressure(true);
 assert.equal(control.admit(8,10),false);
 assert.equal(control.admit(10,10),true);
 x.env.window.__godotXRSession={};
 assert.equal(control.admit(0,55),true);
 x.env.window.__godotXRSession=null;
 control.setThermalPressure(false);
 assert.equal(control.pressured(),false);
 assert.equal(control.snapshot().deferred,2);
}
{
 const x=check(),control=x.env.window.godotScreenCadence;
 x.push();x.step(10);x.push();x.step(20);x.step(33,36);x.push();x.step(490);
 assert.deepEqual(x.seen,[10,33,490]);
 assert.equal(control.snapshot().highest,26);
 assert.equal(control.pressured(),false);
}
console.log('PASS sustained pressure and recovery, platform heat, deadlines, XR bypass, suspension');

// Stable 120 Hz panels should not request a thermally expensive 40 fps.
for (const hz of [60, 90, 120]) {
 const x=check();x.push();
 for(let j=0;j<hz*10;j++){
  const n=x.seen.length;x.step(j*1000/hz);
  if(x.seen.length!==n)x.push();
 }
 assert.equal(x.seen.length,300);
}
{
 const x=check();
 x.push();x.step(0);x.push();x.step(53,69);x.push();x.step(86,87);
 assert.deepEqual(x.seen,[0,53,86]);
 assert.equal(x.env.window.godotScreenCadence.snapshot().recovered,1);
}
console.log('PASS high refresh pacing and delayed callback recovery');

// A single hitch must retain the normal recovery path. A cluster of
// deadline misses suppresses one early catch-up, never an on-time frame.
for (const [n,expected] of [[1,false],[4,false],[5,true]]) {
 const t=check();
 t.push();t.step(0);
 for(let i=1;i<=n;i++){t.push();t.step(55*i-10,55*i)}
 t.push();t.step(55*n+23,55*n+24);
 assert.equal(t.seen.length,n+(expected?1:2));
 assert.equal(t.env.window.godotScreenCadence.snapshot().spaced,expected?1:0);
 if(expected){
  t.step(55*n+50,55*n+41);
  assert.equal(t.seen.length,n+2);
  t.env.window.__godotXRSession={};t.push();t.step(55*n+55,55*n+49);
  assert.equal(t.seen.length,n+3);
  t.env.window.__godotXRSession=null;t.push();t.step(55*n+72);
  t.push();t.step(55*n+105,55*n+96);
  assert.equal(t.seen.length,n+5);
 }
}
console.log('PASS repeated deadline misses, recovery, XR and clock reset');

for (const late of [true,false]){
 const t=check();t.push();t.step(0);
 for(let i=1;i<=5;i++){t.push();t.step(55*i-10,55*i)}
 t.push();
 if(late)t.step(282,300.5);
 else {t.step(281,290);t.step(298,299)}
 assert.equal(t.seen.length,7);
 assert.equal(t.env.window.godotScreenCadence.snapshot().spaced,0);
}
console.log('PASS no additional spacing after a late or skipped callback');

// Two long intervals and one healthy dispatch leave the burst score at 5.
// Its presentation stamp trails the CPU by 10 ms, so 24 ms can look due.
for (const [n,gap,wait] of [[1,24,false],[2,23.9,false],[2,24,true],[2,25.9,true],[2,26,false]]) {
 const t=check();
 t.push();t.step(0);
 for(let i=1;i<=n;i++){t.push();t.step(i*55)}
 const base=n*55+35;
 t.push();t.step(base-10,base);
 t.push();t.step(base+gap-1,base+gap);
 assert.equal(t.seen.length,n+3-Number(wait));
 assert.equal(t.env.window.godotScreenCadence.snapshot().spaced,Number(wait));
 if(wait){t.step(base+34,base+35);assert.equal(t.seen.length,n+3)}
}
console.log('PASS bounded recovery near the 25 ms fallback during a burst');


// A recovered burst can use one real callback early, with CPU, thermal
// and frequency limits. The first two healthy frames must be complete.
for(const [n,healthy,hot,cpu,gap,expected] of [
 [3,2,false,0,17,false],[4,1,false,0,17,false],[4,2,true,0,17,false],
 [4,2,false,17,18,false],[4,2,false,0,16,false],[4,2,false,0,17,true],
 [4,2,false,0,23,true],[4,2,false,0,25,false]
]){
 const t=check(),control=t.env.window.godotScreenCadence;
 t.push();t.step(0);
 for(let i=1;i<=n;i++){t.push();t.step(i*55)}
 for(let i=1;i<=healthy;i++){t.push();t.step(n*55+33*i)}
 const base=n*55+33*healthy;
 control.setThermalPressure(hot);
 // Move the schedule clock forward by the work done on the last frame.
 if(cpu)t.env.performance.now=()=>base+cpu;
 t.push();if(cpu)t.env.performance.now=()=>base+gap;
 t.step(base+gap);
 assert.equal(control.snapshot().advanced,Number(expected));
 assert.equal(t.seen.length,n+healthy+1+Number(expected));
 if(expected){
  t.push();t.step(base+gap+17);
  assert.equal(control.snapshot().advanced,1);
  assert.equal(t.seen.length,n+healthy+2);
  t.step(base+gap+34);
  assert.equal(t.seen.length,n+healthy+3);
 }
}
console.log('PASS limited early callback, CPU and thermal headroom and recovery bound');

// A second recovery within 200 ms requires real CPU and delivery headroom.
for(const [age,cpu,heat,pass] of [[1,8,false,true],[5,8,false,false],[-1,8,false,false],
 [1,12,false,false],[1,8,true,false]]){
 const t=check(),control=t.env.window.godotScreenCadence;
 for(const now of [0,55,110,165,220,253,286,303,358,391,424]){t.push();t.step(now)}
 assert.equal(control.snapshot().advanced,1);
 control.setThermalPressure(heat);
 t.env.performance.now=()=>424+cpu;t.push();
 t.env.performance.now=()=>441;t.step(441-age,441);
 assert.equal(control.snapshot().advanced,pass?2:1);
 if(pass)t.push();
 t.env.performance.now=()=>475;t.step(475);
 assert.equal(t.seen.at(-1),475);
}
console.log('PASS recovery cooldown, timestamp, remaining CPU time and thermal opt-out');
