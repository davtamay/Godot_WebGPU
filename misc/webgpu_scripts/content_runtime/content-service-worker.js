/* Engine-owned partitioned export cache. CONFIG is pinned by the exporter. */
'use strict';
const CONFIG = __CONFIG__;
const PREFIX = 'godot-app-' + self.registration.scope + '-';
const CACHE = PREFIX + CONFIG.version;
const files = new Set(CONFIG.files);
const scripts = new Map();
const SCRIPT_IDLE_MS = 30000;
// Startup scripts follow the engine loader's rules for bad connections:
// back off 1 s doubling to 30 s, never count attempts made while offline, and
// fail only after SCRIPT_IDLE_ATTEMPTS attempts in a row brought no byte past
// the furthest one received, or on a 4xx other than 408/425/429. The browser
// stops a worker whose request runs past 5 minutes, so the whole transfer
// ends with a clear error before that.
const SCRIPT_RETRY_DELAY_MS = 1000;
const SCRIPT_RETRY_DELAY_MAX_MS = 30000;
const SCRIPT_IDLE_ATTEMPTS = 8;
const SCRIPT_BUDGET_MS = 270000;
// A failed startup script stays the answer for this long, so pool workers that
// start after a fast failure (a 404) share it rather than download again.
const SCRIPT_FAILURE_HOLD_MS = 10000;
const RUNTIME_CACHE = 'godot-runtime-v1';
// Large files a first visit may hand to the browser's Background Fetch, so the
// download continues while the tab is hidden or closed. Only the page can start
// one; this worker answers the loader from it and stores the results.
const BACKGROUND_ID = 'godot-download-' + CONFIG.version;
const background = new Map((CONFIG.background || []).map(entry => [entry.file, entry]));
// A browser can offer Background Fetch and still never download (the browser
// Playwright bundles does). One that has not received a byte after this long
// is cancelled and the files load the ordinary way. One that has started is
// never cancelled: the browser pauses it while the connection is down and
// resumes it, so it outlasts a bad connection where an ordinary download fails.
const BACKGROUND_START_MS = CONFIG.backgroundStartMs || 60000;

// Resolves once the download has gone BACKGROUND_START_MS without its first
// byte, after cancelling it; otherwise never resolves.
function backgroundStall(download) {
	return new Promise(resolve => {
		const since = Date.now();
		const timer = setInterval(async () => {
			if (download.result || download.downloaded > 0) { clearInterval(timer); return; }
			if (Date.now() - since < BACKGROUND_START_MS) return;
			clearInterval(timer);
			await download.abort().catch(() => {});
			resolve(null);
		}, 1000);
	});
}

function runtimeAddress() {
	return new URL('/.godot-runtime/' + CONFIG.runtime.sha256, self.location.origin).href;
}

async function verifyRuntime(response) {
	const asset = CONFIG.runtime;
	const bytes = await response.arrayBuffer();
	if (bytes.byteLength !== asset.bytes) throw Error('Runtime size mismatch');
	const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2,'0')).join('');
	if (digest !== asset.sha256) throw Error('Runtime hash mismatch');
	return isolated(new Response(bytes,{headers:{'Content-Type':'application/wasm'}}));
}

// A failed download can still report a record as 200 OK with a cut-off body,
// so a copy counts only with the length the export recorded: the original
// size, or the size of the requested file itself (a .gz copy). Returns a fresh
// response with the same headers, or null.
async function completeCopy(name, response) {
	const entry = background.get(name);
	const bytes = await response.arrayBuffer();
	if (!entry || (bytes.byteLength !== entry.bytes && bytes.byteLength !== entry.wire)) return null;
	return new Response(bytes, {status: response.status, statusText: response.statusText, headers: response.headers});
}

// The completed background copy of one file, or null when there is none:
// no fetch running, this file not in it, or its download failed.
async function backgroundCopy(name) {
	if (!background.has(name) || !self.registration.backgroundFetch) return null;
	try {
		const download = await self.registration.backgroundFetch.get(BACKGROUND_ID);
		if (!download) return null;
		const record = await download.match(new URL(name, self.registration.scope).href);
		if (!record) return null;
		const response = await Promise.race([record.responseReady, backgroundStall(download)]);
		return response?.ok ? await completeCopy(name, response) : null;
	} catch (_) { return null; }
}

