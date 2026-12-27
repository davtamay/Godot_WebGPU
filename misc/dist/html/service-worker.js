// This service worker is required to expose an exported Godot project as a
// Progressive Web App. It provides an offline fallback page telling the user
// that they need an Internet connection to run the project if desired.
// Incrementing CACHE_VERSION will kick off the install event and force
// previously cached resources to be updated from the network.
/** @type {string} */
const CACHE_VERSION = '___GODOT_VERSION___';
/** @type {string} */
const CACHE_PREFIX = '___GODOT_NAME___-sw-cache-';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;
/** @type {string} */
const OFFLINE_URL = '___GODOT_OFFLINE_PAGE___';
/** @type {boolean} */
const ENSURE_CROSSORIGIN_ISOLATION_HEADERS = ___GODOT_ENSURE_CROSSORIGIN_ISOLATION_HEADERS___;
// Files that will be cached on load.
/** @type {string[]} */
const CACHED_FILES = ___GODOT_CACHE___;
// Files that we might not want the user to preload, and will only be cached on first load.
/** @type {string[]} */
const CACHEABLE_FILES = ___GODOT_OPT_CACHE___;
const FULL_CACHE = CACHED_FILES.concat(CACHEABLE_FILES);
// Large files a first visit hands to the browser's Background Fetch (see the
// "progressive_web_app/background_download" export option), so the download
// continues while the tab is hidden or closed. Only the page can start one;
// this worker answers the loader from it and stores the results.
/** @type {{files: {file: string, bytes: number, wire: number}[], title: string, icon: string}} */
const BACKGROUND = ___GODOT_BACKGROUND___;
const BACKGROUND_FILES = new Map(BACKGROUND.files.map((entry) => [entry.file, entry]));
const BACKGROUND_ID = 'godot-download-' + CACHE_VERSION;
// A browser can offer Background Fetch and still never download (the browser
// Playwright bundles does). One that has not received a byte after this long
// is cancelled and the files load the ordinary way. One that has started is
// never cancelled: the browser pauses it while the connection is down and
// resumes it, so it outlasts a bad connection where an ordinary download fails.
const BACKGROUND_START_MS = BACKGROUND.startMs || 60000;

self.addEventListener('install', (event) => {
	if (BACKGROUND_FILES.size > 0 && !self.registration.active) {
		// First visit: the page registers this worker before downloading and
		// waits for it to take control, so activate at once. Fetching the
		// files here would download everything a second time; they are
		// stored as the page requests them (and the rest on 'godot-cache-missing').
		// Updates still wait as below, so a running game decides when to update.
		event.waitUntil(self.skipWaiting());
		return;
	}
	event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(CACHED_FILES).then(() => {
		// The page registers this worker only after it has loaded the heavy
		// files, so those requests never reached the worker. Fetch them now
		// (usually from the HTTP cache) so a second visit can start offline.
		// A failure here leaves them to be cached on demand, as before.
		return Promise.all(CACHEABLE_FILES.map((file) => cache.add(file).catch(() => {})));
	})));
});

/**
 * The cached page for a navigation to the project's own page: index.html
 * with any query string, or the directory URL itself. Navigations carry no
 * useful referrer, so the path is taken relative to the worker's scope.
 * @param {Cache} cache
 * @param {string} url
 * @returns {Promise<Response|undefined>}
 */
function matchProjectPage(cache, url) {
	const scope = self.registration.scope;
	if (!url.startsWith(scope)) {
		return Promise.resolve(undefined);
	}
	const path = url.slice(scope.length).split(/[?#]/)[0];
	if (path === '' || path === CACHED_FILES[0]) {
		return cache.match(CACHED_FILES[0]);
	}
	return Promise.resolve(undefined);
}

self.addEventListener('activate', (event) => {
	event.waitUntil(caches.keys().then(
		function (keys) {
			// Remove old caches.
			return Promise.all(keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME).map((key) => caches.delete(key)));
		}
	).then(function () {
		// Enable navigation preload if available.
		return ('navigationPreload' in self.registration) ? self.registration.navigationPreload.enable() : Promise.resolve();
	}));
});

/**
 * Ensures that the response has the correct COEP/COOP headers
 * @param {Response} response
 * @returns {Response}
 */
function ensureCrossOriginIsolationHeaders(response) {
	if (response.headers.get('Cross-Origin-Embedder-Policy') === 'require-corp'
		&& response.headers.get('Cross-Origin-Opener-Policy') === 'same-origin') {
		return response;
	}

	const crossOriginIsolatedHeaders = new Headers(response.headers);
	crossOriginIsolatedHeaders.set('Cross-Origin-Embedder-Policy', 'require-corp');
	crossOriginIsolatedHeaders.set('Cross-Origin-Opener-Policy', 'same-origin');
	const newResponse = new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: crossOriginIsolatedHeaders,
	});

	return newResponse;
}

