// Test a built shader module as the page uses it: the worker's messages, the
// binding numbers the engine expects, and what a bad shader leaves behind.
// verify.mjs compares the module with the exporter; this needs no bake.
//
//   node test-module.mjs <directory with godot.shader_module.js and .wasm>

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const directory = path.resolve(process.argv[2]);
const root = path.resolve(import.meta.dirname, '../../..');
const script = readFileSync(path.join(directory, 'godot.shader_module.js'), 'utf8');

const version = execFileSync(process.platform === 'win32' ? 'python' : 'python3', [path.join(root, 'drivers/webgpu/shader_module_version.py')], { encoding: 'utf8' }).trim();
assert.equal(script.split('\n', 1)[0], `/* godot-shader-module ${version} */`, 'the version of these sources');

// The worker's global scope, as far as the script uses it.
let reply = null;
const self = { postMessage: (message) => reply(message) };
const require = createRequire(import.meta.url);
// eslint-disable-next-line no-new-func
new Function('importScripts', 'self', 'require', '__filename', '__dirname', 'module', 'exports', script)(() => {}, self, require, path.join(directory, 'godot.shader_module.js'), directory, {}, {});
const ask = (data) => new Promise((resolve) => {
	reply = resolve;
	self.onmessage({ data });
});

const loaded = await ask({ type: 'load', wasm: await WebAssembly.compile(readFileSync(path.join(directory, 'godot.shader_module.wasm'))) });
assert.equal(loaded.error, undefined);
assert.ok(loaded.instantiateMs > 0);

const VERTEX = 0;
const FRAGMENT = 1;
const COMPUTE = 4;
const vertex = `#version 450
layout(location = 0) in vec3 position;
layout(location = 0) out vec2 uv;
layout(push_constant, std430) uniform Params { mat4 transform; vec4 tint; } params;
void main() { uv = position.xy; gl_Position = params.transform * vec4(position, 1.0); }`;
const fragment = `#version 450
layout(location = 0) in vec2 uv;
layout(location = 0) out vec4 color;
layout(set = 1, binding = 3) uniform sampler2D albedo;
layout(push_constant, std430) uniform Params { mat4 transform; vec4 tint; } params;
void main() { color = texture(albedo, uv) * params.tint; }`;
const compute = `#version 450
layout(local_size_x = 8) in;
layout(set = 0, binding = 2, std430) restrict buffer Data { float values[]; } data;
void main() { data.values[gl_GlobalInvocationID.x] *= 2.0; }`;

const text = (stage) => new TextDecoder().decode(stage.wgsl);
const bindings = (wgsl) => [...wgsl.matchAll(/@group\((\d+)u?\)\s*@binding\((\d+)u?\)\s*var(?:<([^>]*)>)?\s+\w+\s*:\s*(\w+)/g)].map(([, group, binding, space, type]) => `${group}.${binding} ${space ?? type}`).sort();

const compileBoth = async function () {
	const result = await ask({ type: 'compile', stages: [{ stage: VERTEX, glsl: vertex }, { stage: FRAGMENT, glsl: fragment }] });
	assert.equal(result.failed, undefined);
	assert.deepEqual(result.stages.map(({ stage }) => stage), [VERTEX, FRAGMENT]);
	for (const stage of result.stages) {
		assert.equal(new DataView(stage.spirv.buffer).getUint32(0, true), 0x07230203, 'SPIR-V');
	}
	assert.match(text(result.stages[0]), /@vertex/);
	assert.match(text(result.stages[1]), /@fragment/);
	return result.stages.map((stage) => bindings(text(stage)));
};

// Push constants are the storage buffer 510 of group 0, and a combined sampler
// is an image with its sampler behind it (shader_passes_webgpu.h).
const expected = {
	vertex: ['0.510 storage, read'],
	fragment: ['0.510 storage, read', '1.3 texture_2d', '1.4 sampler'],
	compute: ['0.2 storage, read_write'],
};
const graphics = await compileBoth();
const result = await ask({ type: 'compile', stages: [{ stage: COMPUTE, glsl: compute }] });
assert.equal(result.failed, undefined);
assert.match(text(result.stages[0]), /@compute/);
const found = { vertex: graphics[0], fragment: graphics[1], compute: bindings(text(result.stages[0])) };
assert.deepEqual(found, expected);

// A bad shader is a failure of its own, with glslang's reason, and the next one compiles.
const bad = await ask({ type: 'compile', stages: [{ stage: FRAGMENT, glsl: '#version 450\nvoid main() { nonsense(); }' }] });
assert.match(bad.failed, /nonsense/);
assert.match((await ask({ type: 'compile', stages: [{ stage: 17, glsl: compute }] })).failed, /stage 17/);
assert.deepEqual(await compileBoth(), graphics);

console.log(`shader module ${version}: OK`);
process.exit(0);
