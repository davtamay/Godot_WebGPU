// Exercise the actual part worker and the page-level handoff in isolation.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { setTimeout as wait } from 'node:timers/promises';
const code = name => readFileSync(new URL('../../platform/web/js/engine/' + name + '.js', import.meta.url), 'utf8');
const tick = String.fromCharCode(96);
const worker = code('preloader').split('const STREAM_WORKER = ' + tick)[1].split(tick + ';')[0].replace('8 * 1024 * 1024','8');
const file = 'index.pck';
const raw = Buffer.from('abcdefghijklmnopqrstuvwxyzABCDE');
const pieces = [0,8,16,24].map(i => raw.subarray(i,i+8));
const parts = pieces.map(b => createHash('sha256').update(b).digest('hex'));
for (const leadParts of [1,2,undefined]) for (const broken of [false,true]) {
 const limit=leadParts||2;
 const calls=[], messages=[];
 const env={AbortController,crypto:webcrypto,Uint8Array,setTimeout,clearTimeout,
  postMessage:m=>messages.push(m.status),
  fetch:async url=>{
   calls.push(url);
   if(url===file) return new Response(raw);
   const i=parts.findIndex(h=>url===file+'.'+h+'.pck');
   assert(i>=0);
   return new Response(broken && !i ? Buffer.alloc(8) : pieces[i]);
  }};
 runInNewContext(worker,env);
 const data={file,parts,leadParts,hold:true,bytes:new Uint8Array(new SharedArrayBuffer(raw.length)),
  state:new Int32Array(new SharedArrayBuffer(12)),start:6,scene:21,stall:1500,keep:0};
 const done=env.onmessage({data});
 for(let i=0;i<100 && data.state[0]!==8*limit;i++) await wait(4);
 assert.equal(calls.length,limit);
 assert.equal(data.state[0],broken?0:8*limit);
 assert.deepEqual(messages,broken?[]:['start']);
 env.onmessage({data:'resume'});
 await done;
 assert.deepEqual(Buffer.from(data.bytes),raw);
 assert.equal(data.state[1],1);
 assert.equal(calls.includes(file),broken);
}
const src=code('engine');
const fn=src.slice(src.indexOf('let sceneLead ='),src.indexOf('/**',src.indexOf('function prepareSceneLead(')));
function setup(){
 const calls=[];
 const config={executable:'index',experimentalWebGPU:true,webgpuAdaptiveStartup:true,webgpuStreamParts:true,
  mainPackStart:10,mainPackScene:20*1024*1024,mainPackParts:[...parts],fileSizes:{[file]:31*1024*1024}};
 const env={initPromise:null,URL,URLSearchParams,performance,SharedArrayBuffer,Worker:class {},
  window:{location:new URL('https://example.test/base/'),__godotWebGPUStartup:{},isSecureContext:true,crossOriginIsolated:true,crypto:webcrypto},
  navigator:{gpu:{},hardwareConcurrency:8,deviceMemory:8,connection:{}},document:{hidden:false},WebSplitEngine:{isRecording:()=>false},
  setTimeout:cb=>{env.expire=cb;},clearTimeout(){},
  preloader:{preloadedFiles:[],observeStream(){calls.push('observe')},preloadStreamed(){calls.push('fallback')}},
  Preloader:class {
   preloadStreamed(...args){
    const job=args.at(-1);
    env.job=job;
    this.preloadedFiles=['verified'];
    job.worker={terminate(){calls.push('end')},postMessage:m=>calls.push(m)};
    job.status={loaded:13};
    return new Promise((res,rej)=>{env.finish=res;env.fail=rej});
   }
  }};
 runInNewContext(fn,env);
 return {env,config,calls};
}
for(const op of ['ok','xr','changed','disabled','slots','expired','blocked','invalid']){
 const {env,config,calls}=setup();
 assert(env.prepareSceneLead(config));
 assert(!env.prepareSceneLead(config));
 if(op==='changed')config.mainPackParts[2]=parts[0];
 if(op==='xr')env.window.__godotXRSession={};
 if(op==='expired')env.expire();
 const take=env.takeSceneLead(config,file,op!=='disabled',op==='slots'?1:3);
 if(!['ok','blocked','invalid'].includes(op)){
  assert.equal(take,null);
  assert.deepEqual(calls,['end']);
  continue;
 }
 assert.deepEqual(calls,['observe','resume']);
 if(op==='ok'){
  env.finish();await take;
  assert.deepEqual(env.preloader.preloadedFiles,['verified']);
 }else{
  env.job.blocked=op==='blocked';env.fail(Error('unavailable'));
  if(op==='invalid')await assert.rejects(take,/unavailable/);
  else await take;
  assert.equal(calls.includes('fallback'),op==='blocked');
 }
 assert.equal(env.takeSceneLead(config,file,true,3),null);
}
for(const change of [e=>e.navigator.connection.saveData=true,e=>e.navigator.deviceMemory=4,
 e=>e.document.hidden=true,e=>e.navigator.connection.type='cellular',e=>e.window.location.search='?no_scene_lead',
 (e,c)=>c.executable='https://elsewhere.test/foreign',(e,c)=>c.mainPackParts[0]='bad']){
 const {env,config}=setup();change(env,config);assert.equal(env.prepareSceneLead(config),false);
}
console.log('Scene lead worker, admission, progress, identity, fallback and cancellation passed.');

// Adopt before the first byte is ready. The extra reads can finish first,
// but never expose a hole or advance the scene signal through a bad part.
for(const leadParts of [1,2])for(const slots of [1,2,3])for(const corrupt of [false,true]){
 let release;
 const gate=new Promise(resolve=>release=resolve);
 const calls=[],statuses=[];
 const env={AbortController,crypto:webcrypto,Uint8Array,setTimeout,clearTimeout,
  postMessage:m=>statuses.push(m.status),
  fetch:async url=>{
   if(url===file){calls.push('fallback');return new Response(raw)}
   const i=parts.findIndex(h=>url===file+'.'+h+'.pck');
   assert(i>=0);calls.push(i);
   if(i===0)await gate;
   return new Response(i===1&&corrupt?Buffer.alloc(8):pieces[i]);
  }};
 runInNewContext(worker,env);
 const data={file,parts,slots,leadParts,hold:true,bytes:new Uint8Array(new SharedArrayBuffer(raw.length)),
  state:new Int32Array(new SharedArrayBuffer(12)),start:6,scene:21,stall:1500,keep:0};
 const done=env.onmessage({data});
 assert.equal(calls.length,Math.min(slots,leadParts));
 env.onmessage({data:'ignored'});
 assert.equal(calls.length,Math.min(slots,leadParts));
 env.onmessage({data:'resume'});env.onmessage({data:'resume'});
 await wait(4);
 assert.deepEqual(calls,Array.from({length:slots},(_,i)=>i));
 assert.equal(data.state[0],0);
 assert.deepEqual(statuses,[]);
 release();await done;
 assert.equal(new Set(calls).size,calls.length);
 assert.equal(calls.includes('fallback'),corrupt);
 assert.deepEqual(Buffer.from(data.bytes),raw);
 assert.equal(data.state[1],1);
 assert.equal(statuses.filter(x=>x==='start').length,1);
 assert.equal(statuses.at(-1),'complete');
}
console.log('PASS adoption in flight, bounded reads, duplicate resume, ordered verification and corruption fallback');
