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
	'init': function (config, path, responsePromise, devicePromise, recoverResponse, fromMenu) {
		const metrics = WebGPUStartup.metrics;
		const mark = WebGPUStartup['mark'];
		const modulePromise = responsePromise.then(function (response) {
			// Preserve the fetched Response and its browser code-cache metadata.
			// Only synthesize a response when the host sends the wrong MIME type.
			let wasm = config.unloadAfterInit ? response : response.clone();
			if (wasm.headers.get('content-type') !== 'application/wasm') {
				wasm = new Response(wasm.body, { 'headers': [['content-type', 'application/wasm']] });
			}
			if (metrics) {
				metrics['wasm_response_url'] = wasm.url;
				metrics['wasm_streaming'] = typeof WebAssembly.compileStreaming === 'function';
			}
			const options = config.getModuleConfig(path, wasm);
			let fail;
			const failed = new Promise(function (resolve, reject) { fail = reject; });
			// A rejected custom instantiateWasm otherwise leaves Emscripten's
			// module Promise pending forever and hides the loading error.
			function compile() {
				mark('wasm_compile_start');
				// Compilation overlaps transfer. Separating instantiation exposes
				// its cost without recompiling the module or buffering its bytes.
				return Promise.resolve().then(function () {
					return typeof WebAssembly.compileStreaming === 'function'
						? WebAssembly.compileStreaming(wasm)
						: wasm.arrayBuffer().then(function (bytes) { return WebAssembly.compile(bytes); });
				}).catch(function (error) {
					// Invalid WASM is not a transport failure. Instantiation and
					// runtime failures are downstream and never enter this catch.
					if (!recoverResponse || (error && error['name'] === 'CompileError')) {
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
