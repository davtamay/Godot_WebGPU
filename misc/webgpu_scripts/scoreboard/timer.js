// Times a page's frames, the same way for every engine. It stands in for
// probe.js, whose hooks on every call would slow down what is measured here:
// this one touches a frame, a pass and a submit, not a draw.
//
//   interval  from one frame to the next
//   cpu       in the engine's frame callback, on the main thread
//   gpu       from the start of the first pass to the end of the last, by the
//             GPU's own clock. Browsers round it to 0.1 ms
//   finished  from the start of the frame until the GPU has done its work. It
//             contains what the browser's GPU process needs to check and
//             translate the calls, which the first two do not show
(() => {
	'use strict';

	const board = window.scoreboard = { errors: [], notes: [], info: {}, result: null };
	const query = new URLSearchParams(location.search);
	const now = () => performance.now();
	const MIN_WARM_MS = 2500; // The browser compiles hot WebAssembly again meanwhile.
	const MAX_WARM_MS = 90000;
	const QUIET_ROUNDS = 6; // As in probe.js.
	const SKIP = Number(query.get('skip') ?? 30); // Frames at the start: views change from here on.
	const DRY = query.has('dry'); // Submits nothing, to try the command without a GPU.
	const PASSES = 48; // Timed in one frame. Later ones are left out, and noted.

	let device = null;
	let sent = false;
	async function report() {
		if (sent) {
			return;
		}
		sent = true;
		const { errors, notes, info, result } = board;
		const answer = await fetch('/result', { method: 'POST', body: JSON.stringify({ id: query.get('id'), errors: [...new Set(errors)].slice(0, 5), notes: [...new Set(notes)].slice(0, 5), info, result }) });
		location.replace((await answer.json()).next);
	}
	// The scenes and pages add to errors, and the first ends the case.
	board.errors.push = (...texts) => {
		const length = Array.prototype.push.apply(board.errors, texts.map(String));
		setTimeout(report, 500);
		return length;
	};
	addEventListener('error', (e) => board.errors.push(e.message));
	addEventListener('unhandledrejection', (e) => board.errors.push(e.reason));
	document.addEventListener('visibilitychange', () => document.hidden && !sent && board.errors.push('The page was hidden'));
	// The engine reports what stops it in a dialog, which would wait for a tap.
	window.alert = (message) => board.errors.push(message);
	const consoleError = console.error;
	console.error = (...args) => {
		board.notes.push(args.join(' ').slice(0, 300));
		consoleError.apply(console, args);
	};
	navigator.wakeLock?.request('screen').catch(() => {});

	let created = 0;
	let quietRounds = 0;
	const started = now();
	let firstRound = 0;
	board.settled = () => {
		firstRound ||= now();
		const quiet = created === 0 && !(window.__godotWebGPUCompilesPending > 0) && !(window.__godotWebGPUWarmPending > 0);
		created = 0;
		quietRounds = quiet ? quietRounds + 1 : 0;
		return quietRounds >= QUIET_ROUNDS && now() - firstRound > MIN_WARM_MS;
	};

	let timing = false;
	let frames = [];
	let frame = null;
	let waiting = 0; // Frames whose GPU numbers are still to come.
	board.begin = (info) => {
		Object.assign(board.info, info, { warm_ms: Math.round(now() - started) });
		timing = true;
	};
	board.end = () => {
		timing = false;
		board.result = {};
	};
	board.finish = async () => {
		for (const limit = now() + 30000; waiting && now() < limit;) {
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const steady = frames.slice(SKIP);
		const summary = (values) => {
			const sorted = values.filter((v) => v !== undefined).sort((a, b) => a - b);
			const at = (share) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] * 1000) / 1000;
			return sorted.length ? { samples: sorted.length, mean: Math.round(sorted.reduce((a, b) => a + b) / sorted.length * 1000) / 1000, median: at(0.5), p95: at(0.95) } : null;
		};
		board.result = {
			frames: steady.length,
			interval: summary(steady.map((f, i) => steady[i + 1]?.start - f.start).filter((v) => !Number.isNaN(v))),
			cpu: summary(steady.map((f) => f.cpu)),
			gpu: summary(steady.map((f) => f.gpu)),
			finished: summary(steady.map((f) => f.finished)),
		};
		await report();
	};
	setTimeout(() => !timing && !board.result && board.errors.push(`Not ready after 90 s: ${created} new pipelines, ${window.__godotWebGPUCompilesPending ?? 0} compiling, ${window.__godotWebGPUWarmPending ?? 0} to warm`), MAX_WARM_MS);

	if (!window.GPUDevice) {
		board.errors.push('WebGPU is not available');
		return;
	}

	const { requestAnimationFrame: nextFrame } = window;
	const { beginRenderPass, beginComputePass } = GPUCommandEncoder.prototype;
	const { submit } = GPUQueue.prototype;
	const slots = []; // Of query sets, each in use until its numbers are read.
	function freeSlot() {
		let slot = slots.find((s) => !s.busy);
		if (!slot && slots.length < 8) {
			slot = {
				set: device.createQuerySet({ type: 'timestamp', count: PASSES * 2 }),
				resolved: device.createBuffer({ size: PASSES * 16, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
				readable: device.createBuffer({ size: PASSES * 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }),
			};
			slots.push(slot);
		}
		return slot;
	}
	window.requestAnimationFrame = (callback) => nextFrame.call(window, (time) => {
		const start = now();
		if (!frame || frame.time !== time) {
			frame = timing ? { time, start, cpu: 0, passes: 0, slot: device?.features.has('timestamp-query') ? freeSlot() : null } : null;
			if (frame) {
				frames.push(frame);
			}
		}
		const current = frame;
		callback(time);
		if (current) {
			current.cpu += now() - start;
			collect(current);
		}
	});
	function collect(f) {
		if (!f.submitted || f.collected) {
			return;
		}
		f.collected = true;
		waiting += 1;
		const done = [device.queue.onSubmittedWorkDone().then(() => {
			f.finished = now() - f.start;
		})];
		if (f.slot && f.passes) {
			const { set, resolved, readable } = f.slot;
			const count = f.passes * 2;
			const encoder = device.createCommandEncoder();
			encoder.resolveQuerySet(set, 0, count, resolved, 0);
			encoder.copyBufferToBuffer(resolved, 0, readable, 0, count * 8);
			submit.call(device.queue, [encoder.finish()]);
			f.slot.busy = true;
			done.push(readable.mapAsync(GPUMapMode.READ, 0, count * 8).then(() => {
				const times = new BigUint64Array(readable.getMappedRange(0, count * 8)).slice();
				readable.unmap();
				f.slot.busy = false;
				let [first, last] = [times[0], times[0]];
				for (const t of times) {
					first = t < first ? t : first;
					last = t > last ? t : last;
				}
				// A clock that was reset gives nonsense, and zeros mean no answer.
				if (first > 0n && last > first && last - first < 10n ** 10n) {
					f.gpu = Number(last - first) / 1e6;
				}
			}));
		}
		Promise.all(done).catch((e) => board.errors.push(e)).finally(() => {
			waiting -= 1;
		});
	}
	const timed = (begin) => function (descriptor) {
		if (!frame?.slot || frame.collected || descriptor?.timestampWrites) {
			return begin.call(this, descriptor);
		}
		if (frame.passes === PASSES) {
			if (!board.notes.includes('More passes than are timed')) {
				board.notes.push('More passes than are timed');
			}
			return begin.call(this, descriptor);
		}
		const at = frame.passes * 2;
		frame.passes += 1;
		return begin.call(this, { ...descriptor, timestampWrites: { querySet: frame.slot.set, beginningOfPassWriteIndex: at, endOfPassWriteIndex: at + 1 } });
	};
	GPUCommandEncoder.prototype.beginRenderPass = timed(beginRenderPass);
	GPUCommandEncoder.prototype.beginComputePass = timed(beginComputePass);
	GPUQueue.prototype.submit = function (...args) {
		if (frame) {
			frame.submitted = true;
		}
		return DRY ? submit.call(this, []) : submit.apply(this, args);
	};
	for (const name of ['createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync']) {
		const original = GPUDevice.prototype[name];
		GPUDevice.prototype[name] = function (...args) {
			created += 1;
			return original.apply(this, args);
		};
	}
	const { requestDevice } = GPUAdapter.prototype;
	GPUAdapter.prototype.requestDevice = async function (descriptor = {}) {
		const features = new Set(descriptor.requiredFeatures ?? []);
		if (this.features.has('timestamp-query')) {
			features.add('timestamp-query');
		}
		device = await requestDevice.call(this, { ...descriptor, requiredFeatures: [...features] });
		const { vendor, architecture, description } = this.info;
		board.info.gpu = [vendor, architecture, description].filter(Boolean).join(' ');
		board.info.browser = navigator.userAgent.match(/(Chrome|Version|Firefox)\/[\d.]+/)?.[0];
		device.addEventListener('uncapturederror', (e) => board.errors.push(e.error.message.slice(0, 500)));
		device.lost.then((lost) => lost.reason !== 'destroyed' && board.errors.push(`device lost: ${lost.message}`));
		return device;
	};
})();
