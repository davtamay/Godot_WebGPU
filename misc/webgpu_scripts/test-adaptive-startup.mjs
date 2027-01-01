import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
const load = file => fs.readFileSync(new URL(file,import.meta.url),'utf8');
const source=['features','config','adaptive','engine'].map(f=>load('../../platform/web/js/engine/'+f+'.js')).join('\n');
const tick=()=>new Promise(r=>setImmediate(r));
const sha='a'.repeat(64);
function setup(){
 const data={modules:0,packs:0};
 const nav={hardwareConcurrency:24,deviceMemory:8,gpu:{}};
 const document={baseURI:'https://game.example/index.html',hidden:false};
 const host={document,location:{search:''},crossOriginIsolated:true,__godotImageOrder:{sha},localStorage:{getItem:()=>sha}};
 const scope={document,navigator:nav,window:host,URLSearchParams,URL,setTimeout,clearTimeout,performance:{getEntriesByName:()=>[{transferSize:0,decodedBodySize:10}]},Preloader:class{}};
 vm.runInNewContext(source+'\nthis.make=Engine;',scope);
 const engine=new scope.make({experimentalWebGPU:true,executable:'index',webgpuAdaptive:'vr',webgpuAdaptiveStartup:true,webgpuStreamParts:true,mainPackParts:[sha]});
 engine.init=()=>{data.modules++;return Promise.resolve()};
 engine.preloadMainPack=()=>{data.packs++;return Promise.resolve()};
 engine.start=()=>Promise.resolve(true);
 scope.GodotBackgroundDownload={prepare:()=>Promise.resolve()};
 return {host,engine,data,nav,scope};
}
test('repeat visit reuses one engine and one pack when start is requested',async()=>{
 const x=setup();
 x.engine.prepareCachedGame();x.engine.prepareCachedGame();
 await tick();
 assert.deepEqual(x.data,{modules:1,packs:1});
 assert.equal(await x.engine.startGame(),true);
 assert.deepEqual(x.data,{modules:1,packs:1});
});
test('changing the export during preparation aborts launch',async()=>{
 const x=setup();x.engine.prepareCachedGame();await tick();
 await assert.rejects(x.engine.startGame({executable:'other'}),/changed/);
});
const cases={
 isolated:x=>x.host.crossOriginIsolated=false,
 consent:x=>x.engine.config.webgpuAdaptiveStartup=false,
 absent:x=>x.host.localStorage.getItem=()=>null,
 storage:x=>x.host.localStorage.getItem=()=>{throw new Error('denied')},
 stamp:x=>x.host.__godotImageOrder.sha='b'.repeat(64),
 transfer:x=>x.scope.performance.getEntriesByName=()=>[{transferSize:100,decodedBodySize:100}],
 limited:x=>x.nav.hardwareConcurrency=8,ram:x=>x.nav.deviceMemory=4,
 metered:x=>x.nav.connection={saveData:true},slow:x=>x.nav.connection={effectiveType:'3g'},
 pending:x=>x.engine.delivery.ready=Promise.resolve('unknown'),
 vr:x=>x.engine.delivery.ready=Promise.resolve('supported'),
 session:x=>x.host.__godotXRSession={}, hidden:x=>x.host.document.hidden=true,
 recording:x=>x.host.location.search='?recordpipelines=1',override:x=>x.host.location.search='?no_cached_launch',
};
for(const [key,change] of Object.entries(cases))test('ordinary launch retained for '+key,async()=>{
 const x=setup();change(x);x.engine.prepareCachedGame();await tick();assert.deepEqual(x.data,{modules:0,packs:0});
});
test('no second launch when the click precedes the async decision',async()=>{
 const x=setup();x.engine.prepareCachedGame();await x.engine.startGame();await tick();
 assert.deepEqual(x.data,{modules:1,packs:1});
});
test('preserve explicit pools and limit expansion to the flat decision',async()=>{
 for(const [threads,immersive,want]of [[4,false,8],[6,false,6],[4,true,4]]){
  const x=setup();x.engine.config.godotPoolSize=threads;
  if(immersive)x.nav.xr={isSessionSupported:async()=>true};
  const e=new x.scope.make(x.engine.config);await e.delivery.select(e.config);
  assert.equal(e.config.godotPoolSize,want);
 }
});
test('v2 texture order requires bound file, scene, digest, parts and active device',async()=>{
 const start=source.indexOf('function orderRecordedImages');
 const end=source.indexOf('// Resolves to the WebGPU device',start);
 assert(start>0&&end>start);
 for(const fail of ['scene','parts','stamp','file','noOpt','changed','none']){
  const a=setup(),config=a.engine.config;
  Object.assign(config,{fileSizes:{'index.pck':4096},mainPackScene:3584,mainPackStart:1024,godotPoolSize:8,emscriptenPoolSize:12,requiresWebXR:false});
  const p={v:2,file:'index.pck',length:4096,scene:3584,parts:[sha],prefix:[],fallback:['res://.godot/imported/skin.etc2.ctex']};
  if(fail==='scene')p.scene--;if(fail==='parts')p.parts[0]='0'.repeat(64);
  if(fail==='file'){p.file='other';config.fileSizes.other=4096}
  if(fail==='noOpt')config.webgpuAdaptiveStartup=false;
  const data=JSON.stringify(p),digest=Buffer.from(await webcrypto.subtle.digest('SHA-256',new TextEncoder().encode(data))).toString('hex');
  const plan={data,sha:fail==='stamp'?sha:digest};
  const gpu={features:new Set(),adapterInfo:{architecture:'test'},limits:{maxBufferSize:536870912},lost:new Promise(()=>{})};
  const startup={imageHints:[]};
  Object.assign(a.host,{crypto:webcrypto,addEventListener(){},removeEventListener(){},__godotImageOrder:plan,__godotWebGPUStartup:startup});
  const order=Function('navigator','usePackParts',source.slice(start,end)+';return orderRecordedImages;')(a.nav,()=>true);
  const waiting=order(a.host,gpu,startup,config,new URLSearchParams('parallel_images=1&first_order=1'),plan);
  if(fail==='changed')a.host.__godotWebGPUStartup={};
  await waiting;assert.equal(!!startup.imageQueueOwner?.has(gpu),fail==='none',fail);
 }
});
test('an absent or invalid cover and a stale device cannot widen warmup',()=>{
 const gpu={},stats={},owner={expected:5,requested:2,stats};
 const env={__godotWebGPUStartup:{imageQueueOwner:new WeakSet([gpu]),desktopQueue:true,marks:{main_pack_complete:1}},
 __godotWebGPUWarmOwners:new WeakMap([[gpu,owner]]),__godotWebGPUPackStats:stats,document:{getElementById:()=>true}};
 vm.runInNewContext(load('./covered-ready.js'),{window:env});
 const permit=env.GodotCoveredBudget;
 assert(permit(gpu,true));assert(!permit(gpu,false));assert(!permit({},true));
 owner.watch={};assert(!permit(gpu,true));owner.watch=null;
 stats.failed=1;assert(!permit(gpu,true));stats.failed=0;
 env.document.getElementById=()=>null;assert(!permit(gpu,true));
});

