// Run with the local GPU reservation. No listening server or external assets.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const require = createRequire(resolve(process.env.PLAYWRIGHT_ROOT || '.', 'package.json'));
const { chromium } = require('playwright');
const source = readFileSync(new URL('../../../platform/web/js/engine/texture_stream.js', import.meta.url), 'utf8');
let browser, page;
// Opt in to an existing, user-authorized device over a loopback forwarding port.
// Only the new probe tab receives request interception. Never change other tabs.
const port = process.env.GODOT_TEXTURE_CDP_PORT;
if (port) assert(/^[1-9][0-9]{0,4}$/.test(port) && Number(port) < 65536);
const dir = mkdtempSync(join(tmpdir(), 'godot-webgpu-textures-'));
try {
	const script = fileURLToPath(new URL('gpu_fixture.py', import.meta.url));
	const pins = JSON.parse(execFileSync(process.env.PYTHON || 'python', [
		'-B', script, dir, ...args.filter(x => x !== '--prepare-only'),
	], { encoding: 'utf8' }));
	const files = new Map();
	function collect(name) {
		assert.match(name, /^[a-f0-9]{64}\.(json|bin|ktx2)$/);
		const data = readFileSync(join(dir, name));
		assert.equal(createHash('sha256').update(data).digest('hex'), name.split('.')[0]);
		files.set('/' + name, data);
		return data;
	}
	for (const { pin } of pins) {
		const manifest = collect(pin.url);
		assert.equal(manifest.length, pin.bytes);
		for (const v of JSON.parse(manifest).variants) {
			collect(v.full + '.ktx2');
			for (const group of v.groups) collect(group + '.bin');
		}
	}
	if (args.includes('--prepare-only')) {
		console.log('Prepared', files.size, 'verified local files. No browser started.');
	} else {
		browser = port ? await chromium.connectOverCDP('http://127.0.0.1:' + port, {
			noDefaults: true, timeout: 10000,
		}) : await chromium.launch({
			channel: process.env.CHROME_CHANNEL,
			executablePath: process.env.CHROMIUM_PATH,
			args: ['--enable-gpu', '--force_high_performance_gpu', '--disable-renderer-backgrounding'],
		});
		page = port ? await browser.contexts()[0].newPage() : await browser.newPage();
		if (port) await page.bringToFront();
		await page.route('**/*', route => {
			const url = new URL(route.request().url());
			if (url.origin !== 'http://localhost') return route.abort();
			if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>WebGPU texture check</title>' });
			const payload = files.get(url.pathname);
			return payload ? route.fulfill({ body: payload, contentType: 'application/octet-stream' }) : route.abort();
		});
		await page.goto('http://localhost/', { timeout: 10000 });
		await page.addScriptTag({ content: source + '\nwindow.openStream = WebGPUTextureStream.open;' });
		const timeout = new Promise((_, reject) => setTimeout(() => reject(Error('GPU probe timeout')), 25000).unref());
		const result = await Promise.race([page.evaluate(probe, pins), timeout]);
		console.log(JSON.stringify(result, null, 2));
		assert.ok(result.tests.length, 'No supported compressed format. Hardware result unavailable.');
	}
} finally {
	await page?.close().catch(() => {});
	await browser?.close();
	rmSync(dir, { recursive: true, force: true });
}

