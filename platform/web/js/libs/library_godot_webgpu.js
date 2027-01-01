/**************************************************************************/
/*  library_godot_webgpu.js                                               */
/**************************************************************************/
/*                         This file is part of:                          */
/*                             GODOT ENGINE                               */
/*                        https://godotengine.org                         */
/**************************************************************************/
/* Copyright (c) 2014-present Godot Engine contributors (see AUTHORS.md). */
/* Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur.                  */
/*                                                                        */
/* Permission is hereby granted, free of charge, to any person obtaining  */
/* a copy of this software and associated documentation files (the        */
/* "Software"), to deal in the Software without restriction, including    */
/* without limitation the rights to use, copy, modify, merge, publish,    */
/* distribute, sublicense, and/or sell copies of the Software, and to     */
/* permit persons to whom the Software is furnished to do so, subject to  */
/* the following conditions:                                              */
/*                                                                        */
/* The above copyright notice and this permission notice shall be         */
/* included in all copies or substantial portions of the Software.        */
/*                                                                        */
/* THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,        */
/* EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF     */
/* MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. */
/* IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY   */
/* CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,   */
/* TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE      */
/* SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.                 */
/**************************************************************************/

/* global WebGPU, GodotWebGPUXR, GodotWebGPULoss, GodotWebGPUHold, GodotWebGPUStream, _wgpuTextureRelease */ // WebGPU + _wgpuTextureRelease: emdawnwebgpu port; GodotWebGPUXR, GodotWebGPULoss, GodotWebGPUHold: emitted from the $-objects below at link time.

