// CPU only. Run directly in the kit or pass ENGINE_JS, ENGINE_DIR, PACK_JS
// environment variables for testing unmerged sources. Optional EXPORT_DIR
// checks the deployed launcher includes those exact sources and opts in.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {webcrypto,createHash} from 'node:crypto';
const root=resolve(process.env.ENGINE_DIR||fileURLToPath(new URL('../../platform/web/js/engine/',import.meta.url)));
const read=file=>readFileSync(file,'utf8').replace(/\r\n/g,'\n');
const loader=read(process.env.ENGINE_JS||join(root,'engine.js'));
const pack=read(process.env.PACK_JS||join(root,'pipeline_pack.js'));
const source=['features','config','adaptive'].map(f=>read(join(root,f+'.js'))).concat(loader).join('\n');
if(process.env.EXPORT_DIR)test('deployed launcher matches the tested engine and opts in',()=>{
 const js=read(join(process.env.EXPORT_DIR,'index.js'));
 for(const s of [loader,pack])assert.equal(js.split(s.trim()).length,2);
 assert.match(read(join(process.env.EXPORT_DIR,'config.js')),/__godotPrefetchCovered\s*=\s*true/);
});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const hash=s=>createHash('sha256').update(s).digest('hex');
const sha='a'.repeat(64);
const row=v=>({kind:'render',desc:{layout:{p:0},vertex:{entryPoint:'main',module:{m:0},constants:{'1':v}}}});
const text=[{version:1,engine:'a'.repeat(40),features:[],canvas:'bgra8unorm'},
 {modules:['source'],bgls:[[]],pls:[[{g:0}]],pipelines:[row(1)]},{modules:[],pipelines:[null]}].map(v=>JSON.stringify(v)).join('\n');
