// The end of godot.shader_module.js, which is a worker of the page: compiles
// shader variants off the page's main thread. build.sh puts it after the code
// emcc wrote.
//
// In:  { type: 'load', wasm, gzip }     URL of the .wasm (or a compiled module),
//                                       and whether to fetch its .gz copy
//      { type: 'compile', stages: [{ stage, glsl }] }
// Out: { instantiateMs }
//      { stages: [{ stage, spirv, wgsl }], ms: [glslang, passes, tint], heap }
//      { failed }                       what is wrong with that shader
//      { error }                        the module cannot be used
//
// Tint and glslang abort on an internal error, which leaves the instance
// unusable. The shader that caused it is reported as failed and the next one
// gets a fresh instance of the same compiled module.

/* global GodotShaderModule */

if (typeof importScripts === 'function') {
	const STATUS_NAMES = ['', 'GLSL', 'SPIR-V', 'Tint'];
	let wasm = null;
	let instance = null;

	const download = async function (url, gzip) {
		const response = await fetch(gzip ? `${url}.gz` : url);
		if (!response.ok) {
			throw new Error(`${response.url} (HTTP ${response.status})`);
		}
		// A server may have decoded the copy's gzip already, by its header.
		const packed = gzip && !response.headers.get('content-encoding');
		return WebAssembly.compile(await new Response(packed ? response.body.pipeThrough(new DecompressionStream('gzip')) : response.body).arrayBuffer());
	};

	const load = async function (source, gzip) {
		if (typeof source !== 'string') {
			return source;
		}
		if (!gzip) {
			try {
				return await WebAssembly.compileStreaming(fetch(source));
			} catch (error) {
				// Some hosts serve .wasm with another content type.
			}
			return download(source, false);
		}
		return download(source, true).catch(() => download(source, false));
	};

	const instantiate = async function () {
		instance = await GodotShaderModule({
			instantiateWasm: (imports, done) => {
				WebAssembly.instantiate(wasm, imports).then((created) => done(created, wasm));
				return {};
			},
			printErr: () => {},
		});
	};

	const read = (pointer, size) => instance.HEAPU8.slice(pointer, pointer + size);

	const compile = function (stages) {
		instance._shader_module_begin();
		for (const { stage, glsl } of stages) {
			const source = instance.stringToNewUTF8(glsl);
			const known = instance._shader_module_add_stage(stage, source);
			instance._free(source);
			if (!known) {
				return { failed: `stage ${stage} is not supported` };
			}
		}
		const status = instance._shader_module_compile();
		if (status !== 0) {
			return { failed: `${STATUS_NAMES[status]}: ${new TextDecoder().decode(read(instance._shader_module_log(), instance._shader_module_log_size()))}` };
		}
		return {
			stages: stages.map(({ stage }, i) => ({
				stage,
				spirv: read(instance._shader_module_spirv(i), instance._shader_module_spirv_size(i)),
				wgsl: read(instance._shader_module_wgsl(i), instance._shader_module_wgsl_size(i)),
			})),
			ms: [0, 1, 2].map((step) => instance._shader_module_ms(step)),
			heap: instance.HEAPU8.length,
		};
	};

	self.onmessage = async function ({ data }) {
		try {
			if (data.type === 'load') {
				wasm = await load(data.wasm, data.gzip);
				const start = performance.now();
				await instantiate();
				self.postMessage({ instantiateMs: performance.now() - start });
				return;
			}
			let result = null;
			try {
				result = compile(data.stages);
			} catch (error) {
				result = { failed: String(error) };
				await instantiate();
			}
			self.postMessage(result, (result.stages ?? []).flatMap(({ spirv, wgsl }) => [spirv.buffer, wgsl.buffer]));
		} catch (error) {
			self.postMessage({ error: String(error) });
		}
	};
}
