const Preloader = /** @constructor */ function () { // eslint-disable-line no-unused-vars
	const filesWithInvalidTotal = {};
	const responseErrors = new WeakMap();
	function getTrackedResponse(response, load_status, preserve, timing) {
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
				load_status.done = true;
				if (timing) {
					timing['body_end_ms'] = performance.now();
				}
				reader.releaseLock();
				return Promise.resolve();
			});
		}
		function failed(error) {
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
	function fetchPayload(file) {
		if (compressedExt === '') {
			return fetch(file);
		}
		return fetch(file + compressedExt).then(function (response) {
			if (!response.ok) {
				// No such copy after all; the original is still there.
				return fetch(file);
			}
			if (response.headers.get('content-encoding')) {
				return response;
			}
			return new Response(response.body.pipeThrough(new DecompressionStream('gzip')), { headers: response.headers });
		});
	}

	// Called by the engine before anything is fetched.
	this.setCompression = function (mode) {
		// Only what the browser can decode itself is worth asking for; brotli
		// has no DecompressionStream format, so those exports fall back to the
		// originals and rely on the host to serve the compressed copy.
		const supported = typeof DecompressionStream !== 'undefined' && mode === 'gzip';
		compressedExt = supported ? '.gz' : '';
	};

	function loadFetch(file, tracker, fileSize, raw) {
		const timing = WebGPUStartup['download'](file);
		tracker[file] = {
			total: fileSize || 0,
			loaded: 0,
			done: false,
		};
		queueProgress();
		return fetchPayload(file).then(function (response) {
			if (timing) {
				timing['headers_ms'] = performance.now();
				timing['url'] = response.url;
			}
			if (!response.ok) {
				return Promise.reject(new Error(`Failed loading file '${file}'`));
			}
			const tr = getTrackedResponse(response, tracker[file], raw && !!timing, timing);
			if (raw) {
				return Promise.resolve(tr);
			}
			return tr.arrayBuffer();
		}).catch(function (error) {
			tracker[file].done = true;
			if (timing) {
				timing['error'] = String(error);
				timing['failed_ms'] = performance.now();
			}
			throw error;
		});
	}

	function retry(func, attempts = 1) {
		function onerror(err) {
			if (attempts <= 1) {
				return Promise.reject(err);
			}
			return new Promise(function (resolve, reject) {
				setTimeout(function () {
					retry(func, attempts - 1).then(resolve).catch(reject);
				}, 1000);
			});
		}
		return func().catch(onerror);
	}

	const DOWNLOAD_ATTEMPTS_MAX = 4;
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
		return retry(loadFetch.bind(null, file, loadingFiles, fileSize, raw), DOWNLOAD_ATTEMPTS_MAX);
	};

	// A raw response resolves at headers, outside loadPromise's body retry.
	// Only a confirmed read failure permits recovery. Buffer this replacement
	// so subsequent interruptions use the existing bounded full-download retry.
	this.recoverResponse = function (response, error, file, fileSize) {
		return (responseErrors.get(response) || Promise.resolve(null)).then(function (bodyError) {
			if (!bodyError) {
				throw error;
			}
			WebGPUStartup['mark']('wasm_recovery_start');
			return retry(loadFetch.bind(null, file, loadingFiles, fileSize, false), DOWNLOAD_ATTEMPTS_MAX);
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
