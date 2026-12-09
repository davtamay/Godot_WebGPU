/* Engine export tooling: verified disk cache, separate from live MEMFS residency. */
'use strict';
(function (root) {
	function createContentStore(catalog, copyToFS, base = location.href, options = {}) {
		if (catalog.version !== 1 || !/^[a-f0-9]{64}$/.test(catalog.release) || !/^[a-z][a-z0-9_-]*$/.test(catalog.application)) throw Error('Invalid content catalog');
		const objects = new Map(), requests = new Map(), inFlight = new Map();
		const cacheName = `godot-content-v1-${catalog.application}`;
		const emit = (event, detail = {}) => console.log('ENGINE_CONTENT', JSON.stringify({event, ...detail}));
		const urlFor = (item) => new URL(item.url, base).href;
		const keyFor = (item) => new URL(`/.godot-content/${catalog.application}/${item.sha256}`, base).href;
		for (const [id, item] of Object.entries(catalog.bundles)) {
			if (!/^[a-z][a-z0-9_-]*$/.test(id) || !/^[a-f0-9]{64}$/.test(item.sha256) ||
				!Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > 268435456 ||
				item.url !== `objects/${item.sha256}.pck` || !item.scene.startsWith('res://')) throw Error('Invalid bundle');
			objects.set(id, item);
		}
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
		async function getBytes(id) {
			if (!objects.has(id)) throw Error(`Unknown bundle: ${id}`);
			if (inFlight.has(id)) return inFlight.get(id);
			const task = (async () => {
				const item = objects.get(id), hit = await cached(item);
				if (hit) { emit('cache_hit', {id, bytes: item.bytes}); return hit; }
				const started = performance.now();
				for (let attempt = 0; ; attempt++) {
					const controller = new AbortController();
					// Large bundles can take longer than 30 seconds on a phone.
					// Cancel stalled transport, not a download still making progress.
					let idle;
					const progress = () => {
						clearTimeout(idle);
						idle = setTimeout(() => controller.abort(Error('Content download stalled')), options.timeoutMs || 30000);
					};
					const deadline = setTimeout(() => controller.abort(Error('Content download deadline exceeded')), options.totalTimeoutMs || 300000);
					progress();
					try {
						emit('download_start', {id, attempt});
						const response = await fetch(urlFor(item), {signal: controller.signal, cache: 'no-store'});
						if (!response.ok) throw Error(`Content HTTP ${response.status}`);
						progress();
						// Bound the decoded body before assembling it. Never cache a partial response.
						const reader = response.body.getReader(), chunks = [];
						let size = 0;
						for (;;) {
							const {value, done} = await reader.read();
							if (done) break;
							if ((size += value.byteLength) > item.bytes) { await reader.cancel(); throw Error('Content exceeds catalog size'); }
							if (value.byteLength) progress();
							chunks.push(value);
						}
						clearTimeout(idle);clearTimeout(deadline);
						const bytes = new Uint8Array(size);
						let at = 0;
						for (const chunk of chunks) { bytes.set(chunk, at); at += chunk.byteLength; }
						await verified(bytes, item);
						let persisted = false;
						try {
							const cache = await caches.open(cacheName);
							await cache.put(keyFor(item), new Response(bytes, {headers: {'Content-Type': 'application/octet-stream'}}));
							persisted = true;
						} catch (error) { emit('cache_write_failed', {id, error: String(error)}); }
						emit('download_verified', {id, bytes: size, persisted, milliseconds: performance.now() - started});
						return bytes;
					} catch (error) {
						if (attempt >= (options.retries ?? 1)) throw error;
					} finally { clearTimeout(idle); clearTimeout(deadline); }
				}
			})();
			inFlight.set(id, task);
			try { return await task; } finally { inFlight.delete(id); }
		}
		let next = 0;
		const api = {
			// A request has one consumer. GDScript owns the node and the temporary pack.
			request(id) {
				const token = ++next;
				requests.set(token, {state: 'pending'});
				getBytes(id).then(bytes => {
					const item = objects.get(id), path = `/tmp/content-${item.sha256}.pck`;
					copyToFS(path, bytes);
					requests.set(token, {state: 'ready', path, scene: item.scene, bytes: item.bytes});
				}).catch(error => {
					requests.set(token, {state: 'failed', error: String(error)});
					emit('request_failed', {id, error: String(error)});
				});
				return token;
			},
			status(token) { return JSON.stringify(requests.get(token) || {state: 'failed', error: 'Expired request'}); },
			forget(token) { requests.delete(token); },
			async prefetch(id) { await getBytes(id); },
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
