// Execute the actual worker. Include short reads, deliberate corruption,
// pack retries, invalid plans, changed offsets and stale pins.
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
const src=fs.readFileSync(new URL('../../platform/web/js/engine/preloader.js',import.meta.url),'utf8');
const worker=src.split('const STREAM_WORKER = ' + String.fromCharCode(96))[1].split(String.fromCharCode(96)+';')[0];
const digest=a=>createHash('sha256').update(a).digest('hex');
const file='https://localhost/game.pck';
async function run({bytes=Buffer.from('abcdefghijklmnopqrstuvwxyzA'),partSize=8,scene=21,slots=3,
  plan={},fault=-1,fullBad=false,pin=null,fail=false,retry=false}={}) {
  const chunks=[];
  for(let i=0;i<bytes.length;i+=partSize)chunks.push(bytes.subarray(i,i+partSize));
  const parts=chunks.map(digest);
  const first=(parts.length-2)*partSize;
  const selected=[bytes.subarray(first,scene),bytes.subarray(scene)];
  const hashes=selected.map(digest);
  const valid={v:1,bytes:bytes.length,scene,source:parts.slice(-2),hashes};
  if(pin)assert.deepEqual(pin,valid);
  const data={file,slots,parts,bytes:new Uint8Array(new SharedArrayBuffer(bytes.length)),
    state:new Int32Array(new SharedArrayBuffer(12)),start:4,scene,stall:10000,keep:0,
    sceneTail:plan?{...valid,...plan}:null};
  const messages=[],requests=[];
  const byHash=new Map([...chunks,...selected].map(chunk=>[file+'.'+digest(chunk)+'.pck',chunk]));
  let full=0;
  const fetch=async(url,init)=>{
    assert.equal(init.cache,undefined);
    requests.push({url,at:data.state[0]});
    if(url===file){
      full++;
      if(retry && full===1)return new Response(bytes.subarray(0,scene));
      return new Response(fullBad?Buffer.alloc(bytes.length):bytes);
    }
    const item=byHash.get(url);
    if(!item)throw Error('missing');
    if(fault>=0 && item===selected[fault])return fail?new Response('',{status:404}):new Response(Buffer.alloc(item.length));
    return new Response(item);
  };
  const ctx={fetch,AbortController,crypto:webcrypto,Uint8Array,clearTimeout,
    setTimeout:(fn,ms)=>setTimeout(fn,ms===10000?ms:0),
    postMessage:msg=>messages.push([msg.status,data.state[0]])};
  vm.runInNewContext(worker.replace('8 * 1024 * 1024',String(partSize)),ctx);
  await ctx.onmessage({data});
  if(!fullBad){
    assert.equal(data.state[1],1);
    assert.deepEqual(Buffer.from(data.bytes),bytes);
    assert.equal(messages.at(-1)[0],'complete');
  }else{
    assert.equal(data.state[1],2);
    assert.equal(data.state[0],fault===1?scene:first);
    assert.deepEqual(Buffer.from(data.bytes.slice(data.state[0])),Buffer.alloc(bytes.length-data.state[0]));
    assert.equal(messages.at(-1)[0],'failed');
  }
  const tailURL=file+'.'+hashes[1]+'.pck';
  for(const request of requests.filter(r=>r.url===tailURL))assert.equal(request.at,scene);
  return {messages,requests,full,parts:data.state[2]};
}
for(const slots of [1,2,3]){
  const t=await run({slots});
  assert.deepEqual(t.messages,[['start',8],['scene',21],['complete',27]]);
  assert.equal(t.full,0);
  assert.equal(t.parts,4);
  assert.equal(t.requests.length,4);
}
for(const fault of [0,1]){
  for(const fail of [false,true]){
    const t=await run({fault,fail});
    assert.equal(t.full,1);
    assert.equal(t.parts,0);
    assert.deepEqual(t.messages,[['start',8],['scene',21],['complete',27]]);
  }
  await run({fault,fullBad:true});
}
assert.equal((await run({fault:0,retry:true})).full,2);
for(const plan of [null,{source:[]},{v:2},{hashes:['0','1']},{bytes:26},{scene:20},{source:['a'.repeat(64),'b'.repeat(64)]}]){
  const t=await run({plan});
  assert.deepEqual(t.messages,[['start',8],['scene',24],['complete',27]]);
  assert.equal(t.full,0);
}
assert.equal((await run({scene:18})).messages[1][1],24);
assert.equal((await run({scene:19})).messages[1][1],19);
assert.equal((await run({bytes:Buffer.from('abcdefghijkl'),scene:5})).messages[1][1],5);
console.log('PASS split boundary, slot counts, missing/corrupt parts, truncation, verified retries and stale plan fallback');
if(process.argv[2]){
  const get=f=>fs.readFileSync(path.join(process.argv[2],f));
  const cfg=get('config.js').toString('utf8');
  const pin=JSON.parse(cfg.split('window.__godotSceneTail=')[1].split(';')[0]);
  const bytes=get('index.pck');
  const t=await run({bytes,pin,scene:pin.scene,partSize:8*1024*1024});
  for(const {url} of t.requests){
    const name=url.slice(file.length);
    assert.equal(digest(get('index.pck'+name)),name.split('.')[1]);
  }
  assert.equal(t.full,0);
  assert.equal(t.messages[1][1],pin.scene);
  console.log('PASS actual export',JSON.stringify(t.messages),'requests',t.requests.length);
}
