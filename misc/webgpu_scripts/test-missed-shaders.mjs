import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

// The page's list of shaders the export did not bake: what goes into it, what
// it starts from, and the file it saves. missed-shaders-smoke.mjs runs the
// whole loop with an engine.
const source = fs.readFileSync(new URL('../../platform/web/js/libs/library_godot_webgpu.js', import.meta.url), 'utf8');

function page({ storage = new Map(), search = '', blocked = false } = {}) {
	const saved = [];
	const printed = [];
	const library = {};
	const window = {
		location: { search },
		setTimeout: (callback) => callback(),
		get localStorage() {
			if (blocked) {
				throw new Error('storage is blocked');
			}
			return { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) };
		},
	};
	const context = {
		window,
		Blob: class {
			constructor(parts) {
				this.text = parts.join('');
			}
		},
		URL: { createObjectURL: (blob) => blob.text, revokeObjectURL() {} },
		document: { createElement: () => ({ click() { saved.push({ name: this.download, text: this.href }); } }) },
		GodotRuntime: { parseString: (text) => text, print: (text) => printed.push(text) },
		LibraryManager: { library },
		autoAddDeps() {},
		mergeInto: (target, functions) => Object.assign(target, functions),
		addToLibrary: (functions) => Object.assign(library, functions),
	};
	vm.runInNewContext(source, context);
	return {
		add: (message) => library.godot_js_webgpu_add_missed_shaders(JSON.stringify({ engine: 'build', project: 'game', ...message })),
		save() {
			window.__godotWebGPUSaveMissedShaders();
			const file = saved.pop();
			assert.equal(file.name, 'webgpu_shaders.missed');
			return JSON.parse(file.text);
		},
		printed,
	};
}

const shader = (code, renderer = 'mobile') => ({ renderer, path: '', code });
const codes = (list) => list.shaders.map((entry) => entry.code);
const file = (...shaders) => JSON.stringify({ version: 1, engine: 'older build', project: 'game', shaders });

// Every shader once, per renderer, and one hint for the session.
const storage = new Map();
let game = page({ storage });
game.add({ shaders: [shader('a'), shader('b')] });
game.add({ shaders: [shader('a'), shader('a', 'forward_plus'), shader('')] });
let list = game.save();
assert.equal(list.version, 1);
assert.equal(list.engine, 'build');
assert.deepEqual(codes(list), ['a', 'b', 'a']);
assert.equal(game.printed.length, 1);

// A later session adds to what this browser found and to the shipped list,
// which counts whichever engine build recorded it.
game = page({ storage });
game.add({ shaders: [shader('c')], shipped: file(shader('b'), shader('d')) });
assert.deepEqual(codes(game.save()), ['b', 'd', 'a', 'a', 'c']);

// Another game on the same origin, or another engine build, starts over.
for (const other of [{ project: 'other' }, { engine: 'other' }]) {
	game = page({ storage: new Map(storage) });
	game.add({ shaders: [shader('e')], ...other });
	assert.deepEqual(codes(game.save()), ['e']);
}

// ?missedshaders=fresh ignores both.
game = page({ storage: new Map(storage), search: '?missedshaders=fresh' });
game.add({ shaders: [shader('f')], shipped: file(shader('d')) });
assert.deepEqual(codes(game.save()), ['f']);

// Blocked storage and a damaged shipped list lose nothing of this session.
for (const shipped of ['', 'not json', 'null', '{"shaders":5}', '{"shaders":[null,{}]}']) {
	game = page({ blocked: true });
	game.add({ shaders: [shader('g')], shipped });
	assert.deepEqual(codes(game.save()), ['g']);
}

console.log('missed shaders: page list OK');