async function probe(pins) {
	const check = (ok, message) => { if (!ok) throw Error(message); };
	const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
	check(adapter, 'No WebGPU adapter');
	const { vendor, architecture, description, isFallbackAdapter } = adapter.info;
	check(!isFallbackAdapter && !/swiftshader|llvmpipe/i.test(architecture + description), 'Software adapter');
	const features = ['bc', 'etc2', 'astc'].map(f => 'texture-compression-' + f).filter(f => adapter.features.has(f));
	const device = await adapter.requestDevice({ requiredFeatures: features });
	const result = { vendor, architecture, description, features, tests: [], skipped: [] };
	const runtime = { preinitializedWebGPUDevice: device };
	const errors = [];
	device.onuncapturederror = event => errors.push(event.error.message);
	device.lost.then(info => { if (info.reason !== 'destroyed') errors.push(info.message); });
	device.pushErrorScope('validation');
	const shader = device.createShaderModule({ code: [
		'@group(0) @binding(0) var src_tex: texture_2d<f32>;',
		'@group(0) @binding(1) var src_sampler: sampler;',
		'@group(0) @binding(2) var<storage,read_write> pixels: array<u32>;',
		'@group(0) @binding(3) var<uniform> params: vec4u;',
		'@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) gid: vec3u) {',
		'    if (any(gid.xy >= params.xy)) { return; }',
		'    let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(params.xy);',
		'    pixels[gid.y * params.x + gid.x] = pack4x8unorm(textureSampleLevel(src_tex, src_sampler, uv, f32(params.z)));',
		'}',
	].join('\n') });
	const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module: shader, entryPoint: 'main' } });
	const sampler = device.createSampler();
	const size = 512 * 512 * 4;
	// clearBuffer needs COPY_DST, even when only the compute shader writes pixels.
	const output = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
	const read = device.createBuffer({ size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
	const params = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
	async function sample(view, mip, base) {
		const dim = 512 >> mip;
		const length = dim * dim * 4;
		device.queue.writeBuffer(params, 0, new Uint32Array([dim, dim, mip - base, 0]));
		const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
			{ binding: 0, resource: view }, { binding: 1, resource: sampler },
			{ binding: 2, resource: { buffer: output } }, { binding: 3, resource: { buffer: params } },
		] });
		const encoder = device.createCommandEncoder();
		encoder.clearBuffer(output);
		const pass = encoder.beginComputePass();
		pass.setPipeline(pipeline);
		pass.setBindGroup(0, group);
		pass.dispatchWorkgroups(Math.ceil(dim / 8), Math.ceil(dim / 8));
		pass.end();
		encoder.copyBufferToBuffer(output, 0, read, 0, length);
		device.queue.submit([encoder.finish()]);
		await read.mapAsync(GPUMapMode.READ, 0, length);
		const bytes = new Uint8Array(read.getMappedRange(0, length)).slice();
		read.unmap();
		return bytes;
	}
	const original = window.fetch.bind(window);
	for (const { name, pin } of pins) {
		const manifest = await (await original(pin.url)).json();
		const v = manifest.variants.find(row => features.includes('texture-compression-' + row.format.split('-')[0].replace(/^bc\d$/, 'bc')));
		if (!v) {
			result.skipped.push(name);
			continue;
		}
		// Read the original KTX2 level index independently of the packaged sidecars.
		const full = await (await original(v.full + '.ktx2')).arrayBuffer();
		const header = new DataView(full);
		const reference = device.createTexture({ size: [512, 512], format: v.format, mipLevelCount: 10,
			usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
		for (let mip = 0; mip < 10; mip++) {
			const dim = Math.max(4, 512 >> mip);
			const pos = Number(header.getBigUint64(80 + mip * 24, true));
			const bytes = Number(header.getBigUint64(88 + mip * 24, true));
			device.queue.writeTexture({ texture: reference, mipLevel: mip }, new Uint8Array(full, pos, bytes),
				{ bytesPerRow: dim * 4 }, [dim, dim]);
		}
		const expected = [];
		const referenceView = reference.createView();
		for (let mip = 0; mip < 10; mip++) expected.push(await sample(referenceView, mip, 0));
		const referenceError = await device.popErrorScope();
		check(!referenceError, referenceError?.message);
		device.pushErrorScope('validation');
		for (const mip of [0, 2]) {
			const pixels = new Uint32Array(expected[mip].buffer);
			check(pixels.some(p => p !== pixels[0]), 'Uniform reference at mip ' + mip);
		}
		const stream = await window.openStream(() => runtime, pin);
		check(stream.format === v.format && stream.baseLevel === 2, 'Expected a compressed coarse view');
		const row = { name, format: v.format, coarse: stream.stats() };
		async function compare(view, base) {
			let texels = 0;
			for (let mip = base; mip < 10; mip++) {
				const actual = await sample(view, mip, base);
				const wrong = actual.findIndex((byte, i) => byte !== expected[mip][i]);
				check(wrong === -1, name + ' mismatch mip ' + mip + ' byte ' + wrong);
				texels += actual.length / 4;
			}
			return texels;
		}
		row.coarsePixels = await compare(stream.view, 2);
		row.fullPixels = await compare(await stream.refine(0), 0);
		check(!stream.stats().fullFallback && stream.baseLevel === 0, 'Unexpected full retry');
		row.full = stream.stats();
		stream.destroy();

		const compact = await window.openStream(() => runtime, pin, { compactPreview: true });
		const old = compact.view;
		const slim = { coarse: compact.stats() };
		check(compact.baseLevel === 2 && slim.coarse.textureBytes < row.coarse.textureBytes &&
			slim.coarse.textureBytes === slim.coarse.retainedBytes, 'Expected a tail allocation');
		slim.coarsePixels = await compare(old, 2);
		const mid = await compact.refine(1);
		slim.both = compact.stats();
		check(slim.both.textureBytes === slim.coarse.textureBytes + row.full.textureBytes &&
			slim.both.retainedBytes === 0, 'Missing handoff accounting');
		slim.middlePixels = await compare(mid, 1);
		slim.previousPixels = await compare(old, 2);
		compact.releasePreview();
		slim.fullPixels = await compare(await compact.refine(), 0);
		slim.full = compact.stats();
		check(!slim.full.fullFallback && slim.full.receivedBytes === row.full.receivedBytes &&
			slim.full.textureBytes === row.full.textureBytes, 'Extra transfer or retained preview');
		compact.destroy();
		row.compact = slim;

		const exact = await window.openStream(() => runtime, pin, { exactResidency: true, uploadSliceBytes: 65536 });
		row.exact = [];
		for (const level of [2,1,0,1,2,0]) {
			const oldLevel = exact.baseLevel, previous = exact.view;
			const next = await exact.setResidency(level);
			const pixels = await compare(next, level);
			await compare(previous, oldLevel);
			const overlap = exact.stats().textureBytes;
			exact.releasePreview();
			const stats = exact.stats();
			check(stats.maxSliceBytes <= 65536 && stats.retainedBytes === 0, 'Unbounded writes');
			check(stats.textureBytes === [349552,87408,21872][level], 'Unexpected residency ' + stats.textureBytes);
			row.exact.push({level, pixels, overlap, ...stats});
		}
		exact.destroy();

		const cancel = new AbortController();
		const pending = await window.openStream(() => runtime, pin, { signal: cancel.signal, compactPreview: true });
		let requested = 0;
		window.fetch = (url, init) => {
			requested++;
			const response = original(url, init);
			cancel.abort();
			return response;
		};
		let rejected;
		try {
			await pending.refine();
		} catch (error) {
			rejected = error.name;
		} finally {
			window.fetch = original;
		}
		check(requested === 1 && rejected === 'AbortError' && pending.baseLevel === 2 &&
			pending.stats().textureBytes === 0 && !pending.stats().fullFallback, 'Late publish or retry after abort');
		row.cancellation = rejected;
		reference.destroy();
		result.tests.push(row);
	}
	await device.queue.onSubmittedWorkDone();
	const validation = await device.popErrorScope();
	check(!validation && !errors.length, validation?.message || errors.join(', '));
	device.destroy();
	return result;
}
