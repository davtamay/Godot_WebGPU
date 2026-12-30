import {representations} from './http_representations.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {brotliCompressSync,brotliDecompressSync} from 'node:zlib';

const key='assets/part.pck';
const sha=b=>createHash('sha256').update(b).digest('hex');
const body=Buffer.alloc(8192,12);
const br=brotliCompressSync(body);
const index={[key]:{size:body.length,sha256:sha(body),encoded:br.length,br:sha(br)}};
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'representation-test-'));
const file=path.join(dir,sha(br)+'.br');
const manifest=path.join(dir,'representations.json');
fs.writeFileSync(file,br);
fs.writeFileSync(manifest,JSON.stringify(index));
const select=representations(dir,k=>k===key?body:null);
const request=(encoding='br',other={},method='GET')=>({method,headers:{'accept-encoding':encoding,...other}});

test('authorized full responses preserve existing policy and decoded bytes',()=>{
    for(const method of ['HEAD','GET']){
        const h={Vary:'Origin','Cache-Control':'private, max-age=60','Content-Type':'application/wasm',
            'Cross-Origin-Opener-Policy':'same-origin','content-length':body.length};
        const got=select(key,request('gzip, br',{},method),h);
        assert.deepEqual(brotliDecompressSync(got),body);
        assert.deepEqual(h,{'content-length':br.length,'Content-Encoding':'br',Vary:'Origin, Accept-Encoding',
            'Cache-Control':'private, max-age=60','Content-Type':'application/wasm','Cross-Origin-Opener-Policy':'same-origin'});
    }
});
test('bypass ranges and identity requests, including q=0 overrides',()=>{
    const h={};
    for(const r of [request('br',{range:'bytes=0-14'}),request('br',{'if-range':'x'}),request('gzip'),
        request('br;q=0, *;q=1'),request('br;q=0.2,identity;q=1'),request('br;q=wrong'),request('br',{},'POST')]){
        assert.equal(select(key,r,h),null);
    }
    assert.deepEqual(h,{Vary:'Accept-Encoding'});
    assert.equal(select('missing',request(),h),null);
});
test('preserve validators, no-transform, preexisting content and range headers',()=>{
    for(const h of [{'Content-Encoding':'gzip'},{'Cache-Control':'private,no-transform'},
        {'Content-Range':'bytes 1-2/20'},{etag:'"test"'},{digest:'abc'}]){
        const before={...h};
        assert.equal(select(key,request(),h),null);
        assert.deepEqual(before,h);
    }
});
test('fail closed when manifest or either representation is stale',()=>{
    assert.throws(()=>representations(dir,()=>Buffer.alloc(body.length,1)));
    const stale=Buffer.from(br);
    stale[1]^=2;
    fs.writeFileSync(file,stale);
    assert.throws(()=>representations(dir,()=>body));
    fs.writeFileSync(manifest,JSON.stringify({'../outside':index[key]}));
    assert.throws(()=>representations(dir,()=>body));
    fs.unlinkSync(file);
    fs.unlinkSync(manifest);
    fs.rmdirSync(dir);
});