/**
 * Resolves once the download has gone BACKGROUND_START_MS without its first
 * byte, after cancelling it; otherwise never resolves.
 * @param {BackgroundFetchRegistration} download
 * @returns {Promise<null>}
 */
function backgroundStall(download) {
	return new Promise((resolve) => {
		const since = Date.now();
		const timer = setInterval(async () => {
			if (download.result || download.downloaded > 0) {
				clearInterval(timer);
				return;
			}
			if (Date.now() - since < BACKGROUND_START_MS) {
				return;
			}
			clearInterval(timer);
			await download.abort().catch(() => {});
			resolve(null);
		}, 1000);
	});
}

/**
 * A failed download can still report a record as 200 OK with a cut-off body,
 * so a copy counts only with the length the export recorded: the original
 * size, or the size of the requested file itself (a .gz copy).
 * @param {string} name
 * @param {Response} response
 * @returns {Promise<Response|null>} A fresh response with the same headers, or null.
 */
async function completeCopy(name, response) {
	const entry = BACKGROUND_FILES.get(name);
	const bytes = await response.arrayBuffer();
	if (!entry || (bytes.byteLength !== entry.bytes && bytes.byteLength !== entry.wire)) {
		return null;
	}
	return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * The completed background copy of one file, or null when there is none: no
 * download running, the file not in it, or its download failed.
 * @param {string} name
 * @returns {Promise<Response|null>}
 */
async function backgroundCopy(name) {
	if (!BACKGROUND_FILES.has(name) || !self.registration.backgroundFetch) {
		return null;
	}
	try {
		const download = await self.registration.backgroundFetch.get(BACKGROUND_ID);
		if (!download) {
			return null;
		}
		const record = await download.match(new URL(name, self.registration.scope).href);
		if (!record) {
			return null;
		}
		const response = await Promise.race([record.responseReady, backgroundStall(download)]);
		return response && response.ok ? await completeCopy(name, response) : null;
	} catch (e) {
		return null;
	}
}

/**
 * Stores the completed files of a background download where requests look.
 * @param {BackgroundFetchRegistration} download
 */
async function storeBackgroundRecords(download) {
	const cache = await caches.open(CACHE_NAME);
	const scope = self.registration.scope;
	for (const record of await download.matchAll()) {
		const url = record.request.url;
		if (!url.startsWith(scope) || !BACKGROUND_FILES.has(url.slice(scope.length)) || await cache.match(url)) {
			continue;
		}
		try {
			const response = await record.responseReady;
			let copy = response.ok ? await completeCopy(url.slice(scope.length), response) : null;
			if (copy) {
				if (ENSURE_CROSSORIGIN_ISOLATION_HEADERS) {
					copy = ensureCrossOriginIsolationHeaders(copy);
				}
				await cache.put(url, copy);
			}
		} catch (e) {
			// This file downloads normally next time.
		}
	}
}

// The browser finished the background download, possibly after the tab was
// closed: store every file so the next visit starts from the cache.
self.addEventListener('backgroundfetchsuccess', (event) => {
	event.waitUntil((async () => {
		await storeBackgroundRecords(event.registration);
		// A waiting page checks what is still missing and may fetch it again.
		for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
			client.postMessage({ type: 'godot-background-stored', id: event.registration.id });
		}
		await event.updateUI({ title: BACKGROUND.title + ' is ready to play' }).catch(() => {});
	})());
});
// Keep whatever did complete; the rest downloads normally on the next visit.
self.addEventListener('backgroundfetchfail', (event) => {
	event.waitUntil(storeBackgroundRecords(event.registration));
});
self.addEventListener('backgroundfetchclick', (event) => {
	event.waitUntil((async () => {
		for (const client of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
			if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
				return client.focus();
			}
		}
		return self.clients.openWindow(new URL(CACHED_FILES[0], self.registration.scope).href);
	})());
});

/**
 * Calls fetch and cache the result if it is cacheable
 * @param {FetchEvent} event
 * @param {Cache} cache
 * @param {boolean} isCacheable
 * @returns {Response}
 */
async function fetchAndCache(event, cache, isCacheable) {
	// Use the preloaded response, if it's there
	/** @type { Response } */
	let response = await event.preloadResponse;
	if (response == null) {
		// Or, go over network.
		response = await self.fetch(event.request);
	}

	if (ENSURE_CROSSORIGIN_ISOLATION_HEADERS) {
		response = ensureCrossOriginIsolationHeaders(response);
	}

	// And update the cache, with whole files only: a resumed download asks
	// for the rest of a file (206), and an interrupted body fails the write.
	if (isCacheable && response.status === 200) {
		cache.put(event.request, response.clone()).catch(() => {});
	}

	return response;
}

