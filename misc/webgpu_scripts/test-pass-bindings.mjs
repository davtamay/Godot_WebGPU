import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const library = readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js', import.meta.url), 'utf8');
const source = library.slice(library.indexOf('godot_js_webgpu_pass_ops: function'), library.indexOf('godot_js_webgpu_use_subgroups__sig'));

function fixture() {
	const words = new Uint32Array(4096);
	const calls = [];
	const draws = [];
	const state = new Map();
	function draw(...args) {
		draws.push([args, Array.from(state.entries())]);
	}
	const pass = {
		setPipeline() {},
		setViewport() {},
		setBindGroup(slot, group, offsets = [], start = 0, length = 0) {
			const binding = [group, ...Array.from(offsets).slice(start, start + length)];
			state.set(slot, binding);
			calls.push([slot, ...binding]);
		},
		draw, drawIndexed: draw, drawIndirect: draw, drawIndexedIndirect: draw,
	};
	const encode = runInNewContext('({' + source + '}).godot_js_webgpu_pass_ops', {
		HEAPU32: words,
		HEAPF32: new Float32Array(words.buffer),
		GodotWebGPUPassOps: { offsets: null },
		WebGPU: { getJsObject: (id) => id === 1 || id === 2 ? pass : id },
	});
	function send(stream, encoder = 1) {
		words.set(stream, 5);
		encode(encoder, 20, stream.length);
	}
	return { send, calls, draws };
}

const bind = (slot, handle, ...offsets) => [2, slot, handle, offsets.length, ...offsets];

test('only exact duplicate bindings are elided across draws and pipelines', () => {
	const { send, calls, draws } = fixture();
	const a = bind(0, 5, 256, 512);
	const b = bind(1, 6);
	send([...a, ...b, 5, 90, 1, 0, 0, 1, 9, ...a, ...b, 7, 8, 4, 0,
		...bind(0, 5, 256, 768), ...bind(0, 5, 256), ...bind(0, 7, 256), ...a]);
	assert.deepEqual(calls, [[0, 5, 256, 512], [1, 6], [0, 5, 256, 768], [0, 5, 256], [0, 7, 256], [0, 5, 256, 512]]);
	assert.deepEqual(draws[0][1], draws[1][1]);
});

test('reused command memory, pass switches and flushes rebind the first group', () => {
	const { send, calls } = fixture();
	const batch = [...bind(3, 8), ...bind(3, 8)];
	send(batch);
	send(batch);
	send(batch, 2);
	assert.deepEqual(calls, [[3, 8], [3, 8], [3, 8]]);
	assert.throws(() => send([99]), /unknown render-pass op/);
});

test('null groups invalidate the cache and additional slots pass through', () => {
	const { send, calls } = fixture();
	send([5, 0, 0, 0, 0, ...bind(0, 8), ...bind(0, 0), ...bind(0, 0), ...bind(0, 8), ...bind(4, 8), ...bind(4, 8)]);
	assert.deepEqual(calls, [[0, 8], [0, 0], [0, 0], [0, 8], [4, 8], [4, 8]]);
});

test('all dynamic offsets matter even after another slot uses the scratch array', () => {
	const { send, calls } = fixture();
	const values = Array.from({ length: 16 }, (_, i) => i * 256);
	const a = bind(2, 17, ...values);
	values[15] = 0xffffff00;
	send([...a, ...bind(0, 12, ...values), ...a, ...bind(2, 17, ...values)]);
	assert.equal(calls.length, 3);
	assert.equal(calls[2].at(-1), 0xffffff00);
});

test('every direct and indirect draw observes the reference slot state in mixed streams', () => {
	const { send, draws } = fixture();
	const expected = [];
	const state = new Map();
	let seed = 715;
	const random = (n) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor(seed / 4294967296 * n);
	};
	for (let batch = 0; batch < 32; batch++) {
		const stream = [];
		for (let i = 0; i < 128; i++) {
			const slot = random(6);
			let value = state.get(slot);
			if (!value || random(2)) {
				value = [10 + random(3), ...Array.from({ length: random(5) }, () => random(6) * 256)];
			}
			state.set(slot, value);
			stream.push(...bind(slot, ...value), 1, 20 + random(6), 9, 0, 0, 0, 0, 0, 0);
			const command = [[5, 6, 1, 0, 0], [6, 3, 1, 0, -1, 0], [7, 32, 0, 0], [8, 32, 0, 0]][random(4)];
			stream.push(...command);
			expected.push(Array.from(state.entries()));
		}
		send(stream);
	}
	assert.deepEqual(draws.map((row) => row[1]), expected);
});
