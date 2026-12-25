// Fast Start's page side (split_engine.js) with an engine of two functions: the first
// part calls, through a table, a function that only the rest puts there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (name) => fs.readFileSync(new URL('../../platform/web/js/engine/' + name, import.meta.url), 'utf8');
const source = `${read('startup.js')}\n${read('split_engine.js')}\nthis.Split = WebSplitEngine;`;
const text = (string) => [string.length, ...Buffer.from(string)];
const section = (id, ...bytes) => [id, bytes.length, ...bytes];
const wasm = (...sections) => new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...sections.flat()]);
const TYPE = section(1, 1, 0x60, 0, 1, 0x7f); // () -> i32
const FIRST = wasm(TYPE, section(3, 1, 0), section(4, 1, 0x70, 0, 1),
	section(7, 2, ...text('go'), 0, 0, ...text('%t'), 1, 0),
	section(10, 1, 7, 0, 0x41, 0, 0x11, 0, 0, 0x0b)); // call_indirect slot 0
const REST = wasm(TYPE, section(2, 1, ...text('primary'), ...text('%t'), 1, 0x70, 0, 1), section(3, 1, 0),
	section(9, 1, 0, 0x41, 0, 0x0b, 1, 0), section(10, 1, 4, 0, 0x41, 7, 0x0b)); // slot 0 returns 7

async function page({ session = {}, failures = 0, storage = true } = {}) {
	const state = { reloads: 0, requests: 0, warnings: [], listeners: {}, session };
	const window = {
		location: { search: '', href: 'https://game.example/index.html', reload: () => state.reloads++ },
		addEventListener: (type, listener) => {
			state.listeners[type] = listener;
		},
	};
	Object.defineProperty(window, 'sessionStorage', { get: () => {
		if (!storage) {
			throw new Error('not allowed');
		}
		return { getItem: (key) => session[key] ?? null, setItem: (key, value) => {
			session[key] = value;
		} };
	} });
	const context = {
		window, performance, Response, URL, URLSearchParams, Blob, WebAssembly, Promise,
		console: { warn: (message) => state.warnings.push(message) },
		setTimeout: (callback) => setImmediate(callback),
		// No Worker here: this also covers pages whose policy forbids it.
		fetch: async (url) => {
			state.requests++;
			assert.equal(url, 'https://game.example/index.rest.wasm');
			return state.requests <= failures ? new Response('', { status: 503 }) : new Response(REST);
		},
	};
	vm.runInNewContext(source, context);
	state.split = context.Split;
	state.config = { engineRest: 'index.rest.wasm', compression: '' };
	state.first = (await WebAssembly.instantiate(FIRST)).instance;
	return state;
}

const trap = (first) => {
	try {
		first.exports.go();
	} catch (error) {
		return error;
	}
	return null;
};

{
	const p = await page();
	await p.split.instantiated(p.config, p.first);
	assert.equal(p.requests, 0, 'the start does not wait for the rest');
	await p.split.join(p.config);
	assert.equal(p.first.exports.go(), 7);
	assert.equal(p.split.missed(new WebAssembly.RuntimeError('unreachable')), false, 'a later crash is the game\'s own');
	assert.equal(p.reloads, 0);
}
{
	const p = await page();
	await p.split.instantiated(p.config, p.first);
	const error = trap(p.first);
	assert(error instanceof WebAssembly.RuntimeError);
	p.listeners.error({ error: new Error('of the game') });
	assert.equal(p.reloads, 0, 'other errors do not reload');
	p.listeners.error({ error });
	assert.equal(p.reloads, 1);
	const next = await page({ session: p.session });
	await next.split.instantiated(next.config, next.first);
	assert.equal(next.first.exports.go(), 7, 'the second start has all of the engine before it runs');
	assert.equal(next.split.missed(error), false, 'and never reloads again');
}
{
	const p = await page({ storage: false });
	await p.split.instantiated(p.config, p.first);
	assert.equal(p.split.missed(trap(p.first)), false, 'without storage it would reload forever');
	assert.equal(p.reloads, 0);
}
{
	const p = await page({ failures: 4 });
	await p.split.instantiated(p.config, p.first);
	await p.split.join(p.config);
	assert.equal(p.first.exports.go(), 7, 'a bad connection only delays the rest');
}
{
	const p = await page();
	await p.split.instantiated({ engineRest: '' }, p.first);
	assert.equal(p.split.first, null, 'an engine in one piece is left alone');
}
console.log('PASS: the rest joins, a missing function starts over once, and bad connections are retried');
