// The canvas and WebGPU adapter cannot be upgraded after boot. A single
// per-engine decision is shared by the pack worker and the rendering driver.
const WebAdaptive = (function () {
	const modes = { 'vr': ['immersive-vr'], 'ar': ['immersive-ar'], 'either': ['immersive-vr', 'immersive-ar'] };

	function probe(mode) {
		if (window['__godotXRSession']) return Promise.resolve('active');
		// The caller selected a screen session before creating the canvas.
		// Mobile browsers may advertise immersive VR even on a handheld.
		if (mode === 'screen') return Promise.resolve('screen');
		return new Promise(function (resolve) {
			const timer = setTimeout(() => resolve('timeout'), 150);
			function finish(value) {
				clearTimeout(timer);
				resolve(value);
			}
			try {
				const xr = navigator['xr'];
				if (!xr) {
					finish('absent');
					return;
				}
				if (!Object.prototype.hasOwnProperty.call(modes, mode) || typeof xr['isSessionSupported'] !== 'function') {
					finish('unknown');
					return;
				}
				// Either mode can succeed without waiting on an unrelated check.
				let remaining = modes[mode].length;
				let uncertain = false;
				function check(result) {
					if (result === true) {
						finish('supported');
					} else {
						uncertain = uncertain || result !== false;
						if (--remaining === 0) finish(uncertain ? 'unknown' : 'unsupported');
					}
				}
				for (const name of modes[mode]) {
					Promise.resolve().then(() => xr['isSessionSupported'](name)).then(check, () => check(null));
				}
			} catch (error) {
				finish('unknown');
			}
		});
	}

	function create(mode) {
		const ready = probe(mode);
		let pending = null;
		let selection = null;
		let driver = 'pending';
		let partWindow = 0;

		// Preserve the application's Emscripten reserve. Only reduce the
		// Godot task pool on low core counts. The main thread needs a core.
		function select(config) {
			if (!pending) {
				const cores = navigator.hardwareConcurrency;
				const memory = navigator['deviceMemory'];
				const limitedCPU = Number.isInteger(cores) && cores > 0 && cores <= 4;
				const limitedRAM = Number.isFinite(memory) && memory > 0 && memory <= 4;
				const saveData = !!navigator['connection']?.['saveData'];
				// Only expand the default pool. Preserve the four spare threads
				// required for system work, including any later immersive session.
				const expand = config.webgpuAdaptiveStartup === true && config.experimentalWebGPU &&
					config.webgpuStreamParts && config.godotPoolSize === 4 && config.emscriptenPoolSize === 8 &&
					Number.isInteger(cores) && cores >= 16 && memory >= 8 && !saveData &&
					!document.hidden && window.crossOriginIsolated && navigator.gpu && !window.__godotXRSession;
				// Emscripten captures its reserve before the asynchronous XR decision.
				if (expand) config.emscriptenPoolSize = 12;
				const workers = limitedCPU && config.godotPoolSize > 1 ? Math.min(config.godotPoolSize, Math.max(1, cores - 1)) : config.godotPoolSize;
				const slots = saveData || (limitedRAM && memory <= 2) ? 1 : (limitedRAM || limitedCPU ? 2 : 3);
				pending = ready.then(function (result) {
					const support = window['__godotXRSession'] ? 'active' : result;
					const immersive = support !== 'absent' && support !== 'unsupported' && support !== 'screen';
					// Never run a flat recording through stereo replay, or
					// substitute an unverified recording for a missing XR one.
					const digest = config.xrPipelinePackSHA256;
					const xrPack = /^[0-9a-f]{64}$/.test(digest) ? config.xrPipelinePack : '';
					selection = Object.freeze({
						'mode': mode, 'support': support, 'xrCompatible': immersive, 'workers': expand && !immersive ? 8 : workers,
						'packWindow': immersive ? 0 : slots, 'pipelinePack': (immersive ? xrPack : config.pipelinePack) || '',
						'xrDigest': immersive && xrPack ? digest : '',
					});
					apply(config);
				});
			}
			return pending;
		}

		function apply(config) {
			if (!selection) return;
			config.requiresWebXR = selection['xrCompatible'];
			config.godotPoolSize = selection['workers'];
			config.pipelinePack = selection['pipelinePack'];
			config.xrPipelinePackSHA256 = selection['xrDigest'];
		}

		return {
			mode, ready, select, apply,
			device: function (gpu) { driver = gpu ? 'webgpu' : 'webgl2'; },
			requests: function (enabled) {
				partWindow = enabled ? selection['packWindow'] : 0;
				return partWindow;
			},
			read: function () {
				if (!selection) return null;
				return Object.freeze({
					'mode': mode, 'support': selection['support'], 'xrCompatible': selection['xrCompatible'],
					'godotWorkers': selection['workers'], 'packWindow': partWindow, 'driver': driver,
					'pipelinePack': driver === 'webgpu' ? selection['pipelinePack'] : '',
				});
			},
		};
	}
	// XR controls the display clock. Estimate missed intervals from its timestamps,
	// never from the desktop RAF or a synchronous GPU readback. This is a quality
	// hint, not a compositor drop counter. Do not retain ended sessions or layers.
	function foveation() {
		const states = new WeakMap();
		let last = null;
		function sample(session, layer, time, cpu, views, presented, explicit) {
			if (!session || !layer) return;
			let s = states.get(layer);
			if (!s) {
				s = { phase: 'waiting', level: null, changes: 0, hz: 0 };
				states.set(layer, s);
			}
			last = s;
			if (explicit) s.phase = 'manual';
			if (s.phase === 'manual' || s.phase === 'unsupported') return;
			try {
				const hz = session['frameRate'];
				const value = layer['fixedFoveation'];
				if (!Number.isFinite(value) || value < 0 || value > 1) {
					s.phase = 'unsupported';
					return;
				}
				if (s.level !== null && s.level !== value) {
					s.phase = 'manual';
					s.level = value;
					return;
				}
				s.level = value;
				if (!Number.isFinite(hz) || hz < 60 || hz > 144 || session['visibilityState'] !== 'visible'
						|| !Number.isFinite(time) || !Number.isFinite(cpu) || cpu < 0 || views !== 2 || !presented) {
					s.phase = 'waiting';
					return;
				}
				const period = 1000 / hz;
				const dt = time - s.time;
				s.time = time;
				if (s.phase === 'waiting' || s.hz !== hz || dt < period * 0.5 || dt > 4 * period) {
					s.hz = hz;
					s.phase = 'observing';
					s.bad = s.good = s.slots = s.missed = s.bound = 0;
					return;
				}
				const slots = Math.round(dt / period);
				s.slots += slots;
				s.missed += slots - 1;
				if (cpu > 0.8 * period) s.bound += slots;
				if (s.slots < hz * 0.8) return;
				const ratio = s.missed / s.slots;
				s.bad = ratio > 0.12 && s.bound < 0.1 * s.slots ? s.bad + 1 : 0;
				s.good = ratio <= 0.015 && !s.bound ? s.good + 1 : 0;
				s.missed = s.slots = s.bound = 0;
				let next = value;
				if (s.bad >= 2 && value < 0.625) next = Math.min(0.625, value + 0.125);
				if (s.good >= 4 && value > 0) next = Math.max(0, value - 0.125);
				if (next === value) return;
				layer['fixedFoveation'] = next;
				const actual = layer['fixedFoveation'];
				if (!Number.isFinite(actual) || actual < 0 || actual > 1 || (actual - value) * (next - value) <= 0) {
					s.phase = 'unsupported';
					return;
				}
				s.level = actual;
				s.changes++;
				s.phase = 'waiting';
			} catch (error) {
				s.phase = 'unsupported';
			}
		}
		return {
			'sample': sample,
			'read': function () {
				return last ? Object.freeze({ 'status': last.phase, 'hz': last.hz, 'level': last.level, 'changes': last.changes }) : null;
			},
		};
	}
	return { create, foveation };
}());
