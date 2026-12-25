// Runs the shader module off the page's main thread.
//
// In:  { type: 'load', script, wasm }   compiled WebAssembly.Module, and the URL
//      of the module's script if it is not part of this file (see package.py)
//      { type: 'compile', id, stage, glsl, clientVersion, spirvVersion }
// Out: { type: 'ready', instantiateMs }
//      { type: 'result', id, status, wgsl, spirv, log, ms: [glslang, passes, tint], heap }
//
// Tint and glslang abort on an internal error, which leaves the instance
// unusable. The shader that caused it is reported as failed and the next one
// gets a fresh instance of the same compiled module.

/* global GodotShaderModule */

const STATUS_CRASHED = 4;

let wasm = null;
let instance = null;

async function instantiate() {
	instance = await GodotShaderModule({
		instantiateWasm: (imports, done) => {
			WebAssembly.instantiate(wasm, imports).then((created) => done(created, wasm));
			return {};
		},
		printErr: () => {},
	});
}

function read(pointer, size) {
	return instance.HEAPU8.slice(pointer, pointer + size);
}

function compile(message) {
	const source = instance.stringToNewUTF8(message.glsl);
	const status = instance._shader_module_compile(message.stage, source, message.clientVersion, message.spirvVersion);
	instance._free(source);
	const text = new TextDecoder();
	return {
		type: 'result',
		id: message.id,
		status,
		wgsl: text.decode(read(instance._shader_module_wgsl(), instance._shader_module_wgsl_size())),
		spirv: read(instance._shader_module_spirv(), instance._shader_module_spirv_size()),
		log: text.decode(read(instance._shader_module_log(), instance._shader_module_log_size())),
		ms: [0, 1, 2].map((step) => instance._shader_module_ms(step)),
		heap: instance.HEAPU8.length,
	};
}

let queue = Promise.resolve();

self.onmessage = (event) => {
	const message = event.data;
	queue = queue.then(async () => {
		if (message.type === 'load') {
			const start = performance.now();
			wasm = message.wasm;
			if (message.script) {
				importScripts(message.script);
			}
			await instantiate();
			self.postMessage({ type: 'ready', instantiateMs: performance.now() - start });
			return;
		}
		try {
			const result = compile(message);
			self.postMessage(result, [result.spirv.buffer]);
		} catch (error) {
			self.postMessage({ type: 'result', id: message.id, status: STATUS_CRASHED, wgsl: '', spirv: null, log: String(error), ms: [0, 0, 0], heap: 0 });
			await instantiate();
		}
	}).catch((error) => self.postMessage({ type: 'error', message: String(error) }));
};