test('compact pool opt-in shares one verified repeat launch',async()=>{
 for(const hardwareConcurrency of [8,12,15]){
  const x=setup();x.nav.hardwareConcurrency=hardwareConcurrency;
  x.engine.prepareCachedGame({allowCompactPool:true});
  x.engine.prepareCachedGame({allowCompactPool:true});
  await tick();
  assert.deepEqual(x.data,{modules:1,packs:1});
  assert.equal(await x.engine.startGame(),true);
  assert.deepEqual(x.data,{modules:1,packs:1});
 }
});
test('compact pool retains cache, transport, XR and memory gates',async()=>{
 const guarded={...cases,limited:x=>x.nav.hardwareConcurrency=7,cell:x=>x.nav.connection={type:'cellular'}};
 for(const [key,change]of Object.entries(guarded)){
  const x=setup();x.nav.hardwareConcurrency=8;change(x);
  x.engine.prepareCachedGame({allowCompactPool:true});await tick();
  assert.deepEqual(x.data,{modules:0,packs:0},key);
 }
});

for(const visit of ['first','cached']){
 test(visit+' launch prepares assets in parallel and waits for published host data',async()=>{
  const x=setup();
  let publish,reads=0,manifest;
  const ready=new Promise(resolve=>{publish=resolve}).then(value=>{manifest=value});
  x.engine.start=async()=>{reads++;return manifest.zones[0]};
  if(visit==='cached'){x.engine.prepareCachedGame();await tick()}
  const pending=x.engine.startGame({},ready);
  await tick();
  assert.deepEqual(x.data,{modules:1,packs:1});
  assert.equal(reads,0);
  publish({zones:['room']});
  assert.equal(await pending,'room');
  assert.equal(reads,1);
 });
 test(visit+' launch cannot enter main after a host load failure',async()=>{
  const x=setup();
  let starts=0;
  x.engine.start=async()=>{starts++};
  if(visit==='cached'){x.engine.prepareCachedGame();await tick()}
  const fault=new Error('manifest unavailable');
  await assert.rejects(x.engine.startGame({},Promise.reject(fault)),e=>e===fault);
  await tick();
  assert.equal(starts,0);
 });
}
test('host readiness cannot mask a rejected engine preparation or start early',async()=>{
 const x=setup();
 let starts=0;
 x.engine.start=async()=>{starts++};
 x.engine.init=async()=>{throw new Error('module failed')};
 await assert.rejects(x.engine.startGame({},new Promise(()=>{})),/module failed/);
 assert.equal(starts,0);
});

