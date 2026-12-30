import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
import fs from 'node:fs';
const source=fs.readFileSync(new URL('../../platform/web/js/engine/pipeline_pack.js', import.meta.url),'utf8');
const end=source.lastIndexOf("return { 'waitForInitial'");
assert(end>0);
const {xrBatches,verifiedXRPack}=Function(source.slice(0,end)+'return {xrBatches,verifiedXRPack}; }());return WebGPUPipelinePack;')();
const setup=(count=4)=>{
 const owner={groups_started:0}, env={document:{hidden:false},__godotXRSession:{visibilityState:'visible'}};
 const active={value:true},issued=[],release=[];
 const groups=new Map([['g',Array.from({length:count},(_,i)=>i)]]);
 const load=xrBatches(env,owner,groups,index=>{
  issued.push(index);
  return new Promise(ok=>release.push(ok));
 },()=>{},()=>active.value);
 return {owner,env,issued,active,release,load};
};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test('trusted recording bytes, no degraded verification', async()=>{
 const text='compiled recording\n',digest=createHash('sha256').update(text).digest('hex');
 assert(await verifiedXRPack(text,digest,webcrypto.subtle));
 assert(!await verifiedXRPack(text+' ',digest,webcrypto.subtle));
 assert(!await verifiedXRPack(text,digest,undefined));
 assert(!await verifiedXRPack(text,'',webcrypto.subtle));
});
test('late request joins one batch and outstanding work stays bounded',async()=>{
 const t=setup(21);
 const a=t.load('g');
 assert.equal(a,t.load('g'));
 await tick();
 assert.equal(t.issued.length,12);
 t.release.splice(0).forEach(resolve=>resolve(true));
 await tick();
 assert.equal(t.issued.length,21);
 t.release.splice(0).forEach(resolve=>resolve(true));
 assert(await a);
 assert.equal(t.owner.groups_started,1);
 assert(!await t.load('absent'));
});
for(const reason of ['loss','abort','hidden','replacement','blur']){
 test('stop speculative submission on '+reason,async()=>{
  const t=setup();
  const abort=new AbortController();
  const a=t.load('g',abort.signal,true);
  await tick();
  assert.deepEqual(t.issued,[0]);
  if(reason==='loss')t.active.value=false;
  if(reason==='abort')abort.abort();
  if(reason==='hidden')t.env.document.hidden=true;
  if(reason==='replacement')t.env.__godotXRSession={visibilityState:'visible'};
  if(reason==='blur')t.env.__godotXRSession.visibilityState='visible-blurred';
  t.release[0](true);
  assert(!await a);
  assert.deepEqual(t.issued,[0]);
 });
}
test('no speculation without XR and failed compile cannot announce ready',async()=>{
 const t=setup(2);
 delete t.env.__godotXRSession;
 assert(!await t.load('g',null,true));
 assert.equal(t.issued.length,0);
 const a=t.load('g');
 await tick();
 t.release[0](true);t.release[1](false);
 assert(!await a);
});
