// WebGPU templates use current Emscripten. Keep this path separate from
// the legacy/Mono loader, which still supports older Promise behavior.
const WebGPUStartup = {
	metrics: null,
	'begin': function (enabled) {
		WebGPUStartup.metrics = enabled ? { 'version': 1, 'marks': {}, 'downloads': [] } : null;
		if (enabled) {
			window['__godotWebGPUStartup'] = WebGPUStartup.metrics;
			WebGPUStartup['mark']('init_start');
		}
	},
	'mark': function (name) {
		if (WebGPUStartup.metrics) {
			WebGPUStartup.metrics['marks'][name] = performance.now();
		}
	},
	'download': function (file) {
		if (!WebGPUStartup.metrics) {
			return null;
		}
		const row = { 'file': file, 'start_ms': performance.now(), 'decoded_bytes': 0 };
		WebGPUStartup.metrics['downloads'].push(row);
		return row;
	},
	// A previous verified launch can overlap native streaming compilation with
	// creating the thread pool. Use the normal HTTP freshness and credentials
	// rules. The worker returns a module only, never runs the game or owns a GPU.
	'compileLaunch': function (file, size) {
		const metrics = WebGPUStartup.metrics;
		if (!metrics || typeof Worker !== 'function' || typeof WebAssembly.compileStreaming !== 'function' ||
				!Number.isSafeInteger(size) || size <= 0 || !window.isSecureContext || !window.crossOriginIsolated) return null;
		let url;
		try {
			url = new URL(file, document.baseURI);
			if (url.origin !== location.origin || !/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) return null;
		} catch (_) { return null; }
		const code = `
onmessage = async function (event) {
	try {
		const { href, size } = event.data;
		const r = await fetch(href, {mode: 'same-origin', redirect: 'error'});
		if (r.status !== 200 || r.url !== href || r.headers.get('content-type') !== 'application/wasm' ||
				(!r.headers.get('content-encoding') && Number(r.headers.get('content-length')) !== size)) throw new Error();
		postMessage(await WebAssembly.compileStreaming(r));
	} catch (_) { postMessage(null); }
};`;
		return new Promise(resolve => {
			let worker, blob, timer, closed = false;
			const finish = value => {
				if (closed) return;
				closed = true;
				clearTimeout(timer);
				window.removeEventListener('pagehide', cancel);
				if (worker) worker.terminate();
				if (blob) URL.revokeObjectURL(blob);
				const ok = value instanceof WebAssembly.Module;
				metrics['worker_compile'] = ok ? 'ready' : 'fallback';
				if (ok) {
					metrics['wasm_response_url'] = url.href;
					metrics['wasm_streaming'] = true;
				}
				resolve(ok ? value : null);
			};
			const cancel = () => finish(null);
			try {
				blob = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
				worker = new Worker(blob);
				worker.onmessage = event => finish(event.data);
				worker.onmessageerror = cancel;
				worker.onerror = event => { event.preventDefault(); cancel(); };
				timer = setTimeout(cancel, 1200);
				window.addEventListener('pagehide', cancel);
				worker.postMessage({ href: url.href, size });
			} catch (_) { cancel(); }
		});
	},
	// Opt in only on exports built with the parallel ETC fallback. The
	// decoder borrows idle workers or decodes on the original thread.
	'repeatArguments': function (args, env, stamp) {
		const state = WebGPUStartup.metrics;
		const ordinary = Array.isArray(args) && (args.length === 0 ||
				(args.length === 2 && args[0] === '--main-pack' && typeof args[1] === 'string'));
		if (ordinary && state && state === env['__godotWebGPUStartup'] &&
				state['desktopQueue'] === true && state['worker_compile'] === 'ready' && !env['__godotXRSession'] &&
				stamp?.stamp && env['__godotImageOrder']?.sha === stamp.stamp &&
				env['__godotImageOrder']?.['repeatEtcRows'] === true) {
			state['parallelRows'] = true;
			return args.concat('--', '--parallel-etc-rows');
		}
		return args;
	},
	// A threaded repeat launch can use the previous verified start as a
	// conservative sizing hint. Grow only the single shared imported memory
	// before instantiation, when no WASM thread can be accessing it yet.
	'reserveLaunch': function (imports, pages) {
		if (!Number.isSafeInteger(pages) || pages < 1 || pages > 1792 || typeof SharedArrayBuffer === 'undefined') return 0;
		try {
			let memory;
			for (const namespace of Object.values(imports)) {
				for (const value of Object.values(namespace)) {
					if (!(value instanceof WebAssembly.Memory)) continue;
					if (memory && memory !== value) return 0;
					memory = value;
				}
			}
			if (!memory || !(memory.buffer instanceof SharedArrayBuffer)) return 0;
			const delta = pages - memory.buffer.byteLength / 65536;
			if (delta <= 0) return 0;
			memory.grow(delta);
			return delta;
		} catch (_) {
			return 0;
		}
	},
	'init': function (config, path, responsePromise, devicePromise, recoverResponse, fromMenu, workerLaunch) {
		const metrics = WebGPUStartup.metrics;
		const mark = WebGPUStartup['mark'];
		const modulePromise = (workerLaunch ? Promise.resolve(null) : responsePromise).then(function (response) {
			// While the worker loads, Emscripten may already construct its pool.
			// Its instantiateWasm hook below owns both compilation paths.
			let wasm;
			function prepareResponse(source) {
				response = source;
				// Preserve the fetched Response and its browser code-cache metadata.
				// Only synthesize a response when the host sends the wrong MIME type.
				wasm = config.unloadAfterInit ? response : response.clone();
				if (wasm.headers.get('content-type') !== 'application/wasm') {
					wasm = new Response(wasm.body, { 'headers': [['content-type', 'application/wasm']] });
				}
				if (metrics) {
					metrics['wasm_response_url'] = wasm.url;
					metrics['wasm_streaming'] = typeof WebAssembly.compileStreaming === 'function';
				}
			}
			if (!workerLaunch) prepareResponse(response);
			const options = config.getModuleConfig(path, wasm);
			let fail;
			const failed = new Promise(function (resolve, reject) { fail = reject; });
			// A rejected custom instantiateWasm otherwise leaves Emscripten's
			// module Promise pending forever and hides the loading error.
			function compile() {
				mark('wasm_compile_start');
				// Compilation overlaps transfer. Separating instantiation exposes
				// its cost without recompiling the module or buffering its bytes.
				return (workerLaunch ? responsePromise : Promise.resolve()).then(function (result) {
					if (workerLaunch) {
						if (result instanceof WebAssembly.Module) return result;
						prepareResponse(result);
					}
					return typeof WebAssembly.compileStreaming === 'function'
						? WebAssembly.compileStreaming(wasm)
						: wasm.arrayBuffer().then(function (bytes) { return WebAssembly.compile(bytes); });
				}).catch(function (error) {
					// Invalid WASM is not a transport failure. Instantiation and
					// runtime failures are downstream and never enter this catch.
					if (!response || !recoverResponse || (error && error['name'] === 'CompileError')) {
						throw error;
					}
					return recoverResponse(response, error).then(function (bytes) {
						mark('wasm_recovery_download_end');
						if (metrics) {
							metrics['wasm_recovery_mode'] = 'buffered';
							metrics['wasm_recovery_reason'] = String(error);
						}
						mark('wasm_buffered_compile_start');
						return WebAssembly.compile(bytes);
					});
				}).then(function (compiled) {
					mark('wasm_compile_end');
					return compiled;
				});
			}
			// Emscripten creates its entire pthread pool synchronously in Godot().
			// Compile through the original streaming/retry path first on verified,
			// explicitly staged menu launches. Other starts keep parallel creation.
			const staged = fromMenu && fromMenu() ? compile() : null;
			options['instantiateWasm'] = function (imports, done) {
				(staged || compile()).then(function (compiled) {
					if (workerLaunch && metrics?.['worker_compile'] === 'ready' && !window.__godotXRSession &&
							!document.hidden && window.navigator?.deviceMemory >= 8 && window.navigator?.hardwareConcurrency >= 16) {
						metrics['reservedPages'] = WebGPUStartup['reserveLaunch'](imports, metrics['launchPages']);
					}
					mark('wasm_instantiate_start');
					return WebAssembly.instantiate(compiled, imports).then(function (instance) {
						mark('wasm_instantiate_end');
						return WebSplitEngine.instantiated(config, instance).then(function () {
							done(instance, compiled);
						});
					});
				}).catch(fail);
				return {};
			};
			function begin() {
				mark('module_start');
				return Promise.race([Godot(options), failed]);
			}
			return staged ? staged.then(begin) : begin();
		}).then(function (module) {
			mark('module_ready');
			// Persistent storage and the device request are independent.
			mark('filesystem_start');
			return Promise.resolve(module['initFS'](config.persistentPaths)).then(function () {
				mark('filesystem_ready');
				return module;
			});
		});
		return Promise.all([modulePromise, devicePromise]).then(function (values) {
			const module = values[0];
			if (values[1]) {
				module['preinitializedWebGPUDevice'] = values[1];
			}
			mark('init_ready');
			return module;
		}).catch(function (error) {
			mark('init_failed');
			if (metrics) {
				metrics['error'] = String(error);
			}
			throw error;
		});
	},
};
