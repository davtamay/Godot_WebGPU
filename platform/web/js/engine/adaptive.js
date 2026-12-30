// The canvas and WebGPU adapter cannot be upgraded after boot. A single
// per-engine decision is shared by the pack worker and the rendering driver.
const WebAdaptive = (function () {
	const modes = { 'vr': ['immersive-vr'], 'ar': ['immersive-ar'], 'either': ['immersive-vr', 'immersive-ar'] };

	function probe(mode) {
		if (window['__godotXRSession']) return Promise.resolve('active');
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
				const workers = limitedCPU && config.godotPoolSize > 1 ? Math.min(config.godotPoolSize, Math.max(1, cores - 1)) : config.godotPoolSize;
				const slots = saveData || (limitedRAM && memory <= 2) ? 1 : (limitedRAM || limitedCPU ? 2 : 3);
				pending = ready.then(function (result) {
					const support = window['__godotXRSession'] ? 'active' : result;
					const immersive = support !== 'absent' && support !== 'unsupported';
					// Never run a flat recording through stereo replay, or
					// substitute an unverified recording for a missing XR one.
					const digest = config.xrPipelinePackSHA256;
					const xrPack = /^[0-9a-f]{64}$/.test(digest) ? config.xrPipelinePack : '';
					selection = Object.freeze({
						'mode': mode, 'support': support, 'xrCompatible': immersive, 'workers': workers,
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
	return { create };
}());