// Whether a file is already stored where the loader's requests look for it.
async function stored(name) {
	try {
		if (CONFIG.runtime && name === CONFIG.runtime.file) return !!(await (await caches.open(RUNTIME_CACHE)).match(runtimeAddress()));
		return !!(await (await caches.open(CACHE)).match(new URL(name, self.registration.scope).href));
	} catch (_) { return false; }
}

// Store one completed background download where the loader looks for it.
async function storeBackground(name, response) {
	if (CONFIG.runtime && name === CONFIG.runtime.file) {
		await (await caches.open(RUNTIME_CACHE)).put(runtimeAddress(), await verifyRuntime(response));
	} else {
		await (await caches.open(CACHE)).put(new URL(name, self.registration.scope).href, isolated(response));
	}
}

async function storeBackgroundRecords(download) {
	const scope = new URL(self.registration.scope);
	for (const record of await download.matchAll()) {
		const name = new URL(record.request.url).pathname.slice(scope.pathname.length);
		if (!background.has(name) || await stored(name)) continue;
		try {
			const response = await record.responseReady;
			const copy = response.ok ? await completeCopy(name, response) : null;
			if (copy) await storeBackground(name, copy);
		} catch (_) { /* This file downloads normally next time. */ }
	}
}

async function runtimeResponse(request, event) {
	const address = runtimeAddress();
	const verify = verifyRuntime;
	let cache;
	try {
		cache = await caches.open(RUNTIME_CACHE);
		const hit = await cache.match(address);
		if (hit) {
			try { return await verify(hit); }
			catch (_) { await cache.delete(address); }
		}
		// Migrate a matching engine from recent immutable exports. Only WASM
		// is considered, and full byte length/hash must match this export's
		// pinned manifest. Other apps' data is never returned as a substitute.
		const recent = (await caches.keys()).filter(name => name.startsWith('godot-app-')).slice(-4).reverse();
		let checked = 0;
		legacySearch: for (const name of recent) {
			const legacy = await caches.open(name);
			const keys = (await legacy.keys()).filter(key => new URL(key.url).pathname.endsWith('.wasm')).slice(0,2);
			for (const key of keys) {
				if (checked++ >= 2) break legacySearch;
				try {
					const found = await verify(await legacy.match(key));
					await cache.put(address,found.clone()).catch(() => {});
					return found;
				} catch (_) { /* Different engine or evicted legacy bytes. */ }
			}
		}
	} catch (_) { /* Storage denial must not prevent an online load. */ }
	const copy = await backgroundCopy(CONFIG.runtime.file);
	if (copy) {
		try {
			const verified = await verify(copy);
			if (cache) await cache.put(address,verified.clone()).catch(() => {});
			return verified;
		} catch (_) { /* Corrupt background copy: download it normally. */ }
	}
	const response = await fetch(request);
	if (!response.ok) return response;
	const result = isolated(response);
	// Stream into WebAssembly immediately. Only the background cache branch
	// waits for complete, verified bytes; interrupted responses never persist.
	if (cache) event.waitUntil(verify(result.clone()).then(verified => cache.put(address,verified)).catch(() => {}));
	return result;
}

