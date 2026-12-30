import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const root = process.argv[2], pin = JSON.parse(process.argv[3]);
const read = name => readFileSync(join(root, name));
const manifest = JSON.parse(read(pin.url));
const source = readFileSync(new URL('../../../platform/web/js/engine/texture_stream.js', import.meta.url), 'utf8');

function mock(features, search = '') {
	const requests = [], writes = [], views = [];
	let lose;
	const observed = { requests, writes, views, destroyed: 0, allocated: 0, scopes: 0 };
	const device = {
		limits: { maxTextureDimension2D: 4096 },
		lost: new Promise(resolve => { lose = resolve; }),
		features: new Set(features.map(f => 'texture-compression-' + f)),
		pushErrorScope() { observed.scopes++; },
		popErrorScope() { observed.scopes--; return Promise.resolve(observed.error); },
		createTexture(descriptor) {
			observed.allocated++;
			const bias = 10 - descriptor.mipLevelCount;
			assert.ok(bias === 0 || bias === 2);
			const written = new Set();
			assert.deepEqual([...descriptor.size], [512 >> bias, 512 >> bias, 1]);
			const variant = manifest.variants.find(v => v.format === descriptor.format);
			const all = read(variant.full + '.ktx2');
			return {
				all, bias, written, raw: variant.format.startsWith('rgba'),
				destroy() { observed.destroyed++; },
				createView(desc) {
					assert.equal(desc.baseMipLevel + desc.mipLevelCount, 10 - bias);
					for (let n = desc.baseMipLevel; n < 10 - bias; ++n) assert.ok(written.has(n));
					views.push(desc.baseMipLevel);
					return desc;
				},
			};
		},
		queue: {
			writeTexture({ texture, mipLevel }, bytes, { bytesPerRow }, size) {
				texture.written.add(mipLevel);
				mipLevel += texture.bias;
				const offset = Number(texture.all.readBigUInt64LE(80 + mipLevel * 24));
				const length = Number(texture.all.readBigUInt64LE(88 + mipLevel * 24));
				assert.deepEqual(Buffer.from(bytes), texture.all.subarray(offset, offset + length));
				const dimension = Math.max(texture.raw ? 1 : 4, 512 >> mipLevel);
				assert.deepEqual([...size], [dimension, dimension, 1]);
				assert.equal(bytesPerRow, dimension * 4);
				writes.push(mipLevel);
			},
		},
	};
	const fetch = async (url, init) => {
		assert.equal(url.origin, 'https://fixture.invalid');
		assert.equal(init.redirect, 'error');
		assert.equal(init.mode, 'same-origin');
		const key = url.pathname.split('/').pop();
		requests.push(key);
		const data = read(key);
		return observed.respond?.(key, data, init.signal) ?? new Response(data);
	};
	const api = runInNewContext(source + '\nWebGPUTextureStream', {
		fetch, URL, TextDecoder, crypto: webcrypto, AbortController, DOMException,
		location: { href: 'https://fixture.invalid/game/', origin: 'https://fixture.invalid', search },
		GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
	});
	observed.runtime = { preinitializedWebGPUDevice: device };
	observed.open = (options, input = pin) => api.open(() => observed.runtime, input, options);
	observed.material = (limit = 1 << 22, input = pin) => api.material(() => observed.runtime, JSON.stringify(input), limit);
	observed.lose = lose;
	return observed;
}