const base=hash(text),data=JSON.stringify({v:1,base,count:1,rows:[row(2)]});
function fixture(mode=''){
 const calls=[],fetches=[],compiles=[];
 let lose,resume,reject;
 const delayed=new Promise((resolve,fail)=>{resume=resolve;reject=fail});
 const device={features:new Set(),lost:new Promise(r=>lose=r)};
 for(const k of ['createShaderModule','createBindGroupLayout','createPipelineLayout']) device[k]=desc=>({desc,label:''});
 for(const k of ['createRenderPipeline','createComputePipeline','createRenderPipelineAsync','createComputePipelineAsync'])device[k]=desc=>{
  calls.push(desc);return k.endsWith('Async')?Promise.resolve({desc}):{desc};
 };
 let release;
 const gate=new Promise(r=>release=r);
 const navigator={hardwareConcurrency:24,deviceMemory:8,gpu:{getPreferredCanvasFormat:()=> 'bgra8unorm',
  requestAdapter:async()=>({features:new Set(),requestDevice:()=>gate})}};
 const document={hidden:false,baseURI:'https://example.org/index.html'};
 const window={crypto:webcrypto,document,crossOriginIsolated:true,localStorage:{getItem:()=>sha},
  location:{search:'?pack_focus=1&pack_groups=1&group_exact=1'},
  __godotWebGPUStartup:{desktopQueue:true,imageQueueOwner:new WeakSet([device])},
  __godotImageOrder:{sha},__godotPrefetchCovered:true,__godotCoveredDemand:{data,sha:hash(data)},
  __godotRenderGroups:{v:1,base,groups:{}}};
 class Preloader{
  setCompression(){} setProgressFunc(){} loadPromise(){return Promise.resolve()}
  async fetchFile(url){
   fetches.push(url);
   if(fetches.length===1&&mode==='late')await delayed;
   if(fetches.length===1&&mode==='cancel')throw new Error('cancelled');
   return new TextEncoder().encode(fetches.length===1&&mode==='bad'?'invalid\n{}':text);
  }
 }
 const ctx={window,document,navigator,URL,URLSearchParams,TextEncoder,TextDecoder,clearTimeout,
  console:{warn(){},log(){}},setTimeout:(f,n)=>setTimeout(f,n).unref(),requestAnimationFrame(){},
  performance:{now:()=>performance.now(),getEntriesByName:()=>[{transferSize:0,decodedBodySize:10}]},
  WebSplitEngine:{isRecording:()=>false},GodotBackgroundDownload:{prepare:async()=>{}},Preloader,
  WebGPUStartup:{begin(){},mark(){},init:async(config,path,bytes,pending)=>{await pending;return {}}}};
 const api=runInNewContext(pack+'\nWebGPUPipelinePack',{...ctx});
 ctx.WebGPUPipelinePack={readBoot:api.readBoot,share(){},compile(...args){
  compiles.push({url:args[1],ahead:args[5],done:api.compile(...args)});
 }};
 const Engine=runInNewContext(source+'\nEngine',ctx);
 const engine=new Engine({experimentalWebGPU:true,executable:'index',webgpuAdaptive:'vr',
  webgpuAdaptiveStartup:true,webgpuStreamParts:true,mainPackParts:[sha],pipelinePack:'base'});
 engine.preloadMainPack=async()=>{};engine.start=async()=>true;
 return {engine,window,navigator,ctx,calls,fetches,compiles,lose,resume,reject,release:(value=device)=>release(value)};
}
for(const mode of ['warm','cancel','bad','switch','invalid pin','stale base','opt out','early click']){
 test('flat launch '+mode,async()=>{
  const f=fixture(mode);
  if(mode==='opt out')f.window.__godotPrefetchCovered=false;
  f.engine.prepareCachedGame();f.engine.prepareCachedGame();
  const early=mode==='early click'?f.engine.startGame():null;
  await tick();
  const ahead=!['opt out','early click'].includes(mode);
  assert.deepEqual(f.fetches,ahead?['base']:[]);
  assert.equal(f.compiles.length,0);
  if(mode==='switch')f.engine.config.pipelinePack='other';
  if(mode==='invalid pin')f.window.__godotCoveredDemand.sha=sha;
  if(mode==='stale base')f.window.__godotRenderGroups.base=sha;
  f.release();
  assert.equal(await (early||f.engine.startGame()),true);
  assert.equal(f.compiles.length,1);
  assert.equal(!!f.compiles[0].ahead,ahead&&mode!=='switch');
  await f.compiles[0].done;await tick();
  assert.deepEqual(f.fetches,mode==='switch'?['base','other']:['cancel','bad'].includes(mode)?['base','base']:['base']);
  assert.equal(f.calls.length,['invalid pin','stale base'].includes(mode)?1:2);
 });
}
const off={
 hidden:f=>f.window.document.hidden=true,session:f=>f.window.__godotXRSession={},
 recording:f=>f.window.location.search+='&recordpipelines=1',notrim:f=>f.window.location.search+='&notrim',
 nofocus:f=>f.window.location.search='',existingPlan:f=>f.window.__webgpuFirstRender={},
 missing:f=>delete f.window.__godotCoveredDemand,absent:f=>f.engine.config.pipelinePack='',
 nonboolean:f=>f.window.__godotPrefetchCovered='true',cold:f=>f.window.localStorage.getItem=()=>null,
 transfer:f=>f.ctx.performance.getEntriesByName=()=>[{transferSize:9,decodedBodySize:10}],
 metered:f=>f.navigator.connection={saveData:true},lowcpu:f=>f.navigator.hardwareConcurrency=8,
 lowmem:f=>f.navigator.deviceMemory=4,immersive:f=>f.engine.delivery.ready=Promise.resolve('supported'),
 unknown:f=>f.engine.delivery.ready=Promise.resolve('unknown'),disabled:f=>f.window.location.search+='&no_cached_launch'
};
for(const [name,change] of Object.entries(off))test('skip speculative fetch for '+name,async()=>{
 const f=fixture();change(f);f.engine.prepareCachedGame();await tick();assert.deepEqual(f.fetches,[]);
});
test('device lost during parse wait does not submit work',async()=>{
 const f=fixture('late');f.engine.prepareCachedGame();await tick();
 f.release();await tick();assert.equal(f.compiles.length,1);
 f.lose();await tick();f.resume();await f.compiles[0].done;
 assert.deepEqual(f.fetches,['base']);assert.equal(f.calls.length,0);
});
test('loss and cancellation together cannot submit to the retired device',async t=>{
 const f=fixture('late');f.engine.prepareCachedGame();await tick();
 f.release();await tick();f.lose();await tick();
 f.reject(new Error('cancelled after loss'));await f.compiles[0].done;
 assert.equal(f.calls.length,0);
 if(f.fetches.length>1)t.diagnostic('Redundant fallback fetch after device loss');
 assert.ok(f.fetches.length<=2);
});
test('WebGL fallback neither waits for nor consumes an orphaned download',async()=>{
 const f=fixture('late');f.window.document.createElement=()=>({getContext:k=>k==='webgl2'?{}:null});
 f.engine.prepareCachedGame();await tick();assert.deepEqual(f.fetches,['base']);
 f.release(null);assert.equal(await f.engine.startGame(),true);
 f.reject(new Error('cancelled after fallback'));await tick();
 assert.deepEqual(f.fetches,['base']);assert.equal(f.compiles.length,0);
});
test('pipeline URL switch does not wait on abandoned preflight',async()=>{
 const f=fixture('late');f.engine.prepareCachedGame();await tick();
 f.engine.config.pipelinePack='other';f.release();await f.engine.startGame();
 await f.compiles[0].done;f.reject(new Error('cancelled after URL change'));await tick();
 assert.deepEqual(f.fetches,['base','other']);assert.equal(f.calls.length,2);
});
test('aborted preflight after device acquisition retries once on live device',async()=>{
 const f=fixture('late');f.engine.prepareCachedGame();await tick();
 f.release();await tick();assert.equal(f.compiles.length,1);assert.deepEqual(f.fetches,['base']);
 f.reject(new Error('cancelled'));await f.compiles[0].done;
 assert.deepEqual(f.fetches,['base','base']);assert.equal(f.calls.length,2);
});
test('changed export still rejects a prepared start',async()=>{
 const f=fixture();f.engine.prepareCachedGame();await tick();
 f.window.__godotImageOrder.sha='b'.repeat(64);
 await assert.rejects(f.engine.startGame(),/export changed/);
 f.release();await tick();await f.compiles[0].done;
});
