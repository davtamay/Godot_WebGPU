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

test('demand wakes the paced submission and takes ownership from an aborted hint',async()=>{
 const t=setup(6),abort=new AbortController();
 const a=t.load('g',abort.signal,true);
 await tick();
 assert.deepEqual(t.issued,[0]);
 assert.equal(t.load('g'),a);
 abort.abort();
 await tick();
 assert.deepEqual(t.issued,[0,1,2,3,4,5]);
 assert.equal(t.owner.groups_started,1);
 assert.equal(t.owner.xr_promoted,1);
 t.release.forEach(done=>done(true));
 assert(await a);
});
test('a canceled hint resumes from rows already verified on the same device',async()=>{
 const t=setup(4),abort=new AbortController();
 const a=t.load('g',abort.signal,true);
 await tick();abort.abort();t.release[0](true);
 assert(!await a);
 const demand=t.load('g');
 await tick();
 assert.deepEqual(t.issued,[0,1,2,3]);
 t.release.forEach(done=>done(true));
 assert(await demand);
 assert(await t.load('g'));
 assert.equal(t.issued.length,4);
 t.active.value=false;
 assert(!await t.load('g'));
});
test('failed row retries without duplicating successful siblings',async()=>{
 const t=setup(3);
 const a=t.load('g');await tick();
 t.release.forEach((done,i)=>done(i!==1));
 assert(!await a);
 const demand=t.load('g');await tick();
 assert.deepEqual(t.issued,[0,1,2,1]);
 t.release.at(-1)(true);
 assert(await demand);
});
test('a replaced session cannot validate old readiness or duplicate a running row',async()=>{
 const t=setup(3);
 const a=t.load('g',null,true);
 await tick();
 t.env.__godotXRSession={visibilityState:'visible'};
 const demand=t.load('g');await tick();
 assert.notEqual(a,demand);
 assert.deepEqual(t.issued,[0,1,2]);
 t.release.forEach(done=>done(true));
 assert(!await a);
 assert(await demand);
 t.env.document.hidden=true;
 assert(!await t.load('g'));
});
test('one shared limit across groups, urgent crossing gets first available slots',async()=>{
 const owner={groups_started:0},env={document:{hidden:false},__godotXRSession:{visibilityState:'visible'}};
 const indices=n=>Array.from({length:15},(_,i)=>i+n);
 const groups=new Map([['hint',indices(0)],['urgent',indices(100)]]);
 const issued=[],release=[];
 let peak=0,outstanding=0;
 const load=xrBatches(env,owner,groups,i=>{
  peak=Math.max(peak,++outstanding);
  issued.push(i);
  return new Promise(ok=>release.push(()=>{outstanding--;ok(true)}));
 },()=>{},()=>true);
 const hint=load('hint',undefined,true);
 await tick();
 const demand=load('urgent');
 await tick();
 assert.equal(issued.length,12);
 assert.equal(issued[0],0);
 await new Promise(resolve=>setTimeout(resolve,22));
 release.splice(0).forEach(f=>f());
 await tick();
 assert.deepEqual(issued.slice(1),indices(100));
 release.splice(0).forEach(f=>f());
 assert(await demand);
 assert.equal(load('hint'),hint);
 await tick();release.splice(0).forEach(f=>f());
 await tick();release.splice(0).forEach(f=>f());
 assert(await hint);
 assert.equal(peak,12);
 assert.equal(outstanding,0);
});
