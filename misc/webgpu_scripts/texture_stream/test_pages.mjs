// CPU observer for compressed, square power-of-two textures from from_ctex.py.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {webcrypto} from 'node:crypto';
const [root,pinPath,sourcePath] = process.argv.slice(2);
const src = readFileSync(sourcePath);
const pin = JSON.parse(readFileSync(pinPath));
const read = name => readFileSync(join(root,name));
const {width,height,variants} = JSON.parse(read(pin.url));
assert.equal(width,height);
assert.equal(variants.length,1);
assert(width>=512 && Number.isInteger(Math.log2(width)));
const levels = [];
let offset=52;
for(let w=width;w>0;w>>=1) {
    const size = Math.max(w,4)**2 * (src.readUInt32LE(48) === 30 ? 0.5 : 1);
    levels.push(src.subarray(offset,offset+size));
    offset+=size;
}
assert.equal(offset,src.length);
const tail=Math.log2(width/128);
let fail=false,broken=false,uploads=0,live=0,scopes=0,waiting,frame;
const expected=i=>levels.slice(i).reduce((sum,part)=>sum+part.length,0);
const device={
    lost:new Promise(()=>{}),
    limits:{maxTextureDimension2D:4096},
    features:new Set(['bc','etc2','astc'].map(k=>'texture-compression-'+k)),
    pushErrorScope(){scopes++},
    popErrorScope(){scopes--;return Promise.resolve(fail?'mock validation':null)},
    createTexture(desc){
        const bias=levels.length-desc.mipLevelCount;
        assert.equal(desc.size[0],width>>bias);
        assert.equal(desc.usage,7);
        live++;
        let closed=false;
        return {bias,levels:levels.slice(bias).map(v=>Buffer.alloc(v.length)),
            destroy(){assert(!closed);closed=true;live--},
            createView(){return this},
            verify(){assert(!closed);assert.deepEqual(this.levels,levels.slice(this.bias))}
        };
    },
    createCommandEncoder(){
        return {copyTextureToTexture(a,b,n){
            assert.equal(a.texture.bias+a.mipLevel,b.texture.bias+b.mipLevel);
            assert.equal(n[0],Math.max(4,width>>(a.texture.bias+a.mipLevel)));
            a.texture.levels[a.mipLevel].copy(b.texture.levels[b.mipLevel]);
        },finish(){return {}}}
    },
    queue:{submit(){},writeTexture(dst,bytes,layout,size){
        const target=dst.texture.levels[dst.mipLevel];
        assert.equal(bytes.length,layout.bytesPerRow*size[1]/4);
        assert.equal(bytes.length<=65536,true);
        target.set(bytes,dst.origin[1]/4*layout.bytesPerRow);
        uploads+=bytes.length;
    }}
};
const code=readFileSync(new URL('../../../platform/web/js/engine/texture_stream.js',import.meta.url),'utf8');
const api=runInNewContext(code+'\nWebGPUTextureStream',{
    URL,AbortController,DOMException,TextDecoder,crypto:webcrypto,GPUTextureUsage:{COPY_SRC:1,COPY_DST:2,TEXTURE_BINDING:4},
    location:new URL('https://local.invalid/'),
    requestAnimationFrame(fn){assert.equal(scopes,0);if(waiting){frame=fn;waiting()}else setImmediate(fn)},
    async fetch(url){const body=read(url.pathname.slice(1));if(broken&&url.pathname.endsWith('.bin'))body[0]^=1;return new Response(body)}
});
const module={preinitializedWebGPUDevice:device};
const open=(opts={})=>api.open(()=>module,pin,{exactResidency:true,uploadSliceBytes:65536,...opts});
const stream=await open();
const stats=[];
for(const level of [tail,tail-1,0,1,tail,0]){
    const old=stream.view, current=stream.baseLevel, transfer=stream.stats().receivedBytes;
    const view=await stream.setResidency(level);
    view.verify(); old.verify();
    if(level!==current){
        assert.equal(stream.stats().textureBytes,expected(level)+expected(current));
        await assert.rejects(stream.setResidency(current));
    }
    if(level>=current)assert.equal(stream.stats().receivedBytes,transfer);
    stream.releasePreview();
    assert.equal(stream.stats().textureBytes,expected(level));
    assert.equal(stream.stats().maxSliceBytes<=65536,true);
    stats.push([level,stream.stats().textureBytes,stream.stats().receivedBytes]);
}
console.log(JSON.stringify({steps:stats,final:stream.stats()}));
stream.destroy();
const small=await open({maxTextureBytes:expected(tail)});
await assert.rejects(small.refine());
small.view.verify();small.destroy();
const failure=await open();
fail=true;await assert.rejects(failure.refine());fail=false;
failure.view.verify();failure.destroy();
const fallback=await open();broken=true;
await fallback.refine(tail-1);broken=false;
assert(fallback.stats().fullFallback);
fallback.view.verify();fallback.destroy();
const abort=new AbortController();
const interrupted=await open({signal:abort.signal});
const ready=new Promise(resolve=>waiting=resolve);
const job=interrupted.refine(0);
await ready;abort.abort();await assert.rejects(job,{name:'AbortError'});frame();
assert.equal(scopes,0);assert.equal(live,0);
console.log('PASS exact bytes, admission, validation, cancellation, retry and retirement');
