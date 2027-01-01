import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import test from 'node:test';

const source=fs.readFileSync(new URL('../../platform/web/js/engine/startup.js',import.meta.url),'utf8');
const bytes=Uint8Array.of(0,97,115,109,1,0,0,0);
const origin='https://example.test';
function fixture(mode='ok'){
 const events=new EventTarget();
 Object.assign(events,{crossOriginIsolated:true,isSecureContext:true});
 const stats={created:0,revoked:0,terminated:0,started:0,loads:0};
 let blob;
 class Url extends URL {
  static createObjectURL(b){blob=b;stats.created++;return 'blob:local'}
  static revokeObjectURL(fn){assert.equal(fn,'blob:local');stats.revoked++}
 }
 class Worker {
  constructor(){if(mode==='blocked')throw Error('blocked')}
  terminate(){stats.terminated++}
  async postMessage(data){
   if(mode==='deadline'||mode==='hide')return;
   if(mode==='error')return this.onerror({preventDefault(){}});
   if(mode==='decode')return this.onmessageerror();
   if(mode==='invalid')return this.onmessage({data:123});
   const ctx={WebAssembly,postMessage:value=>this.onmessage({data:value}),fetch:async(href,opt)=>{
    stats.loads++;
    assert.equal(href,origin+'/index.wasm');
    assert.equal(opt.mode,'same-origin');assert.equal(opt.redirect,'error');
    if(mode==='network')throw Error('offline');
    const headers={'content-type':mode==='mime'?'text/plain':'application/wasm','content-length':mode==='length'?'7':'8'};
    if(mode==='encoded'){headers['content-encoding']='br';headers['content-length']='11'}
    const r=new Response(mode==='bad'?bytes.slice(1):bytes,{headers,status:mode==='status'?404:200});
    Object.defineProperty(r,'url',{value:mode==='redirect'?origin+'/other.wasm':href});return r;
   }};
   vm.runInNewContext(await blob.text(),ctx);
   await ctx.onmessage({data});
  }
 }
 const ctx={URL:Url,location:{origin},document:{baseURI:origin+'/app.html'},window:events,Worker,Blob,WebAssembly,Response,performance,
  setTimeout:(f,ms)=>setTimeout(f,mode==='deadline'?1:ms),clearTimeout,
  WebSplitEngine:{instantiated:()=>Promise.resolve()},
  Godot:options=>new Promise(resolve=>{stats.started++;options.instantiateWasm({},(instance,compiled)=>{
   assert(instance instanceof WebAssembly.Instance);assert(compiled instanceof WebAssembly.Module);
   resolve({initFS:async()=>{}});
  })})};
 const api=vm.runInNewContext(source+'\nWebGPUStartup',ctx);
 api.begin(true);
 return {api,events,stats};
}
for(const mode of ['ok','encoded','status','length','mime','redirect','bad','network','invalid','error','blocked','decode','deadline','hide']){
 test('launch worker '+mode,async()=>{
  const {api,events,stats}=fixture(mode);
  const job=api.compileLaunch('index.wasm',bytes.length);
  const success=mode==='ok'||mode==='encoded';
  const result=api.init({unloadAfterInit:true,getModuleConfig:()=>({})},'index',
    job.then(m=>m||new Response(bytes,{headers:{'content-type':'application/wasm'}})),
    Promise.resolve(null),null,null,true);
  if(mode==='hide')events.dispatchEvent(new Event('pagehide'));
  await result;
  assert.equal(api.metrics.worker_compile,success?'ready':'fallback');
  assert.equal(stats.started,1);
  assert.equal(stats.revoked,1);
  assert.equal(stats.terminated,mode==='blocked'?0:1);
  assert.equal((await job) instanceof WebAssembly.Module,success);
  if(success)assert.equal(stats.loads,1);
 });
}
test('avoid unsafe or ambiguous URLs and sizes',()=>{
 const {api,stats,events}=fixture();
 for(const file of ['https://other.example/index.wasm','file:///tmp/index.wasm','https://a@example.test/x','x#foo']){
  assert.equal(api.compileLaunch(file,8),null);
 }
 for(const n of [-1,0,NaN,Infinity])assert.equal(api.compileLaunch('index.wasm',n),null);
 events.crossOriginIsolated=false;assert.equal(api.compileLaunch('index.wasm',8),null);
 assert.equal(stats.created,0);
});