const first = manifest.variants.find(v => v.format.startsWith('bc'));
const features = ['bc'];
for (const family of ['bc', 'etc2', 'astc', 'rgba']) {
	const choice = manifest.variants.find(v => v.format.startsWith(family));
	if (!choice) continue;
	const m = mock([family]);
	const stream = await m.open();
	assert.equal(stream.format, choice.format);
	assert.equal(stream.baseLevel, 2);
	assert.deepEqual(m.requests, [pin.url, choice.groups[2] + '.bin']);
	assert.deepEqual(m.writes, [9, 8, 7, 6, 5, 4, 3, 2]);
	const preview = stream.view;
	const refinement = stream.refine(1);
	await assert.rejects(stream.refine(0));
	await refinement;
	assert.equal(preview.baseMipLevel, 2);
	assert.equal(stream.view.baseMipLevel, 1);
	await stream.refine(0);
	await stream.refine(0);
	assert.deepEqual(m.views, [2, 1, 0]);
	assert.equal(m.requests.length, 4);
	assert.equal(stream.stats().receivedBytes, stream.stats().textureBytes + pin.bytes);
	assert.equal(m.scopes, 0);
	stream.destroy();
	stream.destroy();
	assert.equal(m.destroyed, 1);
	await assert.rejects(stream.refine(), { name: 'AbortError' });
}

