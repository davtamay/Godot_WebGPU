// Aggregate actual visible intervals without changing the browser's clock.
// The caller owns motion eligibility, session identity and reset boundaries.
(function (root) {
	'use strict';
	const round = value => Math.round(value * 100) / 100;
	function create(limit = 50, capacity = 4096) {
		if (!Number.isFinite(limit) || limit <= 0 || !Number.isInteger(capacity) ||
				capacity < 16 || capacity > 65536) throw new RangeError('Invalid route budget');
		const spans = new Float64Array(capacity);
		let last = null, owner = null, total = 0, over = 0, worst = 0;
		const cut = () => { last = owner = null; };
		return Object.freeze({
			step(now, source, moving) {
				if (!moving || source == null || !Number.isFinite(now)) { cut(); return; }
				if (owner === source && last !== null && now > last) {
					const ms = now - last;
					spans[total++ % capacity] = ms;
					if (ms > limit) over++;
					worst = Math.max(worst, ms);
				}
				last = now;
				owner = source;
			},
			cut,
			reset() { cut(); total = over = worst = 0; },
			read() {
				const samples = spans.slice(0, Math.min(capacity, total)).sort();
				const q = p => samples.length ? round(samples[Math.ceil(samples.length * p) - 1]) : null;
				return { intervals: total, window: samples.length, limit, over, worst: total ? round(worst) : null,
					p50: q(0.5), p95: q(0.95), p99: q(0.99) };
			},
		});
	}
	function stereo(records) {
		const peak = {};
		let frames = 0, slots = 0, missed = 0, stereoFrames = 0, noTarget = 0;
		let unknown = false, longest = null;
		for (const r of records) {
			if (!Number.isSafeInteger(r.frames) || r.frames <= 0) continue;
			frames += r.frames;
			stereoFrames += r.stereo;
			noTarget += r.noTarget;
			if (Number.isFinite(r.peak)) longest = Math.max(longest || 0, r.peak);
			if (r.intervals && (!Number.isSafeInteger(r.slots) || !Number.isSafeInteger(r.missed))) unknown = true;
			else if (r.intervals) { slots += r.slots; missed += r.missed; }
			for (const k of ['wasm', 'js', 'textures', 'buffers']) {
				const value = r.bytes?.[k];
				if (Number.isFinite(value) && value > 0) peak[k] = Math.max(peak[k] || 0, value);
			}
		}
		return { frames, stereoFrames, noTarget, longest, peak,
			estimatedMissedSlots: slots && !unknown ? missed : null, scheduledSlots: slots && !unknown ? slots : null };
	}
	root.GodotRouteBudget = Object.freeze({ create, stereo });
})(globalThis);
