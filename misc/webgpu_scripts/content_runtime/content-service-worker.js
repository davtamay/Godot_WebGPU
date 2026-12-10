/* Engine-owned partitioned export cache. CONFIG is pinned by the exporter. */
'use strict';
const CONFIG = __CONFIG__;
const PREFIX = 'godot-app-' + self.registration.scope + '-';
const CACHE = PREFIX + CONFIG.version;
const files = new Set(CONFIG.files);
const scripts = new Map();
const SCRIPT_IDLE_MS = 30000;
const RUNTIME_CACHE = 'godot-runtime-v1';

async function runtimeResponse(request, event) {
	const asset = CONFIG.runtime;
	const address = new URL('/.godot-runtime/' + asset.sha256, self.location.origin).href;
	const verify = async response => {
		const bytes = await response.arrayBuffer();
		if (bytes.byteLength !== asset.bytes) throw Error('Runtime size mismatch');
		const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2,'0')).join('');
		if (digest !== asset.sha256) throw Error('Runtime hash mismatch');
		return isolated(new Response(bytes,{headers:{'Content-Type':'application/wasm'}}));
	};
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
	let error;
	for (let attempt = 0; attempt < 4; attempt++) {
		const controller = new AbortController();
		let timer;
		const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), SCRIPT_IDLE_MS); };
		try {
			touch();
			const response = await fetch(new Request(request,{signal:controller.signal}));
			if (!response.ok) throw new Error('Script HTTP ' + response.status);
			const reader = response.body.getReader(), chunks = [];
			while (true) {
				const part = await reader.read();
				if (part.done) break;
				chunks.push(part.value);touch();
			}
			const headers = new Headers(response.headers);
			// Fetch already decoded the body. Do not describe the buffered bytes
			// with the transport's compressed size or encoding.
			headers.delete('Content-Encoding');headers.delete('Content-Length');
			return isolated(new Response(new Blob(chunks),{status:response.status,statusText:response.statusText,headers}));
		} catch (failure) { error = failure; }
		finally { clearTimeout(timer); }
		if (attempt < 3) await new Promise(resolve => setTimeout(resolve,250*(attempt+1)));
	}
	throw error;
}

async function reportScriptFailure(key, error) {
	for (const client of await self.clients.matchAll({type:'window',includeUncontrolled:true})) {
		if (client.url.startsWith(self.registration.scope)) client.postMessage({type:'godot-content-startup-error',file:key,error:String(error)});
	}
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil((async () => {
	for (const name of await caches.keys()) if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
	await self.clients.claim();
})()));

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
					return result;
				} catch (error) { await reportScriptFailure(key,error);throw error; }
				finally { scripts.delete(key); }
			})();
			scripts.set(key,job);
		}
		const job = scripts.get(key);
		event.waitUntil(job.then(() => {},() => {}));
		return (await job).clone();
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

self.addEventListener('message', event => {
	if (event.origin !== self.location.origin) return;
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