function transition() {
 const {host,scope}=setup();
 let time=840;
 scope.performance.now=()=>time;
 const group=host.__godotWebGPUPrepareGroup=()=>{throw Error('must not schedule work')};
 group.isPrepared=(name,count)=>name==='next'&&count===7;
 return {host,scope,group,create:scope.make.createWebGPUTransitionGuard,advance:ms=>{time+=ms}};
}
test('a joined transition pauses speculation for a bounded interval without changing pending work',()=>{
 const x=transition();
 x.host.__godotWebGPUCompilesPending=3;
 const guard=x.create('next',7,()=>true);
 assert.equal(guard(),true);
 x.advance(499);
 assert.equal(guard(),true);
 x.advance(1);
 assert.equal(guard(),false);
 assert.equal(x.host.__godotWebGPUCompilesPending,3);
 const short=x.create('next',7,()=>true,70);
 x.advance(70);
 assert.equal(short(),false);
});
test('guard admission requires positive coverage, matching preparation and a valid budget',()=>{
 const x=transition();
 for(const args of [['next',7,null],['next',7,()=>1],['next',7,()=>{throw Error()}],
     ['other',7,()=>true],['next',6,()=>true],['',7,()=>true],
     ...[0,-1,NaN,Infinity,501,'500'].map(ms=>['next',7,()=>true,ms])]){
  assert.equal(x.create(...args),null);
 }
 delete x.host.__godotWebGPUPrepareGroup;
 assert.equal(x.create('next',7,()=>true),null);
});
test('a guard cannot resume after observing cancellation, XR, hiding, lost ownership or invalid time',()=>{
 for(const why of ['cancel','xr','hidden','group','check','clock','not ready','throw']){
  const x=transition();
  let cover=true,ready=true;
  const check=x.group.isPrepared=()=>{if(ready===null)throw Error();return ready};
  const guard=x.create('next',7,()=>cover);
  if(why==='cancel')cover=false;
  if(why==='xr')x.host.__godotXRSession={};
  if(why==='hidden')x.host.document.hidden=true;
  if(why==='group')x.host.__godotWebGPUPrepareGroup=Object.assign(()=>true,{isPrepared:check});
  if(why==='check')x.group.isPrepared=()=>true;
  if(why==='clock')x.advance(-1);
  if(why==='not ready')ready=false;
  if(why==='throw')ready=null;
  assert.equal(guard(),false,why);
  cover=ready=true;
  x.host.document.hidden=false;
  delete x.host.__godotXRSession;
  x.host.__godotWebGPUPrepareGroup=x.group;
  x.group.isPrepared=check;
  x.advance(2);
  assert.equal(guard(),false,why);
 }
});

