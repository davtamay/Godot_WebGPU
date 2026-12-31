// Optional WebXR performance observer. Bind push to window.godotXRFrameObserver.
// Intervals measure XR callback cadence. They are not compositor drop counts.
(function (root) {
	'use strict';
	const round = value => Math.round(value * 100) / 100;
	const percentile = (sorted, fraction) => sorted.length ? round(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]) : null;
	class XRFrameMeter {
		constructor(emit, period = 5000) {
			this.emit = emit;
			this.period = period;
			this.reset();
		}
		reset() {
			this.times = [];
			this.cpu = [];
			this.start = null;
			this.last = null;
			this.rate = null;
			this.expected = this.missed = this.stereo = this.missing = this.frames = 0;
			this.badClock = 0;
			this.owner = null;
			this.lateIntervals = this.streak = this.longestRun = this.maxSkipped = 0;
			this.memory = {};
		}
		breakCadence() {
			this.last = null;
			this.streak = 0;
		}
		sampleMemory(values) {
			for (const [key, value] of Object.entries(values)) {
				if (!Number.isFinite(value) || value <= 0) continue;
				this.memory[key] = Math.max(this.memory[key] || 0, Math.round(value));
			}
		}
		push(session, timestamp, cpu, views, target, binding, wasmBytes) {
			if (session.visibilityState && session.visibilityState !== 'visible') {
				this.flush('hidden');
				return;
			}
			// Never connect clocks across a replacement session or a binding switch.
			if (this.owner !== null && session !== this.owner) this.flush('session');
			if (this.owner !== null && this.binding !== binding) this.flush('binding');
			const hz = session.frameRate;
			const rate = Number.isFinite(hz) && hz >= 24 && hz <= 240 ? hz : null;
			if (this.start !== null && rate !== this.rate) this.flush('refresh');
			this.rate = rate;
			this.owner = session;
			this.binding = binding;
			if (!Number.isFinite(timestamp)) { this.badClock++; this.breakCadence(); return; }
			if (this.start === null) this.start = timestamp;
			if (this.last !== null) {
				const dt = timestamp - this.last;
				if (dt > 0) {
					this.times.push(dt);
					if (rate !== null) {
						const slots = Math.max(1, Math.round(dt * rate / 1000));
						this.expected += slots;
						this.missed += slots - 1;
						if (slots > 1) {
							this.lateIntervals++;
							this.longestRun = Math.max(this.longestRun, ++this.streak);
							this.maxSkipped = Math.max(this.maxSkipped, slots - 1);
						} else this.streak = 0;
					}
				} else {
					// A backwards sample cannot serve as a new time origin. Doing
					// so would bill the same elapsed interval to two frames.
					this.badClock++;
					this.breakCadence();
					return;
				}
			}
			this.last = timestamp;
			this.frames++;
			if (views === 2 && target) this.stereo++;
			if (!target || !views) this.missing++;
			if (Number.isFinite(cpu) && cpu >= 0) this.cpu.push(cpu);
			if (wasmBytes > 0) this.memory.wasm = Math.max(this.memory.wasm || 0, wasmBytes);
			if (timestamp - this.start >= this.period || this.frames >= 2048) this.flush('period');
		}
		flush(reason = 'end') {
			const n = this.times.length;
			const last = this.last;
			const owner = this.owner;
			const rate = this.rate;
			if (!this.frames) { this.reset(); return; }
			const times = this.times.sort((a, b) => a - b);
			const cpu = this.cpu.sort((a, b) => a - b);
			const elapsed = times.reduce((a, b) => a + b, 0);
			const result = {
				reason, binding: this.binding, rate, frames: this.frames, stereo: this.stereo,
				noTarget: this.missing, badClock: this.badClock, intervals: n, elapsed: round(elapsed),
				fps: elapsed ? round(1000 * n / elapsed) : null,
				p50: percentile(times, 0.5), p95: percentile(times, 0.95),
				p99: percentile(times, 0.99), peak: percentile(times, 1),
				cpu95: percentile(cpu, 0.95),
				missed: this.expected ? this.missed : null, slots: this.expected || null,
				// Callback-based estimates only. A burst ends at a reporting boundary.
				budgetMs: rate ? round(1000 / rate) : null,
				lateIntervals: this.expected ? this.lateIntervals : null,
				longestLateRun: this.expected ? this.longestRun : null,
				maxSkipped: this.expected ? this.maxSkipped : null,
				bytes: this.memory,
			};
			this.reset();
			// Preserve the interval across reporting windows, never across
			// changes of visibility, sessions or refresh rate.
			if (reason === 'period' || reason === 'zone') {
				this.start = this.last = last;
				this.owner = owner;
				this.rate = rate;
			}
			this.emit(result);
		}
	}
	root.GodotXRFrameMeter = XRFrameMeter;
})(globalThis);
