// WebGPU templates use current Emscripten. Keep this path separate from
// the legacy/Mono loader, which still supports older Promise behavior.
const WebGPUStartup = {
	'init': function (config, path, responsePromise, devicePromise) {
		const modulePromise = responsePromise.then(function (response) {
			// A retained, unread clone buffers the entire WASM download. Only
			// keep that branch when the caller explicitly wants another init.
			const stream = config.unloadAfterInit ? response.body : response.clone().body;
			const wasm = new Response(stream, { 'headers': [['content-type', 'application/wasm']] });
			const options = config.getModuleConfig(path, wasm);
			let fail;
			const failed = new Promise(function (resolve, reject) { fail = reject; });
			// A rejected custom instantiateWasm otherwise leaves Emscripten's
			// module Promise pending forever and hides the loading error.
			options['instantiateWasm'] = function (imports, done) {
				const compiled = typeof WebAssembly.instantiateStreaming === 'function'
					? WebAssembly.instantiateStreaming(wasm, imports)
					: wasm.arrayBuffer().then(function (bytes) { return WebAssembly.instantiate(bytes, imports); });
				compiled.then(function (result) { done(result['instance'], result['module']); }).catch(fail);
				return {};
			};
			return Promise.race([Godot(options), failed]);
		}).then(function (module) {
			// Persistent storage and the device request are independent.
			return Promise.resolve(module['initFS'](config.persistentPaths)).then(function () { return module; });
		});
		return Promise.all([modulePromise, devicePromise]).then(function (values) {
			const module = values[0];
			if (values[1]) {
				module['preinitializedWebGPUDevice'] = values[1];
			}
			return module;
		});
	},
};
