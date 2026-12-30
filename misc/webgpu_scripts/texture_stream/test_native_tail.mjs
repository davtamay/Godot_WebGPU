// Offline fixture. Verify accepted Godot mip chains against authored GST2 bytes.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {webcrypto} from 'node:crypto';
import {runInNewContext} from 'node:vm';
const dir=process.argv[2], get=name=>readFileSync(join(dir,name));
const testCases=JSON.parse(get('cases.json'));
const code=readFileSync(new URL('../../../platform/web/js/engine/texture_stream.js',import.meta.url),'utf8');
let requests=0, fault=false;
const runtime={preinitializedWebGPUDevice:{
	lost:new Promise(()=>{}),features:new Set(['texture-compression-etc2']),limits:{maxTextureDimension2D:8192}
}};
const api=runInNewContext(code+'\nWebGPUTextureStream',{
	URL,AbortController,DOMException,TextDecoder,crypto:webcrypto,location:new URL('https://localhost/'),
	async fetch(url) {
		requests++;
		const data=get(url.pathname.slice(1));
		if (fault && url.pathname.endsWith('.bin')) data[0]^=1;
		return new Response(data);
	}
});
async function ready(lease) {
	for(let i=0; i<500 && lease.status==='loading'; i++) await new Promise(r=>setTimeout(r,1));
	assert.equal(lease.status,'ready');
}
let start=0,full=0,held=0,refill=0;
for(const {path,pin,expected} of testCases) {
	const src=get(path);
	const levels=[];
	let w=src.readUInt16LE(40),h=src.readUInt16LE(42),at=52;
	const stride=src.readUInt32LE(48)===30?8:16;
	for(let i=0;i<=src.readUInt32LE(44);i++){
		levels.push({w,h,suffix:src.subarray(at)});
		at+=Math.ceil(w/4)*Math.ceil(h/4)*stride;
		w=Math.max(1,w>>1);h=Math.max(1,h>>1);
	}
	assert.equal(at,src.length);
	const tail=levels.findIndex(v=>Math.max(v.w,v.h)<=128);
	const open=keep=>api.material(()=>runtime,JSON.stringify({...pin,residentTail:keep}),33554432);
	const lease=open(true);
	async function bind(i) {
		await ready(lease);
		assert.equal(lease.level,i);
		assert.equal(lease.format,expected);
		assert.equal(lease.width,levels[i].w);
		assert.equal(lease.height,levels[i].h);
		assert.deepEqual(Buffer.from(lease.data),levels[i].suffix);
		assert.equal(lease.evict(),false);
		assert.equal(lease.next(),false);
		assert.equal(lease.accept(),true);
		assert.equal(lease.accept(),false);
		assert.equal(lease.tailBytes,i===0 && tail?levels[1].suffix.length:0);
		assert.equal(lease.data,null);
	}
	for(let i=tail;i>=0;i--) {
		await bind(i);
		assert.equal(lease.received,pin.bytes+levels[i].suffix.length);
		if(i===tail) start+=lease.received;
		if(i) assert(lease.next());
	}
	full+=levels[0].suffix.length;
	held+=lease.tailBytes;
	const count=requests;
	for(let i=1;i<=tail;i++){
		assert(lease.evict()); await bind(i);
	}
	assert(!lease.evict());
	assert.equal(requests,count);
	const before=lease.received;
	for(let i=tail-1;i>=0;--i) {
		assert(lease.next()); await bind(i);
	}
	refill+=lease.received-before;
	assert.equal(lease.received-before,levels[0].suffix.length-levels[tail].suffix.length);
	lease.close(); assert(!lease.evict()); assert(!lease.alive());
	const fallback=open(false);
	await ready(fallback);
	assert(fallback.accept());
	if(tail>0) {
		fault=true; assert(fallback.next()); await ready(fallback); fault=false;
		assert.equal(fallback.level,0);
		assert.deepEqual(Buffer.from(fallback.data),levels[0].suffix);
		assert(fallback.accept()); assert(!fallback.evict());
	}
	fallback.close();
}
console.log('PASS',JSON.stringify({assets:testCases.length,initialBytesIncludingPins:start,totalFullMipBytes:full,retainedAfterFull:held,refillBytes:refill,evictionRequests:0}));