const GodotWebGPU = {
	godot_js_webgpu_mesh_pacing__sig: 'i',
	godot_js_webgpu_mesh_pacing: function () {
		return window['__godotWebGPUStartup']?.['meshPace'] && !window['__godotXRSession'] ? 1 : 0;
	},

	godot_js_webgpu_trace_mode__sig: 'ii',
	godot_js_webgpu_trace_mode: function (webgpu) {
		const trace = Module['godotFrameTrace'];
		return trace ? trace['mode'](!!webgpu) : 0;
	},

	godot_js_webgpu_trace_frame__sig: 'vdddp',
	godot_js_webgpu_trace_frame: function (start, end, gpu, fields) {
		const trace = Module['godotFrameTrace'];
		if (!trace) return;
		try {
			const xr = typeof GodotWebXR !== 'undefined' && GodotWebXR.frame ? GodotWebXR : null;
			trace['push'](start, end, gpu, HEAPU8.buffer.byteLength, HEAPF64, fields >>> 3,
				xr && xr.session, xr && xr.pose ? xr.pose.views.length : 0,
				!!(xr && (xr.frame_subimage || xr.disable_webxr_layers)), xr && xr.gpu_binding ? 'webgpu' : 'webgl');
		} catch (e) {
			Module['godotFrameTrace'] = null;
			trace['stop']('observer-error');
		}
	},

	/**
	 * WebXR bridge, exposed on Module so the renderer-agnostic WebXR glue
	 * (modules/webxr/native/library_godot_webxr.js, which must also link in
	 * builds without the emdawnwebgpu port) can reach the WebGPU bindings
	 * without a static dependency on them.
	 */
	$GodotWebGPUXR__deps: ['$WebGPU', 'wgpuTextureRelease'],
	$GodotWebGPUXR__postset: 'Module["GodotWebGPUXR"] = GodotWebGPUXR;',
	$GodotWebGPUXR: {
		imported_textures: null,

		createBinding: function (session) {
			const device = Module['preinitializedWebGPUDevice'];
			if (!device || !('XRGPUBinding' in window)) {
				return null;
			}
			return new window['XRGPUBinding'](session, device);
		},

		/**
		 * Maps a GPUTexture to a stable WGPUTexture handle so each texture
		 * object is imported once. This table owns the import references:
		 * clear() releases them (the engine-side wrappers are non-owning).
		 * The WebXR glue clears it on layer recreation, per frame when the
		 * browser follows the spec's per-frame texture lifecycle, and at
		 * session end.
		 */
		importTexture: function (texture) {
			if (!GodotWebGPUXR.imported_textures) {
				GodotWebGPUXR.imported_textures = new Map();
			}
			let handle = GodotWebGPUXR.imported_textures.get(texture);
			if (handle === undefined) {
				handle = WebGPU.importJsTexture(texture);
				GodotWebGPUXR.imported_textures.set(texture, handle);
			}
			return handle;
		},

		// Owned depth snapshots have a separate lifetime from projection-layer imports.
		importOwnedTexture: function (texture) { return WebGPU.importJsTexture(texture); },
		releaseOwnedTexture: function (handle) { _wgpuTextureRelease(handle); },

		size: function () {
			return GodotWebGPUXR.imported_textures ? GodotWebGPUXR.imported_textures.size : 0;
		},

		clear: function () {
			if (GodotWebGPUXR.imported_textures) {
				// In-flight GPU work holds its own references, so releasing
				// the import refs here never invalidates submitted frames.
				GodotWebGPUXR.imported_textures.forEach(function (handle) {
					_wgpuTextureRelease(handle);
				});
			}
			GodotWebGPUXR.imported_textures = null;
		},
	},

	/**
	 * Imports the GPUDevice acquired by the loader before start-up (see
	 * js/engine/engine.js) into the emdawnwebgpu bindings.
	 *
	 * @returns {number} A WGPUDevice handle, or 0 if no device was stashed.
	 */
	/**
	 * Device loss, first step: every GPU object the engine holds dies with
	 * the device and the driver has no rebuild path, so a lost device is
	 * reported on the console and over the canvas, and the page reloads.
	 * `?noreload` keeps the page up to read the report. A loss shortly
	 * after a reload that followed a loss stops the chain and offers a
	 * Reload button instead, so a GPU that fails at every start does not
	 * reload the page forever. A `destroyed` loss is the page's own
	 * device.destroy(), not a failure, and is ignored.
	 */
	$GodotWebGPULoss: {
		RELOAD_DELAY_MS: 2000,
		SAVE_TIMEOUT_MS: 5000,
		REPEAT_WINDOW_MS: 60000,
		STORAGE_KEY: 'godot_webgpu_lost_at',

		watch: function (device) {
			const lost = device['lost'];
			if (!lost || typeof lost.then !== 'function') {
				return;
			}
			lost.then(function (info) {
				const reason = (info && info['reason']) ? info['reason'] : 'unknown';
				if (reason === 'destroyed') {
					return;
				}
				const message = (info && info['message']) ? String(info['message']).replace(/\.\s*$/, '') : '';
				GodotWebGPULoss.report(reason, message);
			});
		},

		recentLoss: function () {
			try {
				const at = parseInt(window.sessionStorage.getItem(GodotWebGPULoss.STORAGE_KEY), 10);
				return Number.isFinite(at) && (Date.now() - at) < GodotWebGPULoss.REPEAT_WINDOW_MS;
			} catch (e) {
				return false;
			}
		},

		rememberLoss: function () {
			try {
				window.sessionStorage.setItem(GodotWebGPULoss.STORAGE_KEY, String(Date.now()));
			} catch (e) {
				// Storage blocked: no repeat guard, the page still reloads once.
			}
		},

		report: function (reason, message) {
			const text = 'WebGPU: the graphics device was lost (' + reason + ')' + (message ? ': ' + message : '');
			console.error(text); // eslint-disable-line no-console
			window['__godotWebGPULost'] = text;
			// Game code keeps running on the CPU after the device is gone, so a
			// game can save before the reload: it listens for this event (for
			// example through JavaScriptBridge) and may push a promise into
			// detail.pending; the reload waits for those, up to
			// SAVE_TIMEOUT_MS.
			const detail = { 'reason': reason, 'message': message, 'pending': [] };
			window.dispatchEvent(new CustomEvent('godot-webgpu-device-lost', { 'detail': detail }));
			const hold = window.location.search.indexOf('noreload') >= 0 || GodotWebGPULoss.recentLoss();
			GodotWebGPULoss.overlay(hold ? text + '. Reload the page to continue.' : text + '. Reloading...', hold);
			if (hold) {
				return;
			}
			GodotWebGPULoss.rememberLoss();
			const delay = function (ms) {
				return new Promise(function (resolve) {
					window.setTimeout(resolve, ms);
				});
			};
			const saved = Promise.race([Promise.all(detail['pending']).catch(function () {}), delay(GodotWebGPULoss.SAVE_TIMEOUT_MS)]);
			Promise.all([saved, delay(GodotWebGPULoss.RELOAD_DELAY_MS)]).then(function () {
				// A phone drops the device of a backgrounded tab; reloading
				// a hidden page only spends the user's data and battery, so
				// wait until they come back to it.
				if (!document.hidden) {
					window.location.reload();
					return;
				}
				document.addEventListener('visibilitychange', function onVisible() {
					if (!document.hidden) {
						document.removeEventListener('visibilitychange', onVisible);
						window.location.reload();
					}
				});
			});
		},

		overlay: function (text, withButton) {
			if (document.getElementById('godot-webgpu-lost')) {
				return;
			}
			const box = document.createElement('div');
			box.id = 'godot-webgpu-lost';
			box.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;background:rgba(0,0,0,0.85);color:#fff;font:16px/1.4 sans-serif;text-align:center;padding:24px;';
			const label = document.createElement('div');
			label.textContent = text;
			box.appendChild(label);
			if (withButton) {
				const button = document.createElement('button');
				button.textContent = 'Reload';
				button.style.cssText = 'font:16px sans-serif;padding:8px 24px;';
				button.onclick = function () {
					window.location.reload();
				};
				box.appendChild(button);
			}
			document.body.appendChild(box);
		},
	},

	godot_js_webgpu_device_import__deps: ['$WebGPU', '$GodotWebGPUXR', '$GodotWebGPULoss', '$GodotWebGPUHold', '$GodotWebGPUStream', '$MainLoop'],
	godot_js_webgpu_device_import__sig: 'p',
	godot_js_webgpu_device_import: function () {
		const device = Module['preinitializedWebGPUDevice'];
		if (!device) {
			return 0;
		}
		// The page shows its own screen until the download is complete.
		GodotWebGPUStream.when_complete(GodotWebGPUHold.show);
		// Route only this module's covered main loop through the verified
		// scheduler. Never change the global browser RAF function or XR.
		const owner = window['__godotWebGPUWarmOwners']?.get(device);
		// A host may also provide a frozen-scene pump without signing a
		// first-frame profile. It must explicitly own both callbacks.
		const startup = window['__godotWebGPUStartup'];
		// A host may opt into pacing while rendering expensive screen content.
		// Use elapsed time at the callback, so a late presentation never has
		// to wait through another mandatory refresh. At 60 Hz this usually
		// selects every second slot. Leave unrelated runners and XR alone.
		// Opt-in flat-screen cadence. Work admission is independent of render
		// quality and correctness. Never sleep or replace the browser's RAF.
		const screenBudget = window['godotScreenBudget'];
		if (typeof screenBudget === 'function') {
			const raf = MainLoop.requestAnimationFrame;
			const clock = performance;
			const active = () => !document.hidden && !window['__godotXRSession'] &&
					!(typeof GodotWebXR !== 'undefined' && GodotWebXR.session) && MainLoop.timingValue === 1 && screenBudget() === true;
			const target = 1000 / 30;
			let last = -Infinity;
			let lastStamp = -Infinity;
			let sampleStamp = -Infinity;
			let rapid = 0;
			let recovered = 0;
			let held = 0;
			let lastRender = 0;
			let cooldown = 0;
			let burst = 0;
			let busy = false;
			let hot = false;
			let ticks = 0;
			let follows = 0;
			let late = 0;
			let deferred = 0;
			let pressureFrames = 0;
			// Keep a rolling second of missed slots on the optional 30 Hz path.
			const misses = new Uint8Array(30);
			let head = 0;
			let missed = 0;
			let spaced = 0;
			let advanced = 0;
			let lastAdvance = -Infinity;
			let highest = 0;
			let smooth = 0;
			const reset = () => {
				last = lastStamp = sampleStamp = lastAdvance = -Infinity;
				rapid = 0;
				head = missed = 0;
				misses.fill(0);
				burst = cooldown = smooth = 0;
				busy = false;
			};
			const controller = Object.freeze({
				// Optional platform integration. No device identification or
				// assumption that the browser provides temperature telemetry.
				'setThermalPressure': value => { hot = value === true; },
				'pressured': () => busy || hot,
				// Bound deferrals by a caller's monotonically increasing age.
				// The owner must not pass urgent loads or active teardown here.
				'admit': (age, maxDelay) => {
					if (!(busy || hot) || !Number.isFinite(age) || age < 0 ||
							!Number.isFinite(maxDelay) || age >= maxDelay || !active()) return true;
					deferred++;
					return false;
				},
				'snapshot': () => ({ ticks, follows, late, deferred, pressureFrames, highest, hot, busy, lastRender, recovered, held, spaced, advanced }),
			});
			window['godotScreenCadence'] = controller;
			const schedule = function (callback) {
				if (callback !== MainLoop.runner || !active()) {
					reset();
					return raf.call(MainLoop, callback);
				}
				if (last !== -Infinity) lastRender = clock.now() - last;
				function run(ts) {
					if (MainLoop.runner !== callback || MainLoop.requestAnimationFrame !== schedule || !active()) {
						reset();
						return callback(ts);
					}
					const now = clock.now();
					const gap = now - last;
					// Respect presentation slots rather than accumulating drift
					// after a delayed callback. Do not emit a catch-up burst.
					// Stable high-refresh panels can deliver 3 callbacks in 25 ms.
					// Wait for the target slot until the display slows or stalls.
					const firstCallback = sampleStamp === lastStamp;
					const refresh = ts - sampleStamp;
					sampleStamp = ts;
					rapid = refresh > 6 && refresh < 10 ? Math.min(3, rapid + 1) : 0;
					const due = ts - lastStamp >= target - 3;
					const paced = rapid >= 3 && gap < target - 3 && !due;
					// A delayed browser callback can make our CPU gap seem short
					// even when a new visual slot is due. Never run twice inside
					// one 60 Hz period and never dispatch without a real callback.
					const recover = busy && due && gap >= 1000 / 60 && gap < 20;
					// A late frame can be followed by an immediate catch-up and
					// another missed slot. Once five of the last thirty intervals
					// missed 1.5 periods, allow a little more recovery time. Keep
					// the browser clock, never wait on the GPU or change quality.
					// Do not compound a skipped callback or a late browser
					// delivery. Reserve at least half a 60 Hz slot for rendering.
					const age = now - ts;
					// In a burst, an otherwise healthy interval can land right
					// on the 25 ms fallback boundary. Suppress this one early
					// retry after two misses, never immediately after a stall.
					const rebound = missed >= 2 && burst >= 4 && smooth > 0 && gap >= 24;
					const space = busy && (missed >= 5 || rebound) && firstCallback && age >= 0 && age < target / 4 && gap < 26;
					if (space && !paced && (recover || gap >= 20) && (gap >= 25 || due)) spaced++;
					if (paced && gap >= 25) held++;
					if (recover && !space) recovered++;
					// On irregular displays the next callback can be a full slot
					// away. Allow one early frame per six slots after recovery.
					// At the first recovery opportunity (two healthy intervals
					// after a stall), permit a shorter cooldown only with a fresh
					// browser timestamp and at least two thirds of a slot free.
					const elapsed = now - lastAdvance;
					const fresh = smooth === 2 && age >= 0 && age < target / 8 && lastRender <= target / 3;
					const advance = busy && !hot && missed >= 4 && firstCallback &&
							!rapid && !due && gap >= target / 2 && gap < 25 && lastRender <= target / 2 &&
							((smooth >= 2 && elapsed >= 6 * target) || (fresh && elapsed >= 3 * target));
					if (advance) {
						advanced++;
						lastAdvance = now;
					} else if (space || paced || (!recover && gap < 20) || (gap < 25 && !due)) {
						follows++;
						return raf.call(MainLoop, run);
					}
					if (gap > 250) { reset(); sampleStamp = ts; }
					if (last !== -Infinity) {
						missed -= misses[head];
						misses[head] = gap > 49 ? 1 : 0;
						missed += misses[head];
						head = (head + 1) % misses.length;
						highest = Math.max(highest, gap);
						const bad = gap > 41 || lastRender > 18;
						if (bad) late++;
						burst = Math.max(0, Math.min(8, burst + (bad ? 3 : -1)));
						if (burst >= 4 || gap > 49 || lastRender > 24) {
							busy = true;
							cooldown = 12;
						}
						smooth = bad ? 0 : smooth + 1;
						if (cooldown) cooldown--;
						if (!cooldown && smooth >= 6) busy = false;
					}
					if (busy || hot) pressureFrames++;
					last = now;
					lastStamp = ts;
					ticks++;
					return callback(ts);
				}
				return raf.call(MainLoop, run);
			};
			MainLoop.requestAnimationFrame = schedule;
		}

		const host = window['__godotPrimeFrames'];
		const ordinary = !!(owner && !owner['watch'] && startup?.desktopQueue === true &&
				typeof host === 'function' && typeof host['warmBudget'] === 'function');
		if ((owner?.['watch'] || ordinary) && !window['__godotXRSession']) {
			let remaining = 32;
			// An engine hold polls pipeline completion without running the
			// game. Leave those polls on the usual RAF clock so they cannot
			// exhaust the short burst reserved for real frozen-scene frames.
			// Bound the number of borrowed RAF waits on a permanently held scene.
			let holdWaits = ordinary && window['__godotReserveCovered'] === true ? 48 : 0;
			// A final clean frame clears the timer one RAF before removing
			// the DOM overlay. Never advance a frozen frame in that interval.
			const frozen = () => !!(GodotWebGPUHold.timer && !GodotWebGPUStream.waiting && !document.hidden &&
					!window['__godotXRSession'] && !(typeof GodotWebXR !== 'undefined' && GodotWebXR.session) &&
					MainLoop.timingValue === 1 && window['__godotPrimeFrames'] === host &&
					window['__godotWebGPUStartup'] === startup && startup.desktopQueue === true &&
					window['__godotWebGPUWarmOwners']?.get(device) === owner && !owner['watch'] &&
					owner.stats && owner.stats === window['__godotWebGPUPackStats'] && !owner.stats.failed &&
					!owner.stats.trim_failed && host['warmBudget']?.() === true);
			const original = MainLoop.requestAnimationFrame;
			const schedule = function (callback) {
				const resume = () => original.call(MainLoop, callback);
				const prime = window['__godotPrimeFrames'];
				const current = window['__godotWebGPUWarmOwners']?.get(device) === owner;
				if (holdWaits > 0 && remaining > 0 && current && prime === host &&
						callback === MainLoop.runner && GodotWebGPUHold.hold > 0 && frozen()) {
					holdWaits--;
					return resume();
				}
				const active = ordinary && remaining-- > 0 && prime === host && !document.hidden &&
						!window['__godotXRSession'] && !(typeof GodotWebXR !== 'undefined' && GodotWebXR.session) &&
						(GodotWebGPUHold.timer || GodotWebGPUStream.waiting);
				if (current && (!ordinary || (active && frozen())) && typeof prime === 'function' && callback === MainLoop.runner && MainLoop.timingValue === 1
						&& !window['__godotXRSession'] && !(typeof GodotWebXR !== 'undefined' && GodotWebXR.session)) {
					const run = () => {
						if (MainLoop.runner === callback && MainLoop.requestAnimationFrame === schedule && (!ordinary || frozen())) {
							callback();
						} else {
							resume();
						}
					};
					if (prime(device, run, resume)) {
						return;
					}
				}
				if ((!current || (!active && !owner['watch'] && !owner['cover'])) && MainLoop.requestAnimationFrame === schedule) {
					MainLoop.requestAnimationFrame = original;
				}
				return resume();
			};
			MainLoop.requestAnimationFrame = schedule;
		}
		// These are emdawnwebgpu port internals, not standardized API, and
		// the device key is already deprecated upstream. When an Emscripten
		// upgrade renames one, the failure otherwise surfaces as "undefined
		// is not a function" from inside generated glue, several layers away
		// from the cause.
		if (typeof WebGPU.importJsDevice !== 'function' || typeof WebGPU.importJsTexture !== 'function') {
			throw new Error('The emdawnwebgpu bindings changed: importJsDevice/importJsTexture are missing. This build needs updating for the current Emscripten port.');
		}
		// While an immersive WebXR session owns the compositor, the canvas
		// returns null from getCurrentTexture() WITHOUT throwing; the
		// emdawnwebgpu glue would wrap that null as a successful acquire and
		// crash at the first view creation. Turn it into the exception its
		// error path already handles (the driver skips the frame).
		const context_class = window['GPUCanvasContext'];
		if (context_class && !context_class.prototype['__godot_null_guard']) {
			const orig = context_class.prototype['getCurrentTexture'];
			context_class.prototype['getCurrentTexture'] = function () {
				const texture = orig.apply(this, arguments);
				GodotWebGPUHold.frame();
				if (!texture) {
					throw new Error('The canvas has no current texture (suspended during an XR session).');
				}
				return texture;
			};
			context_class.prototype['__godot_null_guard'] = true;
		}
		GodotWebGPULoss.watch(device);
		return WebGPU.importJsDevice(device);
	},

	/**
	 * Returns the browser's preferred canvas texture format.
	 *
	 * @returns {number} 1 for bgra8unorm, 2 for rgba8unorm.
	 */
	godot_js_webgpu_preferred_format__sig: 'i',
	godot_js_webgpu_preferred_format: function () {
		return navigator['gpu']['getPreferredCanvasFormat']() === 'rgba8unorm' ? 2 : 1;
	},

	/**
	 * Whether render-bundle caching is enabled. `?nobundles` in the page URL
	 * disables it, so the same export can be A/B benchmarked.
	 *
	 * @returns {number} 1 to use render bundles, 0 to encode directly.
	 */
	godot_js_webgpu_use_deferred_destroy__sig: 'i',
	godot_js_webgpu_use_deferred_destroy: function () {
		// ?nodestroy only releases freed textures and buffers, leaving their
		// GPU memory to the garbage collector, for A/B of destroying them.
		return window.location.search.indexOf('nodestroy') >= 0 ? 0 : 1;
	},

	// Unpack the first scene's images while the renderer starts (see
	// WebGPUFirstImages); ?nofirstimages turns it off for comparison.
	// The game's pack while it downloads into shared memory (see
	// preloadStreamed in preloader.js): reads wait for the bytes they ask for.
	$GodotWebGPUStream__deps: ['$FS', '$GodotFS'],
	$GodotWebGPUStream__postset: [
		'Module["streamToFS"] = GodotWebGPUStream.open;',
		'Module["streamedToFS"] = GodotWebGPUStream.complete;',
		'Module["holdGame"] = GodotWebGPUStream.hold;',
	].join(''),
	$GodotWebGPUStream: {
		// What waits for all of it; null when nothing is streaming.
		waiting: null,
		// Of the pack's download (see preloadStreamed); null without one.
		state: null,
		open: function (path, bytes, state) {
			GodotWebGPUStream.state = state;
			GodotFS.copy_to_fs(path, new ArrayBuffer(0));
			const node = FS.lookupPath(path).node;
			const ops = node.stream_ops;
			node.contents = bytes;
			node.usedBytes = bytes.length;
			node.stream_ops = Object.assign({}, ops, {
				read: function (stream, buffer, offset, length, position) {
					// As usual, returns less than asked when no more is there.
					const last = Math.min(position + 1, bytes.length);
					let arrived = Atomics.load(state, 0);
					while (arrived < last) {
						if (Atomics.load(state, 1) === 2) {
							throw new FS.ErrnoError(29); // EIO
						}
						arrived = Atomics.load(state, 0);
					}
					return ops.read(stream, buffer, offset, Math.max(0, Math.min(length, arrived - position)), position);
				},
			});
			GodotWebGPUStream.hold();
		},

		// The engine starts but does not load the project until complete(): also
		// for the rest of the engine itself (see split_engine.js).
		hold: function () {
			GodotWebGPUStream.waiting = GodotWebGPUStream.waiting || [];
		},

		complete: function () {
			const callbacks = GodotWebGPUStream.waiting || [];
			GodotWebGPUStream.waiting = null;
			callbacks.forEach(function (callback) {
				callback();
			});
		},

		// Now, or once the file being streamed is whole.
		when_complete: function (callback) {
			if (GodotWebGPUStream.waiting) {
				GodotWebGPUStream.waiting.push(callback);
			} else {
				callback();
			}
		},
	},

	godot_js_webgpu_is_streaming_pack__deps: ['$GodotWebGPUStream'],
	godot_js_webgpu_is_streaming_pack__sig: 'i',
	godot_js_webgpu_is_streaming_pack: function () {
		return GodotWebGPUStream.waiting ? 1 : 0;
	},

	// Whether the pack is there up to this byte: 1, or 2 when all of it is (or
	// no more will come).
	godot_js_webgpu_pack_arrived__deps: ['$GodotWebGPUStream'],
	godot_js_webgpu_pack_arrived__proxy: 'sync',
	godot_js_webgpu_pack_arrived__sig: 'id',
	godot_js_webgpu_pack_arrived: function (p_position) {
		const state = GodotWebGPUStream.state;
		if (!state || Atomics.load(state, 1) !== 0) {
			return 2;
		}
		return Atomics.load(state, 0) >= p_position ? 1 : 0;
	},

	// Paths are hints, never image bytes. Keep a strict, small UTF-8 budget.
	godot_js_webgpu_initial_upload__proxy: 'sync',
	godot_js_webgpu_initial_upload__sig: 'i',
	godot_js_webgpu_initial_upload: function () {
		const info = window['__godotWebGPUStartup'];
		const live = info && info['uploadDevices'];
		return live && live.has(Module['preinitializedWebGPUDevice']) && !(typeof GodotWebXR !== 'undefined' && GodotWebXR.session) ? (info['arrayUpload'] ? 2 : 1) : 0;
	},

	godot_js_webgpu_image_plan__deps: ['$GodotRuntime'],
	godot_js_webgpu_image_plan__proxy: 'sync',
	godot_js_webgpu_image_plan__sig: 'iii',
	godot_js_webgpu_image_plan: function (ptr, capacity) {
		const startup = window['__godotWebGPUStartup'];
		if (!startup || !Module['preinitializedWebGPUDevice']) {
			return 0;
		}
		if (startup['recordImages']) {
			return -1;
		}
		const hints = startup['imageHints'];
		if (!Array.isArray(hints) || hints.length > 128 || capacity < 2) {
			return 0;
		}
		const paths = new Set();
		let bytes = 0;
		for (const name of hints) {
			if (typeof name !== 'string' || name.length > 255 || !/^res:\/\/\.godot\/imported\/[A-Za-z0-9_. -]+\.ctex$/.test(name) || name.includes('..') || paths.has(name)) {
				continue;
			}
			bytes += name.length + 1;
			if (bytes > capacity) {
				break;
			}
			paths.add(name);
		}
		return paths.size ? GodotRuntime.stringToHeap(Array.from(paths).join('\n'), ptr, capacity) : 0;
	},

	godot_js_webgpu_use_first_images__deps: ['$GodotWebGPUStream'],
	godot_js_webgpu_use_first_images__sig: 'i',
	godot_js_webgpu_use_first_images: function () {
		const startup = window['__godotWebGPUStartup'];
		const device = Module['preinitializedWebGPUDevice'];
		const live = startup?.['fallbackDevices']?.has(device) && !window['__godotXRSession']
				&& !(typeof GodotWebXR !== 'undefined' && GodotWebXR.session);
		const wide = live && startup['desktopQueue'] === true && !document.hidden;
		const state = GodotWebGPUStream.state;
		// The worker may have verified every part while the main thread
		// is busy. The ordinary fallback never writes this completion word.
		const count = window['__godotReadyPlan']?.['parts'];
		const verified = wide && state?.length === 3 && count > 0
				&& Atomics.load(state, 2) === count && Atomics.load(state, 1) === 1;
		if ((GodotWebGPUStream.waiting && !verified) || window.location.search.indexOf('nofirstimages') >= 0) {
			return 0;
		}
		if (GodotWebGPUStream.waiting && verified && startup['firstOrder']) {
			startup['firstOrder']['ahead'] = true;
		}
		return wide ? 3 : (live ? 2 : 1);
	},

	// See js/engine/first_images.js.
	godot_js_first_image_take__deps: ['$GodotRuntime'],
	godot_js_first_image_take__sig: 'ipiiip',
	godot_js_first_image_take: function (p_data, p_length, p_width, p_height, p_target) {
		const images = window['__godotFirstImages'];
		return images ? images['take'](HEAPU8, p_data, p_length, p_width, p_height, p_target) : 0;
	},

	// WebGL fallback: scene shaders compile in parallel (?noglparallel).
	godot_js_webgl_compile_in_parallel__sig: 'i',
	godot_js_webgl_compile_in_parallel: function () {
		return new URLSearchParams(window.location.search).has('noglparallel') ? 0 : 1;
	},

	// WebGL fallback: Emscripten asks getParameter() whether capabilities are
	// on each time it shows a frame. In Chrome that waits for the GPU process
	// (2 ms a frame in a large scene); isEnabled() gives the same answer from
	// the page's own copy. ?glwaits leaves it as it is.
	godot_js_webgl_avoid_waits__deps: ['$GL'],
	godot_js_webgl_avoid_waits__sig: 'v',
	godot_js_webgl_avoid_waits: function () {
		if (!GL.currentContext || new URLSearchParams(window.location.search).has('glwaits')) {
			return;
		}
		const gl = GL.currentContext.GLctx;
		const capabilities = [gl.SCISSOR_TEST, gl.BLEND, gl.CULL_FACE, gl.DEPTH_TEST, gl.STENCIL_TEST];
		const getParameter = gl.getParameter;
		gl.getParameter = function (name) {
			return capabilities.indexOf(name) >= 0 ? gl.isEnabled(name) : getParameter.call(gl, name);
		};
	},

	godot_js_webgpu_deformed_first__proxy: 'sync',
	godot_js_webgpu_deformed_first__sig: 'i',
	godot_js_webgpu_deformed_first: function () {
		return new URLSearchParams(window.location.search).get('deformed_first') === '1' ? 1 : 0;
	},

	godot_js_webgpu_prime_deformed__proxy: 'sync',
	godot_js_webgpu_prime_deformed__sig: 'i',
	godot_js_webgpu_prime_deformed: function () {
		const mode = new URLSearchParams(window.location.search).get('prime_deformed');
		return mode === '2' ? 2 : (mode === '1' ? 1 : 0);
	},

	godot_js_webgpu_single_lightmap__proxy: 'sync',
	godot_js_webgpu_single_lightmap__sig: 'i',
	godot_js_webgpu_single_lightmap: function () {
		return new URLSearchParams(window.location.search).get('single_lightmap') === '1' ? 1 : 0;
	},

	godot_js_webgpu_sun_facing__proxy: 'sync',
	godot_js_webgpu_sun_facing__sig: 'i',
	godot_js_webgpu_sun_facing: function () {
		return new URLSearchParams(window.location.search).get('sun_facing') === '1' ? 1 : 0;
	},

	godot_js_webgpu_specialize_omni__proxy: 'sync',
	godot_js_webgpu_specialize_omni__sig: 'i',
	godot_js_webgpu_specialize_omni: function () {
		return new URLSearchParams(window.location.search).get('specialize_omni') === '1' ? 1 : 0;
	},

	godot_js_webgpu_prime_cutout__proxy: 'sync',
	godot_js_webgpu_prime_cutout__sig: 'i',
	godot_js_webgpu_prime_cutout: function () {
		return new URLSearchParams(window.location.search).get('prime_cutout') === '1' ? 1 : 0;
	},

	godot_js_webgpu_skin_rows__proxy: 'sync',
	godot_js_webgpu_skin_rows__sig: 'i',
	godot_js_webgpu_skin_rows: function () {
		return new URLSearchParams(window.location.search).get('skin_rows') === '1' ? 1 : 0;
	},

	godot_js_webgpu_split_motion__proxy: 'sync',
	godot_js_webgpu_split_motion__sig: 'i',
	godot_js_webgpu_split_motion: function () {
		return new URLSearchParams(window.location.search).get('split_motion') === '1' ? 1 : 0;
	},

	godot_js_webgpu_fast_bounds__proxy: 'sync',
	godot_js_webgpu_fast_bounds__sig: 'i',
	godot_js_webgpu_fast_bounds: function () {
		return new URLSearchParams(window.location.search).get('fast_bounds') === '1' ? 1 : 0;
	},

	godot_js_webgpu_use_bundles__sig: 'i',
	godot_js_webgpu_use_bundles: function () {
		const search = window.location.search;
		if (search.indexOf('nobundles') >= 0) {
			return 0;
		}
		// WebKit's WebGPU loses the dynamic offsets of a reused render bundle
		// on replay (WebKit bug 325413, fixed on main 2026-09-27, not yet in
		// a shipping Safari), which is exactly the cache this driver keeps.
		// Bundles stay off on WebKit until the fix ships; ?bundles forces
		// them on for checking a newer build.
		const vendor = navigator.vendor || '';
		if (vendor.indexOf('Apple') === 0 && search.indexOf('bundles') < 0) {
			console.log('WebGPU: render bundles are off on WebKit (bug 325413); add ?bundles to the URL to force them on.'); // eslint-disable-line no-console
			return 0;
		}
		return new URLSearchParams(search).has('dep_cache') ? 3 : 1;
	},

	godot_js_webgpu_has_transient_attachments__sig: 'i',
	godot_js_webgpu_has_transient_attachments: function () {
		// Core addition in Chromium 149 (no adapter feature): the usage
		// constant exists on the interface exactly when the browser
		// understands it in createTexture. ?notransient forces the plain
		// attachment path for on-device A/B benchmarking.
		if (window.location.search.indexOf('notransient') >= 0) {
			return 0;
		}
		return (typeof GPUTextureUsage !== 'undefined' && 'TRANSIENT_ATTACHMENT' in GPUTextureUsage) ? 1 : 0;
	},

	godot_js_webgpu_use_tiers__sig: 'i',
	godot_js_webgpu_use_tiers: function () {
		// ?notiers ignores texture-formats-tier1/2 for on-device A/B of the
		// tier-gated paths (compute octmap, dynamic VoxelGI, compute bokeh).
		return window.location.search.indexOf('notiers') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_native_swizzle__sig: 'i',
	godot_js_webgpu_use_native_swizzle: function () {
		// ?noswizzle forces the CPU texel-expansion fallback for on-device
		// A/B benchmarking of the native view-swizzle path.
		return window.location.search.indexOf('noswizzle') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_bc__sig: 'i',
	godot_js_webgpu_use_bc: function () {
		// ?nobc reports BC texture compression unsupported for A/B of
		// compressed-texture content against its uncompressed fallback.
		return window.location.search.indexOf('nobc') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_etc__sig: 'i',
	godot_js_webgpu_use_etc: function () {
		// ?noetc reports the mobile compressed-texture families (ETC2/EAC
		// and ASTC) unsupported for A/B against the CPU-decompress fallback.
		return window.location.search.indexOf('noetc') >= 0 ? 0 : 1;
	},

	// The note shown while frames are held for recorded pipelines (see
	// godot_js_webgpu_report_frame_hold).
	$GodotWebGPUHold: {
		// One loading screen from the moment the device is ready until the
		// start-up compiles are done. On a first visit, and on a phone, the
		// engine holds frames while the scene's pipelines compile, and the
		// frames that do run in between can show the interface over a 3D
		// scene whose materials are still missing; covering the page keeps
		// that out of sight and reads as one step after the download bar.
		// It also waits for the pipelines compiling in the background (the
		// game's recorded list): the browser compiles them on the thread
		// that shows frames, so on a phone they stall whatever is on screen
		// (Glowline's menu: frames held for up to 10 s while 35 compiled
		// after the screen had gone).
		// A page with its own loading screen can read
		// window.__godotWebGPUHoldPending and __godotWebGPUCompilesPending.
		ID: 'godot-webgpu-preparing',
		// Nothing pending for this long ends it.
		HIDE_AFTER_MS: 400,
		// A compile that never reports back can't keep it up forever.
		MAX_MS: 60000,
		// How long to wait for the first hold before ending without one.
		FIRST_HOLD_MS: 2000,
		// After the hold, it waits for this long without the engine taking
		// over GAP_MS between two frames. The first frames shown do one-time
		// GPU work (shadow maps, reflection probes, sky): 40-50 ms of GPU per
		// frame, which stalled Glowline's menu for 120-140 ms on a phone right
		// after the loading screen had gone, and made its dynamic resolution
		// change scale (and build the upscaling pipelines) in the same moment.
		// At most SMOOTH_MAX_MS: that work takes a dozen frames, and a phone
		// that keeps missing one frame in twenty for other reasons would sit
		// behind the screen for the whole limit (Glowline on a Galaxy S25: 5
		// seconds after its first 3D frame) with a playable game under it.
		SMOOTH_MS: 1000,
		GAP_MS: 50,
		SMOOTH_MAX_MS: 1000,
		// That smoothness is judged in engine frames as well: once this many
		// consecutive frames have run with nothing compiling and none of them
		// over GAP_MS, the first-frame work is behind (shadow maps, a
		// reflection probe's faces and filter layers, sky radiance: about a
		// dozen frames, plus the browser's few frames in flight). Counting
		// time instead kept the screen up for a full second after every
		// start-up on a device that was rendering smoothly the whole time
		// (on a desktop, a fifth to a quarter of a cold start). A slow device
		// takes proportionally longer to show the same frames.
		SMOOTH_FRAMES: 20,
		// Without such work (the renderer reports it) a few frames are enough:
		// those the browser may still have in flight.
		FLIGHT_FRAMES: 4,
		one_time: 0,
		// ?longcover always waits for SMOOTH_FRAMES, for A/B.
		long: false,
		last_frame: 0,
		last_gap: 0,
		clean_frames: 0,
		// An opted-in covered host can prove that the first scene really arrived
		// even if no pipeline was ever held. Each acquisition needs fresh evidence.
		// Keep the normal smooth-frame, final GPU fence and host ownership checks.
		covered_frame: function (device, now) {
			const h = GodotWebGPUHold;
			const owner = window['__godotWebGPUWarmOwners']?.get(device);
			if (!owner || !owner['coveredFrame']) {
				return false;
			}
			const at = owner['coveredFrame'];
			owner['coveredFrame'] = 0;
			const stats = owner['stats'];
			return Number.isFinite(at) && now >= at && now - at <= h.GAP_MS &&
				!!h.timer && !h.long && !h.seen_hold && !h.hold && !h.compiles && !owner['watch'] &&
				!document.hidden && !!document.getElementById(h.ID) && !window['__godotXRSession'] &&
				!!stats && stats === window['__godotWebGPUPackStats'] && owner['expected'] > 0 && owner['requested'] > 0 &&
				stats['compiled'] === owner['expected'] && !stats['failed'] && !stats['trim_failed'] &&
				!GodotWebGPUStream.waiting && !window['__godotWebGPUWarmPending'] &&
				window['__godotWebGPUCompilesPending'] === 0 && !window['__godotWebGPUHoldPending'] &&
				window['__godotWebGPUPackPending'] === 0;
		},
		// Each engine frame acquires the canvas texture once.
		frame: function () {
			const hold = GodotWebGPUHold;
			if (!hold.timer) {
				return;
			}
			const time = performance.now();
			if (hold.last_frame && time - hold.last_frame > hold.GAP_MS) {
				hold.last_gap = time;
				hold.clean_frames = 0;
			}
			hold.last_frame = time;
			const device = Module['preinitializedWebGPUDevice'];
			const watch = window['__godotWebGPUWarmOwners']?.get(device)?.['watch'];
			if (hold.pending(time) > 0 && !watch?.['permit'](hold, device, GodotWebGPUStream.waiting) && !hold.covered_frame(device, time)) {
				hold.clean_frames = 0;
				return;
			}
			hold.clean_frames++;
			hold.one_time++;
			if (hold.clean_frames >= hold.SMOOTH_FRAMES || (Math.min(hold.clean_frames, hold.one_time) > hold.FLIGHT_FRAMES && !hold.long)) {
				watch?.['close']();
				hold.clean_reveal = true;
				hold.finish();
			}
		},
		// Start-up work still in progress: the frame hold, background
		// compiles and the loader's pipeline pack. Before the first hold the
		// scene is still loading, so it counts as pending unless no hold
		// comes.
		pending: function (now) {
			const hold = GodotWebGPUHold;
			if (hold.hold > 0) {
				hold.seen_hold = true;
			}
			const compiling = hold.hold + hold.compiles + Math.max(0, window['__godotWebGPUPackPending'] || 0);
			hold.peak = Math.max(hold.peak, compiling);
			return hold.seen_hold || now - hold.shown_at > hold.FIRST_HOLD_MS ? compiling : 1;
		},
		finish: function () {
			const hold = GodotWebGPUHold;
			if (!hold.timer) {
				return;
			}
			clearInterval(hold.timer);
			hold.timer = 0;
			const box = document.getElementById(hold.ID);
			if (box) {
				if (hold.bar) {
					hold.bar.value = hold.bar.max;
				}
				// One more paint shows the full bar, then the game.
				requestAnimationFrame(function () {
					box.remove();
				});
			}
		},
		// The share of the bar the download left for the preparation is
		// filled as the compiles finish: this many at most were pending.
		peak: 0,
		label: null,
		share: 0,
		bar: null,
		bar_start: 0,
		clean_reveal: false,
		seen_hold: false,
		shown_at: 0,
		quiet_since: 0,
		hold: 0,
		compiles: 0,
		timer: 0,
		show: function () {
			if (GodotWebGPUHold.shown_at || !document.body) {
				return;
			}
			GodotWebGPUHold.clean_reveal = false;
			GodotWebGPUHold.shown_at = performance.now();
			GodotWebGPUHold.long = window.location.search.indexOf('longcover') >= 0;
			// The default page's loading screen (#status: splash and download
			// bar) is removed once the engine starts. Keep a copy of it up
			// instead, with the bar where the download left it (the loader
			// stops it short of the end, see WEBGPU_DOWNLOAD_SHARE), so loading
			// reads as one screen with one bar filling once.
			const status = document.getElementById('status');
			let box;
			let bar = null;
			if (status) {
				// The page styles it by id: the children keep theirs (the
				// original is removed shortly), the root gets its look inline.
				const look = getComputedStyle(status);
				box = status.cloneNode(true);
				box.style.display = 'flex';
				box.style.flexDirection = 'column';
				box.style.justifyContent = 'center';
				box.style.alignItems = 'center';
				box.style.backgroundColor = look.backgroundColor;
				bar = box.querySelector('progress');
				if (bar) {
					bar.style.display = 'block';
				}
				box.querySelectorAll('div').forEach(function (node) {
					node.style.display = 'none'; // Notices from the download.
				});
				// The default page's label inside the bar (what is loading).
				GodotWebGPUHold.label = box.querySelector('#status-progress-label');
			} else {
				box = document.createElement('div');
				box.style.cssText = 'display:flex;flex-direction:column;justify-content:flex-end;align-items:center;padding-bottom:10vh;box-sizing:border-box;background:' + (getComputedStyle(document.body).backgroundColor || '#000') + ';';
				bar = document.createElement('progress');
				bar.style.width = '50%';
				box.appendChild(bar);
			}
			if (bar) {
				GodotWebGPUHold.bar_start = bar.hasAttribute('value') && bar.max > 0 ? Math.min(1, bar.value / bar.max) : 0;
				bar.max = 1000;
				bar.value = Math.round(GodotWebGPUHold.bar_start * 1000);
				GodotWebGPUHold.bar = bar;
			}
			box.id = GodotWebGPUHold.ID;
			box.setAttribute('role', 'status');
			box.setAttribute('aria-label', 'Preparing graphics for this device');
			box.style.position = 'fixed';
			box.style.inset = '0';
			box.style.zIndex = '2147483646';
			box.style.visibility = 'visible';
			document.body.appendChild(box);
			GodotWebGPUHold.timer = setInterval(GodotWebGPUHold.update, 100);
			GodotWebGPUHold.last_gap = GodotWebGPUHold.shown_at;
		},
		update: function () {
			const hold = GodotWebGPUHold;
			const box = document.getElementById(hold.ID);
			const now = performance.now();
			// It ends when the start-up hold is over (everything the view
			// draws is compiled) and the background compiles are done. Before
			// the first hold starts the scene is still loading, so it waits
			// for that unless none comes.
			// The loader's pipeline pack (WebGPUPipelinePack) may still be
			// compiling too.
			const pending = hold.pending(now);
			const compiling = hold.hold + hold.compiles + Math.max(0, window['__godotWebGPUPackPending'] || 0);
			if (hold.label) {
				// Stage names only: the counts rise as pipelines are queued, so
				// the bar (which only moves forward) shows the progress.
				let text = 'Loading the scene';
				if (compiling > 0) {
					text = 'Preparing graphics';
				} else if (hold.seen_hold) {
					text = 'Starting';
				}
				if (hold.label.textContent !== text) {
					hold.label.textContent = text;
				}
			}
			if (hold.bar) {
				// Most held compiles finish within a fraction of a second while
				// the last few take seconds, so the count alone would jump the
				// bar and then stall it. It follows the count smoothly instead
				// (about a second behind), keeps creeping with time, and keeps
				// the last tenth for the end. Forward only: a later hold can
				// add pipelines.
				const done = hold.peak > 0 ? 1 - compiling / hold.peak : 0;
				const creep = 1 - Math.exp(-(now - hold.shown_at) / 5000);
				hold.share += (0.9 * Math.max(done, creep) - hold.share) * 0.1;
				const value = Math.round(1000 * (hold.bar_start + (1 - hold.bar_start) * hold.share));
				if (value > hold.bar.value) {
					hold.bar.value = value;
				}
			}
			if (pending > 0) {
				hold.quiet_since = 0;
			} else if (!hold.quiet_since) {
				hold.quiet_since = now;
			}
			const quiet = hold.quiet_since && now - hold.quiet_since >= hold.HIDE_AFTER_MS;
			const smooth = now - hold.last_gap >= hold.SMOOTH_MS || now - hold.quiet_since >= hold.SMOOTH_MAX_MS;
			if (!box || (quiet && smooth) || now - hold.shown_at >= hold.MAX_MS) {
				hold.clean_reveal = !!box && quiet && smooth && hold.clean_frames > 0;
				hold.finish();
			}
		},
	},

	godot_js_webgpu_use_held_fallbacks__sig: 'i',
	godot_js_webgpu_use_held_fallbacks: function () {
		// ?allfallbacks compiles every one of them after the loading screen,
		// also for surfaces that have a pipeline of their own, for A/B.
		return window.location.search.indexOf('allfallbacks') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_late_fallbacks__sig: 'i',
	godot_js_webgpu_use_late_fallbacks: function () {
		// ?earlyfallbacks compiles the renderer's fallback scene shaders
		// behind the loading screen, for A/B.
		return window.location.search.indexOf('earlyfallbacks') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_loading_shown__deps: ['$GodotWebGPUHold', '$GodotWebGPUStream'],
	godot_js_webgpu_loading_shown__sig: 'i',
	godot_js_webgpu_loading_shown: function () {
		// The start-up loading screen is still up (GodotWebGPUHold).
		if (!GodotWebGPUHold.timer && !GodotWebGPUStream.waiting) {
			// A host may still have its own opaque cover on the very first
			// view. Do not start speculative fallback compiles between the
			// engine hold and its first visible frame. All required binds,
			// pending counters, submission fences and visibility gates remain.
			return typeof window !== 'undefined' && window['godotCoveredScreen']?.() === true ? 1 : 0;
		}
		if (GodotWebGPUHold.timer && !GodotWebGPUStream.waiting && typeof window !== 'undefined'
				&& window['__godotPrimeFrames']?.['warmBudget']?.()) {
			return 2;
		}
		return 1;
	},

	godot_js_webgpu_report_compiles_pending__deps: ['$GodotWebGPUHold'],
	godot_js_webgpu_report_compiles_pending__sig: 'vii',
	godot_js_webgpu_report_compiles_pending: function (pipelines, lateShaders) {
		// Pipelines still compiling in the background, and shaders the export
		// lacks that are still on their way (0 when none).
		window['__godotWebGPUCompilesPending'] = pipelines + lateShaders;
		// What waits for such a shader is left out of the picture, so the
		// loading screen does not stay for it.
		const owner = window['__godotWebGPUWarmOwners']?.get(Module['preinitializedWebGPUDevice']);
		owner?.['watch']?.['event'](pipelines, lateShaders);
		GodotWebGPUHold.compiles = Math.max(0, pipelines);
	},

	godot_js_webgpu_report_one_time_work__deps: ['$GodotWebGPUHold'],
	godot_js_webgpu_report_one_time_work__proxy: 'async',
	godot_js_webgpu_report_one_time_work__sig: 'v',
	godot_js_webgpu_report_one_time_work: function () {
		GodotWebGPUHold.one_time = 0;
	},

	godot_js_webgpu_report_frame_hold__deps: ['$GodotWebGPUHold'],
	godot_js_webgpu_report_frame_hold__sig: 'vi',
	godot_js_webgpu_report_frame_hold: function (pending) {
		// The engine skips frames while start-up pipelines compile (0 once
		// frames resume).
		window['__godotWebGPUHoldPending'] = pending;
		GodotWebGPUHold.hold = Math.max(0, pending);
	},

	godot_js_webgpu_report_warm_pending__sig: 'vi',
	godot_js_webgpu_report_warm_pending: function (pending) {
		// The pipeline-warm backlog (queued + compiles in flight). A page
		// loading overlay can hold until this reaches zero, so the one-time
		// first-visit shader compile reads as loading instead of stutter.
		window['__godotWebGPUWarmPending'] = pending;
	},

	godot_js_webgpu_sync_pipeline_reuse_count__sig: 'i',
	godot_js_webgpu_sync_pipeline_reuse_count: function () {
		const stats = window['__godotWebGPUPackStats'];
		return stats ? stats['sync_reused'] || 0 : 0;
	},

	godot_js_webgpu_publish_perf__sig: 'viiiiiiiiiiii',
	godot_js_webgpu_publish_perf: function (frames, wbCalls, wbKb, fastpath, hashHit, builds, direct, paramWrites, bgNew, pipeNew, sgNew, syncBg) {
		// One window of the driver's own counters, for a page that wants to
		// display them: the browser console that carries the ?perfcounters
		// line is unreachable on a phone, which is where the numbers matter.
		// Counts are per window; divide by frames for a per-frame figure.
		window['__godotWebGPUPerf'] = {
			'frames': frames,
			'write_buffer_calls': wbCalls,
			'write_buffer_kb': wbKb,
			'bundle_fastpath': fastpath,
			'bundle_hash_hits': hashHit,
			'bundle_builds': builds,
			'bundle_direct': direct,
			'param_writes': paramWrites,
			'bind_groups_created': bgNew,
			'pipelines_created': pipeNew,
			'subgroup_modules': sgNew,
			// Since start, not per window: synchronous compiles after start-up
			// while background compiles ran (should stay 0).
			'sync_compiles_during_background': syncBg,
		};
	},

	godot_js_webgpu_pack_covers_warm__proxy: 'sync',
	godot_js_webgpu_pack_covers_warm__sig: 'i',
	godot_js_webgpu_pack_covers_warm: function () {
		const owners = window['__godotWebGPUWarmOwners'];
		const device = Module['preinitializedWebGPUDevice'];
		const proof = owners && device && owners.get(device);
		// A completed pack and a frozen cover can defer speculative
		// effect compiles. This is not a claim of complete first-bind
		// coverage. Keep every scene fallback and real bind unchanged.
		if (proof && proof.expected > 0 && !proof.watch && !window['__godotXRSession'] && !document.hidden &&
				proof.stats === window['__godotWebGPUPackStats'] && !proof.stats.failed && !proof.stats.trim_failed &&
				proof.stats.compiled === proof.expected && window['__godotWebGPUPackPending'] === 0 &&
				proof.requested > 0 && window['__godotWebGPUStartup']?.desktopQueue === true &&
				window['__godotPrimeFrames']?.['warmBudget']?.() === true) {
			proof.stats.coveredFocus = (proof.stats.coveredFocus || 0) + 1;
			return 1;
		}
		// A measured scene-only profile narrows speculative work. Native
		// first-bind demand, fallback materials and validation stay enabled.
		const plan = window['__godotReadyPlan'];
		if (proof && proof['scenePlan'] === plan && plan?.schedule?.scene_only === true &&
				!window['__godotXRSession'] && !document.hidden && proof.stats === window['__godotWebGPUPackStats'] &&
				!proof.stats.failed && !proof.stats.trim_failed && proof.expected === plan.expected &&
				proof.stats.overlap_status === 'verified' && window['__godotWebGPUStartup']?.desktopQueue === true) {
			const frame = window['__firstFrameStats'];
			const covered = proof.watch && window['__godotPrimeFrames']?.warmBudget?.();
			const shown = !proof.watch && frame?.state === 'verified-visible' &&
					frame.signature === plan.signature && frame.pixels === plan.pixels;
			if (covered || shown) {
				proof.stats.sceneFocus = (proof.stats.sceneFocus || 0) + 1;
				return 1;
			}
		}
		if (!proof || !proof['expected'] || proof['requested'] !== proof['expected'] || window['__godotWebGPUPackPending'] !== 0) {
			return 0;
		}
		const stats = proof['stats'];
		if (stats !== window['__godotWebGPUPackStats'] || stats['failed'] || stats['trim_failed'] || !stats['reused'] || stats['compiled'] !== proof['expected']) {
			return 0;
		}
		stats['focused'] = true;
		return 1;
	},

	godot_js_webgpu_use_warm__sig: 'i',
	godot_js_webgpu_use_warm: function () {
		// ?nowarm disables background pipeline warming for A/B of the
		// first-visit warm-up curve (deferred pipelines then compile only
		// at first bind).
		if (window.location.search.indexOf('nowarm') >= 0) {
			return 0;
		}
		return new URLSearchParams(window.location.search).get('pack_focus') === '1' ? 2 : 1;
	},

	godot_js_webgpu_use_pipeline_gate__sig: 'i',
	godot_js_webgpu_use_pipeline_gate: function () {
		// ?nopipelinegate makes the driver report every pipeline as compiled,
		// so the renderers bind specialized pipelines at once and the driver
		// compiles them at first bind (A/B of the first-visit curve).
		if (window.location.search.indexOf('nopipelinegate') >= 0) {
			return 0;
		}
		return new URLSearchParams(window.location.search).get('pack_adopt') === '1' ? 2 : 1;
	},

	godot_js_webgpu_try_ready_pipeline__deps: ['$WebGPU'],
	godot_js_webgpu_try_ready_pipeline__sig: 'iii',
	godot_js_webgpu_try_ready_pipeline: function (handle, descriptor) {
		const owners = window['__godotWebGPUWarmOwners'];
		if (!owners || !WebGPU.importJsRenderPipeline || !WebGPU.makeRenderPipelineDesc) {
			return 0;
		}
		const proof = owners.get(WebGPU.getJsObject(handle));
		if (!proof || !proof['readyRender']) {
			return 0;
		}
		// Same descriptor conversion and reference ownership as emdawn's
		// normal synchronous create. Never issue a synchronous create on a miss.
		const pipeline = proof['readyRender'](WebGPU.makeRenderPipelineDesc(descriptor));
		return pipeline ? WebGPU.importJsRenderPipeline(pipeline) : 0;
	},

	godot_js_webgpu_use_pipeline_keys__sig: 'i',
	godot_js_webgpu_use_pipeline_keys: function () {
		// ?nopipelinekeys ignores the recorded pipeline list
		// (res://webgpu_pipelines.keys) for A/B of the first-visit curve.
		if (window.location.search.indexOf('nopipelinekeys') >= 0) {
			return 0;
		}
		const owners = window['__godotWebGPUWarmOwners'];
		return owners && owners.has(Module['preinitializedWebGPUDevice']) && new URLSearchParams(window.location.search).get('pack_standby') === '1' ? 2 : 1;
	},

	godot_js_webgpu_use_in_pass_msaa_resolve__sig: 'i',
	godot_js_webgpu_use_in_pass_msaa_resolve: function () {
		// ?classicmsaa resolves multisampled color in a pass of its own.
		return window.location.search.indexOf('classicmsaa') >= 0 ? 0 : 1;
	},

	// Whether the GPU renders in tiles: phones, tablets, standalone headsets
	// and Apple silicon. Browsers may leave the vendor empty, so handheld
	// devices count too.
	$GodotWebGPUTiled: function () {
		const device = Module['preinitializedWebGPUDevice'];
		const info = device && device['adapterInfo'];
		const vendor = ((info && info['vendor']) || '').toLowerCase();
		if (['qualcomm', 'arm', 'apple', 'img-tec', 'imagination'].indexOf(vendor) >= 0) {
			return true;
		}
		// iPadOS reports a Mac user agent, but no Mac has a touch screen.
		const ua = navigator.userAgent;
		return (/Android|iPhone|iPad|iPod|Quest|OculusBrowser/).test(ua) || (ua.indexOf('Mac') >= 0 && navigator.maxTouchPoints > 1);
	},

	godot_js_webgpu_prefers_render_pass_effects__deps: ['$GodotWebGPUTiled'],
	godot_js_webgpu_prefers_render_pass_effects__sig: 'i',
	godot_js_webgpu_prefers_render_pass_effects: function () {
		// Tile-based GPUs run full-screen filters faster as render passes
		// than as compute dispatches. ?computeglow keeps the compute path,
		// ?rasterglow forces render passes, for A/B.
		const search = window.location.search;
		if (search.indexOf('computeglow') >= 0) {
			return 0;
		}
		return search.indexOf('rasterglow') >= 0 || GodotWebGPUTiled() ? 1 : 0;
	},

	godot_js_webgpu_boot_slots__deps: ['$GodotWebGPUTiled'],
	godot_js_webgpu_boot_slots__proxy: 'sync',
	godot_js_webgpu_boot_slots__sig: 'i',
	godot_js_webgpu_boot_slots: function () {
		// Only the covered engine demand queue may use additional slots.
		const options = new URLSearchParams(window.location.search);
		if (options.get('boot_opt') !== '1' || options.has('precompilemax') || GodotWebGPUTiled()) {
			return 0;
		}
		const device = Module['preinitializedWebGPUDevice'];
		const info = device && device['adapterInfo'];
		const cores = navigator.hardwareConcurrency;
		if (!info || info.vendor !== 'nvidia' || info.isFallbackAdapter || !Number.isInteger(cores) || cores < 16) {
			return 0;
		}
		return Math.min(20, cores - 4);
	},

	godot_js_webgpu_precompile_max__sig: 'i',
	godot_js_webgpu_precompile_max: function () {
		// ?precompilemax=N caps the recorded pipelines compiling at once
		// (0 = no limit); -1 keeps the driver's default.
		const match = /[?&]precompilemax=(\d+)/.exec(window.location.search);
		return match ? parseInt(match[1], 10) : -1;
	},

	godot_js_webgpu_eager_modules__sig: 'i',
	godot_js_webgpu_eager_modules: function () {
		// ?noeagermodules creates shader modules at their first compile, for
		// A/B of the loading time.
		return window.location.search.indexOf('noeagermodules') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_precompile_other_msaa__sig: 'i',
	godot_js_webgpu_precompile_other_msaa: function () {
		// A game that lets players switch MSAA sets
		// window.__godotWebGPUPrecompileOtherMsaa = true (?precompilemsaa
		// for testing): its scene pipelines for the other sample count then
		// compile in the background while the game is idle. Setting it to
		// false pauses new ones, also under ?precompilemsaa.
		const flag = window['__godotWebGPUPrecompileOtherMsaa'];
		if (flag === false) {
			return 0;
		}
		return (flag || window.location.search.indexOf('precompilemsaa') >= 0) ? 1 : 0;
	},

	godot_js_webgpu_use_lazy_modules__sig: 'i',
	godot_js_webgpu_use_lazy_modules: function () {
		// ?nolazymodules creates every shader module with its shader instead
		// of when a pipeline first needs it (A/B of GPU-process memory).
		return window.location.search.indexOf('nolazymodules') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_compile_skip__sig: 'i',
	godot_js_webgpu_use_compile_skip: function () {
		// ?nocompileskip waits for a pipeline still compiling when it is first
		// drawn with (and holds frames for any pending compile), as before.
		return window.location.search.indexOf('nocompileskip') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_pipeline_hold__sig: 'i',
	godot_js_webgpu_use_pipeline_hold: function () {
		// ?nopipelinehold keeps the main loop running while recorded
		// pipelines compile (they are then rebuilt at first bind).
		if (window.location.search.indexOf('nopipelinehold') >= 0) {
			return 0;
		}
		return new URLSearchParams(window.location.search).get('clean_reveal') === '1' ? 2 : 1;
	},

	godot_js_webgpu_clean_reveal__deps: ['$GodotWebGPUHold', '$GodotWebGPUStream'],
	godot_js_webgpu_clean_reveal__sig: 'i',
	godot_js_webgpu_clean_reveal: function () {
		const h = GodotWebGPUHold;
		const owner = window['__godotWebGPUWarmOwners']?.get(Module['preinitializedWebGPUDevice']);
		if (!owner || !owner['expected'] || owner['stats'] !== window['__godotWebGPUPackStats'] || owner['stats']['failed'] || owner['stats']['trim_failed']) {
			return 0;
		}
		return h.clean_reveal && !h.timer && !h.hold && !h.compiles && !GodotWebGPUStream.waiting
			&& !window['__godotWebGPUPackPending'] && !document.getElementById(h.ID) ? 1 : 0;
	},

	godot_js_webgpu_record_pipelines__sig: 'i',
	godot_js_webgpu_record_pipelines: function () {
		// ?recordpipelines publishes the keys of every pipeline the session
		// binds (see godot_js_webgpu_publish_pipeline_keys), added to the
		// list the game shipped with; ?recordpipelines=fresh returns 2 and
		// starts from nothing.
		const search = window.location.search;
		if (search.indexOf('recordpipelines=fresh') >= 0) {
			return 2;
		}
		return search.indexOf('recordpipelines') >= 0 ? 1 : 0;
	},

	godot_js_webgpu_publish_pipeline_keys__sig: 'vi',
	godot_js_webgpu_publish_pipeline_keys: function (p_text) {
		// The text of a res://webgpu_pipelines.keys file for this game:
		// copy window.__godotWebGPUPipelineKeys into the project after
		// playing through the scenes that matter for the first visit.
		// Recordings made in this browser on the same engine build add up
		// (kept in localStorage), so several play-throughs can each cover
		// part of the game.
		const STORE = 'godot_webgpu_pipeline_keys';
		const lines = GodotRuntime.parseString(p_text).split('\n').filter((l) => l.length > 0);
		const engine = lines.find((l) => l.indexOf('# engine ') === 0) || '';
		const entries = new Map();
		const add = function (line) {
			if (line.charAt(0) === '#') {
				return;
			}
			const key = line.split(' ')[0];
			const known = entries.get(key);
			// Prefer the line that carries the pipeline description.
			if (known === undefined || known.length < line.length) {
				entries.set(key, line);
			}
		};
		lines.forEach(add);
		// Earlier recordings are read once per page: later publishes in this
		// page would otherwise read back their own keys.
		if (window['__godotWebGPUPipelineKeysEarlier'] === undefined) {
			let earlier = [];
			try {
				const stored = window.localStorage.getItem(STORE);
				const fresh = window.location.search.indexOf('recordpipelines=fresh') >= 0;
				if (stored && !fresh && engine.length > 0 && stored.split('\n').indexOf(engine) >= 0) {
					earlier = stored.split('\n');
				}
			} catch (e) {
				// Storage blocked (private window): this session's keys only.
			}
			window['__godotWebGPUPipelineKeysEarlier'] = earlier;
			const before = entries.size;
			earlier.forEach(add);
			if (entries.size > before) {
				GodotRuntime.print(`WebGPU: added ${entries.size - before} pipeline(s) recorded earlier in this browser on this engine build.`);
			}
		} else {
			window['__godotWebGPUPipelineKeysEarlier'].forEach(add);
		}
		const text = [lines[0], engine].concat(Array.from(entries.values())).join('\n') + '\n';
		try {
			window.localStorage.setItem(STORE, text);
		} catch (e) {
			// Storage blocked or full: the page still has the text.
		}
		window['__godotWebGPUPipelineKeys'] = text;
	},

	godot_js_webgpu_add_missed_shaders__sig: 'vi',
	godot_js_webgpu_add_missed_shaders: function (p_json) {
		// Development builds: the shaders the export did not bake, as a list
		// the next export bakes when it is in the project as
		// res://webgpu_shaders.missed. __godotWebGPUSaveMissedShaders()
		// downloads it. The list starts from the one the game shipped with
		// and from what this browser found earlier with the same engine
		// build and project; ?missedshaders=fresh starts from nothing.
		const STORE = 'godot_webgpu_missed_shaders';
		const message = JSON.parse(GodotRuntime.parseString(p_json));
		let list = window['__godotWebGPUMissedShaders'];
		const add = function (entries) {
			(Array.isArray(entries) ? entries : []).forEach(function (entry) {
				if (entry && entry['code'] && !list.some((e) => e['code'] === entry['code'] && e['renderer'] === entry['renderer'])) {
					list.push(entry);
				}
			});
		};
		const parse = function (text) {
			try {
				return JSON.parse(text) || {};
			} catch (e) {
				return {};
			}
		};
		const text = function () {
			return `${JSON.stringify({ 'version': 1, 'engine': message['engine'], 'project': message['project'], 'shaders': list }, null, '\t')}\n`;
		};
		const first = list === undefined;
		if (first) {
			list = [];
			window['__godotWebGPUMissedShaders'] = list;
			if (window.location.search.indexOf('missedshaders=fresh') < 0) {
				add(parse(message['shipped'])['shaders']);
				try {
					const stored = parse(window.localStorage.getItem(STORE));
					if (stored['engine'] === message['engine'] && stored['project'] === message['project']) {
						add(stored['shaders']);
					}
				} catch (e) {
					// Storage blocked (private window): this session's shaders only.
				}
			}
			window['__godotWebGPUSaveMissedShaders'] = function () {
				const url = URL.createObjectURL(new Blob([text()], { type: 'application/json' }));
				const link = document.createElement('a');
				link.href = url;
				link.download = 'webgpu_shaders.missed';
				link.click();
				window.setTimeout(() => URL.revokeObjectURL(url), 1000);
				return list.length;
			};
		}
		add(message['shaders']);
		try {
			window.localStorage.setItem(STORE, text());
		} catch (e) {
			// Storage blocked or full: the page still has the list.
		}
		if (first) {
			GodotRuntime.print('WebGPU: this page keeps a list of the shaders the export did not bake. Run __godotWebGPUSaveMissedShaders() in the browser console, put the file in the project folder as webgpu_shaders.missed and export again to bake them.');
		}
	},

	// Shaders the export lacks, supplied while the game runs: from this
	// browser's cache, or compiled by the shader module (glslang, the
	// exporter's SPIR-V passes and Tint; misc/webgpu_scripts/shader_module) in
	// a worker. See drivers/webgpu/shader_fallback_webgpu.h. The module is
	// downloaded when the first shader is missing and not before. Whatever
	// goes wrong is an answer too: a shader must not wait for ever.
	//
	// A page can take over with __godotWebGPUShaderFallback(variant, stages),
	// which gets the GLSL of each stage as [{ stage, glsl }] and returns a
	// promise of the finished shader, of the module's result, or of null.
	$GodotWebGPUShaderFallback__deps: ['$GodotRuntime'],
	$GodotWebGPUShaderFallback: {
		LOAD_TIME_LIMIT: 60000,
		COMPILE_TIME_LIMIT: 30000,
		// The worker holds some 50 MB that a game rarely needs again.
		IDLE_TIME: 30000,
		STORED_LIMIT: 500,

		engine: '',
		answers: [],
		jobs: [],
		busy: false,
		worker: null, // A promise of the worker once it can compile.
		idle_timer: 0,
		unavailable: false,
		store: null, // A promise of the Cache, or of null.

		request: function (p_id, p_variant, p_stages) {
			const answer = function (p_kind, p_data) {
				GodotWebGPUShaderFallback.answers.push({ id: p_id, kind: p_kind, data: p_data });
			};
			const page = window['__godotWebGPUShaderFallback'];
			new Promise(function (resolve) {
				if (page) {
					resolve(page(p_variant, p_stages));
					return;
				}
				resolve(GodotWebGPUShaderFallback.load(p_variant).then(function (data) {
					return data || GodotWebGPUShaderFallback.compile(p_stages);
				}));
			}).then(function (result) {
				if (Array.isArray(result)) {
					answer(3, GodotWebGPUShaderFallback.pack(result));
				} else if (result && result['byteLength']) {
					answer(2, new Uint8Array(result));
				} else {
					answer(1, null);
				}
			}).catch(function (error) {
				GodotRuntime.error(`WebGPU: no shader for ${p_variant}: ${error}`);
				answer(1, null);
			});
		},

		pack: function (p_stages) {
			const HEADER_SIZE = 12;
			const size = p_stages.reduce((sum, stage) => sum + HEADER_SIZE + stage['spirv'].length + stage['wgsl'].length, 0);
			const bytes = new Uint8Array(size);
			const view = new DataView(bytes.buffer);
			let at = 0;
			p_stages.forEach(function (stage) {
				[stage['stage'], stage['spirv'].length, stage['wgsl'].length].forEach(function (value, i) {
					view.setUint32(at + i * 4, value, true);
				});
				bytes.set(stage['spirv'], at + HEADER_SIZE);
				bytes.set(stage['wgsl'], at + HEADER_SIZE + stage['spirv'].length);
				at += HEADER_SIZE + stage['spirv'].length + stage['wgsl'].length;
			});
			return bytes;
		},

		// One cache per game, engine and module, so an update starts anew.
		open_store: function () {
			if (!GodotWebGPUShaderFallback.store) {
				const module = Module['shaderModule'];
				const game = `godot-webgpu-shaders ${new URL(module['script'], window.location.href).pathname} `;
				const name = `${game}${GodotWebGPUShaderFallback.engine}-${module['version']}`;
				GodotWebGPUShaderFallback.store = Promise.resolve().then(function () {
					return window.caches.keys();
				}).then(function (names) {
					return Promise.all(names.filter((other) => other.startsWith(game) && other !== name).map((other) => window.caches.delete(other)));
				}).then(function () {
					return window.caches.open(name);
				}).catch(function () {
					return null; // Storage is blocked: compile on every visit.
				});
			}
			return GodotWebGPUShaderFallback.store;
		},

		store_url: function (p_variant) {
			return new URL(`?shader=${encodeURIComponent(p_variant)}`, window.location.href).href;
		},

		load: function (p_variant) {
			return GodotWebGPUShaderFallback.open_store().then(function (store) {
				return store && store.match(GodotWebGPUShaderFallback.store_url(p_variant));
			}).then(function (response) {
				return response ? response.arrayBuffer() : null;
			}).catch(function () {
				return null;
			});
		},

		save: function (p_variant, p_data) {
			GodotWebGPUShaderFallback.open_store().then(function (store) {
				return store && store.put(GodotWebGPUShaderFallback.store_url(p_variant), new Response(p_data)).then(function () {
					return store.keys();
				}).then(function (keys) { // The oldest first.
					return Promise.all(keys.slice(0, Math.max(0, keys.length - GodotWebGPUShaderFallback.STORED_LIMIT)).map((key) => store.delete(key)));
				});
			}).catch(function () {
				// Full or blocked: the next visit compiles it again.
			});
		},

		// Sends the worker a message. Resolves with its reply, rejects when it
		// fails or takes too long, and it is stopped then.
		ask: function (p_worker, p_message, p_time_limit) {
			return new Promise(function (resolve, reject) {
				let timer = 0;
				const finish = function (settle, value) {
					clearTimeout(timer);
					p_worker.onmessage = null;
					p_worker.onerror = null;
					if (settle === reject) {
						p_worker.terminate();
					}
					settle(value);
				};
				timer = setTimeout(() => finish(reject, new Error('the shader module took too long')), p_time_limit);
				p_worker.onmessage = (event) => (event.data['error'] ? finish(reject, new Error(event.data['error'])) : finish(resolve, event.data));
				p_worker.onerror = (event) => finish(reject, new Error(event.message || 'the shader module did not load'));
				p_worker.postMessage(p_message);
			});
		},

		start_worker: function () {
			if (!GodotWebGPUShaderFallback.worker) {
				const module = Module['shaderModule'];
				GodotWebGPUShaderFallback.worker = Promise.resolve().then(function () {
					const worker = new Worker(module['script']);
					return GodotWebGPUShaderFallback.ask(worker, {
						'type': 'load',
						'wasm': new URL(module['wasm'], window.location.href).href,
						'gzip': !!module['gzip'],
					}, GodotWebGPUShaderFallback.LOAD_TIME_LIMIT).then(() => worker);
				});
			}
			return GodotWebGPUShaderFallback.worker;
		},

		compile: function (p_stages) {
			return new Promise(function (resolve, reject) {
				GodotWebGPUShaderFallback.jobs.push({ stages: p_stages, resolve: resolve, reject: reject });
				GodotWebGPUShaderFallback.work();
			});
		},

		// One job at a time, so that the time limit counts from its own start.
		work: function () {
			if (GodotWebGPUShaderFallback.busy) {
				return;
			}
			clearTimeout(GodotWebGPUShaderFallback.idle_timer);
			const job = GodotWebGPUShaderFallback.jobs.shift();
			if (!job) {
				if (GodotWebGPUShaderFallback.worker) {
					GodotWebGPUShaderFallback.idle_timer = setTimeout(function () {
						GodotWebGPUShaderFallback.worker.then((worker) => worker.terminate());
						GodotWebGPUShaderFallback.worker = null;
					}, GodotWebGPUShaderFallback.IDLE_TIME);
				}
				return;
			}
			if (GodotWebGPUShaderFallback.unavailable) {
				job.resolve(null);
				GodotWebGPUShaderFallback.work();
				return;
			}
			GodotWebGPUShaderFallback.busy = true;
			GodotWebGPUShaderFallback.start_worker().catch(function (error) {
				// Not tried again, or every shader would wait for it.
				GodotWebGPUShaderFallback.unavailable = true;
				GodotWebGPUShaderFallback.worker = null;
				GodotRuntime.error(`WebGPU: shaders that the export lacks cannot be compiled: ${error.message}`);
				return null;
			}).then(function (worker) {
				return worker && GodotWebGPUShaderFallback.ask(worker, { 'type': 'compile', 'stages': job.stages }, GodotWebGPUShaderFallback.COMPILE_TIME_LIMIT).then(function (reply) {
					if (reply['failed']) {
						throw new Error(reply['failed']);
					}
					return reply['stages'];
				}, function (error) {
					GodotWebGPUShaderFallback.worker = null; // The next job gets a new one.
					throw error;
				});
			}).then(job.resolve, job.reject).then(function () {
				GodotWebGPUShaderFallback.busy = false;
				GodotWebGPUShaderFallback.work();
			});
		},
	},

	godot_js_webgpu_start_shader_fallback__deps: ['$GodotRuntime', '$GodotWebGPUShaderFallback'],
	godot_js_webgpu_start_shader_fallback__sig: 'ii',
	godot_js_webgpu_start_shader_fallback: function (p_engine) {
		GodotWebGPUShaderFallback.engine = GodotRuntime.parseString(p_engine);
		return typeof window['__godotWebGPUShaderFallback'] === 'function' || Module['shaderModule'] ? 1 : 0;
	},

	godot_js_webgpu_request_shader__deps: ['$GodotRuntime', '$GodotWebGPUShaderFallback'],
	godot_js_webgpu_request_shader__sig: 'viiii',
	godot_js_webgpu_request_shader: function (p_id, p_variant, p_stage_sources, p_stage_count) {
		const stages = [];
		for (let i = 0; i < p_stage_count; i++) {
			const source = GodotRuntime.getHeapValue(p_stage_sources + i * 4, '*');
			if (source) {
				stages.push({ 'stage': i, 'glsl': GodotRuntime.parseString(source) });
			}
		}
		GodotWebGPUShaderFallback.request(p_id, GodotRuntime.parseString(p_variant), stages);
	},

	godot_js_webgpu_take_shader__deps: ['$GodotRuntime', '$GodotWebGPUShaderFallback'],
	godot_js_webgpu_take_shader__sig: 'iiii',
	godot_js_webgpu_take_shader: function (r_id, r_data, r_size) {
		const answer = GodotWebGPUShaderFallback.answers.shift();
		if (!answer) {
			return 0;
		}
		let data = 0;
		if (answer.data) {
			data = GodotRuntime.malloc(answer.data.length);
			HEAPU8.set(answer.data, data);
		}
		GodotRuntime.setHeapValue(r_id, answer.id, 'i32');
		GodotRuntime.setHeapValue(r_data, data, '*');
		GodotRuntime.setHeapValue(r_size, answer.data ? answer.data.length : 0, 'i32');
		return answer.kind;
	},

	godot_js_webgpu_store_shader__deps: ['$GodotRuntime', '$GodotWebGPUShaderFallback'],
	godot_js_webgpu_store_shader__sig: 'viii',
	godot_js_webgpu_store_shader: function (p_variant, p_data, p_size) {
		if (!window['__godotWebGPUShaderFallback']) {
			GodotWebGPUShaderFallback.save(GodotRuntime.parseString(p_variant), HEAPU8.slice(p_data, p_data + p_size));
		}
	},

	godot_js_webgpu_use_fastpath__sig: 'i',
	godot_js_webgpu_use_fastpath: function () {
		// ?nofastpath disables the identity (memcmp) bundle fast path for
		// A/B against the hash lookup it replaces.
		return window.location.search.indexOf('nofastpath') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_indirect__deps: ['$GodotWebGPUTiled'],
	godot_js_webgpu_use_indirect__sig: 'i',
	godot_js_webgpu_use_indirect: function () {
		// Cached bundles can read their draw parameters from a buffer, so a
		// parameter change does not miss the cache. That saves CPU time, but
		// each indirect draw costs a tile-based GPU more than it saves, so
		// those record literal parameters. ?noindirect does so everywhere,
		// ?indirect nowhere, for A/B.
		const search = window.location.search;
		if (search.indexOf('noindirect') >= 0) {
			return 0;
		}
		return search.indexOf('indirect') >= 0 || !GodotWebGPUTiled() ? 1 : 0;
	},

	godot_js_webgpu_use_zero_skip__sig: 'i',
	godot_js_webgpu_use_zero_skip: function () {
		// ?nozeroskip uploads zeros into new buffers like any other data.
		return window.location.search.indexOf('nozeroskip') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_diff_flush__sig: 'i',
	godot_js_webgpu_use_diff_flush: function () {
		// ?nodiff uploads whole dynamic buffers again (no change
		// scan) for A/B of the range-diffed flush.
		return window.location.search.indexOf('nodiff') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_write_batching__sig: 'i',
	godot_js_webgpu_use_write_batching: function () {
		// ?nowritebatch uploads each staging region as its copy is recorded
		// again (one writeBuffer per region) for A/B of the batched upload.
		return window.location.search.indexOf('nowritebatch') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_state_skip__sig: 'i',
	godot_js_webgpu_use_state_skip: function () {
		// ?nostateskip encodes every pipeline and buffer bind the engine
		// issues, repeats included, for A/B of skipping what is already bound.
		return window.location.search.indexOf('nostateskip') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_capture_gate__sig: 'i',
	godot_js_webgpu_use_capture_gate: function () {
		// ?alwayscapture buffers every pass for bundling again, including
		// positions whose streams rarely repeat, for A/B of the capture gate.
		return window.location.search.indexOf('alwayscapture') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_bundle_slots__sig: 'i',
	godot_js_webgpu_bundle_slots: function () {
		// ?bundleslots=N uses N of each framebuffer's bundle slots (1-32),
		// for A/B of the ring size against passes repeated on one target.
		const v = new URLSearchParams(window.location.search).get('bundleslots');
		return v ? parseInt(v, 10) | 0 : 0;
	},

	godot_js_webgpu_use_js_ops__sig: 'i',
	godot_js_webgpu_use_js_ops: function () {
		// ?nojsops encodes each render-pass command through its own binding
		// call again, for A/B of the batched op stream.
		return window.location.search.indexOf('nojsops') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_flush_range__sig: 'i',
	godot_js_webgpu_use_flush_range: function () {
		// ?noflushrange diffs the whole dynamic buffer on a ranged flush again,
		// for A/B of trusting the range the engine names.
		return window.location.search.indexOf('noflushrange') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_pass_elide__sig: 'i',
	godot_js_webgpu_use_pass_elide: function () {
		// ?nopasselide opens load-only render passes at begin again, drawing
		// or not, for A/B of eliding the empty ones.
		return window.location.search.indexOf('nopasselide') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_shadow_pass_merge__sig: 'i',
	godot_js_webgpu_use_shadow_pass_merge: function () {
		// Candidate A/B switch. Keep opt-in until physical validation passes.
		return new URLSearchParams(window.location.search).get('shadowpassmerge') === '1' ? 1 : 0;
	},

	godot_js_webgpu_use_readback_mirror__sig: 'i',
	godot_js_webgpu_use_readback_mirror: function () {
		// ?noreadbackmirror keeps no CPU copy of vertex and index buffers,
		// for A/B of answering readbacks from it.
		return window.location.search.indexOf('noreadbackmirror') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_index_arena__sig: 'i',
	godot_js_webgpu_use_index_arena: function () {
		// Small index buffers share arena buffers and draws offset firstIndex
		// instead of rebinding per draw. ?noindexarena restores one WebGPU
		// buffer per index buffer (A/B switch).
		return window.location.search.indexOf('noindexarena') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_vertex_arena__sig: 'i',
	godot_js_webgpu_use_vertex_arena: function () {
		// Small vertex buffers share arena buffers and draws reading a single
		// per-vertex stream offset baseVertex instead of rebinding.
		// ?novertexarena restores one WebGPU buffer per vertex buffer.
		return window.location.search.indexOf('novertexarena') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_lazy_unmap__sig: 'i',
	godot_js_webgpu_use_lazy_unmap: function () {
		// ?nolazyunmap uploads a whole staging buffer at every unmap again,
		// for A/B of leaving the upload to the copies that read it.
		return window.location.search.indexOf('nolazyunmap') >= 0 ? 0 : 1;
	},

	godot_js_webgpu_use_push_constant_diff__sig: 'i',
	godot_js_webgpu_use_push_constant_diff: function () {
		// ?nopcdiff uploads every push-constant slot each frame again, for
		// A/B of skipping the slots whose values did not change.
		return window.location.search.indexOf('nopcdiff') >= 0 ? 0 : 1;
	},

	$GodotWebGPUPassOps: {
		// Dynamic offsets are copied out of the shared heap into this array:
		// setBindGroup takes a typed array with an explicit range, which the
		// binding reads directly. Created on first use: a library object's
		// members are emitted as source text, and a typed array would arrive
		// as a plain object.
		offsets: null,
	},

	godot_js_webgpu_pass_ops__deps: ['$WebGPU', '$GodotWebGPUPassOps'],
	godot_js_webgpu_pass_ops__sig: 'viii',
	godot_js_webgpu_pass_ops: function (p_pass, p_ops, p_count) {
		// Walks the op stream the driver packed for one render pass (see
		// PassOp in rendering_device_driver_webgpu.cpp) and encodes it.
		const pass = WebGPU.getJsObject(p_pass);
		const u32 = HEAPU32;
		const f32 = HEAPF32;
		if (GodotWebGPUPassOps.offsets === null) {
			GodotWebGPUPassOps.offsets = new Uint32Array(16);
		}
		const offsets = GodotWebGPUPassOps.offsets;
		// A pipeline change leaves WebGPU bind slots intact. Remember the
		// last command per common slot only within this immutable op stream.
		// A flush (including bundle execution) starts with unknown state.
		const bindings = [-1, -1, -1, -1];
		const HIGH = 4294967296;
		let i = p_ops >>> 2;
		const end = i + p_count;
		while (i < end) {
			switch (u32[i]) {
			case 1:
				pass.setPipeline(WebGPU.getJsObject(u32[i + 1]));
				i += 2;
				break;
			case 2: {
				const slot = u32[i + 1];
				const handle = u32[i + 2];
				const count = u32[i + 3];
				if (slot < bindings.length) {
					const previous = bindings[slot];
					bindings[slot] = i;
					if (previous >= 0 && handle !== 0 && handle === u32[previous + 2] &&
							count === u32[previous + 3] && count <= offsets.length) {
						let k = 0;
						while (k < count && u32[i + 4 + k] === u32[previous + 4 + k]) {
							k++;
						}
						if (k === count) {
							i += 4 + count;
							break;
						}
					}
				}
				const group = WebGPU.getJsObject(handle);
				if (count === 0) {
					pass.setBindGroup(slot, group);
				} else {
					for (let k = 0; k < count; k++) {
						offsets[k] = u32[i + 4 + k];
					}
					pass.setBindGroup(slot, group, offsets, 0, count);
				}
				i += 4 + count;
				break;
			}
			case 3:
				pass.setVertexBuffer(u32[i + 1], WebGPU.getJsObject(u32[i + 2]), u32[i + 3] + u32[i + 4] * HIGH);
				i += 5;
				break;
			case 4:
				pass.setIndexBuffer(WebGPU.getJsObject(u32[i + 1]), u32[i + 2] === 1 ? 'uint16' : 'uint32', u32[i + 3] + u32[i + 4] * HIGH);
				i += 5;
				break;
			case 5:
				pass.draw(u32[i + 1], u32[i + 2], u32[i + 3], u32[i + 4]);
				i += 5;
				break;
			case 6:
				pass.drawIndexed(u32[i + 1], u32[i + 2], u32[i + 3], u32[i + 4] | 0, u32[i + 5]);
				i += 6;
				break;
			case 7:
				pass.drawIndirect(WebGPU.getJsObject(u32[i + 1]), u32[i + 2] + u32[i + 3] * HIGH);
				i += 4;
				break;
			case 8:
				pass.drawIndexedIndirect(WebGPU.getJsObject(u32[i + 1]), u32[i + 2] + u32[i + 3] * HIGH);
				i += 4;
				break;
			case 9:
				pass.setViewport(f32[i + 1], f32[i + 2], f32[i + 3], f32[i + 4], f32[i + 5], f32[i + 6]);
				i += 7;
				break;
			case 10:
				pass.setScissorRect(u32[i + 1], u32[i + 2], u32[i + 3], u32[i + 4]);
				i += 5;
				break;
			case 11:
				pass.setBlendConstant({ r: f32[i + 1], g: f32[i + 2], b: f32[i + 3], a: f32[i + 4] });
				i += 5;
				break;
			case 12:
				pass.setStencilReference(u32[i + 1]);
				i += 2;
				break;
			default:
				throw new Error(`WebGPU: unknown render-pass op ${u32[i]}.`);
			}
		}
	},

	godot_js_webgpu_use_subgroups__sig: 'i',
	godot_js_webgpu_use_subgroups: function () {
		// Native wave ops are OPT-IN (?subgroups) for now: Chrome 152's D3D12
		// backend crashes its GPU process (dxcompiler.dll assert, exit code
		// 0x80000003) compiling the clustered light loop's wave ops, which
		// takes the whole page's device down. Default = the per-invocation
		// variants; flip the default once the DXC bug is fixed or a
		// construct-level workaround lands. ?nosubgroups always wins.
		const search = window.location.search;
		if (search.indexOf('nosubgroups') >= 0) {
			return 0;
		}
		return search.indexOf('subgroups') >= 0 ? 1 : 0;
	},

	godot_js_webgpu_perf_counters__sig: 'i',
	godot_js_webgpu_perf_counters: function () {
		// ?perfcounters prints a parseable per-window driver counter line
		// (writeBuffer calls/bytes, bundle hits/builds, bind group and
		// pipeline creations) - the measurement surface for every A/B.
		return window.location.search.indexOf('perfcounters') >= 0 ? 1 : 0;
	},

	/**
	 * Creates the hidden probe canvas (see drivers/webgpu/webgpu_probe.cpp).
	 * A canvas is permanently locked to its first context type, so the probe
	 * never uses the main canvas.
	 */
	godot_js_webgpu_probe_canvas_create__sig: 'v',
	godot_js_webgpu_probe_canvas_create: function () {
		if (document.getElementById('godot-webgpu-probe')) {
			return;
		}
		const canvas = document.createElement('canvas');
		canvas.id = 'godot-webgpu-probe';
		canvas.width = 64;
		canvas.height = 64;
		canvas.style.position = 'fixed';
		canvas.style.left = '0';
		canvas.style.top = '0';
		canvas.style.pointerEvents = 'none';
		document.body.appendChild(canvas);
	},
};

mergeInto(LibraryManager.library, GodotWebGPU);