async function scriptResponse(request) {
	// Emscripten starts its worker pool before WASM completes and attaches
	// worker error handlers later. Never hand it a partial script: an early
	// transport error can otherwise disappear and leave module init pending.
	const begin = Date.now();
	let error, furthest = 0, idle = 0, delay = SCRIPT_RETRY_DELAY_MS;
	const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
	for (;;) {
		while (self.navigator.onLine === false && Date.now() - begin < SCRIPT_BUDGET_MS) await wait(1000);
		const offlineAtStart = self.navigator.onLine === false;
		const controller = new AbortController();
		let timer, received = 0;
		const touch = () => {
			clearTimeout(timer);
			timer = setTimeout(() => controller.abort(new Error('Script download stalled: no data for ' + SCRIPT_IDLE_MS / 1000 + ' seconds')), SCRIPT_IDLE_MS);
		};
		try {
			touch();
			const response = await fetch(new Request(request,{signal:controller.signal}));
			if (!response.ok) {
				const failure = new Error('Script HTTP ' + response.status);
				if (response.status >= 400 && response.status < 500 && ![408,425,429].includes(response.status)) failure.permanent = true;
				throw failure;
			}
			const reader = response.body.getReader(), chunks = [];
			while (true) {
				const part = await reader.read();
				if (part.done) break;
				chunks.push(part.value);received += part.value.byteLength;touch();
			}
			const headers = new Headers(response.headers);
			// Fetch already decoded the body. Do not describe the buffered bytes
			// with the transport's compressed size or encoding.
			headers.delete('Content-Encoding');headers.delete('Content-Length');
			return isolated(new Response(new Blob(chunks),{status:response.status,statusText:response.statusText,headers}));
		} catch (failure) {
			// An abort carries the stall reason; a bare AbortError says nothing.
			error = controller.signal.aborted && controller.signal.reason ? controller.signal.reason : failure;
			if (failure.permanent) throw error;
		} finally { clearTimeout(timer); }
		if (received > furthest) {
			furthest = received;idle = 0;delay = SCRIPT_RETRY_DELAY_MS;
		} else if (!offlineAtStart && self.navigator.onLine !== false && ++idle >= SCRIPT_IDLE_ATTEMPTS) {
			throw error;
		}
		if (Date.now() - begin + delay >= SCRIPT_BUDGET_MS) throw error;
		await wait(self.navigator.onLine === false ? 0 : delay);
		delay = Math.min(delay * 2, SCRIPT_RETRY_DELAY_MAX_MS);
	}
}

async function reportScriptFailure(key, error) {
	for (const client of await self.clients.matchAll({type:'window',includeUncontrolled:true})) {
		if (client.url.startsWith(self.registration.scope)) client.postMessage({type:'godot-content-startup-error',file:key,error:String(error)});
	}
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil((async () => {
	for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
	await pruneRuntimes().catch(() => {});
	await self.clients.claim();
})()));

// Each app version records the engine it runs in its own cache. Engines in
// the shared runtime cache that no stored app version records are removed,
// so an engine update does not leave the previous engine on the device.
const RUNTIME_REF = '/.godot-runtime-ref';
async function pruneRuntimes() {
	if (CONFIG.runtime) {
		const own = await caches.open(CACHE);
		await own.put(new URL(RUNTIME_REF, self.registration.scope).href, new Response(CONFIG.runtime.sha256));
	}
	const used = new Set();
	for (const name of await caches.keys()) {
		if (!name.startsWith('godot-app-')) continue;
		const app = await caches.open(name);
		for (const key of await app.keys()) {
			if (new URL(key.url).pathname.endsWith(RUNTIME_REF)) used.add((await (await app.match(key)).text()).trim());
		}
	}
	if (!(await caches.has(RUNTIME_CACHE))) return;
	const runtimes = await caches.open(RUNTIME_CACHE);
	for (const key of await runtimes.keys()) {
		const hash = new URL(key.url).pathname.split('/').pop();
		if (!used.has(hash)) await runtimes.delete(key);
	}
}

function isolated(response) {
	if (!CONFIG.isolation || (response.headers.get('Cross-Origin-Embedder-Policy') === 'require-corp' && response.headers.get('Cross-Origin-Opener-Policy') === 'same-origin')) return response;
	const headers = new Headers(response.headers);
	headers.set('Cross-Origin-Embedder-Policy','require-corp');headers.set('Cross-Origin-Opener-Policy','same-origin');
	return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}

