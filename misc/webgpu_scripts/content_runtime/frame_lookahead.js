// One instance per presentation loop. The host supplies monotonic milliseconds,
// frame interval target, measured pressure and a stable destination identity.
// This budgets *new speculative slices*. It cannot preempt work on the GPU.
function godotFrameLookahead() {
	'use strict';
	const costs = { asset: 0.35, stage: 1.2, render: 0.7, motion: 0.7 };
	const waits = new Map(), latency = new Map(), reservations = new Map();
	const stats = { frames: 0, pressured: 0, exhausted: 0, stale: 0, deferred: 0, admitted: 0,
		reversals: 0, predictions: 0, protected: 0, issued: { asset: 0, stage: 0, render: 0, motion: 0 } };
	let stamp = -1, epoch, period = 0, available = 0, spent = 0, cool = 0, active = false;
	let previous, approaching, speed, eta, destination, previousTarget, stationary;
	let onTime = 0;
	function forget() {
		previous = null;
		approaching = 0;
		speed = 0;
		stationary = 0;
		eta = Infinity;
		destination = null;
		previousTarget = null;
	}
	forget();
	function reset() {
		stamp = -1;
		onTime = 0;
		active = false;
		cool = 0;
		waits.clear();
		reservations.clear();
		forget();
	}
	function frame(at, generation, interval, pressure = false, cpuMs = 0, gpuAgeMs = 0) {
		if (!Number.isFinite(at) || !Number.isSafeInteger(generation) || !(interval >= 4 && interval <= 100) ||
			!Number.isFinite(cpuMs) || cpuMs < 0 || !Number.isFinite(gpuAgeMs) || gpuAgeMs < 0) {
			reset();
			return;
		}
		if (generation !== epoch || at < stamp || at - stamp > 750 || interval !== period) reset();
		if (stamp === at) return;
		const gap = stamp < 0 ? interval : at - stamp;
		stamp = at;
		epoch = generation;
		period = interval;
		active = true;
		stats.frames++;
		// A normal vsync interval includes waiting. Charge only its overrun.
		const over = Math.max(0, gap - period);
		// A host's trailing pressure flag can persist for many good frames.
		// Recover only from measured on-time arrivals with short CPU updates
		// and no overdue completion sample. Require real approach motion.
		onTime = gap >= period * 0.75 && gap <= period * 1.12 && cpuMs < period * 0.4 &&
			gpuAgeMs < period * 0.6 ? Math.min(onTime + 1, 3) : 0;
		const busy = pressure || over > 0.25 * period || gpuAgeMs > 1.5 * period || cpuMs > 0.8 * period;
		if (busy) {
			cool = 2;
			stats.pressured++;
		} else if (cool) cool--;
		// Small deviations from vsync consume slack before they consume the slice cap.
		reservations.clear();
		spent = 0;
		available = cool ? 0 : Math.max(0, Math.min(2, period * 0.14,
			period * 0.8 - cpuMs - Math.max(0, over - period * 0.12)));
	}
	function observe(name, distance, leadMs) {
		if (!active || typeof name !== 'string' || !name || !Number.isFinite(distance) || distance < 0 ||
				!Number.isFinite(leadMs) || leadMs < 0) {
			forget();
			return false;
		}
		if (destination !== name) {
			forget();
			destination = name;
		}
		const dt = previous ? stamp - previous.at : 0;
		if (!previous || dt >= 75) {
			const delta = previous ? previous.distance - distance : 0;
			previous = { at: stamp, distance };
			const closing = dt > 0 ? delta * 1000 / dt : 0;
			if (closing < -0.12 || closing > 20 || dt > 500) {
				if (previousTarget) stats.reversals++;
				approaching = 0;
				stationary = 0;
				eta = Infinity;
				previousTarget = null;
			} else if (closing >= 0.1) {
				stationary = 0;
				speed = approaching ? 0.65 * speed + 0.35 * closing : closing;
				if (++approaching >= 2) eta = 1000 * distance / speed;
			} else if ((stationary += dt) >= 400) {
				approaching = 0;
				eta = Infinity;
				previousTarget = null;
			}
		}
		const due = eta <= Math.min(15000, Math.max(leadMs, latency.get(name) || 0) + 2 * period);
		if (due && !previousTarget) stats.predictions++;
		previousTarget = due ? name : null;
		return due;
	}
	function learn(name, ms) {
		if (typeof name !== 'string' || !name || !Number.isFinite(ms) || ms < 0 || ms > 60000) return;
		if (!latency.has(name) && latency.size >= 32) latency.delete(latency.keys().next().value);
		latency.set(name, Math.max(ms, (latency.get(name) || 0) * 0.85));
	}
	function charge(kind, ms) {
		if (!Object.hasOwn(costs, kind) || !Number.isFinite(ms) || ms < 0) return;
		// A synchronous submission can consume more CPU than estimated. Charge
		// its excess immediately, with no refunds or carry-over to a new frame.
		const held = reservations.get(kind);
		if (held !== undefined) {
			available = Math.max(0, available - Math.max(0, ms - held));
			reservations.delete(kind);
		}
		costs[kind] = Math.max(0.1, Math.min(2, Math.max(ms, 0.9 * costs[kind] + 0.1 * ms)));
	}
	function admit(kind, now, inFlight = 0, demand = false) {
		// A missing or paused host must leave the original scheduler in control.
		if (demand || !active || !Object.hasOwn(costs, kind) || !Number.isFinite(now) ||
				now < stamp || now - stamp > Math.max(100, 3 * period)) {
			if (!demand) stats.stale++;
			return true;
		}
		if (!waits.has(kind)) waits.set(kind, now);
		const elapsed = now - waits.get(kind);
		const reserve = costs[kind];
		const timeLeft = period - (now - stamp) - Math.max(1, period * 0.12);
		const hasRoom = available >= reserve && timeLeft >= reserve;
		const urgent = eta < 1100 && kind !== 'motion';
		const cap = urgent || available > 1.4 ? 6 : 3;
		// Give an already requested slice occasional progress when CPU estimates
		// are off. Never burst at the deadline and never increase the host cap.
		const overdue = elapsed >= (urgent ? 40 : kind === 'motion' ? 220 : 105);
		const rescue = overdue && !cool && !spent && inFlight === 0 && timeLeft >= reserve &&
			available === Math.min(2, period * 0.14);
		const steady = cool && kind === 'render' && Number.isFinite(eta) &&
			onTime >= 3 && !spent && inFlight === 0 && elapsed >= 140 &&
			timeLeft >= Math.max(period * 0.4, 2 * reserve);
		if ((!hasRoom && !rescue && !steady) || inFlight >= cap) {
			if (!hasRoom) stats.exhausted++;
			stats.deferred++;
			return false;
		}
		if (steady) {
			stats.recovered = (stats.recovered || 0) + 1;
			onTime = 0;
		}
		if (!hasRoom) stats.protected++;
		waits.delete(kind);
		reservations.set(kind, reserve);
		spent += reserve;
		available = Math.max(0, available - reserve);
		stats.admitted++;
		stats.issued[kind]++;
		return true;
	}
	return { frame, observe, learn, charge, admit, reset, stats, eta: () => eta };
}

if (typeof module !== 'undefined' && module.exports) module.exports = godotFrameLookahead;
