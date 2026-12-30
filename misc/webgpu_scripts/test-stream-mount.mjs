import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';

const read = name => fs.readFileSync(new URL(name, import.meta.url),'utf8');
const source = read('verified_pack/mount.js');
const reach = Function(read('content_runtime/stream_reach.js') + ';return godotStreamReach')();

function setUp() {
	const env = {};
	Function('window', source)(env);
	const api = env.GodotVerifiedMount;
	const manifest = { size: 120, sha: 'a'.repeat(64) };
	const ticket = { bytes: new Uint8Array(120), length: 120, exclusive: true };
	api.seal(ticket.bytes, manifest, 4);
	return { env, api, manifest, ticket };
}

test('mount proof is bound to exact bytes, manifest, generation and ownership', () => {
	const { api, env, manifest, ticket } = setUp();
	const path = '/tmp/zone.pck';
	let calls = 0;
	const engine = { rtenv: { claimVerifiedPack() { calls++; return true; } } };
	assert.equal(api.claim(engine, path, ticket, manifest, 5), false);
	assert.equal(api.claim(engine, path, ticket, { ...manifest }, 4), false);
	assert.equal(api.claim(engine, path, { ...ticket, bytes: ticket.bytes.slice() }, manifest, 4), false);
	assert.equal(api.claim(engine, path, { ...ticket, exclusive: false }, manifest, 4), false);
	assert.equal(api.claim(engine, '/tmp/sub/file.pck', ticket, manifest, 4), false);
	env.__godotXRSession = {};
	assert.equal(api.claim(engine, path, ticket, manifest, 4), false);
	delete env.__godotXRSession;
	assert.equal(api.claim(engine, path, ticket, manifest, 4), true);
	assert.equal(api.claim(engine, path, ticket, manifest, 4), false);
	assert.equal(calls, 1);
});

test('failed ownership after transfer leaves the replacement bytes available', () => {
	const { api, manifest, ticket } = setUp();
	const before = ticket.bytes;
	const engine = { rtenv: { claimVerifiedPack(path, payload) {
		payload.bytes = structuredClone(payload.bytes, { transfer: [payload.bytes.buffer] });
		return false;
	} } };
	assert.equal(api.claim(engine, '/tmp/data.pck', ticket, manifest, 4), false);
	assert.equal(before.byteLength, 0);
	assert.equal(ticket.bytes.length, 120);
});

test('box traversal retains nearby leaves and predicts forward ones, including boundaries', () => {
	const tree = { c:[5,0,0], r:[6,1,1], children: [0,4,10].map(x => ({
		c: [x,0,0], r: [1,1,1], slots: [[0,x]],
	})) };
	const result = reach(tree,[0,0,0],[8,0,0],1,3);
	assert.deepEqual([...result.wanted], [0,10]);
	assert.deepEqual([...result.retained], [0,4]);
	assert.equal(result.inspected, 4);
	const conservative = reach(tree, [NaN,0,0], null, 0, 1);
	assert.equal(conservative.wanted.size, 3);
	assert.equal(conservative.retained.size, 3);
});
