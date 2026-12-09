'use strict';
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {createContentStore} = require('./content_runtime/content-store.js');

async function main() {
	const bytes = Buffer.from('verified content fixture'), hash = createHash('sha256').update(bytes).digest('hex');
	const catalog = {version: 1, application: 'fixture', release: 'a'.repeat(64), bundles: {
		room: {url: `objects/${hash}.pck`, sha256: hash, bytes: bytes.length, scene: 'res://room.tscn'},
	}};
	let disk = new Map(), downloads = 0, copies = 0, quota = false;
	global.caches = {open: async () => ({
		match: async key => disk.get(key)?.clone(),
		put: async (key, response) => { if (quota) throw Error('QuotaExceededError'); disk.set(key, response.clone()); },
		delete: async key => disk.delete(key),
	})};
	const healthy = async () => { downloads++; return new Response(bytes); };
	global.fetch = healthy;
	const store = () => createContentStore(catalog, (path, value) => {
		assert.equal(path, `/tmp/content-${hash}.pck`);
		assert.deepEqual(Buffer.from(value), bytes);
		copies++;
	}, 'https://fixture.test/release/game.html', {retries: 0, timeoutMs: 100});
	let api = store();
	await Promise.all([api.prefetch('room'), api.prefetch('room')]);
	assert.equal(downloads, 1, 'concurrent requests must share a download');
	assert.equal(copies, 0, 'prefetch must not allocate live MEMFS bytes');
	assert.equal((await api.coverage()).contentComplete, true);
	global.fetch = async () => { throw Error('offline'); };
	await api.downloadAll();
	const token = api.request('room');
	while (JSON.parse(api.status(token)).state === 'pending') await new Promise(resolve => setTimeout(resolve, 1));
	assert.equal(JSON.parse(api.status(token)).state, 'ready');
	assert.equal(copies, 1);
	api.forget(token);
	assert.equal(JSON.parse(api.status(token)).state, 'failed');
	// A second release can retain the first release's immutable objects. A bad
	// candidate never overwrites them or claims to be available offline.
	const oldDisk = disk;
	disk = new Map(oldDisk);
	const nextCatalog = structuredClone(catalog);
	nextCatalog.release = 'b'.repeat(64);
	nextCatalog.bundles.room.sha256 = 'c'.repeat(64);
	nextCatalog.bundles.room.url = `objects/${'c'.repeat(64)}.pck`;
	const candidate = createContentStore(nextCatalog, () => assert.fail('bad bytes copied'), 'https://fixture.test/release/game.html', {retries: 0});
	await assert.rejects(candidate.downloadAll(), /offline/);
	assert.equal(disk.size, oldDisk.size);
	await api.downloadAll();
	// Poisoned cached content is removed, re-fetched, verified, then repaired.
	const key = [...disk.keys()][0];
	disk.set(key, new Response('broken'));
	global.fetch = healthy;
	await api.prefetch('room');
	assert.equal(downloads, 2);
	assert.equal((await api.coverage()).contentComplete, true);
	for (const failure of ['truncated', 'oversize', 'wrong_hash', 'disconnect', 'timeout']) {
		disk = new Map(); api = store();
		global.fetch = async (_url, init) => {
			if (failure === 'timeout') return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(Error('aborted'))));
			if (failure === 'disconnect') return new Response(new ReadableStream({start(controller) {controller.enqueue(bytes.subarray(0, 3)); controller.error(Error('disconnected'));}}));
			return new Response(failure === 'truncated' ? bytes.subarray(0, 4) : failure === 'oversize' ? Buffer.concat([bytes, bytes]) : Buffer.alloc(bytes.length));
		};
		await assert.rejects(api.prefetch('room'));
		assert.equal(disk.size, 0, `${failure} must not persist`);
		assert.equal((await api.coverage()).contentComplete, false);
	}
	quota = true; global.fetch = healthy; api = store();
	await api.prefetch('room'); // Verified bytes remain usable in the current session.
	assert.equal((await api.coverage()).contentComplete, false);
	await assert.rejects(api.downloadAll(), /retained/);
	quota = false; disk = new Map();
	let attempts = 0;
	global.fetch = async () => { if (++attempts === 1) throw Error('transient abort'); return new Response(bytes); };
	api = createContentStore(catalog, () => {}, 'https://fixture.test/release/game.html', {retries: 1});
	await api.prefetch('room');
	assert.equal(attempts, 2);
	// A progressing body may exceed the idle timeout, while an actual stall
	// or the absolute deadline still aborts without caching partial bytes.
	for (const mode of ['progress', 'stall', 'deadline']) {
		disk = new Map();
		global.fetch = async (_url, init) => new Response(new ReadableStream({
			start(controller) {
				let offset = 0;
				const timer = setInterval(() => {
					if (mode === 'stall' && offset > 0) return;
					controller.enqueue(bytes.subarray(offset, offset + 4));offset += 4;
					if (offset >= bytes.length) {clearInterval(timer);controller.close();}
				}, 70);
				init.signal.addEventListener('abort', () => {clearInterval(timer);controller.error(init.signal.reason);});
			},
		}));
		api = createContentStore(catalog, () => {}, 'https://fixture.test/release/game.html', {retries:0,timeoutMs:200,totalTimeoutMs:mode==='deadline'?250:2000});
		if (mode === 'progress') {await api.prefetch('room');assert.equal(disk.size,1);}
		else {await assert.rejects(api.prefetch('room'),mode==='stall'?/stalled/:/deadline/);assert.equal(disk.size,0);}
	}
	console.log('CONTENT_STORE_TEST passed: dedup, prefetch residency, offline, release isolation, corruption, truncation, oversize, hash, disconnect, timeout, quota, retry, slow progress, stalled body, absolute deadline');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
