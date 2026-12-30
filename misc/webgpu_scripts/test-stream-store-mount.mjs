// Exercise the real verified producer and mount helper without a browser or GPU.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const { createContentStore } = createRequire(import.meta.url)('./content_runtime/content-store.js');
const mountSource = readFileSync(new URL('verified_pack/mount.js', import.meta.url), 'utf8');
const data = Uint8Array.from({length: 192}, (_, i) => i);
const digest = createHash('sha256').update(data).digest('hex');
const base = 'https://fixture.test/';
const catalog = {version:1, application:'test', release:'b'.repeat(64), bundles:{
	cell:{bytes:data.length, sha256:digest, url:'objects/' + digest + '.pck', scene:'res://cell.tscn'},
}};
function fixture(t, {disk=false, decline=false, lost=false, disabled=false, xr=false, corrupt=false}={}) {
	const env = {__godotXRSession:xr};
	Function('window', mountSource)(env);
	const copied = [], claimed = [];
	const before = {fetch:globalThis.fetch, caches:globalThis.caches};
	t.after(() => Object.assign(globalThis, before));
	globalThis.fetch = async () => new Response(corrupt ? new Uint8Array(data.length) : data);
	globalThis.caches = {has:async () => false, open: async () => ({
		match: async () => disk ? new Response(data) : undefined,
		put: async () => {},
	})};
	const engine = {rtenv:{claimVerifiedPack(path, ticket) {
		assert.equal(ticket.exclusive, true);
		const original = ticket.bytes;
		ticket.bytes = structuredClone(original, {transfer:[original.buffer]});
		claimed.push([path, original.byteLength, ticket.bytes]);
		if (decline) return false;
		ticket.bytes = null;
		return !lost;
	}}};
	const store = createContentStore(catalog, (path, bytes) => copied.push([path, new Uint8Array(bytes)]),
		base, {retries:0, verifiedMount:!disabled && {api:env.GodotVerifiedMount, engine}});
	const status = token => JSON.parse(store.status(token)).state;
	async function settled(token) {
		for (let i=0; i<100 && status(token)==='pending'; i++) await new Promise(resolve=>setTimeout(resolve,1));
		return status(token);
	}
	return {store, copied, claimed, settled, status, mount:(t,g)=>JSON.parse(store.mount(t,g))};
}
for (const disk of [true, false]) {
	test('verified bytes remain unmounted until demand, disk=' + disk, async t => {
		const {store, copied, claimed, settled, mount} = fixture(t,{disk});
		const token = store.request('cell',1,7);
		assert.equal(await settled(token),'verified');
		assert.equal(mount(token,8).state,'failed');
		assert.deepEqual(claimed,[]);
		const result = mount(token,7);
		assert.equal(result.owned,true);
		assert.deepEqual(claimed,[[result.path,0,data]]);
		assert.equal(mount(token,7).state,'failed');
		assert.deepEqual(copied,[]);
	});
}
test('restore replacement bytes after a destructive ownership rejection', async t => {
	const {store, copied, claimed, settled, mount} = fixture(t,{decline:true});
	const token = store.request('cell',1,2);
	await settled(token);
	const result = mount(token,2);
	assert.equal(result.owned,false);
	assert.equal(claimed[0][1],0);
	assert.deepEqual(copied,[[result.path,data]]);
});
test('a rejected handoff that lost the buffer never writes a partial file', async t => {
	const {store, copied, settled, mount} = fixture(t,{lost:true});
	const token = store.request('cell',1,3);
	await settled(token);
	assert.equal(mount(token,3).state,'failed');
	assert.deepEqual(copied,[]);
});
test('joined transfers are copied, never detached', async t => {
	const {store, copied, claimed, settled, mount} = fixture(t);
	const warming = store.prefetch('cell');
	const first = store.request('cell',1,2);
	const second = store.request('cell',1,2);
	await Promise.all([warming,settled(first),settled(second)]);
	assert.notEqual(mount(first,2).path,mount(second,2).path);
	assert.deepEqual(copied.map(([,bytes])=>bytes),[data,data]);
	assert.deepEqual(claimed,[]);
});
test('cancellation both before verification and after verification revokes the lease', async t => {
	const {store, copied, claimed, settled, status, mount} = fixture(t);
	const first = store.request('cell',1,8);
	store.forget(first);
	const second = store.request('cell',1,9);
	await settled(second);
	store.forget(second);
	assert.equal(status(first),'failed');
	assert.equal(mount(second,9).state,'failed');
	assert.deepEqual([...copied,...claimed],[]);
});
test('unverified response cannot be claimed', async t => {
	const {store, copied, claimed, settled, mount} = fixture(t,{corrupt:true});
	const token = store.request('cell',1,2);
	assert.equal(await settled(token),'failed');
	assert.equal(mount(token,2).state,'failed');
	assert.deepEqual([...copied,...claimed],[]);
});
test('active XR uses copy path', async t => {
	const {store, copied, claimed, settled, mount} = fixture(t,{xr:true});
	const token = store.request('cell',1,2);
	await settled(token);
	assert.equal(mount(token,2).owned,false);
	assert.equal(copied.length,1);
	assert.deepEqual(claimed,[]);
});
test('ordinary exports continue to copy on request', async t => {
	const {store, copied, claimed, settled} = fixture(t,{disabled:true});
	assert.equal(await settled(store.request('cell',1,2)),'ready');
	assert.equal(copied.length,1);
	assert.deepEqual(claimed,[]);
});
