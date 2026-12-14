'use strict';
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {createContentStore} = require('./content_runtime/content-store.js');

async function main() {
	// Older Node test runners lack the browser Web Locks API.
	if (!globalThis.navigator?.locks) {
		if (!globalThis.navigator) Object.defineProperty(globalThis,'navigator',{value:{},configurable:true});
		let tail = Promise.resolve();
		Object.defineProperty(globalThis.navigator,'locks',{configurable:true,value:{request(_name,callback) {
			const result=tail.then(callback);
			tail=result.catch(()=>{});
			return result;
		}}});
	}
	const bytes = Buffer.from('verified content fixture'), hash = createHash('sha256').update(bytes).digest('hex');
	const catalog = {version: 1, application: 'fixture', release: 'a'.repeat(64), bundles: {
		room: {url: `objects/${hash}.pck`, sha256: hash, bytes: bytes.length, scene: 'res://room.tscn'},
	}};
	let disk = new Map(), downloads = 0, copies = 0, quota = false, inspected;
	global.caches = {has: async () => true, open: async () => ({
		match: async key => disk.get(key)?.clone(),
		put: async (key, response) => { if (quota) throw Error('QuotaExceededError'); disk.set(key, response.clone()); },
		delete: async key => disk.delete(typeof key === 'string' ? key : key.url),
		keys: async () => { const keys=Array.from(disk.keys(), url => ({url})); inspected?.(); return keys; },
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
	const inspectedCandidate = new Promise(resolve => { inspected = resolve; });
	const candidate = createContentStore(nextCatalog, () => assert.fail('bad bytes copied'), 'https://fixture.test/release/game.html', {retries: 0});
	await assert.rejects(candidate.downloadAll(), /offline/);
	await inspectedCandidate;
	await new Promise(resolve => setImmediate(resolve));
	inspected = undefined;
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
	// Menu prefetch and an in-game request must share one transfer, expose
	// useful progress, and allocate live bytes only for the in-game consumer.
	disk = new Map();copies = 0;downloads = 0;
	const planned = {...catalog,prefetch:['room']};
	global.fetch = async () => {
		downloads++;
		return new Response(new ReadableStream({start(controller) {
			controller.enqueue(bytes.subarray(0,4));
			setTimeout(()=>{controller.enqueue(bytes.subarray(4));controller.close();},50);
		}}));
	};
	api = createContentStore(planned,()=>copies++,'https://fixture.test/release/game.html');
	const firstPlan = api.prefetchPlan();assert.equal(firstPlan,api.prefetchPlan());
	while (JSON.parse(api.progress('room')).loaded===0) await new Promise(r=>setTimeout(r,1));
	assert.equal(copies,0);
	const consumer = api.request('room');
	assert.equal(JSON.parse(api.status(consumer)).loaded,4);
	await firstPlan;
	while (JSON.parse(api.status(consumer)).state==='pending') await new Promise(r=>setTimeout(r,1));
	assert.equal(downloads,1);assert.equal(copies,1);
	assert.equal(JSON.parse(api.status(consumer)).phase,'ready');
	for (const prefetch of [['missing'],['room','room'],'room']) assert.throws(()=>createContentStore({...catalog,prefetch},()=>{},'https://fixture.test/'),/prefetch/);
	// A direction change must move queued work ahead without restarting an
	// active verified transfer. Resource-only packs and shared demand are valid.
	disk = new Map();
	const bodies = new Map(), order = [], release = [];
	const priorityCatalog = {...catalog,prefetch:['first','far','near'],bundles:{}};
	for(const id of priorityCatalog.prefetch) {
		const body=Buffer.from(id.repeat(8)),sha=createHash('sha256').update(body).digest('hex');
		priorityCatalog.bundles[id]={url:`objects/${sha}.pck`,sha256:sha,bytes:body.length,scene:'',scenes:id==='near'?['res://near.tscn']:[]};
		bodies.set(sha,{id,body});
	}
	global.fetch=async url=>{
		const {id,body}=bodies.get(url.split('/').at(-1).slice(0,-4));order.push(id);
		if(id==='first')await new Promise(r=>release.push(r));
		return new Response(body);
	};
	api=createContentStore(priorityCatalog,()=>{},'https://fixture.test/',{concurrency:1});
	const plan=api.prefetchPlan();
	while(release.length===0)await new Promise(r=>setTimeout(r,1));
	assert.equal(JSON.parse(api.metrics()).active,1);
	api.prioritize('near',1000);
	const near=api.request('near',1000);
	release[0]();await plan;
	while(JSON.parse(api.status(near)).state==='pending')await new Promise(r=>setTimeout(r,1));
	assert.deepEqual(order,['first','near','far']);
	assert.deepEqual(JSON.parse(api.status(near)).scenes,['res://near.tscn']);
	assert.equal(api.estimate('near'),0);
	assert.ok(JSON.parse(api.metrics()).bytes_per_second>0);
	// Availability probes queue verified transfers without allocating a live
	// pack or repeatedly starting the same download while a loader waits.
	const until=async predicate=>{const deadline=Date.now()+2000;while(!predicate()){assert.ok(Date.now()<deadline,'availability timeout');await new Promise(r=>setTimeout(r,1));}};
	disk=new Map();downloads=0;copies=0;let unblock;
	global.fetch=async()=>{downloads++;await new Promise(r=>unblock=r);return new Response(bytes);};
	api=store();assert.equal(api.ensure('room',100),false);
	await until(()=>downloads===1);
	for(let i=0;i<100;i++)assert.equal(api.ensure('room',100),false);
	assert.equal(downloads,1);assert.equal(copies,0);
	unblock();await until(()=>api.ensure('room',100));
	assert.equal(copies,0,'verified availability must not allocate MEMFS');
	const prepared=api.request('room',100);
	await until(()=>JSON.parse(api.status(prepared)).state!=='pending');
	assert.equal(JSON.parse(api.status(prepared)).state,'ready');assert.equal(downloads,1);assert.equal(copies,1);
	disk.clear();global.fetch=async()=>{downloads++;return new Response(bytes);};
	assert.equal(api.ensure('room'),true,'availability is a scheduling hint, not a retained lease');
	const evicted=api.request('room');await until(()=>JSON.parse(api.status(evicted)).state!=='pending');
	assert.equal(JSON.parse(api.status(evicted)).state,'ready');assert.equal(downloads,2,'a later eviction must be recoverable');
	assert.throws(()=>api.ensure('missing'),/Unknown bundle/);
	// Polling a failed dependency must back off, then recover automatically.
	disk=new Map();attempts=0;
	global.fetch=async()=>{if(++attempts===1)throw Error('temporary disconnect');return new Response(bytes);};
	api=createContentStore(catalog,()=>assert.fail('availability allocated MEMFS'),'https://fixture.test/',{retries:0,ensureRetryMs:200});
	api.ensure('room');await until(()=>JSON.parse(api.progress('room')).phase==='failed');
	for(let i=0;i<100;i++)assert.equal(api.ensure('room'),false);
	assert.equal(attempts,1,'availability polling must not retry every frame');
	await until(()=>api.ensure('room'));assert.equal(attempts,2);
	// Verified local bytes must reach a scene while both network slots are
	// occupied by healthy slow downloads. Waiting for transport here defeats
	// the scheduler's dependency-availability admission.
	const blocked=[];copies=0;
	global.fetch=async url=>{
		const {body}=bodies.get(url.split('/').at(-1).slice(0,-4));
		await new Promise(resolve=>blocked.push(resolve));return new Response(body);
	};
	api=createContentStore({...catalog,bundles:{room:catalog.bundles.room,first:priorityCatalog.bundles.first,near:priorityCatalog.bundles.near}},()=>copies++,'https://fixture.test/',{retries:0});
	const held=[api.prefetch('first'),api.prefetch('near')];
	await until(()=>blocked.length===2);
	try {
		const warm=api.request('room');
		await until(()=>JSON.parse(api.status(warm)).state!=='pending');
		assert.equal(JSON.parse(api.status(warm)).state,'ready');assert.equal(copies,1);
		assert.equal(JSON.parse(api.metrics()).active,2,'cached reads must finish before releasing either download');
	} finally {blocked.forEach(resolve=>resolve());await Promise.all(held);}
	// Initial speculative order must not start a large distant transfer while
	// the engine is still publishing nearby dependency priorities.
	disk=new Map();const plannedOrder=[];
	global.fetch=async url=>{
		const {body,id}=bodies.get(url.split('/').at(-1).slice(0,-4));
		plannedOrder.push(id);return new Response(body);
	};
	api=createContentStore(priorityCatalog,()=>{},'https://fixture.test/',{concurrency:1,retries:0,planTimeoutMs:1000});
	api.beginPlan();const plannedTransfers=api.prefetchPlan();
	await until(()=>JSON.parse(api.metrics()).queued===3);
	assert.deepEqual(plannedOrder,[],'speculation must wait for the complete plan');
	api.ensure('near',1000);api.commitPlan();await plannedTransfers;
	assert.deepEqual(plannedOrder,['near','first','far']);
	// A cancelled engine initialization must not leave prefetch paused forever.
	disk=new Map();downloads=0;global.fetch=healthy;
	api=createContentStore(planned,()=>{},'https://fixture.test/',{planTimeoutMs:20,retries:0});
	api.beginPlan();await api.prefetchPlan();assert.equal(downloads,1);
	// Startup warmup, the full plan, and live demand share one verified task.
	disk=new Map();downloads=0;copies=0;
	api=createContentStore({...planned,startup_prefetch:['room']},()=>copies++,'https://fixture.test/',{retries:0});
	const early=api.prefetchStartup(),all=api.prefetchPlan(),live=api.request('room');
	await Promise.all([early,all]);await until(()=>JSON.parse(api.status(live)).state!=='pending');
	assert.equal(downloads,1);assert.equal(copies,1);assert.equal(JSON.parse(api.status(live)).state,'ready');
	assert.throws(()=>createContentStore({...catalog,startup_prefetch:['missing']},()=>{},'https://fixture.test/'),/startup prefetch/);
	// Bad connections. A host with ranges: every response is cut after 8
	// bytes, and each attempt continues where the last stopped.
	const ranged = [];
	const cut = (offset, more = true) => new Response(new ReadableStream({start(controller) {
		controller.enqueue(bytes.subarray(offset, offset + 8));
		if (offset + 8 >= bytes.length || !more) controller.close();
		else setTimeout(() => controller.error(Error('connection reset')), 5);
	}}), offset ? {status: 206, headers: {'content-range': `bytes ${offset}-${bytes.length - 1}/${bytes.length}`}} : {});
	const resumable = async (_url, init) => {
		const offset = Number(/bytes=(\d+)-/.exec(init.headers?.Range || '')?.[1] || 0);
		ranged.push(offset);
		return cut(offset);
	};
	disk = new Map(); copies = 0; global.fetch = resumable;
	api = store();
	await api.prefetch('room');
	assert.deepEqual(ranged, [0, 8, 16], 'each attempt resumes, though retries is 0');
	assert.equal(disk.size, 1);
	// A request that gave up keeps its bytes for the next request.
	ranged.length = 0; disk = new Map();
	let calls = 0;
	global.fetch = async (url, init) => (++calls === 1 ? resumable(url, init) : Promise.reject(Error('unreachable')));
	api = store();
	await assert.rejects(api.prefetch('room'), /unreachable/);
	global.fetch = resumable;
	await api.prefetch('room');
	assert.deepEqual(ranged, [0, 8, 16], 'the second request continues from byte 8');
	assert.equal(disk.size, 1);
	// Offline: no attempts are spent; the download waits for the connection.
	const events = new EventTarget(), descriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	Object.defineProperty(globalThis, 'navigator', {value: {onLine: false}, configurable: true});
	global.addEventListener = events.addEventListener.bind(events);
	global.removeEventListener = events.removeEventListener.bind(events);
	disk = new Map(); calls = 0;
	global.fetch = async () => { calls++; if (navigator.onLine === false) throw Error('Failed to fetch'); return new Response(bytes); };
	api = store();
	const waiting = api.prefetch('room');
	await new Promise(resolve => setTimeout(resolve, 200));
	assert.equal(calls, 1, 'no retries while offline');
	navigator.onLine = true; events.dispatchEvent(new Event('online'));
	await waiting;
	assert.equal(calls, 2);assert.equal(disk.size, 1);
	if (descriptor) Object.defineProperty(globalThis, 'navigator', descriptor); else delete globalThis.navigator;
	// A complete release can reclaim old objects on open.
	const stale = `https://fixture.test/.godot-content/fixture/${'f'.repeat(64)}`;
	const kept = `https://fixture.test/.godot-content/fixture/${hash}`;
	disk = new Map([[stale, new Response('old release')], [kept, new Response(bytes)]]);
	store();
	await until(() => !disk.has(stale));
	assert.equal(disk.has(kept), true, 'a bundle the release lists stays');
	// Both an absent bundle and a corrupt cached replacement must leave
	// the previous release available. An unrelated later write also survives.
	const extra = Buffer.from('second bundle'), extraHash = createHash('sha256').update(extra).digest('hex');
	const extraKey = 'https://fixture.test/.godot-content/fixture/' + extraHash;
	const newerKey = 'https://fixture.test/.godot-content/fixture/' + 'e'.repeat(64);
	const foreignKey = 'https://fixture.test/.godot-metadata/' + 'd'.repeat(64);
	const update = structuredClone(catalog);
	update.release = 'b'.repeat(64);
	update.bundles.extra = {url:'objects/' + extraHash + '.pck',sha256:extraHash,bytes:extra.length,scene:''};
	for (const corrupt of [false,true]) {
		disk = new Map([[stale,new Response('old release')],[kept,new Response(bytes)],[foreignKey,new Response('metadata')]]);
		if (corrupt) disk.set(extraKey,new Response('damaged'));
		const scanned = new Promise(resolve => { inspected=resolve; });
		const replacement = createContentStore(update,()=>{},'https://fixture.test/',{retries:0});
		await scanned;
		inspected=undefined;
		if (corrupt) await until(()=>!disk.has(extraKey));
		disk.set(newerKey,new Response('other release'));
		global.fetch = async()=>{throw Error('offline');};
		await assert.rejects(replacement.downloadAll(),/offline/);
		assert.ok(disk.has(stale),'failed replacement keeps the previous release');
		global.fetch=async()=>new Response(extra);
		await replacement.prefetch('extra');
		await until(()=>!disk.has(stale));
		for(const key of [kept,extraKey,newerKey,foreignKey]) assert.ok(disk.has(key),key);
		assert.equal((await replacement.coverage()).contentComplete,true);
	}
	// Two tabs can open with both complete releases on disk. At least one
	// complete verified release must remain after both finish maintenance.
	disk = new Map([[kept,new Response(bytes)],[extraKey,new Response(extra)]]);
	const other = {...update,bundles:{extra:update.bundles.extra}};
	store();
	createContentStore(other,()=>{},'https://fixture.test/',{retries:0});
	await until(()=>disk.size<=1);
	await navigator.locks.request('godot-content-v1-fixture-prune',()=>{});
	assert.equal(disk.size,1,'concurrent pruning preserves a complete offline release');
	console.log('CONTENT_STORE_TEST passed: integrity, recovery, deadlines, planned priorities, bounded transfers, progress, demand deduplication, resumed transfers, offline waits and removal of older releases');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
