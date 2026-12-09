/* Engine-owned partitioned export cache. CONFIG is pinned by the exporter. */
'use strict';
const CONFIG = __CONFIG__;
const PREFIX = 'godot-app-' + self.registration.scope + '-';
const CACHE = PREFIX + CONFIG.version;
const files = new Set(CONFIG.files);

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
