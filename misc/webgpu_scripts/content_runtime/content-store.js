/* Engine export tooling: verified disk cache, separate from live MEMFS residency. */
'use strict';
(function (root) {
	function createContentStore(catalog, copyToFS, base = location.href, options = {}) {
		if (catalog.version !== 1 || !/^[a-f0-9]{64}$/.test(catalog.release) || !/^[a-z][a-z0-9_-]*$/.test(catalog.application)) throw Error('Invalid content catalog');
		const objects = new Map(), requests = new Map(), inFlight = new Map(), progressByID = new Map();
		const pendingMounts = new Map();
		const mount = options.verifiedMount;
		const queue = [], cacheQueue = [];
		const ensureRetryAt = new Map();
		let active = 0, cacheActive = 0, sequence = 0, throughput = 262144, measuredTransfers = 0;
		let planning = false, planTimer;
		const cacheName = `godot-content-v1-${catalog.application}`;
		const emit = (event, detail = {}) => console.log('ENGINE_CONTENT', JSON.stringify({event, ...detail}));
		const urlFor = (item) => new URL(item.url, base).href;
		const keyFor = (item) => new URL(`/.godot-content/${catalog.application}/${item.sha256}`, base).href;
		for (const [id, item] of Object.entries(catalog.bundles)) {
			if (!/^[a-z][a-z0-9_-]*$/.test(id) || !/^[a-f0-9]{64}$/.test(item.sha256) ||
				!Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > 268435456 ||
				item.url !== `objects/${item.sha256}.pck` || typeof item.scene !== 'string' || (item.scene && !item.scene.startsWith('res://')) ||
				(item.scenes && (!Array.isArray(item.scenes) || item.scenes.some(path => typeof path !== 'string' || !path.startsWith('res://'))))) throw Error('Invalid bundle');
			// Verification must use the same pinned metadata through the final handoff.
			objects.set(id, structuredClone(item));
		}
		const plan = catalog.prefetch || [];
		if (!Array.isArray(plan) || new Set(plan).size !== plan.length || plan.some(id => !objects.has(id))) throw Error('Invalid prefetch plan');
		const startupPlan = catalog.startup_prefetch || [];
		if (!Array.isArray(startupPlan) || new Set(startupPlan).size !== startupPlan.length || startupPlan.some(id => !objects.has(id))) throw Error('Invalid startup prefetch plan');
		const update = (id, values) => progressByID.set(id, {...progressByID.get(id), ...values});
		const progressFor = id => ({phase:'idle',loaded:0,total:objects.get(id)?.bytes||0,...progressByID.get(id)});
		async function verified(bytes, item) {
			if (bytes.byteLength !== item.bytes) throw Error('Content size mismatch');
			const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), x => x.toString(16).padStart(2, '0')).join('');
			if (hash !== item.sha256) throw Error('Content hash mismatch');
			return bytes;
		}
		async function cached(item) {
			try {
				const cache = await caches.open(cacheName), response = await cache.match(keyFor(item));
				if (!response) return null;
				try { return await verified(await response.arrayBuffer(), item); }
				catch (error) { await cache.delete(keyFor(item)); emit('cache_corrupt', {error: String(error)}); }
			} catch (error) { emit('cache_unavailable', {error: String(error)}); }
			return null;
		}
		// Keep the last offline release until its replacement is fully readable.
		// Only retire objects already present when this store opened. Later
		// writes may belong to another release sharing the application cache.
		const requiredKeys = new Set(Array.from(objects.values(), keyFor));
		const objectPrefix = new URL('/.godot-content/' + catalog.application + '/', base).href;
		const locks = root.navigator?.locks;
		let retiredKeys = [], missingKeys = new Set(requiredKeys), checkingRelease = false;
		async function pruneCompleteRelease() {
			if (checkingRelease || !retiredKeys.length || missingKeys.size) return;
			checkingRelease = true;
			try {
				// Two tabs running different complete releases must not both
				// pass verification and then delete each other's bundles.
				await locks.request(cacheName + '-prune', async () => {
					const cache = await caches.open(cacheName);
					for (const item of objects.values()) {
						if (!(await cached(item))) missingKeys.add(keyFor(item));
					}
					if (missingKeys.size) return;
					let removed = 0;
					for (const key of retiredKeys) {
						if (await cache.delete(key)) removed++;
					}
					retiredKeys = [];
					if (removed) emit('cache_pruned', {removed});
				});
			} catch (error) { emit('cache_unavailable', {error: String(error)}); }
			finally { checkingRelease = false; }
		}
		async function inspectPreviousRelease() {
			try {
				if (!(await caches.has(cacheName))) return;
				const cache = await caches.open(cacheName);
				for (const key of await cache.keys()) {
					if (requiredKeys.has(key.url)) missingKeys.delete(key.url);
					else if (key.url.startsWith(objectPrefix) && /^[a-f0-9]{64}$/.test(key.url.slice(objectPrefix.length))) retiredKeys.push(key);
				}
				await pruneCompleteRelease();
			} catch (error) { emit('cache_unavailable', {error: String(error)}); }
		}
		// Without cross-tab exclusion, keep cached objects available offline.
		if (typeof caches !== 'undefined' && locks?.request) void inspectPreviousRelease();
		// Partial downloads by bundle: a later attempt, or a later request for
		// the same bundle, continues where the last one stopped. Bundle URLs
		// name their content hash and every bundle is verified before use, so a
		// range of the same URL is always the same bytes.
		const partials = new Map();
		const offline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
		const online = () => new Promise(resolve => {
			const done = () => { removeEventListener('online', done); clearInterval(poll); resolve(); };
			addEventListener('online', done);
			const poll = setInterval(() => { if (!offline()) done(); }, 30000);
		});
		// Bad connections: a download that keeps bringing new bytes is never
		// abandoned. Silent connections are closed after timeoutMs, retries wait
		// longer each time up to 30 seconds, and none run while offline. The
		// request fails after `retries` attempts in a row without a new byte, or
		// on an HTTP status that a retry cannot change.
		async function fetchBytes(id) {
				const item = objects.get(id);
				const started = performance.now();
				let idleAttempts = 0, delay = 1000;
				for (let attempt = 0; ; attempt++) {
					if (!partials.has(id)) partials.set(id, {chunks: [], size: 0});
					const partial = partials.get(id), reached = partial.size;
					const restart = () => { partial.chunks = []; partial.size = 0; };
					const controller = new AbortController();
					// Large bundles can take longer than 30 seconds on a phone.
					// Cancel stalled transport, not a download still making progress.
					let idle, permanent = false, corrupt = false;
					const progress = () => {
						clearTimeout(idle);
						idle = setTimeout(() => controller.abort(Error('Content download stalled')), options.timeoutMs || 30000);
					};
					const deadline = options.totalTimeoutMs ? setTimeout(() => controller.abort(Error('Content download deadline exceeded')), options.totalTimeoutMs) : 0;
					progress();
					try {
						update(id,{phase:'downloading',loaded:partial.size,attempt,error:null});
						emit('download_start', {id, attempt, offset: partial.size});
						const response = await fetch(urlFor(item), {signal: controller.signal, cache: 'no-store', headers: partial.size ? {Range: `bytes=${partial.size}-`} : {}});
						if (response.status === 206 && partial.size) {
							const range = /^bytes (\d+)-/.exec(response.headers.get('content-range') || '');
							if (!range || Number(range[1]) !== partial.size) {
								response.body?.cancel().catch(() => {});
								restart();
								throw Error('Content range does not continue the download');
							}
						} else if (response.status === 200) {
							restart(); // The whole bundle again.
						} else {
							response.body?.cancel().catch(() => {});
							permanent = response.status >= 400 && response.status < 500 && ![408,416,425,429].includes(response.status);
							if (response.status === 416) restart();
							throw Error(`Content HTTP ${response.status}`);
						}
						progress();
						// Bound the decoded body before assembling it. Never cache a partial response.
						const reader = response.body.getReader();
						let nextReport = performance.now();
						for (;;) {
							const {value, done} = await reader.read();
							if (done) break;
							if (partial.size + value.byteLength > item.bytes) { await reader.cancel(); restart(); corrupt = true; throw Error('Content exceeds catalog size'); }
							if (value.byteLength) progress();
							partial.chunks.push(value);
							partial.size += value.byteLength;
							update(id,{loaded:partial.size,milliseconds:performance.now()-started});
							if (performance.now() >= nextReport) {
								emit('download_progress',{id,...progressFor(id)});
								nextReport = performance.now()+1000;
							}
						}
						clearTimeout(idle);clearTimeout(deadline);
						update(id,{phase:'verifying'});
						const bytes = new Uint8Array(partial.size);
						let at = 0;
						for (const chunk of partial.chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
						partials.delete(id);
						try { await verified(bytes, item); }
						catch (error) { corrupt = true; throw error; }
						let persisted = false;
						try {
							const cache = await caches.open(cacheName);
							await cache.put(keyFor(item), new Response(bytes, {headers: {'Content-Type': 'application/octet-stream'}}));
							persisted = true;
						missingKeys.delete(keyFor(item));
						void pruneCompleteRelease();
						} catch (error) { emit('cache_write_failed', {id, error: String(error)}); }
						emit('download_verified', {id, bytes: bytes.byteLength, persisted, attempts: attempt + 1, milliseconds: performance.now() - started});
						const sample = bytes.byteLength / Math.max(.001,(performance.now()-started)/1000);
						throughput = measuredTransfers++ ? throughput*.7 + sample*.3 : sample;
						update(id,{phase:'ready',loaded:bytes.byteLength,persisted});
						return bytes;
					} catch (error) {
						update(id,{phase:'failed',error:String(error)});
						emit('download_failed',{id,attempt,offset:partial.size,error:String(error)});
						if (permanent) { partials.delete(id); throw error; }
						if (!corrupt && partial.size > reached) { idleAttempts = 0; delay = 1000; }
						else if (!offline() && ++idleAttempts > (options.retries ?? 7)) throw error;
						if (offline()) await online();
						else await new Promise(resolve => setTimeout(resolve, delay));
						delay = Math.min(delay * 2, 30000);
					} finally { clearTimeout(idle); clearTimeout(deadline); }
				}
		}
		function pump() {
			if (planning) return;
			queue.sort((a,b)=>b.priority-a.priority || a.sequence-b.sequence);
			while (active < (options.concurrency || 2) && queue.length) {
				const job = queue.shift();active++;
				// Retire before notifying readers. No subsequent request can join a
				// completed transfer whose exclusive view might already be detached.
				fetchBytes(job.id).then(bytes => {
					inFlight.delete(job.id);job.resolve(bytes);
				}, error => {
					inFlight.delete(job.id);job.reject(error);
				}).finally(()=>{active--;pump();});
			}
		}
		function pumpCache() {
			cacheQueue.sort((a,b)=>b.priority-a.priority || a.sequence-b.sequence);
			while (cacheActive < (options.cacheConcurrency || 2) && cacheQueue.length) {
				const job=cacheQueue.shift(),item=objects.get(job.id);cacheActive++;
				cached(item).then(hit=>{
					if (hit) {
						update(job.id,{phase:'ready',loaded:item.bytes,persisted:true});
						emit('cache_hit',{id:job.id,bytes:item.bytes});
						inFlight.delete(job.id);job.resolve(hit);
					} else {queue.push(job);pump();}
				}).catch(error=>{inFlight.delete(job.id);job.reject(error);}).finally(()=>{cacheActive--;pumpCache();});
			}
		}
		function getBytes(id, priority=0, owner=null) {
			if (!objects.has(id)) return Promise.reject(Error(`Unknown bundle: ${id}`));
			if (inFlight.has(id)) {
				const job=inFlight.get(id);job.priority=Math.max(job.priority,priority);
				// Joined transfers may have outstanding readers even after completion.
				if (job.owner) job.owner.exclusive = false;
				if (owner) owner.exclusive = false;
				return job.task;
			}
			let resolve,reject;const task=new Promise((yes,no)=>{resolve=yes;reject=no;});
			const job={id,priority,sequence:sequence++,resolve,reject,task,owner};
			inFlight.set(id,job);cacheQueue.push(job);
			update(id,{phase:'checking',loaded:0,total:objects.get(id).bytes,error:null,persisted:false,milliseconds:0});
			// Disk verification has its own bounded queue. A ready scene must
			// not wait behind long downloads to read already verified content.
			pumpCache();
			return task;
		}
		let next = 0, planPromise, startupPromise;
		function writePack(token, id, ticket, generation, manifest) {
			const item = objects.get(id);
			// The exclusive file is never reused by a second token, even after rejection.
			const path = `/tmp/content-${item.sha256}${manifest ? '-' + token : ''}.pck`;
			const owned = !!(manifest && ticket.exclusive && mount.api.claim(mount.engine, path, ticket, manifest, generation));
			if (!owned) {
				// claimVerifiedPack may have detached the original array even on failure.
				if (ticket.bytes?.byteLength !== item.bytes) throw Error('Lost verified pack');
				// GodotFS wraps its input with new Uint8Array. A complete backing
				// buffer avoids another full-size staging copy on this fallback.
				const bytes = ticket.bytes;
				copyToFS(path, manifest && bytes.byteOffset === 0 && bytes.buffer?.byteLength === item.bytes ? bytes.buffer : bytes);
			}
			requests.set(token, {id, state: 'ready', path, scene: item.scene, scenes:item.scenes||[], bytes:item.bytes, owned});
		}
		const api = {
			// An engine residency planner publishes a complete priority set before
			// speculative prefetch occupies the network slots. Cached reads stay
			// available while planning, and a stopped planner cannot deadlock boot.
			beginPlan() {
				planning = true;clearTimeout(planTimer);
				planTimer = setTimeout(() => api.commitPlan(), options.planTimeoutMs ?? 2000);
			},
			commitPlan() { planning = false;clearTimeout(planTimer);pump(); },
			// A request has one consumer. GDScript owns the node and the temporary pack.
			request(id, priority=100000, generation=0) {
				const token = ++next;
				const defer = mount && Number.isSafeInteger(generation) && generation > 0;
				const ticket = defer ? {exclusive:true} : null;
				requests.set(token, {id, state: 'pending'});
				getBytes(id, priority, ticket).then(bytes => {
					if (!requests.has(token)) return;
					if (!defer) return writePack(token, id, {bytes});
					const item = objects.get(id);
					const manifest = Object.freeze({size:item.bytes, sha:item.sha256});
					ticket.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
					ticket.length = item.bytes;
					// Only verified() can resolve getBytes, from either disk or the network.
					if (ticket.exclusive) mount.api.seal(ticket.bytes, manifest, generation);
					pendingMounts.set(token, {id, generation, ticket, manifest});
					requests.set(token, {id, state:'verified'});
				}).catch(error => {
					if (!requests.has(token)) return;
					requests.set(token, {id, state: 'failed', error: String(error)});
					emit('request_failed', {id, error: String(error)});
				});
				return token;
			},
			// A verified buffer is private to this store until Godot is ready to
			// mount synchronously. A stale or repeated claim never creates a file.
			mount(token, generation) {
				const lease = pendingMounts.get(token);
				if (!lease || lease.generation !== generation) {
					return JSON.stringify({state:'failed', error:'Expired mount'});
				}
				pendingMounts.delete(token);
				const {id, ticket, manifest} = lease;
				try {
					writePack(token, id, ticket, generation, manifest);
				} catch (error) {
					requests.set(token, {id, state:'failed', error:String(error)});
				}
				return api.status(token);
			},
			status(token) { const request=requests.get(token);return JSON.stringify(request ? {...progressFor(request.id),...request} : {state:'failed',error:'Expired request'}); },
			progress(id) { return JSON.stringify(progressFor(id)); },
			forget(token) { pendingMounts.delete(token); requests.delete(token); },
			async prefetch(id, priority=0) { await getBytes(id,priority); },
			// Queue transfer without taking a resource-preparation slot or
			// copying into MEMFS. Callers may prepare other verified bundles.
			ensure(id, priority=0) {
				if (!objects.has(id)) throw Error(`Unknown bundle: ${id}`);
				if (progressFor(id).phase === 'ready') return true;
				const queued=inFlight.get(id);if(queued)queued.priority=priority;
				if (!inFlight.has(id) && performance.now() >= (ensureRetryAt.get(id)||0)) {
					getBytes(id,priority).catch(()=>ensureRetryAt.set(id,performance.now()+(options.ensureRetryMs??2000)));
				}
				return false;
			},
			prioritize(id, priority) { const queued=inFlight.get(id);if(queued)queued.priority=priority; },
			metrics() { return JSON.stringify({bytes_per_second:throughput,measured_transfers:measuredTransfers,active,queued:queue.length,cache_active:cacheActive,cache_queued:cacheQueue.length}); },
			bundle(id) { return JSON.stringify(objects.get(id)||{}); },
			estimate(id) { const p=progressFor(id);return p.persisted ? 0 : Math.max(0,p.total-p.loaded)/Math.max(16384,throughput); },
			prefetchPlan() {
				if (!planPromise) planPromise = Promise.all(plan.map((id,index)=>api.prefetch(id,-1000-index).catch(error=>emit('prefetch_failed',{id,error:String(error)}))));
				return planPromise;
			},
			prefetchStartup() {
				if (!startupPromise) startupPromise = Promise.all(startupPlan.map(id => api.prefetch(id).catch(error => emit('prefetch_failed',{id,error:String(error)}))));
				return startupPromise;
			},
			async coverage() {
				const present = [], missing = [];
				for (const [id, item] of objects) ((await cached(item)) ? present : missing).push(id);
				return {release: catalog.release, present, missing, contentComplete: missing.length === 0};
			},
			async downloadAll() {
				for (const id of objects.keys()) await api.prefetch(id);
				const coverage = await api.coverage();
				if (!coverage.contentComplete) throw Error('Content could not be retained for offline use');
				emit('content_complete', coverage);
				return coverage;
			},
			catalog: structuredClone(catalog),
		};
		return api;
	}
	root.createGodotContentStore = createContentStore;
	if (typeof module !== 'undefined') module.exports = {createContentStore};
})(globalThis);
