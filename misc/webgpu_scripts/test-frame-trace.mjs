import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../platform/web/js/engine/frame_trace.js', import.meta.url), 'utf8');
function setup(search = '?frame_trace=1&trace_gpu=1') {
	const api = vm.runInNewContext(source + '\nWebFrameTrace', { URLSearchParams });
	const host = Object.assign(new EventTarget(), {
		location: { search }, document: new EventTarget(),
		__godotWebGPUStartup: { marks: { main_start: 5 } },
		__godotWebGPUPackPending: -1,
	});
	const loss = Promise.withResolvers();
	const runtime = { preinitializedWebGPUDevice: { features: new Set(['timestamp-query']), lost: loss.promise } };
	api.attach(host, runtime);
	function push(start, xr = null, n = 2, target = true) {
		runtime.godotFrameTrace.push(start, start + 4, 2.125, 65536, new Float64Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12.125, 13.5, 14, 15]), 0,
			xr, n, target, 'webgpu');
	}
	return { api, runtime, loss, host, push };
}

test('off by default, no observer or runtime attachment', () => {
	const { api, runtime } = setup('');
	assert.equal(api.read(), null);
	assert.equal(runtime.godotFrameTrace, undefined);
});
test('reports real fallback even when a WebGPU device was prepared', async () => {
	const { api, runtime, push, loss } = setup();
	assert.equal(runtime.godotFrameTrace.mode(false), 1);
	loss.resolve();
	await loss.promise;
	push(0); push(16);
	const result = api.read();
	assert.equal(result.driver, 'webgl2');
	assert.equal(result.features.length, 0);
	assert.equal(result.recent[1].lastResolvedGpuMs, null);
	assert.equal(result.recent[1].gapMs, 16);
	assert.equal(result.end, null);
});
test('native counters, bounded peak attribution, first frames and snapshot isolation', () => {
	const { api, runtime, push } = setup();
	assert.equal(runtime.godotFrameTrace.mode(true), 2);
	api.phase('zone-a');
	push(0);
	api.phase('zone-b');
	for (let i = 0; i < 1000; ++i) push(82 + i * 12);
	const result = api.read();
	assert.equal(result.count, 1001);
	assert.equal(result.first.length, 16);
	assert.equal(result.recent.length, 360);
	assert.equal(result.peaks.length, 12);
	assert.equal(result.over50, 1);
	const { before, frame } = result.peaks[0];
	assert.equal(before.phase, 'zone-a');
	assert.equal(frame.phase, 'zone-b');
	assert.equal(frame.directLayers, 5);
	assert.equal(frame.lastResolvedGpuMs, 2.125);
	assert.equal(frame.bundleHits, 11);
	assert.equal(frame.packPending, 0);
	assert.equal(frame.iterationMs, 4);
	assert.equal(frame.gapMs, 82);
	frame.gapMs = 0;
	assert.equal(api.read().peaks[0].frame.gapMs, 82);
});
test('visibility and page history break cadence without losing records', () => {
	const { api, runtime, host, push } = setup();
	runtime.godotFrameTrace.mode(true);
	push(10);
	host.document.dispatchEvent(new Event('visibilitychange'));
	push(900);
	host.dispatchEvent(new Event('pagehide'));
	push(1800);
	assert.equal(api.read().intervals, 0);
});
test('session visibility, cadence, unknown refresh, target, refresh changes and replacement', () => {
	const { api, runtime, host, push } = setup();
	runtime.godotFrameTrace.mode(true);
	host.document.hidden = true;
	const xr = Object.assign(new EventTarget(), { visibilityState: 'visible' });
	push(0, xr); push(60, xr);
	assert.equal(api.read().estimatedMissedXRIntervals, null);
	xr.frameRate = 100;
	push(100, xr); push(130, xr, 1, false);
	xr.dispatchEvent(new Event('visibilitychange'));
	push(800, xr); push(820, Object.assign(new EventTarget(), { frameRate: 100 }));
	const result = api.read();
	assert.equal(result.measuredXRIntervals, 1);
	assert.equal(result.estimatedMissedXRIntervals, 2);
	assert.equal(result.missingStereoTarget, 1);
	assert.equal(result.stereoFrames, 5);
});
test('stale device loss and engine exit cannot end a replacement trace', async () => {
	const { api, runtime, host, loss } = setup();
	runtime.godotFrameTrace.mode(true);
	const next = {};
	api.attach(host, next);
	next.godotFrameTrace.mode(false);
	loss.resolve();
	await loss.promise;
	runtime.godotFrameTrace.stop('exit');
	assert.equal(api.read().end, null);
	next.godotFrameTrace.stop('exit');
	assert.equal(api.read().end, 'exit');
});
test('active device loss closes the trace and ignores stale callbacks', async () => {
	const { api, runtime, loss, push } = setup('?frame_trace=1');
	assert.equal(runtime.godotFrameTrace.mode(true), 1);
	push(10);
	loss.resolve();
	await loss.promise;
	push(30);
	assert.equal(api.read().end, 'device-lost');
	assert.equal(api.read().count, 1);
});

test('correlates anonymous inputs with iterations, submissions, acquisition and explicit response', () => {
	const { host, api, push } = setup();
	host.performance = { now: () => 20 };
	assert.equal(api.inputId(), null);
	host.dispatchEvent(new Event('keydown'));
	assert.equal(api.inputId(), 1);
	push(17);
	assert.equal(api.read().inputs[0].iteration, null);
	push(21);
	assert.equal(api.response(2), false);
	host.performance.now = () => 27;
	assert(api.response(1));
	assert(!api.response(1));
	const report = api.read();
	assert.equal(report.inputs[0].responseMs, 27);
	assert.equal(report.inputs[0].acquired, 2);
	assert.equal(report.inputs[0].submitted, 2);
	assert.equal(report.recent[1].renderDrawMs, 13.5);
	assert.equal(report.recent[1].renderSyncMs, 12.125);
	assert.equal(report.recent[1].packRaw, -1);
	for (let i = 0; i < 50; i++) host.dispatchEvent(new Event('touchstart'));
	assert.equal(api.read().inputs.length, 48);
	host.document.dispatchEvent(new Event('visibilitychange'));
	assert.equal(api.inputId(), null);
	assert(!api.response(51));
});