for (const fault of ['digest', 'short', 'excess', 'missing', 'refine']) {
	const m = mock(features);
	const key = first.groups[fault === 'refine' ? 1 : 2] + '.bin';
	m.respond = (name, data) => {
		if (name !== key) return;
		if (fault === 'missing') return new Response(null, { status: 404 });
		if (fault === 'short') return new Response(data.subarray(1));
		if (fault === 'excess') return new Response(Buffer.concat([data, Buffer.alloc(1)]));
		data[0] ^= 1;
		return new Response(data);
	};
	const stream = await m.open();
	await stream.refine();
	assert.equal(stream.stats().fullFallback, true);
	assert.equal(stream.baseLevel, 0);
	assert.equal(m.requests.at(-1), first.full + '.ktx2');
	assert.deepEqual(m.writes, [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
	stream.destroy();
}

for (const fault of ['origin', 'manifest', 'budget', 'allocation', 'corrupt-both', 'gpu']) {
	const m = mock(features);
	const opts = { fallback: () => 'normal' };
	const input = { ...pin };
	if (fault === 'origin') input.url = 'https://other.invalid/texture.json';
	if (fault === 'manifest') input.sha256 = '0'.repeat(64);
	if (fault === 'budget') opts.maxTransferBytes = pin.bytes + 1;
	if (fault === 'allocation') opts.maxTextureBytes = 1024;
	if (fault === 'gpu') m.error = new Error('validation');
	if (fault === 'corrupt-both') m.respond = (key, bytes) => {
		if (key !== pin.url) { bytes[0] ^= 1; return new Response(bytes); }
	};
	assert.equal(await m.open(opts, input), 'normal');
	assert.equal(m.allocated, m.destroyed);
	if (fault !== 'gpu') assert.equal(m.writes.length, 0);
}

for (const fault of ['abort', 'device', 'replacement']) {
	const m = mock(features);
	const cancel = new AbortController();
	let release;
	m.respond = (key, data) => {
		if (key.endsWith('.bin')) return new Promise(resolve => { release = () => resolve(new Response(data)); });
	};
	const open = m.open({ signal: cancel.signal, fallback: () => assert.fail('stale fallback') });
	while (!release) await new Promise(resolve => setImmediate(resolve));
	if (fault === 'abort') cancel.abort();
	if (fault === 'replacement') m.runtime = {};
	if (fault === 'device') m.lose();
	release();
	await assert.rejects(open, { name: 'AbortError' });
	assert.equal(m.requests.length, 2);
	assert.equal(m.writes.length, 0);
}

const retry = mock(features);
const coarse = await retry.open();
retry.respond = () => new Response(null, { status: 404 });
await assert.rejects(coarse.refine());
assert.equal(coarse.view.baseMipLevel, 2);
retry.respond = null;
await coarse.refine();
assert.equal(coarse.view.baseMipLevel, 0);
retry.lose();
await Promise.resolve();
assert.equal(retry.destroyed, 1);

const policy = mock(['bc', 'etc2', 'astc'], '?nobc&noetc');
const fallback = await policy.open({ fallback: () => null });
if (manifest.variants.some(v => v.format === 'rgba8unorm')) {
	assert.equal(fallback.format, 'rgba8unorm');
	fallback.destroy();
} else {
	assert.equal(fallback, null);
	assert.deepEqual(policy.requests, [pin.url]);
}
const saturated = mock(features);
const handles = await Promise.all(Array.from({ length: 16 }, () => saturated.open()));
assert.equal(await saturated.open({ fallback: () => null }), null);
handles.pop().destroy();
handles.push(await saturated.open());
for (const handle of handles) handle.destroy();
assert.equal(saturated.destroyed, 17);

const preCanceled = mock(features);
const signal = AbortSignal.abort();
await assert.rejects(preCanceled.open({ signal, fallback: () => assert.fail('aborted') }), { name: 'AbortError' });
assert.deepEqual(preCanceled.requests, []);

const noAdapter = mock(features);
noAdapter.runtime = null;
assert.equal(await noAdapter.open({ fallback: () => 'original' }), 'original');
assert.deepEqual(noAdapter.requests, []);

const throttle = mock(features);
const stream = await throttle.open();
const before = stream.stats().receivedBytes;
const bounded = await throttle.open({ maxTransferBytes: before });
await assert.rejects(bounded.refine());
assert.equal(bounded.stats().receivedBytes, before);
assert.equal(bounded.baseLevel, 2);
bounded.destroy();
stream.destroy();
console.log('PASS exact queue bytes, ordered views, fallback, device policy, cancellation, corruption, retry and limits');

// A small independent preview survives a failed promotion and remains
// usable across a successful bind-group change, up to explicit release.
for (const family of ['bc', 'etc2', 'astc', 'rgba']) {
	const variant = manifest.variants.find(v => v.format.startsWith(family));
	if (!variant) continue;
	const m = mock([family]);
	const stream = await m.open({ compactPreview: true });
	const preview = stream.view;
	const size = read(variant.groups[2] + '.bin').length;
	assert.equal(stream.stats().textureBytes, size);
	assert.equal(stream.stats().retainedBytes, size);
	assert.equal(preview.baseMipLevel, 0);
	assert.equal(preview.mipLevelCount, 8);
	stream.releasePreview();
	assert.equal(m.destroyed, 0);
	m.error = new Error('Promotion validation');
	await assert.rejects(stream.refine(1), /Promotion validation/);
	m.error = null;
	assert.equal(stream.view, preview);
	assert.equal(stream.baseLevel, 2);
	assert.equal(stream.stats().textureBytes, size);
	assert.equal(m.destroyed, 1);
	await stream.refine(1);
	assert.equal(stream.view.baseMipLevel, 1);
	assert.equal(stream.stats().retainedBytes, 0);
	assert.equal(m.destroyed, 1);
	const dual = stream.stats().textureBytes;
	stream.releasePreview();
	stream.releasePreview();
	assert.equal(stream.stats().textureBytes, dual - size);
	assert.equal(m.destroyed, 2);
	await stream.refine();
	assert.equal(stream.baseLevel, 0);
	assert.equal(m.requests.filter(x => x === variant.groups[2] + '.bin').length, 1);
	stream.destroy();
	assert.equal(m.allocated, m.destroyed);
	assert.equal(m.scopes, 0);
}
for (const fault of ['budget', 'retry', 'missing', 'destroy', 'lost', 'throw', 'cancel']) {
	const m = mock(features);
	const opts = { compactPreview: true };
	if (fault === 'budget') opts.maxTextureBytes = 349552;
	if (fault === 'missing') m.respond = key => key.endsWith('.bin') ? new Response(null, { status: 404 }) : null;
	const stream = await m.open(opts);
	const preview = stream.view;
	if (fault === 'budget') {
		await assert.rejects(stream.refine());
		assert.equal(m.requests.length, 2);
		assert.equal(m.allocated, 1);
		assert.equal(stream.view, preview);
	} else if (fault === 'throw' || fault === 'cancel') {
		const device = m.runtime.preinitializedWebGPUDevice;
		if (fault === 'throw') device.queue.writeTexture = () => { throw Error('No write'); };
		else device.popErrorScope = () => { m.scopes--; stream.destroy(); return Promise.resolve(); };
		await assert.rejects(stream.refine(), fault === 'throw' ? /No write/ : { name: 'AbortError' });
		if (fault === 'throw') assert.equal(stream.view, preview);
	} else {
		if (fault === 'retry') m.respond = key => key.endsWith('.bin') ? new Response(null, { status: 404 }) : null;
		await stream.refine();
		assert.equal(stream.baseLevel, 0);
		assert.equal(stream.stats().fullFallback, fault === 'retry' || fault === 'missing');
		assert.equal(m.allocated, fault === 'missing' ? 1 : 2);
		if (fault === 'lost') {
			m.lose();
			await Promise.resolve();
			assert.equal(m.destroyed, 2);
		}
	}
	stream.destroy();
	assert.equal(m.destroyed, m.allocated);
	assert.equal(stream.stats().textureBytes, 0);
	assert.equal(stream.stats().retainedBytes, 0);
	assert.equal(m.scopes, 0);
}
console.log('PASS compact preview, peak limits, handoff, retries, unwind and ownership');

async function settled(ticket, state) {
	for (let i = 0; ticket.status === 'loading' && i < 200; i++) await new Promise(done => setTimeout(done, 2));
	assert.equal(ticket.status, state);
}
for (const family of ['bc', 'etc2', 'astc', 'rgba']) {
	const variant = manifest.variants.find(v => v.format.startsWith(family));
	if (!variant) continue;
	const m = mock([family]);
	const lease = m.material();
	const src = read(variant.full + '.ktx2');
	for (const base of [2, 1, 0]) {
		await settled(lease, 'ready');
		assert.equal(lease.level, base);
		assert.equal(lease.width, 512 >> base);
		assert.equal(lease.height, 512 >> base);
		assert.equal(lease.format, variant.format);
		assert.equal(lease.next(), false);
		let position = 0;
		for (let mip = base; mip < 10; ++mip) {
			const offset = Number(src.readBigUInt64LE(80 + mip * 24));
			const n = Number(src.readBigUInt64LE(88 + mip * 24));
			assert.deepEqual(Buffer.from(lease.data.subarray(position, position + n)), src.subarray(offset, offset + n));
			position += n;
		}
		assert.equal(position, lease.data.length);
		assert.equal(lease.received, pin.bytes + position);
		assert.equal(lease.accept(), true);
		assert.equal(lease.accept(), false);
		assert.equal(lease.data, null);
		assert.equal(lease.next(), base > 0);
	}
	assert.equal(m.allocated, 0);
	assert.equal(m.requests.length, 4);
	lease.close();
	assert.equal(lease.alive(), false);
}
for (const fault of ['abort', 'lost', 'replacement', 'fallback', 'budget', 'badpin']) {
	const m = mock(features);
	const ticket = m.material(fault === 'budget' ? 24000 : 1 << 22, fault === 'badpin' ? {} : pin);
	if (fault === 'badpin') {
		await settled(ticket, 'failed');
		assert.equal(m.requests.length, 0);
		ticket.close();
		continue;
	}
	await settled(ticket, 'ready');
	assert(ticket.accept());
	if (fault === 'fallback') m.respond = key => key.endsWith('.bin') ? new Response(null, { status: 404 }) : null;
	assert(ticket.next());
	if (fault === 'budget') {
		await settled(ticket, 'failed');
		assert.equal(m.requests.length, 2);
	} else if (fault === 'fallback') {
		await settled(ticket, 'ready');
		assert.equal(ticket.level, 0);
		assert.equal(ticket.data.length, 349552);
		assert(ticket.accept());
	} else {
		if (fault === 'abort') ticket.close();
		if (fault === 'lost') m.lose();
		if (fault === 'replacement') m.runtime = null;
		await new Promise(resolve => setTimeout(resolve, 5));
		assert(!ticket.alive());
		assert.equal(ticket.data, null);
	}
	ticket.close();
	assert.equal(m.allocated, 0);
}
console.log('PASS material lease, verified native mip bytes, handoff, zero duplicate browser textures and failures');