async function fetchFile(request, key, event) {
	let cache;
	try {cache = await caches.open(CACHE);const hit = await cache.match(key);if (hit) return isolated(hit);} catch (_) {}
	if (new URL(key).pathname.endsWith('.js')) {
		// All pool workers join one bounded transfer, even on a cold first visit.
		if (!scripts.has(key)) {
			const job = (async () => {
				try {
					const result = await scriptResponse(request);
					if (cache) await cache.put(key,result.clone()).catch(() => {});
					scripts.delete(key);
					return result;
				} catch (error) {
					setTimeout(() => { if (scripts.get(key) === job) scripts.delete(key); }, SCRIPT_FAILURE_HOLD_MS);
					await reportScriptFailure(key,error);throw error;
				}
			})();
			scripts.set(key,job);
		}
		const job = scripts.get(key);
		event.waitUntil(job.then(() => {},() => {}));
		return (await job).clone();
	}
	const copy = await backgroundCopy(new URL(key).pathname.slice(new URL(self.registration.scope).pathname.length));
	if (copy) {
		const result = isolated(copy);
		if (cache) await cache.put(key,result.clone()).catch(() => {});
		return result;
	}
	const response = await fetch(request);
	if (!response.ok) return response;
	const result = isolated(response);
	if (cache) event.waitUntil(cache.put(key,result.clone()).catch(() => {}));
	return result;
}

self.addEventListener('fetch', event => {
	if (event.request.method !== 'GET') return;
	const url = new URL(event.request.url),scope = new URL(self.registration.scope);
	if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
	let name = url.pathname.slice(scope.pathname.length);
	if (!name) name = CONFIG.page;
	if (!files.has(name)) return; // Content packs have their own verified cache.
	if (CONFIG.runtime && name === CONFIG.runtime.file) {
		event.respondWith(runtimeResponse(event.request,event));
		return;
	}
	const key = new URL(name,scope).href;
	event.respondWith(fetchFile(event.request,key,event).catch(async error => {
		if (event.request.mode === 'navigate') {
			const fallback = await caches.match(new URL(CONFIG.offline,scope));
			if (fallback) return isolated(fallback);
		}
		throw error;
	}));
});

// Chrome finished the background download, possibly after the tab was closed:
// store every file so the next visit starts from the cache.
self.addEventListener('backgroundfetchsuccess', event => event.waitUntil((async () => {
	await storeBackgroundRecords(event.registration);
	// A waiting page checks what is still missing and may fetch it again.
	for (const client of await self.clients.matchAll({type:'window',includeUncontrolled:true})) {
		client.postMessage({type:'godot-background-stored',id:event.registration.id});
	}
	await event.updateUI({title: (CONFIG.title || 'Game') + ' is ready to play'}).catch(() => {});
})()));
// Keep whatever did complete; the rest downloads normally on the next visit.
self.addEventListener('backgroundfetchfail', event => event.waitUntil(storeBackgroundRecords(event.registration)));
self.addEventListener('backgroundfetchclick', event => event.waitUntil((async () => {
	const page = new URL(CONFIG.page, self.registration.scope).href;
	for (const client of await self.clients.matchAll({type:'window',includeUncontrolled:true})) {
		if (client.url.startsWith(self.registration.scope) && 'focus' in client) return client.focus();
	}
	return self.clients.openWindow(page);
})()));

self.addEventListener('message', event => {
	if (event.origin !== self.location.origin) return;
	if (event.data?.type === 'godot-background-plan' && event.ports[0]) {
		// The large files not stored yet, for the page to hand to Background Fetch.
		event.waitUntil((async () => {
			const files = [];
			for (const entry of background.values()) if (!await stored(entry.file)) files.push(entry);
			event.ports[0].postMessage({id:BACKGROUND_ID,title:CONFIG.title || '',icon:CONFIG.icon || '',startMs:BACKGROUND_START_MS,
				files:files.map(entry => ({url:new URL(entry.file,self.registration.scope).href,bytes:entry.bytes,wire:entry.wire}))});
		})());
		return;
	}
	if (event.data === 'claim') event.waitUntil(self.clients.claim());
	if (event.data === 'shell') {
		// Only small files loaded before worker control are backfilled.
		// Never download WASM/PCK/pipelines a second time for offline setup.
		event.waitUntil((async () => {
			for (const name of CONFIG.shell) {
				const key = new URL(name,self.registration.scope).href;
				await fetchFile(new Request(key),key,event).catch(() => {});
			}
		})());
	}
});
