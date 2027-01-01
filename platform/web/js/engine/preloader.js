const Preloader = /** @constructor */ function () { // eslint-disable-line no-unused-vars
	const filesWithInvalidTotal = {};
	// Bad connections: a download that keeps bringing new bytes is never
	// abandoned. A retry resumes where the last attempt stopped when the host
	// allows it (Range with If-Range), a connection silent for STALL_MS is
	// closed and opened again, retries wait longer each time up to
	// RETRY_DELAY_MAX_MS, and nothing is retried while the browser is offline.
	// A download fails only after IDLE_ATTEMPTS_MAX attempts in a row brought
	// no new byte, or on an HTTP status that a retry cannot change.
	const STALL_MS = 30000;
	const RETRY_DELAY_MS = 1000;
	const RETRY_DELAY_MAX_MS = 30000;
	const IDLE_ATTEMPTS_MAX = 8;
	// The streamed WASM download keeps the bytes it received, up to this
	// many, so that a recovery after its connection breaks continues from
	// there instead of from the start.
	const STREAM_KEEP_MAX = 64 * 1024 * 1024;
	const permanentErrors = new WeakSet();

	function noop() {}

	// Closes a response whose body will not be read.
	function discard(response) {
		if (response.body) {
			response.body.cancel(null).catch(noop);
		}
	}

	function httpError(file, status) {
		const error = new Error(`Failed loading file '${file}' (HTTP ${status})`);
		// Missing or forbidden stays that way; a timeout, rate limit or server
		// error may not.
		if (status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429) {
			permanentErrors.add(error);
		}
		return error;
	}

	function isOffline() {
		return typeof navigator !== 'undefined' && navigator.onLine === false;
	}

	function whenOnline() {
		if (!isOffline() || typeof window === 'undefined' || !window.addEventListener) {
			return Promise.resolve();
		}
		return new Promise(function (resolve) {
			let poll = 0;
			function online() {
				window.removeEventListener('online', online);
				clearInterval(poll);
				resolve();
			}
			window.addEventListener('online', online);
			// In case the event is missed.
			poll = setInterval(function () {
				if (!isOffline()) {
					online();
				}
			}, RETRY_DELAY_MAX_MS);
		});
	}

	// Calls func(state) until it succeeds. func sets state.progressed when it
	// received bytes no earlier attempt had.
	function retry(func) {
		let idle = 0;
		let delay = RETRY_DELAY_MS;
		function run() {
			const state = { progressed: false };
			return func(state).catch(function (error) {
				if (permanentErrors.has(error)) {
					throw error;
				}
				if (state.progressed) {
					idle = 0;
					delay = RETRY_DELAY_MS;
				} else if (!isOffline() && ++idle >= IDLE_ATTEMPTS_MAX) {
					throw error;
				}
				const wait = isOffline() ? 0 : delay;
				delay = Math.min(delay * 2, RETRY_DELAY_MAX_MS);
				return new Promise(function (resolve) {
					setTimeout(resolve, wait);
				}).then(whenOnline).then(run);
			});
		}
		return run();
	}

	// Closes a connection that has been silent for STALL_MS.
	function watchdog(controller) {
		let timer = 0;
		return {
			touch: function () {
				clearTimeout(timer);
				if (controller) {
					timer = setTimeout(function () {
						controller.abort(new Error('Download stalled: no data for 30 seconds'));
					}, STALL_MS);
				}
			},
			stop: function () {
				clearTimeout(timer);
			},
		};
	}

	function newController() {
		return typeof AbortController === 'function' ? new AbortController() : null;
	}

	const responseErrors = new WeakMap();
	function getTrackedResponse(response, load_status, preserve, timing, watch, record) {
		let complete;
		const bodyError = new Promise(function (resolve) { complete = resolve; });
		// Observe a drained clone for progress, retaining the native Response
		// for WASM streaming and its browser code-cache metadata. Unlike an
		// unread reusable clone, this branch does not retain the full download.
		const reader = (preserve ? response.clone() : response).body.getReader();
		function onloadprogress(reader, controller) {
			return reader.read().then(function (result) {
				if (load_status.done) {
					return Promise.resolve();
				}
				if (result.value) {
					watch.touch();
					if (record) {
						record(result.value);
					}
					if (controller) {
						controller.enqueue(result.value);
					}
					load_status.loaded += result.value.length;
					if (timing) {
						timing['decoded_bytes'] = load_status.loaded;
					}
				}
				if (!result.done) {
					return onloadprogress(reader, controller);
				}
				watch.stop();
				load_status.done = true;
				if (timing) {
					timing['body_end_ms'] = performance.now();
				}
				reader.releaseLock();
				return Promise.resolve();
			});
		}
		function failed(error) {
			watch.stop();
			load_status.done = true;
			if (timing) {
				timing['error'] = String(error);
				timing['failed_ms'] = performance.now();
			}
			reader.releaseLock();
			complete(error);
		}
		if (preserve) {
			// Errors also reach the original body/streaming compiler. Handle
			// this observer's rejection so it cannot become unhandled.
			onloadprogress(reader, null).then(function () { complete(null); }).catch(failed);
			responseErrors.set(response, bodyError);
			return response;
		}
		const tracked = new Response(new ReadableStream({
			start: function (controller) {
				onloadprogress(reader, controller).then(function () {
					complete(null);
					controller.close();
				}).catch(function (error) {
					failed(error);
					controller.error(error);
				});
			},
		}), { headers: response.headers });
		responseErrors.set(tracked, bodyError);
		return tracked;
	}

	// Extension of the precompressed copies this export carries, if any (see
	// the "compression/mode" export option). Empty when the export has none,
	// or when the browser cannot decode the format they use.
	let compressedExt = '';

	// Ask for the precompressed copy directly and decode it here, rather than
	// leaving it to the host to negotiate an encoding: a static host that
	// serves files exactly as they are on disk cannot do that, and most of
	// them are. A host that DOES negotiate has already sent the plain bytes,
	// which the content-encoding header says, so they are passed through.
	function fetchPayload(file, signal, keep) {
		const init = signal ? { signal: signal } : undefined;
		if (compressedExt === '') {
			return fetch(file, init);
		}
		return fetch(file + compressedExt, init).then(function (response) {
			if (!response.ok) {
				// No such copy after all; the original is still there.
				return fetch(file, init);
			}
			if (response.headers.get('content-encoding')) {
				return response;
			}
			let body = response.body;
			if (keep) {
				// Keep the compressed bytes as they arrive: a resumed transfer
				// continues the same gzip stream from that byte.
				keep.gzip = true;
				body = body.pipeThrough(new TransformStream({
					transform: function (chunk, controller) {
						keepChunk(keep, chunk);
						controller.enqueue(chunk);
					},
				}));
			}
			return new Response(body.pipeThrough(new DecompressionStream('gzip')), { headers: response.headers });
		});
	}

	// What a streamed download received so far, for recoverResponse.
	const streamKept = new WeakMap();
	function keepChunk(keep, chunk) {
		if (!keep.enabled) {
			return;
		}
		if (keep.length + chunk.length > STREAM_KEEP_MAX) {
			keep.enabled = false;
			keep.chunks = [];
			keep.length = 0;
			return;
		}
		keep.chunks.push(chunk);
		keep.length += chunk.length;
	}

	// Called by the engine before anything is fetched.
	this.setCompression = function (mode) {
		// Only what the browser can decode itself is worth asking for; brotli
		// has no DecompressionStream format, so those exports fall back to the
		// originals and rely on the host to serve the compressed copy.
		const supported = typeof DecompressionStream !== 'undefined' && mode === 'gzip';
		compressedExt = supported ? '.gz' : '';
	};

	// The streaming path: resolves with the Response at its headers, so the
	// WASM compiler can read the body as it arrives. A body that fails later
	// is downloaded again by recoverResponse.
	function loadStream(file, tracker, fileSize) {
		const timing = WebGPUStartup['download'](file);
		tracker[file] = {
			total: fileSize || 0,
			loaded: 0,
			done: false,
		};
		queueProgress();
		const controller = newController();
		const watch = watchdog(controller);
		watch.touch();
		const keep = { enabled: true, gzip: false, chunks: [], length: 0, validator: '' };
		return fetchPayload(file, controller ? controller.signal : null, keep).then(function (response) {
			watch.touch();
			if (timing) {
				timing['headers_ms'] = performance.now();
				timing['url'] = response.url;
			}
			if (!response.ok) {
				throw httpError(file, response.status);
			}
			// Resuming needs a strong validator and the bytes as stored on the
			// host: a host that encodes on the fly cannot continue mid-file.
			const etag = response.headers.get('etag') || '';
			keep.validator = etag && !etag.startsWith('W/') ? etag : response.headers.get('last-modified') || '';
			if (response.status !== 200 || !keep.validator || response.headers.get('content-encoding')) {
				keep.enabled = false;
			}
			const record = keep.gzip ? null : function (chunk) {
				keepChunk(keep, chunk);
			};
			const tracked = getTrackedResponse(response, tracker[file], !!timing, timing, watch, record);
			streamKept.set(tracked, keep);
			// A body that arrived whole needs no recovery: free the copy.
			responseErrors.get(tracked).then(function (error) {
				if (!error) {
					keep.enabled = false;
					keep.chunks = [];
					keep.length = 0;
				}
			});
			return tracked;
		}).catch(function (error) {
			watch.stop();
			tracker[file].done = true;
			if (timing) {
				timing['error'] = String(error);
				timing['failed_ms'] = performance.now();
			}
			throw error;
		});
	}

	// The whole file as an ArrayBuffer. Each retry continues from the last
	// byte received when the host supports ranges for this file; otherwise
	// it starts again from the beginning.
	function loadBuffered(file, tracker, fileSize, seed = null) {
		const timing = WebGPUStartup['download'](file);
		const status = {
			total: fileSize || 0,
			loaded: 0,
			done: false,
		};
		tracker[file] = status;
		queueProgress();
		let bytes = new Uint8Array(fileSize > 0 ? fileSize : 1 << 20);
		let length = 0; // Decoded bytes in `bytes`.
		let wire = 0; // Bytes of the current transfer received so far.
		let highWater = 0; // The furthest any attempt got.
		let compressed = compressedExt;
		let decode = false; // Gzip decoded here rather than by the browser.
		let decoder = null;
		let validator = '';
		let resumable = false;
		let attempts = 0;
		let followImages = file.endsWith('.pck') && WebFirstImages.enabled() ? WebFirstImages.follow() : null;

		function append(chunk) {
			if (length + chunk.length > bytes.length) {
				const grown = new Uint8Array(Math.max(bytes.length * 2, length + chunk.length));
				grown.set(bytes.subarray(0, length));
				bytes = grown;
			}
			bytes.set(chunk, length);
			length += chunk.length;
			status.loaded = length;
			if (followImages) {
				followImages(bytes, length);
			}
			if (timing) {
				timing['decoded_bytes'] = length;
			}
		}

		function newDecoder() {
			const stream = new DecompressionStream('gzip');
			const reader = stream.readable.getReader();
			function pump() {
				return reader.read().then(function (result) {
					if (!result.done) {
						append(result.value);
						return pump();
					}
					return null;
				});
			}
			const done = pump();
			// Undecodable bytes: resuming into this decoder cannot help.
			done.catch(function () {
				resumable = false;
			});
			return { writer: stream.writable.getWriter(), done: done };
		}

		// Start from what an earlier streamed download of this file received.
		function applySeed() {
			if (!seed || !seed.enabled || !seed.length) {
				return;
			}
			const chunks = seed.chunks;
			seed.chunks = [];
			compressed = seed.gzip ? compressedExt : '';
			decode = seed.gzip;
			validator = seed.validator;
			resumable = true;
			if (decode) {
				decoder = newDecoder();
				chunks.forEach(function (chunk) {
					decoder.writer.write(chunk).catch(noop);
				});
			} else {
				chunks.forEach(append);
			}
			wire = seed.length;
			highWater = wire;
			if (timing) {
				timing['seeded_bytes'] = wire;
			}
		}

		function restart() {
			if (decoder) {
				decoder.writer.abort().catch(noop);
			}
			decoder = decode ? newDecoder() : null;
			if (length > 0) {
				followImages = null; // The rest is up to the engine.
			}
			length = 0;
			wire = 0;
			status.loaded = 0;
		}

		function open(signal) {
			const headers = {};
			if (wire > 0) {
				headers['Range'] = `bytes=${wire}-`;
				headers['If-Range'] = validator;
			}
			return fetch(compressed ? file + compressed : file, { headers: headers, signal: signal }).then(function (response) {
				// No such copy after all; the original is still there.
				if (compressed && wire === 0 && (response.status === 404 || response.status === 410)) {
					compressed = '';
					discard(response);
					return open(signal);
				}
				return response;
			});
		}

		function attempt(state) {
			attempts++;
			if (wire > 0 && !resumable) {
				restart();
			}
			const controller = newController();
			const watch = watchdog(controller);
			watch.touch();
			return open(controller ? controller.signal : null).then(function (response) {
				watch.touch();
				if (timing) {
					timing['headers_ms'] = performance.now();
					timing['url'] = response.url;
				}
				if (response.status === 206 && wire > 0) {
					const range = /^bytes (\d+)-/.exec(response.headers.get('content-range') || '');
					if (!range || Number(range[1]) !== wire) {
						discard(response);
						resumable = false;
						throw new Error(`Failed loading file '${file}' (unexpected range)`);
					}
					if (timing) {
						timing['resumed_bytes'] = (timing['resumed_bytes'] || 0) + wire;
					}
				} else if (response.status === 200) {
					// The whole file, from the start: also what a host without
					// ranges sends, or one whose file changed since.
					decode = !!compressed && !response.headers.get('content-encoding');
					restart();
					const etag = response.headers.get('etag') || '';
					// If-Range accepts only a strong ETag or a date.
					validator = etag && !etag.startsWith('W/') ? etag : response.headers.get('last-modified') || '';
					resumable = validator !== '' && !response.headers.get('content-encoding');
				} else {
					discard(response);
					if (response.status === 416) {
						// The range no longer fits this file: start again.
						resumable = false;
						throw new Error(`Failed loading file '${file}' (range not satisfiable)`);
					}
					throw httpError(file, response.status);
				}
				const reader = response.body.getReader();
				function pump() {
					return reader.read().then(function (result) {
						if (result.done) {
							return null;
						}
						watch.touch();
						const chunk = result.value;
						wire += chunk.length;
						if (wire > highWater) {
							highWater = wire;
							state.progressed = true;
						}
						if (decoder) {
							return decoder.writer.write(chunk).then(pump);
						}
						append(chunk);
						return pump();
					});
				}
				return pump();
			}).then(function () {
				watch.stop();
				if (decoder) {
					return decoder.writer.close().then(function () {
						return decoder.done;
					});
				}
				return null;
			}).catch(function (error) {
				watch.stop();
				if (timing) {
					timing['retry_error'] = String(error);
				}
				throw error;
			});
		}

		applySeed();
		return retry(attempt).then(function () {
			status.done = true;
			if (timing) {
				timing['body_end_ms'] = performance.now();
				timing['attempts'] = attempts;
			}
			return length === bytes.length ? bytes.buffer : bytes.slice(0, length).buffer;
		}, function (error) {
			if (decoder) {
				decoder.writer.abort().catch(noop);
			}
			status.done = true;
			if (timing) {
				timing['error'] = String(error);
				timing['failed_ms'] = performance.now();
				timing['attempts'] = attempts;
			}
			throw error;
		});
	}

	const loadingFiles = {};
	const lastProgress = { loaded: 0, total: 0 };
	let progressFunc = null;
	let progressQueued = false;

	function queueProgress() {
		if (!progressQueued) {
			progressQueued = true;
			requestAnimationFrame(animateProgress);
		}
	}

	const animateProgress = function () {
		progressQueued = false;
		let loaded = 0;
		let total = 0;
		let totalIsValid = true;
		let progressIsFinal = true;

		Object.keys(loadingFiles).forEach(function (file) {
			const stat = loadingFiles[file];
			if (stat.poll) {
				stat.poll();
			}
			if (!stat.done) {
				progressIsFinal = false;
			}
			if (!totalIsValid || stat.total === 0) {
				if (stat.total === 0 && !(file in filesWithInvalidTotal)) {
					console.error(`File ${file} doesn't have a valid file size established.`); // eslint-disable-line no-console
					filesWithInvalidTotal[file] = true;
				}
				totalIsValid = false;
				total = 0;
			} else {
				total += stat.total;
			}
			loaded += stat.loaded;
		});
		if (loaded !== lastProgress.loaded || total !== lastProgress.total) {
			lastProgress.loaded = loaded;
			lastProgress.total = total;
			if (typeof progressFunc === 'function') {
				progressFunc(loaded, total);
			}
		}
		if (!progressIsFinal) {
			queueProgress();
		}
	};

	this.animateProgress = queueProgress;

	this.setProgressFunc = function (callback) {
		progressFunc = callback;
	};

	this.loadPromise = function (file, fileSize, raw = false) {
		if (raw) {
			return retry(function () {
				return loadStream(file, loadingFiles, fileSize);
			});
		}
		return loadBuffered(file, loadingFiles, fileSize);
	};

	// A whole file, downloaded like the game's files but not counted in the
	// loading bar.
	this.fetchFile = function (file) {
		return loadBuffered(file, {}, 0);
	};

	// A raw response resolves at headers, outside loadPromise's body retry.
	// Only a confirmed read failure permits recovery, which downloads the
	// file again in full, resuming across any further interruptions.
	this.recoverResponse = function (response, error, file, fileSize) {
		return (responseErrors.get(response) || Promise.resolve(null)).then(function (bodyError) {
			if (!bodyError) {
				throw error;
			}
			WebGPUStartup['mark']('wasm_recovery_start');
			return loadBuffered(file, loadingFiles, fileSize, streamKept.get(response));
		});
	};

	// Runs as a worker: while the engine starts, the page's own thread is busy
	// and would leave a download waiting. Writes the file into shared memory,
	// state = [bytes written, 0 loading / 1 complete / 2 failed]. Past `scene`
	// the game runs and may wait for a byte, page included, so from there the
	// worker resumes a broken download by itself.
	const STREAM_WORKER = `
onmessage = async function (event) {
	const { file, extension, bytes, state, start, scene, stall, keep, parts } = event.data;
	// A speculative load may read at most two verified chunks. The chosen
	// presentation resumes this same worker, including normal fallback.
	const leadParts = event.data.leadParts === 1 ? 1 : 2;
	let opened = !event.data.hold;
	let refillLead = null;
	const admitted = opened ? Promise.resolve() : new Promise(resolve => {
		onmessage = function (msg) {
			if (!opened && msg.data === 'resume') {
				opened = true;
				resolve();
				if (refillLead) refillLead();
			}
		};
	});
	const kept = [];
	let keptLength = 0;
	let validator = '';
	let decode = false;
	let at = 0;
	const partSize = 8 * 1024 * 1024;
	const verified = !extension && Array.isArray(parts) && parts.length > 1 && parts.length <= 256 &&
			parts.length === Math.ceil(bytes.length / partSize) && parts.every(h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h)) &&
			typeof crypto !== 'undefined' && crypto.subtle && !/[?#]/.test(file);
	// Optional immutable alternate for the last two chunks. Authorize only
	// against this export's exact ordinary pair, length and scene boundary.
	// Unmodified exports and stale plans use the original layout.
	const plan = event.data.sceneTail;
	const split = verified && plan && plan.v === 1 && plan.bytes === bytes.length &&
			plan.scene === scene && Number.isSafeInteger(scene) && scene > start &&
			scene > (parts.length - 2) * partSize && scene < (parts.length - 1) * partSize &&
			bytes.length - scene <= partSize && Array.isArray(plan.source) && plan.source.length === 2 &&
			plan.source.every((h,i) => h === parts[parts.length - 2 + i]) &&
			Array.isArray(plan.hashes) && plan.hashes.length === 2 &&
			plan.hashes.every(h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h));
	const hashes = split ? parts.slice(0, -2).concat(plan.hashes) : parts;
	const partBytes = function (i) {
		if (i >= hashes.length) return 0;
		if (split && i === hashes.length - 2) return scene - i * partSize;
		if (split && i === hashes.length - 1) return bytes.length - scene;
		return Math.min(partSize, bytes.length - i * partSize);
	};
	const checkPart = async function (data, i) {
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
		if (data.length !== partBytes(i) ||
				Array.from(digest, x => x.toString(16).padStart(2, '0')).join('') !== hashes[i]) {
			throw new Error('Wrong pack part');
		}
	};
	const publish = function (chunk) {
		if (at + chunk.length > bytes.length) {
			throw new Error('Not the size the export recorded');
		}
		bytes.set(chunk, at);
		const before = at;
		at += chunk.length;
		Atomics.store(state, 0, at);
		if (before < start && at >= start) {
			postMessage({ status: 'start' });
		}
		if (before < scene && at >= scene && at < bytes.length) {
			postMessage({ status: 'scene' });
		}
	};
	if (verified) {
		// Let normal HTTP caching enforce private, no-store, Vary and
		// revalidation. Never persist data in an application cache. The
		// exporter gives each part the same access policy as the main pack.
		const readers = new Set();
		const readPart = async function (i) {
			const controller = new AbortController();
			readers.add(controller);
			const timer = setTimeout(() => controller.abort(), stall);
			try {
				const resp = await fetch(file + '.' + hashes[i] + '.pck', { signal: controller.signal });
				if (resp.status !== 200 || !resp.body) {
					throw new Error('Missing part');
				}
				const reader = resp.body.getReader();
				const data = new Uint8Array(partBytes(i));
				let pos = 0;
				for (;;) {
					const item = await reader.read();
					if (item.done) {
						break;
					}
					data.set(item.value, pos);
					pos += item.value.length;
				}
				if (pos !== data.length) {
					throw new Error('Short part');
				}
				await checkPart(data, i);
				return data;
			} catch (err) {
				controller.abort();
				return null;
			} finally {
				clearTimeout(timer);
				readers.delete(controller);
			}
		};
		// Refill after each ordered publication, without waiting for a
		// whole batch. At most three unpublished 8 MiB parts are resident.
		const slots = event.data.slots === 1 || event.data.slots === 2 ? event.data.slots : 3;
		const pending = new Map();
		let next = 0;
		// On adoption the first verified read may still be in flight.
		// Fill unused slots now. Only the ordered loop can publish bytes.
		const refill = function () {
			while (pending.size < slots && next + pending.size < parts.length) {
				const index = next + pending.size;
				if (!opened && index >= leadParts) break;
				// The worker can start the tail as soon as the verified first
				// scene is published, without a main-thread round trip.
				if (split && index === parts.length - 1 && at < scene) break;
				pending.set(index, readPart(index));
			}
		};
		if (!opened) refillLead = refill;
		for (; next < parts.length; next++) {
			if (!opened && next >= leadParts) await admitted;
			refill();
			const data = await pending.get(next);
			pending.delete(next);
			if (!data) {
				// A corrupt early part must not wait on an unrelated stalled
				// part. Only this loop publishes bytes into the shared buffer.
				for (const reader of readers) {
					reader.abort();
				}
				pending.clear();
				break;
			}
			publish(data);
		}
		refillLead = null;
		if (at === bytes.length) {
			Atomics.store(state, 1, 1);
			if (state.length >= 3) {
				Atomics.store(state, 2, parts.length);
			}
			postMessage({ status: 'complete', parts: parts.length });
			return;
		}
		// Missing or corrupt part. Retry the original full file, validating
		// its remaining bytes against this export before publishing them.
	}
	if (!opened) await admitted;
	const download = async function () {
		const controller = new AbortController();
		let timer = 0;
		const touch = function () {
			clearTimeout(timer);
			timer = setTimeout(function () {
				controller.abort(new Error('Download stalled'));
			}, stall);
		};
		try {
			touch();
			const init = { signal: controller.signal };
			let skip = at;
			let response = null;
			if (extension) {
				response = await fetch(file + extension, init);
				decode = response.ok && !response.headers.get('content-encoding');
				if (!response.ok) {
					response.body && response.body.cancel().catch(function () {});
					response = null;
				}
			}
			if (!response) {
				if (at > 0 && validator && !decode) {
					init.headers = { 'Range': 'bytes=' + at + '-', 'If-Range': validator };
				}
				response = await fetch(file, init);
			}
			if (response.status === 206 && (response.headers.get('content-range') || '').startsWith('bytes ' + at + '-')) {
				skip = 0;
			} else if (response.status !== 200) {
				throw new Error('HTTP ' + response.status);
			}
			validator = '';
			if (!response.headers.get('content-encoding')) {
				const etag = response.headers.get('etag') || '';
				validator = etag && !etag.startsWith('W/') ? etag : response.headers.get('last-modified') || '';
			}
			let body = response.body;
			if (decode) {
				body = body.pipeThrough(new TransformStream({
					transform: function (chunk, output) {
						touch();
						keptLength += chunk.length;
						if (keptLength <= keep) {
							kept.push(chunk);
						} else {
							kept.length = 0;
						}
						output.enqueue(chunk);
					},
				})).pipeThrough(new DecompressionStream('gzip'));
			}
			const reader = body.getReader();
			let partIndex = Math.ceil(at / partSize);
			let scratch = verified ? new Uint8Array(partBytes(partIndex)) : null;
			let pos = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) {
					break;
				}
				touch();
				if (skip >= value.length) {
					skip -= value.length;
					continue;
				}
				const chunk = value.subarray(skip);
				skip = 0;
				if (!verified) {
					publish(chunk);
					continue;
				}
				for (let off = 0; off < chunk.length;) {
					const count = Math.min(scratch.length - pos, chunk.length - off);
					if (!count) {
						throw new Error('Excess pack bytes');
					}
					scratch.set(chunk.subarray(off, off + count), pos);
					pos += count;
					off += count;
					if (pos === scratch.length) {
						await checkPart(scratch, partIndex++);
						publish(scratch);
						scratch = new Uint8Array(partBytes(partIndex));
						pos = 0;
					}
				}
			}
			if (at !== bytes.length) {
				throw new Error('Not the size the export recorded');
			}
		} finally {
			clearTimeout(timer);
		}
	};
	for (let idle = 0; ;) {
		const before = at;
		try {
			await download();
			Atomics.store(state, 1, 1);
			postMessage({ status: 'complete' });
			return;
		} catch (error) {
			idle = at > before ? 0 : idle + 1;
			if ((!verified && at < scene) || idle >= 8) {
				Atomics.store(state, 1, 2);
				postMessage({ status: 'failed', invalid: !!verified, lost: at >= scene, validator: validator, gzip: decode, kept: kept, length: decode ? (kept.length ? keptLength : 0) : at });
				return;
			}
			const pause = Math.min(1000 * Math.pow(2, idle), 30000);
			await new Promise(function (resolve) {
				setTimeout(resolve, pause);
			});
		}
	}
};`;

	// For a file preloadStreamed let the engine start with: resolves once the
	// main scene's part of it is there, and once all of it is.
	this.streamed = null;
	this.whole = null;

	// Preloads a file into shared memory and resolves when its first `start`
	// bytes are there; the engine's file system waits for the others if they are
	// read before they arrive. Anything that prevents this preloads as usual.
	this.observeStream = function (file, status) {
		status.poll();
		loadingFiles[file] = status;
		queueProgress();
	};

	this.preloadStreamed = function (file, path, fileSize, start, scene, parts, slots, lead) {
		const me = this;
		const sceneSize = scene > start && scene < fileSize ? scene : fileSize;
		let bytes = new Uint8Array(0);
		let state = new Int32Array(2);
		let worker = null;
		let source = '';
		if (start > 0 && start < fileSize && window['crossOriginIsolated'] && typeof SharedArrayBuffer !== 'undefined' && typeof Worker !== 'undefined' && window.location.search.indexOf('nostreampack') < 0) {
			try {
				bytes = new Uint8Array(new SharedArrayBuffer(fileSize));
				state = new Int32Array(new SharedArrayBuffer(12));
				source = URL.createObjectURL(new Blob([STREAM_WORKER], { 'type': 'text/javascript' }));
				worker = new Worker(source);
			} catch (e) {
				worker = null;
			}
			URL.revokeObjectURL(source);
		}
		if (lead) {
			if (!worker) return null;
			lead.worker = worker;
		}
		if (!worker) {
			return this.preload(file, path, fileSize);
		}
		const timing = WebGPUStartup['download'](file);
		const status = {
			total: sceneSize,
			loaded: 0,
			done: false,
			poll: function () {
				const arrived = Atomics.load(state, 0);
				status.loaded = Math.min(arrived, sceneSize);
				if (timing) {
					timing['decoded_bytes'] = arrived;
				}
			},
		};
		loadingFiles[file] = status;
		if (lead) lead.status = status;
		else queueProgress();
		return new Promise(function (resolve, reject) {
			let started = false;
			let sceneArrived = noop;
			let finish = noop;
			let fail = noop;
			function playable() {
				status.poll();
				status.done = true;
				sceneArrived();
			}
			function complete() {
				worker.terminate();
				playable();
				if (timing) {
					timing['body_end_ms'] = performance.now();
				}
				finish();
			}
			function failed(message) {
				worker.terminate();
				if (message['invalid']) {
					const error = new Error('Failed to verify main pack');
					if (started) {
						fail(error);
					} else {
						reject(error);
					}
					return;
				}
				if (message['lost']) {
					// The game goes on without what is missing.
					console.error(`Failed loading the rest of file '${file}'`);
					fail(new Error(`Failed loading the rest of file '${file}'`));
					return;
				}
				const seed = { enabled: false, gzip: !!message['gzip'], chunks: message['kept'] || [], length: message['length'] || 0, validator: message['validator'] || '' };
				seed.enabled = !!seed.validator && seed.length > 0;
				if (seed.enabled && !seed.gzip) {
					seed.chunks = [bytes.slice(0, seed.length)];
				}
				const rest = loadBuffered(file, loadingFiles, fileSize, seed);
				if (!started) {
					rest.then(function (buffer) {
						me.preloadedFiles.push({ path: path, buffer: buffer });
						resolve();
					}).catch(reject);
					return;
				}
				rest.then(function (buffer) {
					if (buffer.byteLength !== fileSize) {
						throw new Error(`Failed loading file '${file}' (not the size the export recorded)`);
					}
					bytes.set(new Uint8Array(buffer));
					Atomics.store(state, 0, fileSize);
					Atomics.store(state, 1, 1);
					sceneArrived();
					finish();
				}).catch(fail);
			}
			worker.onmessage = function (event) {
				const message = event.data;
				if (message['status'] === 'start') {
					started = true;
					me.whole = new Promise(function (done, error) {
						finish = done;
						fail = error;
					});
					me.streamed = Promise.race([new Promise(function (done) {
						sceneArrived = done;
					}), me.whole]);
					// Reported by whoever waits for them.
					me.whole.catch(noop);
					me.streamed.catch(noop);
					me.preloadedFiles.push({ path: path, bytes: bytes, state: state });
					resolve();
				} else if (message['status'] === 'scene') {
					playable();
				} else if (message['status'] === 'complete') {
					if (timing && message['parts']) {
						timing['verified_parts'] = message['parts'];
					}
					complete();
				} else {
					failed(message);
				}
			};
			// The page's security policy may not allow this worker.
			worker.onerror = function () {
				if (lead && !started) {
					lead.blocked = true;
					worker.terminate();
					reject(new Error('Early pack worker failed'));
					return;
				}
				failed({});
			};
			worker.postMessage({
				'file': new URL(file, window.location.href).href,
				'extension': compressedExt,
				'bytes': bytes,
				'state': state,
				'start': start,
				'scene': sceneSize,
				'sceneTail': window['__godotSceneTail'],
				'hold': !!lead,
				'leadParts': lead?.parts,
				'parts': parts,
				'slots': slots,
				'stall': STALL_MS,
				'keep': STREAM_KEEP_MAX,
			});
		});
	};

	this.preloadedFiles = [];
	this.preload = function (pathOrBuffer, destPath, fileSize) {
		let buffer = null;
		if (typeof pathOrBuffer === 'string') {
			const me = this;
			return this.loadPromise(pathOrBuffer, fileSize).then(function (buf) {
				me.preloadedFiles.push({
					path: destPath || pathOrBuffer,
					buffer: buf,
				});
				return Promise.resolve();
			});
		} else if (pathOrBuffer instanceof ArrayBuffer) {
			buffer = new Uint8Array(pathOrBuffer);
		} else if (ArrayBuffer.isView(pathOrBuffer)) {
			buffer = new Uint8Array(pathOrBuffer.buffer);
		}
		if (buffer) {
			this.preloadedFiles.push({
				path: destPath,
				buffer: pathOrBuffer,
			});
			return Promise.resolve();
		}
		return Promise.reject(new Error('Invalid object for preloading'));
	};
};