self.addEventListener(
	'fetch',
	/**
	 * Triggered on fetch
	 * @param {FetchEvent} event
	 */
	(event) => {
		const isNavigate = event.request.mode === 'navigate';
		const url = event.request.url || '';
		const referrer = event.request.referrer || '';
		// The worker that streams the main pack (see preloadStreamed) sends no referrer.
		const base = referrer ? referrer.slice(0, referrer.lastIndexOf('/') + 1) : self.registration.scope;
		const local = url.startsWith(base) ? url.replace(base, '') : '';
		const isCacheable = FULL_CACHE.some((v) => v === local) || (base === referrer && base.endsWith(CACHED_FILES[0]));
		if (isNavigate || isCacheable) {
			event.respondWith((async () => {
				// Try to use cache first
				const cache = await caches.open(CACHE_NAME);
				if (isNavigate) {
					// Check if we have full cache during HTML page request.
					/** @type {Response[]} */
					const fullCache = await Promise.all(FULL_CACHE.map((name) => cache.match(name)));
					const missing = fullCache.some((v) => v === undefined);
					if (missing) {
						try {
							// Try network if some cached file is missing (so we can display offline page in case).
							const response = await fetchAndCache(event, cache, isCacheable);
							return response;
						} catch (e) {
							// And return the hopefully always cached offline page in case of network failure.
							console.error('Network error: ', e); // eslint-disable-line no-console
							return caches.match(OFFLINE_URL);
						}
					}
				}
				let cached = await cache.match(event.request);
				if (cached == null && isNavigate) {
					cached = await matchProjectPage(cache, url);
				}
				if (cached != null) {
					if (ENSURE_CROSSORIGIN_ISOLATION_HEADERS) {
						cached = ensureCrossOriginIsolationHeaders(cached);
					}
					return cached;
				}
				// A first visit may be downloading it in the background.
				let copy = await backgroundCopy(local);
				if (copy != null) {
					if (ENSURE_CROSSORIGIN_ISOLATION_HEADERS) {
						copy = ensureCrossOriginIsolationHeaders(copy);
					}
					await cache.put(event.request, copy.clone()).catch(() => {});
					return copy;
				}
				// Try network if don't have it in cache.
				const response = await fetchAndCache(event, cache, isCacheable);
				return response;
			})());
		} else if (ENSURE_CROSSORIGIN_ISOLATION_HEADERS) {
			event.respondWith((async () => {
				let response = await fetch(event.request);
				response = ensureCrossOriginIsolationHeaders(response);
				return response;
			})());
		}
	}
);

self.addEventListener('message', (event) => {
	// No cross origin
	if (event.origin !== self.origin) {
		return;
	}
	const type = event.data && event.data.type;
	if (type === 'godot-background-plan' && event.ports[0]) {
		// The large files not stored yet, for the page to hand to Background Fetch.
		event.waitUntil((async () => {
			const cache = await caches.open(CACHE_NAME);
			const files = [];
			for (const entry of BACKGROUND_FILES.values()) {
				const url = new URL(entry.file, self.registration.scope).href;
				if (!await cache.match(url)) {
					files.push({ url: url, bytes: entry.bytes, wire: entry.wire });
				}
			}
			event.ports[0].postMessage({ id: BACKGROUND_ID, title: BACKGROUND.title, icon: BACKGROUND.icon, startMs: BACKGROUND_START_MS, files: files });
		})());
		return;
	}
	if (type === 'godot-cache-missing') {
		// The page and its scripts loaded before this worker took control.
		event.waitUntil(caches.open(CACHE_NAME).then((cache) => Promise.all(FULL_CACHE.map((file) => cache.match(file).then((hit) => (hit ? null : cache.add(file).catch(() => {})))))));
		return;
	}
	const id = event.source.id || '';
	const msg = event.data || '';
	// Ensure it's one of our clients.
	self.clients.get(id).then(function (client) {
		if (!client) {
			return; // Not a valid client.
		}
		if (msg === 'claim') {
			self.skipWaiting().then(() => self.clients.claim());
		} else if (msg === 'clear') {
			caches.delete(CACHE_NAME);
		} else if (msg === 'update') {
			self.skipWaiting().then(() => self.clients.claim()).then(() => self.clients.matchAll()).then((all) => all.forEach((c) => c.navigate(c.url)));
		}
	});
});
