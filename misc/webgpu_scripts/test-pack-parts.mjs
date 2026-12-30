// The shipping worker in a VM. Tiny blocks keep failure tests cheap.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
const src=fs.readFileSync(new URL('../../platform/web/js/engine/preloader.js',import.meta.url),'utf8');
const worker=src.split('const STREAM_WORKER = ' + String.fromCharCode(96))[1].split(String.fromCharCode(96)+';')[0].replace('8 * 1024 * 1024','8');
assert.ok(worker.includes('const partSize = 8;'));
const digest=a=>createHash('sha256').update(a).digest('hex');
const bytes=Buffer.from('abcdefghijklmnopqrstuvwxyzABCDE');
const chunks=[0,8,16,24].map(i=>bytes.subarray(i,i+8));
const parts=chunks.map(digest);
const file='https://localhost/game.pck';
async function run({fault=-1,replacement=bytes,provided=parts,capable=true,fail=false,slots}={}){
    const data={file,slots,parts:provided,bytes:new Uint8Array(new SharedArrayBuffer(bytes.length)),state:new Int32Array(new SharedArrayBuffer(8)),start:4,scene:12,stall:10000,keep:0};
    const messages=[],requests=[];
    const fetch=async(url,init)=>{
        assert.equal(init.cache,undefined);
        requests.push(url);
        if(url===file) return new Response(replacement,{status:200});
        const index=parts.findIndex(v=>url===file+'.'+v+'.pck');
        assert.ok(index>=0);
        if(index===fault)return fail?new Response('',{status:404}):new Response(new Uint8Array(chunks[index].length));
        return new Response(chunks[index]);
    };
    const context={AbortController,crypto:capable?webcrypto:null,fetch,setTimeout:(fn,n)=>setTimeout(fn,n===10000?10000:0),clearTimeout,
        postMessage:m=>messages.push(m),Uint8Array};
    if(!capable)delete context.crypto;
    vm.runInNewContext(worker,context);
    const done=context.onmessage({data});
    const firstWave=requests.length;
    await done;
    return {messages,requests,firstWave,result:Buffer.from(data.bytes),written:data.state[0],status:data.state[1]};
}
for(const test of [{},{fault:0},{fault:3,fail:true},{capable:false},{provided:null},{provided:['bogus']}]){
    const x=await run(test);
    assert.deepEqual(x.result,bytes);
    assert.deepEqual(x.messages.map(m=>m.status),test.capable===false||test.provided!==undefined?['start','complete']:['start','scene','complete']);
    assert.equal(x.status,1);
    assert.equal(x.requests.includes(file),Object.keys(test).length>0);
}
for (const slots of [1,2,3,0,100,-1,"1"]) {
    const x=await run({slots});
    assert.equal(x.firstWave,slots===1||slots===2?slots:3);
    assert.deepEqual(x.result,bytes);
    assert.equal(x.status,1);
}
const bad=await run({fault:3,replacement:Buffer.alloc(bytes.length)});
assert.equal(bad.status,2);
assert.equal(bad.written,24);
assert.ok(bad.messages.at(-1).invalid);
assert.deepEqual(bad.result.subarray(24),Buffer.alloc(7));
const changed=await run({provided:parts.map((v,i)=>i===2?digest('something changed'):v),fault:2});
assert.equal(changed.status,2);
assert.equal(changed.written,16);
console.log('PASS: ordered publication, full fallback, feature-off, tamper, changed data and no mixed tail');