test('a longer recheck needs a prepared group and one outstanding compile on a visible flat screen',()=>{
 const {host,scope}=transition();
 const retry=scope.make.canRetryWebGPUTransition;
 host.__godotWebGPUCompilesPending=1;
 host.__godotWebGPUPackPending=0;
 assert.equal(retry('next',7),true);
 assert.equal(retry('other',7),false);
 assert.equal(retry('next',5),false);
 for(const [key,value] of [['__godotWebGPUCompilesPending',0],['__godotWebGPUCompilesPending',2],
   ['__godotWebGPUHoldPending',1],['__godotWebGPUPackPending',1],['__godotXRSession',{}],
   ['__godotWebGPUPrepareGroup',undefined],['__godotWebGPUPrepareGroup',{isPrepared:()=>1}],
   ['__godotWebGPUPrepareGroup',{isPrepared:()=>{throw Error()}}]]){
  const old=host[key];host[key]=value;
  assert.equal(retry('next',7),false);
  host[key]=old;
 }
 host.document.hidden=true;
 assert.equal(retry('next',7),false);
});

test('the optional retry window can catch a later frame without overriding readiness or the deadline',async()=>{
 const {preparedDuringWindup}=await import('./content_runtime/intent_gate.mjs');
 const {scope,host}=transition();
 host.__godotWebGPUPackPending=0;
 function replay(pending,readyAt) {
  host.__godotWebGPUCompilesPending=pending;
  const action={epoch:1,target:7,started:0,
   interruptible:scope.make.canRetryWebGPUTransition('next',7) ? .20 : .08};
  for(const time of [.036,.073,.110,.146,.183,.220,.256]){
   if(time>=readyAt)host.__godotWebGPUCompilesPending=0;
   const released=preparedDuringWindup(action,1,time,target=>target===7&&
    host.__godotWebGPUCompilesPending===0);
   if(released)return time;
  }
  return null;
 }
 assert.equal(replay(1,.074),.110);
 assert.equal(replay(1,.184),null);
 assert.equal(replay(2,.074),null);
 assert.equal(replay(1,Infinity),null);
});

for (const [variant,eligible] of Object.entries({screen:true,unsupported:true,absent:true,unknown:false,
  supported:false,active:false,record:false,reusable:false,compressed:false,small:false,cellular:false})) {
 test('worker compilation follows the settled adaptive selection '+variant, async()=>{
  const x=setup();
  x.scope.WebSplitEngine={isRecording:()=>variant==='record'};
  x.engine.config.requiresWebXR=true;
  if(variant==='reusable')x.engine.config.unloadAfterInit=false;
  if(variant==='compressed')x.engine.config.compression='gzip';
  if(variant==='small')x.nav.hardwareConcurrency=8;
  if(variant==='cellular')x.nav.connection={type:'cellular'};
  x.engine.delivery.ready=Promise.resolve(['unsupported','absent','unknown','supported','active'].includes(variant)?variant:'screen');
  let worker=false;
  x.engine.init=()=>{worker=x.engine.compileOnWorker===true;return Promise.resolve()};
  x.engine.prepareCachedGame({workerCompile:true,allowCompactPool:true});
  await tick();
  assert.equal(worker,eligible);
  assert(!x.engine.compileOnWorker);
 });
}
