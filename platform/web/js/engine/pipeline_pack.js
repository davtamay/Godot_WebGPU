/**
 * Pipeline pack: the render and compute pipelines a WebGPU game bound in a
 * recorded session, with their shader code and layouts, compiled by the
 * loader while the game downloads.
 *
 * The browser compiles pipelines on the thread that shows frames, one at a
 * time on a phone (tens of seconds for a Forward+ game on a first visit),
 * and only once the engine runs. It reuses a compiled pipeline when the same
 * device asks for an identical one while an object for it exists, so the
 * loader creates the device early, compiles the pack during the download,
 * keeps the pipelines, and hands the device to the engine. A request the
 * engine makes for the same explicit-layout pipeline reuses the prepared
 * object, waiting for its compile if necessary. Auto layouts remain private.
 *
 * Recording: open the export with ?recordpipelines, play through what should
 * be ready at start, then call __godotWebGPUSavePipelinePack() in the
 * console and add the downloaded webgpu_pipelines.pack to the project. The
 * export ships it next to the game when it was recorded with the same
 * engine build.
 *
 * File format: a JSON header line (engine build, device features, canvas
 * format), then a JSON body line (shader code, bind group layouts, pipeline
 * layouts, pipeline descriptors referring to them by index), and optionally a
 * line the exporter adds: shaders trimmed to what a pipeline's constants use,
 * and which stages of which pipeline they replace.
 */
const WebGPUPipelinePack = (function () {
	// Optional covered-start verifier. Instantiate only for a single immutable startup
	// pose with its own opaque application cover. No adjustments to ordinary holds.
	// Do not keep the verification closure alive through GPUDevice.lost.
	function lossRelay(slot) {
		return () => slot.fn?.()
	}
	// Only the engine's own main loop may ask for a covered render iteration.
	// The application's immutable scene contract supplies an active opaque cover
	// and frozen simulation. Return to display scheduling before live interaction.
	// Never patch window.requestAnimationFrame or change the application's clock.
	function primeCoveredFrames(host, gpu, owner, scene, plan) {
		const startup = host.__godotWebGPUStartup;
		if (!scene || scene.device !== gpu || !startup || !gpu.lost || !gpu.queue?.onSubmittedWorkDone ||
			host.__godotPrimeFrames || host.__godotXRSession || host.document.hidden || !scene.current()) return;
		const stats = {
			runs: 0,
			begin: performance.now(),
			reason: '',
			generation: scene.generation
		};
		if (startup.primeFrames) startup.primeFrames.next = stats;
		else startup.primeFrames = stats;
		const relay = {
			fn: null
		};
		let busy = false,
			stopped = false;

		function stop(reason) {
			if (stopped) return;
			stopped = true;
			relay.fn = null;
			stats.reason = reason;
			stats.end = performance.now();
			if (host.__godotPrimeFrames === pump) delete host.__godotPrimeFrames;
			host.removeEventListener('pagehide', exit);
			host.document.removeEventListener('visibilitychange', exit);
			gpu.removeEventListener('uncapturederror', exit);
		}
		const exit = () => stop('interrupted');

		function current(device) {
			try {
				return !stopped && device === gpu && host.__godotPrimeFrames === pump &&
					host.__godotWebGPUWarmOwners?.get(device) === owner && host.__godotReadyPlan === plan &&
					host.__godotWebGPUStartup === startup && owner.stats === host.__godotWebGPUPackStats &&
					!host.__godotXRSession && !host.document.hidden && !owner.stats.failed && !owner.stats.trim_failed &&
					stats.runs < (scene.generation === 1 ? 96 : 64) && performance.now() - stats.begin < 1500 && scene.current();
			} catch {
				return false
			}
		}

		function pump(device, run, resume) {
			if (!current(device) || busy) {
				stop('inactive');
				return false;
			}
			busy = true;
			let settled = false;
			const done = (ok) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				busy = false;
				if (!ok || !current(device)) {
					stop(ok ? 'inactive' : 'fence');
					resume();
					return;
				}
				stats.runs++;
				run();
			};
			const timer = setTimeout(() => done(false), 200);
			try {
				// Limit the GPU backlog even if the JavaScript scheduler runs faster
				// than the renderer. The application's final fence is independent.
				const ready = (stats.runs + 1) % 3 === 0 ? device.queue.onSubmittedWorkDone() : Promise.resolve();
				const start = performance.now();
				const begin = async () => {
					if (scene.generation !== 1 || stats.runs !== 0) return;
					const records = host.__godotWebGPUPipelineTimings;
					if (!Array.isArray(records)) return;
					const pending = records.filter(r => r.index >= 0 && r.index < plan.requests && !r.end_ms);
					while (pending.some(r => !r.end_ms) && current(device) && performance.now() - start < 152) await new Promise(resolve =>
						setTimeout(resolve, 2));
					stats.drain = performance.now() - start;
				};
				Promise.all([ready, begin()]).then(() => {
					if (typeof host.scheduler?.postTask === 'function') {
						host.scheduler.postTask(() => done(true), {
							priority: 'user-visible'
						}).catch(() => done(false));
					} else setTimeout(() => done(true), 0);
				}, () => done(false));
			} catch {
				done(false)
			}
			return true;
		}
		// The device driver may borrow slots only while this exact cover owns
		// the device. On interruption or an ordinary release it gets the default.
		if (scene.generation === 1 && startup.desktopQueue === true) {
			pump.warmBudget = () => {
				if (!current(gpu) || !owner.watch || owner.stats.overlap_status !== 'verified' ||
					!startup.marks?.main_pack_complete || owner.expected !== plan.expected) return false;
				stats.widePumps = (stats.widePumps || 0) + 1;
				return true;
			};
		}
		host.__godotPrimeFrames = pump;
		host.addEventListener('pagehide', exit, {
			once: true
		});
		host.document.addEventListener('visibilitychange', exit);
		gpu.addEventListener('uncapturederror', exit);
		relay.fn = exit;
		const notify = lossRelay(relay);
		gpu.lost.then(notify, notify);
	}

	// Preserve demand order for the first burst. Submit each later speculative
	// pipeline on a separate frame. An earlier real lookup keeps the native path.
	function paceFollow(host, indices, current, issue, report, stats, headroom = false) {
		let outstanding = 0;
		let idle = 0;
		const jobs = [];
		let pos = 0;
		let frame = 0;
		let closed = false;
		const live = () => !closed && !host.document.hidden && !host.__godotXRSession && current();
		function close() {
			if (closed) return;
			closed = true;
			if (frame) host.cancelAnimationFrame(frame);
			if (idle) host.cancelIdleCallback(idle);
			host.document.removeEventListener('visibilitychange', cancel);
			host.removeEventListener('pagehide', cancel);
		}
		function cancel() {
			if (closed) return;
			stats.followInterrupted = true;
			close();
		}
		function schedule() {
			frame = host.requestAnimationFrame(() => {
				frame = 0;
				if (!live()) return cancel();
				// Keep speculative compilation outside input, update and draw.
				if (headroom && host.requestIdleCallback && host.cancelIdleCallback) {
					idle = host.requestIdleCallback(deadline => {
						idle = 0;
						if (!live()) return cancel();
						if (!deadline.didTimeout && deadline.timeRemaining() < 2) return schedule();
						next();
					}, { timeout: 34 });
				} else next();
			});
		}
		function next() {
			if (!live()) return cancel();
			// A verified reveal can start a bounded batch before interaction.
			// Back off on slow submit calls or outstanding compilations.
			const start = headroom ? performance.now() : 0;
			const stop = Math.min(indices.length, headroom ? pos + 4 : (pos === 0 ? 4 : pos + 1));
			while (pos < stop && (!headroom || outstanding < 4)) {
				const job = issue(indices[pos++]);
				jobs.push(job);
				if (headroom && job) {
					outstanding++;
					const settled = () => { outstanding--; };
					Promise.resolve(job).then(settled, settled);
				}
				if (headroom && performance.now() - start >= 1.25) break;
			}
			report();
			stats.followBatches = (stats.followBatches || 0) + 1;
			if (pos < indices.length) {
				schedule();
			} else {
				Promise.all(jobs).then(results => {
					if (!live()) return cancel();
					stats.followEnd = performance.now();
					stats.followCount = results.filter(Boolean).length;
					close();
				}, cancel);
			}
		}
		host.document.addEventListener('visibilitychange', cancel);
		host.addEventListener('pagehide', cancel);
		if (headroom) schedule();
		else next();
	}

	function coveredFrame(env, d, owner, plan) {
		const now = () => performance.now(),
			s = owner.stats,
			startup = env.__godotWebGPUStartup;
		// This recording is diagnostic only. The live session must still
		// prove its original frozen demand, pixels, camera and device.
		const sampleFocus = plan.schedule?.scene_only === true &&
			new URLSearchParams(env.location?.search).get('record_scene_demand') === '1';
		const expectedPools = plan.schedule?.['workers'];
		const actualPools = startup?.['poolSizes'];
		if (expectedPools !== undefined && (!Array.isArray(expectedPools) || !Object.isFrozen(expectedPools) ||
				expectedPools.length !== 2 || !Array.isArray(actualPools) || !Object.isFrozen(actualPools) ||
				actualPools.length !== 2 || !expectedPools.every((n, i) => Number.isSafeInteger(n) && n > 0 && n === actualPools[i]))) {
			s['pool_mismatch'] = true;
			return;
		}
		const info = env.__firstFrameStats = {
			state: 'collecting',
			requests: 0,
			passes: 0,
			settled: 0,
			submitted: 0,
			post: [],
			started: now()
		};
		const undo = [],
			q = d.queue;
		const slot = {},
			targets = new Set();
		Object.assign(info, {
			allocations: 0,
			releases: 0,
			detached: false
		});
		let deadline = null;
		let scene = null,
			h = null,
			view = null,
			cmds = 0,
			active = true,
			locked = false,
			ended = false;
		let draw = 0,
			sign = 0,
			lastDraw = 0,
			certified = false,
			limit = 0;
		let origin = 0,
			frames = 0,
			busy = false;
		const keys = [],
			views = new WeakSet(),
			tickets = new WeakMap();
		let stage = null,
			total = 0;
		const hash = async data => Array.from(new Uint8Array(await env.crypto.subtle.digest('SHA-256', data)), i => i.toString(16).padStart(2, '0'))
			.join('');
		const stamp = () => ({
			at: now(),
			submit: cmds,
			draw,
			frames
		});
		const same = () => env.__godotWebGPUWarmOwners?.get(d) === owner && owner.watch === api && env.__godotReadyPlan === plan && owner.stats ===
			s && s === env.__godotWebGPUPackStats &&
			env.__godotWebGPUStartup === startup && env.__firstFrameStats === info && (expectedPools === undefined || startup['poolSizes'] === actualPools) && !env.__godotXRSession && !env.document.hidden;
		const pristine = () => same() && scene && scene.current() && scene.device === d && targets.has(plan.profile.color) && targets.has(plan
				.profile.depth) && scene.generation === info.generation && scene.sample() === plan.sample &&
			h && h.shown_at === origin && !h.seen_hold && !h.hold && !h.long && !s.failed && !s.trim_failed &&
			owner.expected === plan.expected && s.overlap_status === 'verified' && s.overlap_done === plan.late.length &&
			s.compiled === plan.expected + plan.late.length && s.reused >= plan.requests &&
			owner.requested === plan.requests && startup.marks?.main_pack_complete > 0 &&
			startup.downloads?.some(v => v.file === plan.file && v.verified_parts === plan.parts);
		const idle = () => !busy && !env.__godotWebGPUWarmPending && !h.compiles && !env.__godotWebGPUHoldPending && env
			.__godotWebGPUCompilesPending === 0 && env.__godotWebGPUPackPending === 0;

		function detach() {
			while (undo.length) {
				try {
					undo.pop()()
				} catch {}
			}
			keys.length = 0;
			view = null;
		}

		function dispose() {
			if (stage) {
				const b = stage;
				stage = null;
				try {
					if (b.mapState === 'mapped') b.unmap()
				} catch {}
				try {
					b.destroy();
					info.releases++
				} catch {
					info.releaseError = true
				}
			}
		}

		function finish(reason) {
			if (!active) return;
			active = false;
			slot.fn = null;
			clearTimeout(deadline);
			scene = null;
			h = null;
			info.detached = true;
			info.end = stamp();
			info.state = reason;
			detach();
			dispose();
			if (owner.watch === api) delete owner.watch;
			if (reason === 'ordinary' && info.reason !== 'lost or interrupted') owner.prefetchMore?.();
			if (reason === 'verified-visible') {
				owner.cover = next => {
					if (!next || !Number.isSafeInteger(next.generation) || next.generation <= info.generation ||
						next.device !== d || env.__godotReadyPlan !== plan || owner.stats !== s || owner.watch ||
						env.__godotWebGPUWarmOwners?.get(d) !== owner || typeof next.current !== 'function') return;
					primeCoveredFrames(env, d, owner, next, plan);
				};
			}
			d.removeEventListener('uncapturederror', fault);
			env.removeEventListener('pagehide', fault);
			env.document.removeEventListener('visibilitychange', fault);
		}

		function abort(reason) {
			if (!active) return;
			info.reason = reason;
			if (ended || certified) info.restoreUntil = limit;
			finish('ordinary');
		}
		const fault = () => abort('lost or interrupted');

		function install(o, k, call) {
			const prev = o[k],
				own = Object.hasOwn(o, k);
			if (typeof prev !== 'function') throw Error(k);
			const f = function(...args) {
				const v = prev.apply(this, args);
				if (active) try {
					call(v, args)
				} catch {
					abort('unsupported ' + k)
				}
				return v;
			};
			o[k] = f;
			if (o[k] !== f) throw Error(k);
			undo.push(() => {
				if (o[k] === f) {
					if (own) o[k] = prev;
					else delete o[k]
				}
			});
		}

		function request(kind, entry, make) {
			if (!active) return;
			try {
				if (!same()) return abort('owner');
				const index = entry?.timing?.index;
				if (ended) {
					if (kind !== 'render' || !entry?.pipeline || index !== plan.late[info.post.length]) return abort('unexpected late request');
					info.post.push(index);
					return;
				}
				if (locked || info.requests >= plan.lookups) return abort('changed demand');
				const key = kind + ':' + make();
				total += key.length;
				if (total > 8388608) return abort('signature budget');
				keys.push(key);
				info.requests++;
			} catch {
				abort('unrecognized demand')
			}
		}

		function event(pipelines, shaders) {
			if (!active) return;
			if (shaders > 0 || pipelines > 0) {
				info.lastPending = now();
				sign = 0;
				if (shaders || locked && !ended) return abort('late compile');
				if (ended && (pipelines !== 1 || info.post.length >= plan.late.length || busy)) return abort('unexpected pending');
				busy = true;
			} else busy = false;
		}

		function guard() {
			return active && pristine() && idle() && h.timer && !ended && now() < limit && h.shown_at > 0;
		}
		async function verify() {
			if (!guard()) return abort('before fence');
			const bytes = 4 * view.width * view.height;
			const b = stage = d.createBuffer({
				size: bytes,
				usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
			});
			info.allocations++;
			const e = d.createCommandEncoder();
			e.copyTextureToBuffer({
				texture: view
			}, {
				buffer: b,
				bytesPerRow: 4 * view.width
			}, [view.width, view.height]);
			q.submit([e.finish()]);
			info.bytes = bytes;
			info.fence = stamp();
			const done = q.onSubmittedWorkDone();
			const digest = hash(new TextEncoder().encode(JSON.stringify(keys.sort()))).catch(() => null);
			keys.length = 0;
			await done;
			if (!guard()) return abort('fence invalid');
			info.completed = stamp();
			await b.mapAsync(GPUMapMode.READ);
			if (!guard()) return abort('mapping invalid');
			const pixels = await hash(b.getMappedRange());
			dispose();
			info.signature = await digest;
			info.pixels = pixels;
			if (!guard()) return abort('stale result');
			if (!info.signature || info.releaseError) return abort('digest or release failure');
			if (info.signature !== plan.signature || pixels !== plan.pixels) return abort('evidence mismatch');
			info.verified = stamp();
			info.attachments = [...targets];
			info.originalDemand = owner.requested;
			certified = true;
			info.state = 'verified';
		}

		function permit(hold, device, waiting) {
			if (!active) return false;
			try {
				if (device !== d || !same() || hold.seen_hold || hold.hold || !hold.timer || hold.long || waiting) {
					info.decline = {
						other: device !== d || !same(),
						seen: hold.seen_hold,
						hold: hold.hold,
						timer: !!hold.timer,
						long: hold.long,
						waiting
					};
					abort('identity or hold');
					return false;
				}
				if (!h) {
					h = hold;
					origin = h.shown_at;
					limit = origin + h.FIRST_HOLD_MS;
					clearTimeout(deadline);
					deadline = setTimeout(() => abort('ordinary deadline'), Math.max(0, limit - now()));
					deadline.unref?.();
				}
				if (hold !== h || h.shown_at !== origin || now() >= limit) {
					abort('ordinary deadline');
					return false
				}
				frames++;
				if (sampleFocus && frames >= 20 && !locked && !info.sceneSample && keys.length &&
						owner.scenePlan === plan && same() && idle() && scene?.current() && scene.sample() === plan.sample) {
					const sample = info.sceneSample = { lookups: keys.length, requests: owner.requested };
					hash(new TextEncoder().encode(JSON.stringify(keys.slice().sort()))).then(signature => {
						sample.signature = signature;
					}, () => { sample.error = true; });
				}
				if (!guard()) {
					sign = 0;
					if (locked) abort('pending after evidence');
					return false;
				}
				if (draw === lastDraw) {
					if (locked) abort('missing draw');
					sign = 0;
					return false
				}
				lastDraw = draw;
				if (certified) {
					info.settled++;
					return true
				}
				if (!locked && keys.length === plan.lookups && ++sign > h.FLIGHT_FRAMES) {
					locked = true;
					info.candidate = stamp();
					verify().catch(() => abort('readback or fence failure')).finally(dispose);
				}
			} catch {
				abort('verification exception')
			}
			return false;
		}

		function close() {
			if (!active) return;
			try {
				if (!certified || !guard() || info.settled <= h.FLIGHT_FRAMES || h.clean_frames <= h.FLIGHT_FRAMES) {
					abort('ordinary finish');
					return
				}
			} catch {
				return abort('stale finish')
			}
			info.state = 'covered';
			info.accepted = stamp();
			ended = true;
		}

		function veto() {
			try {
				if (active && ended) {
					if (!pristine() || env.__godotWebGPUWarmPending) abort('stale release');
					else if (!idle() || busy || info.post.length !== plan.late.length || s.overlap_hits !== plan.late.length) {
						if (now() < limit) return true;
						abort('late demand incomplete');
					}
				}
				return !!info.restoreUntil && now() < info.restoreUntil;
			} catch {
				abort('stale application');
				return now() < limit
			}
		}

		function attach(token) {
			if (!active) return;
			try {
				if (scene || !token || token.device !== d || !Number.isSafeInteger(token.generation) || token.generation <= 0 || !token.current())
					return abort('scene generation');
			} catch {
				return abort('unsupported scene')
			}
			scene = token;
			info.generation = token.generation;
			primeCoveredFrames(env, d, owner, scene, plan);
		}
		const api = {
			request,
			event,
			permit,
			close,
			veto,
			attach,
			abort,
			visible() {
				if (ended && active && !veto()) finish('verified-visible');
				else abort('ordinary visible')
			}
		};
		owner.watch = api;
		try {
			if (!Array.isArray(plan.late) || !plan.late.every((value, i) => value === -4096 - i) ||
				!Number.isSafeInteger(plan.requests) || plan.requests < 1 || plan.requests > plan.lookups ||
				!Number.isSafeInteger(plan.expected) || plan.expected < plan.requests ||
				!same() || !q || !d.lost || plan.format !== 'rgba8unorm' || !plan.profile || plan.profile.samples !== 4 ||
				typeof plan.profile.color !== 'string' || typeof plan.profile.depth !== 'string' || !Object.isFrozen(plan) ||
				!Object.isFrozen(plan.blocks) || !Object.isFrozen(plan.late) || !Object.isFrozen(plan.profile) ||
				((!Array.isArray(plan.blocks) || plan.blocks.length !== plan.parts ||
					![plan.signature, plan.pixels, plan.pack, ...plan.blocks].every(v => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)))) ||
				!Number.isInteger(plan.lookups) || plan.lookups < 1 || plan.lookups > 192 || !plan.late.length ||
				!Number.isSafeInteger(plan.width) || !Number.isSafeInteger(plan.height) || plan.width < 64 || plan.width % 64 || plan.height < 1 ||
				plan.width * plan.height > 2097152 || !env.crypto?.subtle || !env.isSecureContext || !env.crossOriginIsolated) throw Error(
				'unsupported');
			slot.fn = fault;
			const notify = lossRelay(slot);
			d.lost.then(notify, notify);
			deadline = setTimeout(() => abort('unobserved startup'), 60000);
			deadline.unref?.();
			d.addEventListener('uncapturederror', fault);
			env.addEventListener('pagehide', fault);
			env.document.addEventListener('visibilitychange', fault);
			install(d, 'createTexture', t => {
				if (t.width === plan.width && t.height === plan.height && t.sampleCount === plan.profile.samples && (t.usage & 16) &&
					(t.format === plan.profile.color || t.format === plan.profile.depth)) targets.add(t.format);
				if (t.width !== plan.width || t.height !== plan.height || t.format !== plan.format || !(t.usage & 1) || !(t.usage & 16) || t
					.sampleCount !== 1 || t.depthOrArrayLayers !== 1) return;
				if (view) return abort('ambiguous target');
				view = t;
				install(t, 'createView', v => views.add(v));
				install(t, 'destroy', () => abort('retired target'));
			});
			install(d, 'createCommandEncoder', enc => {
				if (!scene || ended) return;
				const work = {
					token: scene,
					draw: false,
					issued: false
				};
				// Short-lived encoder objects belong only to this verification interval.
				const begin = enc.beginRenderPass,
					done = enc.finish;
				enc.beginRenderPass = function(...args) {
					const p = begin.apply(this, args);
					try {
						if (active && args[0]?.colorAttachments?.some(x => views.has(x?.view))) {
							info.passes++;
							let wrote = false;
							for (const k of ['draw', 'drawIndexed', 'executeBundles']) {
								const f = p[k];
								p[k] = function(...a) {
									const r = f.apply(this, a);
									if (k === 'executeBundles' ? a[0]?.length : a[0] && (a[1] ?? 1)) wrote = true;
									return r
								};
							}
							const end = p.end;
							p.end = function(...a) {
								const r = end.apply(this, a);
								if (wrote) work.draw = true;
								return r
							};
						}
					} catch {
						abort('unsupported pass')
					}
					return p;
				};
				enc.finish = function(...args) {
					const cb = done.apply(this, args);
					if (work.draw) tickets.set(cb, work);
					return cb
				};
			});
			install(q, 'submit', (_, args) => {
				cmds++;
				if (!scene) return;
				for (const command of args[0]) {
					const w = tickets.get(command);
					if (w && w.token === scene && !w.issued) {
						draw++;
						w.issued = true;
						info.submitted++;
						tickets.delete(command)
					}
				}
			});
		} catch {
			abort('unsupported')
		}
		return api;
	}

	// Features that change which shaders, formats or layouts the engine
	// uses: a pack recorded with a different set would only compile
	// pipelines nobody asks for. (Features that change only a few pipeline
	// details make just those miss.)
	const SHADER_FEATURES = ['float32-filterable', 'shader-f16', 'texture-component-swizzle', 'texture-formats-tier1', 'texture-formats-tier2'];

	function shaderFeatures(device) {
		return SHADER_FEATURES.filter(function (f) {
			return device['features'].has(f);
		});
	}

	// Replaces each wrapped object (shader module, layout) with what `refOf`
	// returns for it, drops labels and unset members, and sorts keys, so two
	// descriptors with the same content give the same text.
	function canonical(value, refOf, constants = false) {
		if (value === null || typeof value !== 'object') {
			return value;
		}
		const ref = refOf(value);
		if (ref !== undefined) {
			return ref;
		}
		if (Array.isArray(value) || ArrayBuffer.isView(value)) {
			return Array.from(/** @type {!Array<*>} */ (value), function (v) {
				return canonical(v, refOf);
			});
		}
		const out = {};
		Object.keys(/** @type {!Object} */ (value)).sort().forEach(function (k) {
			// GPUProgrammableStage.constants is keyed by shader override name.
			// A "label" there selects a variant, unlike a descriptor label.
			if ((constants || k !== 'label') && value[k] !== undefined) {
				out[k] = canonical(value[k], refOf, k === 'constants');
			}
		});
		return out;
	}

	function wrapMethod(device, name, after) {
		const orig = device[name].bind(device);
		device[name] = function (desc) {
			const result = orig(desc);
			after(desc, result);
			return result;
		};
	}

	// Records bound pipelines, including those in render bundles. The engine
	// may create unused effect variants and alternate-MSAA warmups; recording
	// those would make the next visit wait for work the scene never needed.
	function record(device, includeCreated) {
		const ids = new WeakMap();
		const modules = [];
		const moduleIndex = new Map();
		const bgls = [];
		const bglIndex = new Map();
		const pls = [];
		const plIndex = new Map();
		const pipelines = [];
		const seen = new Set();
		const pipelineEntries = new WeakMap();
		let group = '';
		if (window.location && /[?&]pack_groups=1(?:&|$)/.test(window.location.search)) {
			window['__godotWebGPUSetPipelineGroup'] = function (name) {
				group = typeof name === 'string' && name.length <= 96 ? name : '';
			};
		}
		const remember = function (entry) {
			const key = JSON.stringify(entry);
			if (!seen.has(key)) {
				seen.add(key);
				pipelines.push(group ? Object.assign({ 'group': group }, entry) : entry);
			}
		};
		const refOf = function (v) {
			return ids.get(v);
		};
		wrapMethod(device, 'createShaderModule', function (desc, module) {
			const code = desc['code'];
			let i = moduleIndex.get(code);
			if (i === undefined) {
				i = modules.length;
				modules.push(code);
				moduleIndex.set(code, i);
			}
			ids.set(module, { 'm': i });
		});
		wrapMethod(device, 'createBindGroupLayout', function (desc, layout) {
			const key = JSON.stringify(canonical(desc['entries'], refOf));
			let i = bglIndex.get(key);
			if (i === undefined) {
				i = bgls.length;
				bgls.push(JSON.parse(key));
				bglIndex.set(key, i);
			}
			ids.set(layout, { 'g': i });
		});
		wrapMethod(device, 'createPipelineLayout', function (desc, layout) {
			const key = JSON.stringify(canonical(desc['bindGroupLayouts'], refOf));
			let i = plIndex.get(key);
			if (i === undefined) {
				i = pls.length;
				pls.push(JSON.parse(key));
				plIndex.set(key, i);
			}
			ids.set(layout, { 'p': i });
		});
		const pipeline = function (kind) {
			return function (desc, result) {
				const entry = { 'kind': kind, 'desc': canonical(desc, refOf) };
				if (result && typeof result.then === 'function') {
					result.then(function (p) {
						pipelineEntries.set(p, entry);
						if (includeCreated) {
							remember(entry);
						}
					}, function () {});
				} else {
					pipelineEntries.set(result, entry);
					if (includeCreated) {
						remember(entry);
					}
				}
			};
		};
		wrapMethod(device, 'createRenderPipeline', pipeline('render'));
		wrapMethod(device, 'createRenderPipelineAsync', pipeline('render'));
		wrapMethod(device, 'createComputePipeline', pipeline('compute'));
		wrapMethod(device, 'createComputePipelineAsync', pipeline('compute'));
		const watchEncoder = function (encoder) {
			const bind = encoder['setPipeline'].bind(encoder);
			encoder['setPipeline'] = function (p) {
				bind(p);
				const entry = pipelineEntries.get(p);
				if (entry) {
					remember(entry);
				}
			};
		};
		wrapMethod(device, 'createCommandEncoder', function (desc, encoder) {
			['beginRenderPass', 'beginComputePass'].forEach(function (name) {
				wrapMethod(encoder, name, function (passDesc, pass) {
					watchEncoder(pass);
				});
			});
		});
		wrapMethod(device, 'createRenderBundleEncoder', function (desc, encoder) {
			watchEncoder(encoder);
		});
		window['__godotWebGPUGetPipelineRecording'] = function () {
			// The engine build that recorded it, from the pipeline key list.
			const keys = String(window['__godotWebGPUPipelineKeys'] || '');
			const match = keys.match(/^# engine (\S+)/m);
			const header = {
				'version': 1,
				'engine': match ? match[1] : '',
				'features': shaderFeatures(device),
				'canvas': navigator['gpu']['getPreferredCanvasFormat'](),
			};
			// Keep only objects referenced by the saved pipelines. Remap the
			// explicit object references, leaving shader constants untouched.
			const body = { 'modules': [], 'bgls': [], 'pls': [], 'pipelines': [] };
			const sources = { 'modules': modules, 'bgls': bgls, 'pls': pls };
			const indices = { 'modules': new Map(), 'bgls': new Map(), 'pls': new Map() };
			const copy = function (kind, index) {
				if (!indices[kind].has(index)) {
					let value = sources[kind][index];
					if (kind === 'pls') {
						value = value.map(function (r) {
							return { 'g': copy('bgls', r['g']) };
						});
					}
					indices[kind].set(index, body[kind].length);
					body[kind].push(value);
				}
				return indices[kind].get(index);
			};
			body['pipelines'] = pipelines.map(function (entry) {
				const saved = JSON.parse(JSON.stringify(entry));
				const desc = saved['desc'];
				if (desc['layout'] && desc['layout']['p'] !== undefined) {
					desc['layout'] = { 'p': copy('pls', desc['layout']['p']) };
				}
				['vertex', 'fragment', 'compute'].forEach(function (stage) {
					if (desc[stage] && desc[stage]['module']['m'] !== undefined) {
						desc[stage]['module'] = { 'm': copy('modules', desc[stage]['module']['m']) };
					}
				});
				return saved;
			});
			return { 'pack': `${JSON.stringify(header)}\n${JSON.stringify(body)}`, 'keys': keys };
		};
		window['__godotWebGPUSavePipelinePack'] = function () {
			const recording = window['__godotWebGPUGetPipelineRecording']();
			const blob = new Blob([recording['pack']], { type: 'application/octet-stream' });
			const link = /** @type {!HTMLAnchorElement} */ (document.createElement('a'));
			link.href = URL.createObjectURL(blob);
			link.download = 'webgpu_pipelines.pack';
			document.body.appendChild(link);
			link.click();
			link.remove();
			return `${pipelines.length} pipelines, ${JSON.parse(recording['pack'].split('\n')[1])['modules'].length} shaders`;
		};
		console.log('WebGPU: recording a pipeline pack; call __godotWebGPUSavePipelinePack() to save it.'); // eslint-disable-line no-console
	}

	// A pipeline whose shader stages (module, entry point, constants and
	// layout) are all already compiling for an earlier request, as with a
	// pipeline and its other-MSAA twin, is requested when those compiles
	// finish. The browser keeps compiled stages, but two requests made
	// together both miss that cache and compile the stages twice, contending
	// for the compiler threads every other start-up compile needs. A request
	// with any stage of its own goes ahead at once, so one the engine needs
	// early is not held back by a shared stage. The same pipelines are
	// created. Applied to the device before the pack (and the engine) use it,
	// so it covers pack entries and the engine's own requests alike.
	// `?nostageshare` requests everything at once, for A/B.
	function share(device) {
		if (window.location.search.indexOf('nostageshare') >= 0) {
			return;
		}
		const ids = new WeakMap();
		let next = 1;
		const id = function (object) {
			if (!object || typeof object !== 'object') {
				return String(object);
			}
			let value = ids.get(object);
			if (value === undefined) {
				value = next++;
				ids.set(object, value);
			}
			return value;
		};
		const compiling = new Map();
		['createRenderPipelineAsync', 'createComputePipelineAsync'].forEach(function (name) {
			const create = device[name];
			if (typeof create !== 'function') {
				return;
			}
			device[name] = function (desc) {
				const stages = [];
				['vertex', 'fragment', 'compute'].forEach(function (stage) {
					const state = desc && desc[stage];
					if (state) {
						stages.push(JSON.stringify([stage, id(state['module']), state['entryPoint'] || '', state['constants'] || {}, id(desc['layout'])]));
					}
				});
				const request = function () {
					return create.call(device, desc);
				};
				const shared = stages.length > 0 && stages.every(function (key) {
					return compiling.has(key);
				});
				const waits = [];
				if (shared) {
					stages.forEach(function (key) {
						const earlier = compiling.get(key);
						if (waits.indexOf(earlier) < 0) {
							waits.push(earlier);
						}
					});
				}
				const result = shared ? Promise.all(waits).then(request) : request();
				const settled = result.then(function () {}, function () {});
				stages.forEach(function (key) {
					if (!compiling.has(key)) {
						compiling.set(key, settled);
						settled.then(function () {
							if (compiling.get(key) === settled) {
								compiling.delete(key);
							}
						});
					}
				});
				return result;
			};
		});
	}

	// The pack under way, settled once its pipelines are with the device.
	let submitted = null;

	// Compiles the pack at `url` on `device` and makes the engine's identical
	// requests reuse the prepared objects (see the file comment).
	// `download`, when given, returns the pack's bytes (the engine passes its
	// own loader, which survives a bad connection); otherwise one fetch.
	// Additional created-but-unbound compute descriptors. Opt-in only. Never
	// update pack coverage, trimming, frame ranks, hold or readiness rules.
	function extrasAllowed(query, tracking, plan) {
		return !!(tracking && plan && query.get('early_compute') === '1' &&
			!query.has('recordpipelines') && !query.has('notrim') &&
			query.get('pack_focus') === '1' && query.get('pack_groups') === '1');
	}
	async function checkExtras(text, plan, subtle) {
		if (!plan || typeof text !== 'string' || typeof plan.data !== 'string' ||
			plan.data.length > 2 * 1024 * 1024 || text.length > 32 * 1024 * 1024 || !subtle) return null;
		try {
			const bytes = new TextEncoder();
			const sha = async s => Array.from(new Uint8Array(await subtle.digest('SHA-256', bytes.encode(s))),
				x => x.toString(16).padStart(2, '0')).join('');
			const snapshot = plan.data;
			const valid = await Promise.all([sha(text), sha(snapshot)]);
			if (valid[0] !== plan.pack || valid[1] !== plan.sha) return null;
			return JSON.parse(snapshot);
		} catch (_) {
			return null;
		}
	}

	function extraRows(pack, info, header) {
		if (!info || info.v !== 1 || info.engine !== header.engine || info.canvas !== header.canvas ||
			JSON.stringify(info.features) !== JSON.stringify(header.features)) return null;
		const {
			modules,
			bgls,
			pls,
			rows
		} = info;
		const list = (a, n) => Array.isArray(a) && a.length > 0 && a.length <= n;
		const idx = (a, i) => Number.isSafeInteger(i) && i >= 0 && i < a.length;
		if (!list(rows, 48) || !list(modules, 48) || !list(pls, 48) || !list(bgls, 128) ||
			!modules.every(v => typeof v === 'string' && v.length > 0 && v.length <= 131072 && !pack.modules.includes(v)) ||
			new Set(modules).size !== modules.length ||
			!bgls.every(v => Array.isArray(v) && v.length <= 128) ||
			!pls.every(v => list(v, 8) && v.every(x => idx(bgls, x)))) return null;
		const ready = [];
		for (const row of rows) {
			const c = row?.desc?.compute,
				l = row?.desc?.layout;
			if (row?.kind !== 'compute' || !c || !l || Object.keys(row.desc).length !== 2 ||
				!idx(pls, l.p) || !idx(modules, c.module?.m) || Object.keys(l).length !== 1 ||
				typeof c.entryPoint !== 'string' || !c.entryPoint || !Object.keys(c).every(k => k === 'entryPoint' || k === 'module')) return null;
			ready.push({
				kind: 'compute',
				desc: {
					layout: {
						p: l.p + pack.pls.length
					},
					compute: {
						entryPoint: c.entryPoint,
						module: {
							m: c.module.m + pack.modules.length
						}
					}
				}
			});
		}
		return {
			ready,
			modules,
			bgls,
			pls: pls.map(v => v.map(x => ({
				g: x + pack.bgls.length
			})))
		};
	}

	function exactLayout(d, set) {
		return (d.immediateSize === undefined || d.immediateSize === 0) &&
			Object.keys(d).every(k => k === 'label' || k === 'bindGroupLayouts' || k === 'immediateSize') &&
			Array.isArray(d.bindGroupLayouts) && d.bindGroupLayouts.every(g => set.has(g));
	}

	function exactCompute(d, layouts, shaders) {
		return d && layouts.has(d.layout) && d.compute && shaders.has(d.compute.module) &&
			Object.keys(d).every(k => k === 'layout' || k === 'compute' || k === 'label') &&
			Object.keys(d.compute).every(k => k === 'entryPoint' || k === 'module' || (k === 'constants' && d.compute.constants === undefined));
	}
	// Fingerprinted, untrimmed, post-fence engine requests. Never add to pack coverage.
	function lateLayoutRows(extra, header, pack) {
		if (!extra || extra.v !== 1 || header.version !== 1 || header.engine !== extra.engine ||
			extra.canvas !== header.canvas || JSON.stringify(header.features) !== JSON.stringify(extra.features) ||
			!Array.isArray(extra.rows) || !extra.rows.length || extra.rows.length > 4) return null;
		const newModules = [],
			groups = [],
			layouts = [],
			seen = new Set();
		const unique = (a, k) => {
			let i = a.indexOf(k);
			if (i === -1) {
				i = a.length;
				a.push(k)
			}
			return i
		};
		const entries = [];
		for (const x of extra.rows) {
			if (!x || !Array.isArray(x.layout) || !x.layout.length || x.layout.length > 8 || !x.vertex ||
				!Object.keys(x).every(k => ['vertex', 'fragment', 'layout', 'primitive', 'multisample', 'depthStencil'].includes(k))) return null;
			const pl = [];
			for (const g of x.layout) {
				if (!Array.isArray(g) || g.length > 128) return null;
				pl.push({
					g: pack.bgls.length + unique(groups, JSON.stringify(g))
				});
			}
			const d = {
				...x,
				layout: {
					p: pack.pls.length + unique(layouts, JSON.stringify(pl))
				}
			};
			for (const stage of ['vertex', 'fragment'])
				if (x[stage]) {
					const c = x[stage].module;
					if (typeof c !== 'string' || c.length === 0 || c.length > 262144 || pack.modules.includes(c) || typeof x[stage].entryPoint !==
						'string') return null;
					d[stage] = {
						...x[stage],
						module: {
							m: pack.modules.length + unique(newModules, c)
						}
					};
				}
			const key = JSON.stringify(d);
			if (seen.has(key)) return null;
			seen.add(key);
			entries.push({
				kind: 'render',
				desc: d
			});
		}
		return {
			entries,
			modules: newModules,
			groups: groups.map(s => JSON.parse(s)),
			layouts: layouts.map(s => JSON.parse(s))
		};
	}

	function lateExact(d, layouts, shaders) {
		return !!d && layouts.has(d.layout) && !!d.vertex && shaders.has(d.vertex.module) &&
			(!d.fragment || shaders.has(d.fragment.module)) &&
			Object.keys(d).every(k => ['vertex', 'fragment', 'layout', 'primitive', 'multisample', 'depthStencil', 'label'].includes(k));
	}
	// Keep the current exact match table usable while preparing at most one
	// verified destination. Only an explicit request publishes the next table.
	// Samples are observed distances in metres, using a monotonic wall clock.
	// Neither simulation tick rate nor future waypoints enter this estimator.
	function gatePredictor(calibration, manifest, start, revoke, now) {
		let prev = null,
			ahead = 0,
			stalled = 0,
			speed = 0,
			sent = false;

		function reset() {
			prev = null;
			ahead = 0;
			speed = 0;
			stalled = 0;
			sent = false;
			revoke();
		}
		return function observe(name, distance, verified, epoch) {
			const item = typeof name === 'string' && Object.hasOwn(manifest.groups, name) && manifest.groups[name];
			const profile = item && calibration?.base === manifest.base && calibration.entries?.[item.sha];
			if (!profile || !(profile.ms > 0 && profile.ms < 15000) || !Number.isFinite(profile.ms) ||
				!Number.isFinite(profile.margin) || profile.margin < 0 || profile.margin > 5000 ||
				!Number.isFinite(distance) || distance < 0 || !Number.isSafeInteger(epoch) || !verified) {
				reset();
				return;
			}
			const t = now();
			if (prev && (prev.name !== name || prev.epoch !== epoch || prev.sha !== item.sha || t - prev.t > 750 || t < prev.t)) reset();
			const current = {
				name,
				distance,
				epoch,
				sha: item.sha,
				t
			};
			if (!prev) {
				prev = current;
				return
			}
			const dt = t - prev.t;
			if (dt < 75) return;
			const closing = (prev.distance - distance) * 1000 / dt;
			prev = current;
			// Require consecutive closing samples, ignore tracking jitter and reject teleports.
			if (closing < -.12 || closing > 20) {
				reset();
				return
			}
			if (closing < .1) {
				ahead = 0;
				speed = 0;
				stalled += dt;
				if (stalled >= 650) reset();
				return;
			}
			stalled = 0;
			speed = ahead ? .65 * speed + .35 * closing : closing;
			ahead++;
			const eta = 1000 * distance / speed;
			if (!sent && ahead >= 2 && eta <= profile.ms + profile.margin) {
				sent = start(name, eta);
			}
		};
	}

	// Share the limit across generations of one loader. Retiring an owner never
	// returns a slot until its submitted work settles. No validation scope crosses
	// an await, so foreground rendering cannot land in a speculative error scope.
	function pipelineSlots(device, metrics, cap) {
		const pending = new Set(), depthPending = new Set();
		return async function submit(rows, issue, current, job) {
			const own = [];
			let failed = false;
			for (const row of rows) {
				// When the current screen has missed its deadline, drain
				// speculative work before competing with another visible frame.
				const limit = () => {
					// The two-job depth limit is a sublimit, not a limit on
					// unrelated foreground work. Counting both starves shadow
					// preparation until the last room pipeline completes.
					if (job.approachOnly && depthPending.size >= 2) return 0;
					if (job.hint && typeof window !== 'undefined' &&
							window['godotScreenCadence']?.['pressured']?.() === true) return Math.min(3, cap);
					return cap;
				};
				while (pending.size >= limit() && current() && !failed) await Promise.race(pending);
				if (failed || !current()) break;
				const budget = typeof window !== 'undefined' && window['godotFrameBudget'];
				while (job.hint) {
					await new Promise(resolve => {
						let timer, frame;
						const wake = () => {
							clearTimeout(timer);
							if (frame !== undefined) cancelAnimationFrame(frame);
							job.abort.signal.removeEventListener('abort', wake);
							resolve();
						};
						job.abort.signal.addEventListener('abort', wake, {
							once: true
						});
						timer = setTimeout(wake, 50);
						if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(() => {
							if (job.abort.signal.aborted) return;
							clearTimeout(timer);
							timer = setTimeout(wake, 1);
						});
					});
					if (failed || !current() || !job.hint || job.abort.signal.aborted ||
							!budget || budget.admit('render', performance.now(), pending.size)) break;
				}
				// Other jobs can claim capacity while a hint awaits the frame.
				while (pending.size >= limit() && current() && !failed) await Promise.race(pending);
				if (failed || !current() || job.abort.signal.aborted) break;
				const began = budget && job.hint ? performance.now() : null;
				device.pushErrorScope('validation');
				let value, scope;
				try {
					value = issue(row)
				} catch {
					failed = true;
					value = Promise.resolve(false)
				} finally {
					scope = device.popErrorScope()
				}
				if (began !== null) budget.charge('render', performance.now() - began);
				job.issued++;
				const counts = job.counts || metrics;
				counts.issued++;
				counts.active++;
				counts.peak = Math.max(counts.peak, counts.active);
				const p = Promise.allSettled([value, scope]).then(([result, error]) => {
					pending.delete(p);
					if (job.approachOnly) depthPending.delete(p);
					counts.active--;
					const ok = result.status === 'fulfilled' && !!result.value && error.status === 'fulfilled' && !error.value;
					if (!ok) failed = true;
					else if (job.progress) job.progress();
					return ok;
				});
				pending.add(p);
				if (job.approachOnly) depthPending.add(p);
				own.push(p);
			}
			const completed = await Promise.all(own);
			return current() && own.length === rows.length && completed.every(Boolean);
		};
	}

	// A recorded destination can be reused across RGBA/BGRA swapchains
	// only if every attachment is explicit and independent of both formats.
	// Reuse still requires a verified base, sidecar and exact native descriptor.
	function offscreenGroup(rows) {
		return Array.isArray(rows) && rows.length > 0 && rows.every(row => {
			const d = row?.d;
			if (!d?.vertex || d.compute || !Number.isInteger(d.layout) || d.layout < 0) return false;
			const targets = d.fragment ? d.fragment.targets : [];
			if (!Array.isArray(targets)) return false;
			if (!targets.length) return ['depth16unorm', 'depth24plus', 'depth24plus-stencil8', 'depth32float', 'depth32float-stencil8'].includes(d.depthStencil?.format);
			return targets.every(t => t && ['rgb10a2unorm', 'rg11b10ufloat', 'r16float', 'rg16float', 'r32float', 'rg32float'].includes(t.format));
		});
	}

	// A destination may introduce shadow casters before the camera crosses
	// into it. Its verified sidecar can carry a small, independent set of
	// depth pipelines for that approach. Never publish an unvalidated job.
	async function prepareApproach(env, group, owner, metrics, valid, build, arriving = false) {
		let plan = group.approach;
		if (!plan || owner.hint === arriving || env.document?.hidden || env.__godotXRSession ||
				(!arriving && env.__godotWebGPUStartup?.desktopQueue === true) || !valid()) return;
		try {
			if (!Array.isArray(plan.rows) || plan.rows.length > 24 || !offscreenGroup(plan.rows) ||
					!plan.rows.every(row => !row.d.fragment?.targets?.length && !Object.keys(row.stages).length) ||
					!Array.isArray(plan.layouts) || plan.layouts.length > 16 ||
					!Array.isArray(plan.modules) || plan.modules.length > 32 ||
					!Array.isArray(plan.trim) || plan.trim.length) return;
			// If the approach was interrupted by a real crossing, the departing
			// scene can still request depth passes as the door opens. Reuse only
			// exact recorded rows, with the same shared two-job limit. These
			// optional jobs cannot hold the destination's readiness promise.
			if (arriving) {
				const ids = plan.arrival;
				if (owner.depth || !Array.isArray(ids) || !ids.length || (ids.length > 8 && ids.length !== plan.rows.length) ||
						new Set(ids).size !== ids.length ||
						!ids.every(i => Number.isSafeInteger(i) && i >= 0 && i < plan.rows.length)) return;
				plan = { ...plan, rows: ids.map(i => plan.rows[i]) };
			}
			const active = () => valid() && owner.hint !== arriving && !env.document.hidden && !env.__godotXRSession;
			const job = { hint: !arriving, abort: owner.abort, issued: 0, approachOnly: true, progress: owner.progress };
			const counters = { bounded: true, issued: 0, complete: 0, active: 0, peak: 0 };
			const hit = await build(plan, counters, active, job);
			if (hit && active()) {
				owner.depth = hit;
				if (arriving) metrics.arrivalPrepared = (metrics.arrivalPrepared || 0) + counters.complete;
				else metrics.approachPrepared = (metrics.approachPrepared || 0) + counters.complete;
			}
		} catch (_) {
			// A regular renderer request remains authoritative.
			metrics.approachFailed = (metrics.approachFailed || 0) + 1;
		}
	}

	function installRenderGroups(env, owner, manifest, header, parent, alive, build, bounded = false, offscreenOnly = false) {
		const previous = env.__godotWebGPUPrepareGroup;
		const metrics = env.__godotRenderGroupStats = {
			starts: 0,
			bytes: 0,
			issued: 0,
			complete: 0,
			hits: 0,
			miss: 0,
			canceled: 0,
			fail: 0
		};
		let batch = null, resident = null, parked = null;
		const base = manifest.base;
		const previousHint = env.__godotWebGPUApproach;
		if (bounded) Object.assign(metrics, {
			bounded: true,
			active: 0,
			peak: 0,
			hints: 0,
			wasted: 0,
			unusedBytes: 0,
			unusedMs: 0,
			withdrawn: 0,
			joins: 0
		});
		const live = () => alive() && !env.__godotXRSession && env.__godotRenderGroups === manifest &&
			env.__godotWebGPUPackStats === owner.stats && env.__godotWebGPUPrepareGroup === load && !owner.watch;
		const valid = b => (b === batch || b === resident || b === parked) && !b.abort.signal.aborted && live() && (!bounded ||
			(base === manifest.base && b.sha === manifest.groups?.[b.name]?.sha && b.bytes === manifest.groups?.[b.name]?.bytes));
		const retire = b => {
			if (!bounded || !b.hint || b.retired) return;
			b.retired = true;
			metrics.lastRetired = { name: b.name, issued: b.issued, bytes: b.read, ready: b.ready };
			metrics.wasted += b.issued;
			metrics.withdrawn += Math.max(0, (b.rows || 0) - b.issued);
			metrics.unusedBytes += b.read;
			metrics.unusedMs += performance.now() - b.start;
		};
		const cancel = () => {
			const b = batch;
			batch = null;
			if (b) {
				retire(b);
				if (!b.ready || b.hint) metrics.canceled++;
				b.abort.abort();
				b.hit = null
			}
		};
		const dropResident = () => {
			if (!resident) return;
			resident.hit = null;
			resident.abort.abort();
			resident = null;
		};
		// One small, explicitly retained return table. It does not grant
		// lookup rights or compete with an active room until actual demand.
		const releaseReturn = () => {
			if (!parked) return;
			retire(parked);
			parked.abort.abort();
			parked.hit = null;
			parked = null;
			metrics.retainedBytes = 0;
		};
		const shutdown = () => {
			cancel();
			dropResident();
			releaseReturn();
			env.removeEventListener('pagehide', shutdown);
			if (bounded && env.__godotWebGPUApproach === observe) {
				if (previousHint) env.__godotWebGPUApproach = previousHint;
				else delete env.__godotWebGPUApproach;
			}
			env.document?.removeEventListener?.('visibilitychange', hide);
			if (env.__godotWebGPUPrepareGroup === load) {
				if (previous) env.__godotWebGPUPrepareGroup = previous;
				else delete env.__godotWebGPUPrepareGroup;
			}
		};
		async function fetchGroup(b, item) {
			try {
				const n = item.bytes;
				if (!Number.isSafeInteger(n) || n <= 0 || n > 16 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(item.sha)) throw Error('index');
				const address = new URL('group-' + item.sha + '.json', new URL(parent, env.document.baseURI));
				if (address.origin !== env.location.origin) throw Error('origin');
				const response = await env.fetch(address, {
					signal: b.abort.signal,
					mode: 'same-origin',
					redirect: 'error'
				});
				if (!valid(b) || response.status !== 200) throw Error('response');
				const data = new Uint8Array(n),
					reader = response.body.getReader();
				let p = 0;
				for (;;) {
					const {
						value,
						done
					} = await reader.read();
					if (done) break;
					if (p + value.length > n || !valid(b)) {
						reader.cancel().catch(() => {});
						throw Error('size')
					}
					data.set(value, p);
					p += value.length;
					b.read = p;
				}
				if (n !== p) throw Error('truncated');
				const hash = Array.from(new Uint8Array(await env.crypto.subtle.digest('SHA-256', data)), x => x.toString(16).padStart(2, '0'))
					.join('');
				if (!valid(b) || hash !== item.sha) throw Error('digest');
				metrics.bytes += n;
				metrics.downloaded = performance.now();
				if (b.hint && typeof env.requestAnimationFrame === 'function') {
					// Digest completion can coincide with the next presentation. Yield
					// before decoding and validating a multi-megabyte descriptor set.
					await new Promise(resolve => {
						let frame, timer;

						function resume() {
							env.clearTimeout(timer);
							if (frame !== undefined) env.cancelAnimationFrame(frame);
							b.abort.signal.removeEventListener('abort', resume);
							resolve();
						}
						b.abort.signal.addEventListener('abort', resume, {
							once: true
						});
						timer = env.setTimeout(resume, 64);
						frame = env.requestAnimationFrame(resume);
					});
					if (!valid(b)) throw Error('retired');
				}
				const g = JSON.parse(new TextDecoder('utf-8', {
						fatal: true
					}).decode(data)),
					h = g.header;
				if (g.v !== 1 || g.group !== b.name || g.base !== manifest.base || h.engine !== header.engine ||
					header.version !== 1 || h.version !== 1 || header.canvas !== h.canvas || JSON.stringify(header.features) !== JSON.stringify(h
						.features) ||
					!Array.isArray(g.rows) || !g.rows.length || g.rows.length > 128 || g.modules.length > 256 || g.trim.length > 256 || g.layouts
					.length > 128) throw Error('version');
				if (offscreenOnly && !offscreenGroup(g.rows)) throw Error('canvas-dependent group');
				metrics.parsed = performance.now();
				b.rows = g.rows.length;
				if (bounded && env['godotTracePreparation'] === true) {
					const traces = metrics.training ??= [];
					if (traces.length >= 12) traces.shift();
					b.trace = { sha: b.sha, name: b.name, rows: [], size: b.rows };
					traces.push(b.trace);
				}
				// While the initial scene is covered, leave compiler capacity
				// to the visible scene. Download and verification still overlap.
				// The verified offscreen-only path qualifies too. Its validation
				// above is independent of when we submit work.
				// Actual demand, shutdown and an expired allowance wake immediately.
				const initial = () => bounded && b.hint && metrics.starts === 1 &&
					!owner.watch && !env.__godotXRSession && !env.document.hidden &&
					env.__godotWebGPUStartup?.desktopQueue !== true &&
					env['__godotPrioritizeFirstFrame'] === true &&
					owner.stats === env.__godotWebGPUPackStats &&
					typeof env.requestAnimationFrame === 'function' && typeof env.cancelAnimationFrame === 'function' &&
					!!env.document.getElementById?.('godot-webgpu-preparing');
				if (initial()) {
					await new Promise(resolve => {
						let frame, timer, done = false;
						const resume = () => {
							if (done) return;
							done = true;
							env.clearTimeout(timer);
							if (frame !== undefined) env.cancelAnimationFrame(frame);
							b.abort.signal.removeEventListener('abort', resume);
							delete b.resume;
							resolve();
						};
						const poll = () => {
							if (done) return;
							if (!valid(b) || !initial() || (env.__godotWebGPUCompilesPending === 0 &&
								!env.__godotWebGPUHoldPending && !env.__godotWebGPUPackPending)) {
								resume();
							} else {
								frame = env.requestAnimationFrame(poll);
							}
						};
						b.resume = resume;
						b.abort.signal.addEventListener('abort', resume, { once: true });
						timer = env.setTimeout(resume, 2400);
						frame = env.requestAnimationFrame(poll);
					});
					if (!valid(b)) throw Error('retired');
					metrics.firstFrameYield = performance.now() - metrics.parsed;
				}
				// An opted-in frozen desktop host can leave compile capacity
				// for its first interaction. Keep the verified bytes and join
				// immediately on real demand. Never delay an explicit request.
				if (bounded && b.hint && metrics.starts === 1 && !offscreenOnly && !owner.watch &&
					!env.__godotXRSession && !env.document.hidden && env.__godotWebGPUStartup?.desktopQueue === true &&
					owner.stats === env.__godotWebGPUPackStats && env.__godotPrimeFrames?.warmBudget?.() === true) {
					await new Promise(resolve => {
						const resume = () => {
							env.clearTimeout(timer);
							b.abort.signal.removeEventListener('abort', resume);
							delete b.resume;
							resolve();
						};
						const timer = env.setTimeout(resume, 560);
						b.resume = resume;
						b.abort.signal.addEventListener('abort', resume, { once: true });
					});
					if (!valid(b)) throw Error('retired');
					metrics.hintYield = performance.now() - metrics.parsed;
				}
				if (bounded && g.approach) {
					await prepareApproach(env, g, b, metrics, () => valid(b), build);
					if (!valid(b)) throw Error('retired');
					if (!b.hint && !b.depth && metrics.starts === 1 && g.approach.arrival) {
						void prepareApproach(env, g, b, metrics, () => (batch === b || resident === b) && valid(b), build, true);
					}
				}
				b.hit = await build(g, metrics, () => valid(b), b);
				if (!valid(b) || !b.hit) throw Error('invalid');
				b.ready = true;
				// Keep the last demanded table for a return until the next hint
				// needs its slot. A speculative table is never used for lookup.
				metrics.finished = performance.now();
				return true;
			} catch (e) {
				if (batch === b) {
					retire(b);
					metrics.fail++;
					metrics.reason = String(e);
					batch = null;
					b.abort.abort()
				}
				return false;
			}
		}

		function load(name, signal, hint = false, retainForReturn = false) {
			// A verified doorway may remain reachable even while the objective
			// points elsewhere. Reuse the single bounded speculation slot.
			const keep = retainForReturn === true && hint === true && bounded &&
				!env.document.hidden && (batch?.ready || resident?.ready);
			if (!live() || typeof name !== 'string' || !name || name.length > 96 || signal?.aborted) return Promise.resolve(false);
			if (batch && !valid(batch)) cancel();
			if (resident && !valid(resident)) dropResident();
			if (parked && (!valid(parked) || env.document?.hidden)) releaseReturn();
			if (parked?.name === name && hint) return Promise.resolve(false);
			if (resident?.name === name) {
				if (!hint) {
					if (batch?.ready && !batch.hint) {
						[batch, resident] = [resident, batch];
					} else {
						cancel();
						batch = resident;
						resident = null;
					}
					metrics.returns = (metrics.returns || 0) + 1;
					return batch.promise;
				}
				return Promise.resolve(false);
			}
			if (batch?.name === name) {
				if (batch.hint && keep) batch.keep = true;
				if (!hint) {
					if (batch.hint) {
						metrics.joins++;
						batch.demanded = performance.now();
					}
					batch.hint = false;
					batch.resume?.();
					batch.shared = true;
				}
				return batch.promise;
			}
			if (hint && batch && !batch.hint && (!bounded || !batch.ready)) return Promise.resolve(false);
			const item = Object.hasOwn(manifest.groups, name) && manifest.groups[name];
			if (!item) {
				if (batch && (!batch.ready || batch.hint)) cancel();
				return previous ? previous(name) : Promise.resolve(false);
			}
			if (bounded && batch?.ready && !batch.hint) {
				// An approach can change while the player is still drawing the current
				// room. Do not evict its lookup table on a turn or a failed download.
				dropResident();
				resident = batch;
				batch = null;
			}
			if (batch?.keep && batch.hint && batch.ready && batch.rows <= 8 && batch.bytes <= 1536 * 1024 &&
					!parked && !env.document.hidden && env['godotRetainReturn'] === true && valid(batch)) {
				parked = batch;
				batch = null;
				metrics.retainedBytes = parked.bytes;
				metrics.peakReturnBytes = Math.max(metrics.peakReturnBytes || 0, parked.bytes);
			}
			cancel();
			if (!hint && parked?.name === name && valid(parked)) {
				batch = parked;
				parked = null;
				batch.shared = true;
				batch.hint = false;
				batch.demanded = performance.now();
				metrics.retainedBytes = 0;
				metrics.returnReuses = (metrics.returnReuses || 0) + 1;
				return batch.promise;
			}
			const b = batch = {
				name,
				abort: new AbortController(),
				ready: false,
				hit: null,
				hint,
				sha: item.sha,
				demanded: hint ? null : performance.now(),
				keep,
				bytes: item.bytes,
				issued: 0,
				read: 0,
				start: performance.now()
			};
			metrics.starts++;
			metrics.started = performance.now();
			const stop = () => {
				if (batch === b && !b.shared) cancel()
			};
			signal?.addEventListener('abort', stop, {
				once: true
			});
			// A slow, progressing hint must not lose a partially compiled group
			// merely because a busy view could spare only a few jobs per frame.
			// Retain the network and demand watchdogs, and a hard age limit.
			let timer, settled = 0, lastSettled = 0, renewals = 0;
			if (bounded && hint) b.progress = () => { settled++; };
			const expire = () => {
				if (batch !== b || b.ready || b.abort.signal.aborted) return;
				if (!b.hint || settled <= lastSettled || renewals >= 2 || !valid(b) || env.document.hidden) {
					cancel();
					return;
				}
				lastSettled = settled;
				renewals++;
				metrics.progressRenewals = (metrics.progressRenewals || 0) + 1;
				timer = env.setTimeout(expire, 15000);
			};
			timer = env.setTimeout(expire, 15000);
			b.promise = Promise.race([fetchGroup(b, item), new Promise(resolve => b.abort.signal.addEventListener('abort', () => resolve(false), {
				once: true
			}))]).finally(() => {
				env.clearTimeout(timer);
				signal?.removeEventListener('abort', stop);
			});
			return b.promise;
		}
		const revoke = () => {
			if (batch?.hint && (!batch.keep || env.document.hidden || !valid(batch))) cancel()
		};
		const observe = gatePredictor(env.__godotGateProfile, manifest, (name, eta) => {
			if (!live() || env.document?.hidden || resident?.name === name ||
					(batch && !batch.hint && (!batch.ready || batch.name === name))) return false;
			metrics.hints++;
			metrics.etaMs = eta;
			load(name, undefined, true);
			return true;
		}, revoke, () => performance.now());
		const hide = () => {
			if (env.document?.hidden) {
				releaseReturn();
				observe('', 0, false, 0);
			}
		};
		if (bounded) {
			env.__godotWebGPUApproach = observe;
			env.document?.addEventListener?.('visibilitychange', hide);
		}
		// Install in the closure owning the verified batch and its retained return.
// The probe has no scheduling, ownership or cancellation effects.
function preparedGroup(name, expected, batch, resident, valid, bounded, stats) {
    if (!bounded || !Number.isSafeInteger(expected) || expected <= 0 ||
        !stats || stats.active !== 0 || stats.fail !== 0 || typeof name !== 'string') return false;
    for (const slot of [batch, resident]) {
        if (slot && slot.name === name && slot.ready === true && typeof slot.hit === 'function' &&
            slot.rows === expected && slot.issued === expected && valid(slot)) return true;
    }
    return false;
}

		load.isPrepared = (name,count) => preparedGroup(name,count,batch,resident,valid,bounded,metrics);
		// Read-only signal for optional anticipation. A verified group that
		// has issued work can still finish before the normal action deadline.
		// This never joins a hint, grants lookup access or certifies readiness.
		load['isPreparing'] = (name, count) => !!(bounded && batch && !batch.ready &&
			!env.document.hidden && typeof name === 'string' && name === batch.name &&
			Number.isSafeInteger(count) && count > 0 && batch.rows === count &&
			batch.issued > 0 && batch.issued <= count && !metrics.fail && valid(batch));
		env.__godotWebGPUPrepareGroup = load;
		env.addEventListener('pagehide', shutdown, {
			once: true
		});
		return {
			shutdown,
			offscreenOnly,
			covers(code) {
				// Only a joined group can delay creating its original modules.
				// Never let an unconfirmed prediction change the active scene.
				if (!bounded) return false;
				const current = batch?.ready && !batch.hint ? batch : resident;
				return !!current && valid(current) && current.hit.covers(code);
			},
			lookup(d) {
				if (batch?.hint && !valid(batch)) cancel();
				if (resident && !valid(resident)) dropResident();
				// Only an exact completed depth descriptor is shareable before
				// demand. The speculative destination table stays inaccessible.
				if ((batch?.depth || resident?.depth) && !env.document.hidden && !d.fragment?.targets?.length) {
					try {
						// A new prediction must not hide the demanded room's exact
						// depth table while its last shadow requests are landing.
						const shadow = (batch?.depth && valid(batch) && batch.depth(d)) ||
							(resident?.depth && valid(resident) && resident.depth(d));
						if (shadow?.pipeline) {
							metrics.approachHits = (metrics.approachHits || 0) + 1;
							return shadow;
						}
					} catch (_) {}
				}
				const current = batch?.ready && !batch.hint ? batch : resident;
				if (!current || !valid(current)) return;
				let entry;
				try {
					entry = current.hit(d);
					// A round-trip capture may first encounter a shader while
					// returning. Only consult an already demanded, valid table.
					if (!entry && resident && resident !== current && valid(resident)) {
						entry = resident.hit(d);
						if (entry) metrics.returnHits = (metrics.returnHits || 0) + 1;
					}
				} catch {}
				if (entry) {
					metrics.hits++;
					entry.noteFirst?.();
				} else metrics.miss++;
				return entry;
			}
		};
	}
	// Match by the original stage source and complete explicit descriptor, even
	// when the exporter has already removed dead branches from this variant.
	function buildRenderGroup(device, createModule, make, codes, layouts, allowedLayouts, allowedShaders, share = false) {
		// A bounded recency cache per loader, device and base. Publish entries
		// only after validation. Approach/depth jobs must not evict them.
		let slots, prior;

		return async function(g, m, current, b) {
			const ids = new Map(g.modules.map((c, i) => [c, i]));
			if (ids.size !== g.modules.length || !g.modules.every(x => typeof x === 'string' && x)) return;
			const index = new Map(),
				modules = new Map(),
				groups = new Map(),
				pls = new Map();
			const reuse = share && m.bounded && !b.approachOnly && typeof g.base === 'string';
			if (reuse && prior?.base !== g.base) prior = null;
			const bank = reuse ? prior : null;
			const counts = { modules: 0, layouts: 0, groups: 0, created: 0, jsMs: 0 };
			const used = new Set();
			const original = code => ids.has(code) ? 'm' + ids.get(code) : null;
			const key = d => JSON.stringify(canonical(d, () => undefined));
			const list = g.layouts.map(row => {
				if (!Array.isArray(row) || row.length > 8 || !row.every(v => Array.isArray(v) && v.length <= 128)) throw Error(
					'layout');
				return 'l' + key(row);
			});
			const prepared = g.rows.map(({
				d,
				stages
			}, i) => {
				const desc = {
					...d,
					layout: list[d.layout]
				};
				if (!desc.layout || !d.vertex || typeof stages !== 'object') throw Error('fields');
				for (const k of ['vertex', 'fragment'])
					if (d[k]) {
						const module = original(g.modules[d[k].module]);
						if (!module || typeof d[k].entryPoint !== 'string') throw Error('module');
						used.add(g.modules[d[k].module]);
						if (stages[k] && (!g.trim[stages[k].m] || typeof stages[k].entryPoint !== 'string')) throw Error('trim');
						desc[k] = {
							...d[k],
							module
						};
					}
				const text = key(desc);
				if (index.has(text)) throw Error('duplicate');
				index.set(text, null);
				return {
					text,
					d,
					stages,
					i
				};
			});
			const unique = (map, k, f) => {
				if (!map.has(k)) map.set(k, f());
				return map.get(k)
			};
			const shared = (map, field, id, makeObject) => unique(map, id, () => {
				const hit = bank?.[field]?.get(id);
				if (hit) {
					counts[field]++;
					return hit;
				}
				if (field === 'modules') counts.created++;
				return makeObject();
			});
			// Keep the complete ordered list, including empty group positions.
			const layout = i => shared(pls, 'layouts', list[i], () => device.createPipelineLayout({
				bindGroupLayouts: g.layouts[i].map(entries =>
					shared(groups, 'groups', key(entries), () => device.createBindGroupLayout({ entries })))
			}));
			const issue = ({
				d,
				stages,
				text,
				i
			}) => {
				const began = reuse && performance.now();
				const desc = {
					...d,
					layout: layout(d.layout)
				};
				for (const k of ['vertex', 'fragment'])
					if (d[k]) {
						const cut = stages[k],
							code = cut ? g.trim[cut.m] : g.modules[d[k].module];
						const module = shared(modules, 'modules', code, () => createModule({
							code
						}));
						desc[k] = {
							...d[k],
							module,
							...cut ? {
								constants: {},
								entryPoint: cut.entryPoint
							} : {}
						};
					}
				const entry = {
					pipeline: null,
					timing: {
						index: -8192 - i,
						requests: 0
					}
				};
				const sample = b.trace ? { index: i, compile: null, first: null } : null;
				const issuedAt = sample && performance.now();
				if (sample) {
					b.trace.rows.push(sample);
					entry.noteFirst = () => {
						if (sample.first === null && b.demanded !== null) sample.first = performance.now() - b.demanded;
					};
				}
				entry.promise = make(desc).then(p => {
					if (sample) sample.compile = performance.now() - issuedAt;
					entry.pipeline = p;
					index.set(text, entry);
					return p
				}, () => null);
				if (reuse) counts.jsMs += performance.now() - began;
				return entry.promise;
			};
			if (m.bounded) {
				// Keep the shared submission limit across cancellations. Count
				// auxiliary jobs separately from destination readiness.
				slots ??= pipelineSlots(device, m, 6);
				// Keep exact descriptors and identities. Spread unusually large stages
				// across compilation opportunities instead of submitting them together.
				// Read only a complete exporter-generated permutation from this
				// digest-verified table. No row may be dropped or duplicated.
				const rank = g.preparationOrder;
				if (Array.isArray(rank) && rank.length === prepared.length &&
						rank.every(i => Number.isSafeInteger(i) && i >= 0 && i < rank.length) &&
						new Set(rank).size === prepared.length) {
					prepared.splice(0, prepared.length, ...rank.map(i => prepared[i]));
					m.ranked = (m.ranked || 0) + rank.length;
				} else if (b.hint) {
					const heavy = [],
						light = [];
					for (const row of prepared) {
						const size = ['vertex', 'fragment'].reduce((n, k) => {
							const id = row.d[k]?.module,
								stage = row.stages[k];
							return n + (stage ? g.trim[stage.m] : g.modules[id] || '').length;
						}, 0);
						(size > 128 * 1024 ? heavy : light).push(row);
					}
					const mixed = [];
					while (heavy.length || light.length) {
						if (heavy.length) mixed.push(heavy.shift());
						if (light.length) mixed.push(...light.splice(0, 2));
					}
					prepared.splice(0, prepared.length, ...mixed);
				}
				b.counts = m;
				if (!await slots(prepared, issue, current, b)) return;
			} else {
				const jobs = [];
				device.pushErrorScope('validation');
				try {
					for (const row of prepared) {
						if (!current()) break;
						jobs.push(issue(row));
						m.issued++;
					}
				} finally {
					jobs.push(device.popErrorScope().then(e => !e, () => false))
				}
				const result = await Promise.all(jobs);
				if (!current() || !result.every(Boolean)) return;
			}
			if (reuse && current()) {
				// Touch on successful group completion only. Keep shared inputs
				// through a detour (such as a speculative return to the forest).
				prior ??= { base: g.base, modules: new Map(), groups: new Map(), layouts: new Map(), units: 0 };
				const remember = (dst, src, limit) => {
					for (const [id, value] of src) {
						if (!dst.delete(id)) prior.units += id.length;
						dst.set(id, value);
					}
					while (dst.size > limit || (dst.size && prior.units > 4 * 1024 * 1024)) {
						const oldest = dst.keys().next().value;
						dst.delete(oldest);
						prior.units -= oldest.length;
					}
				};
				remember(prior.groups, groups, 96);
				remember(prior.layouts, pls, 48);
				remember(prior.modules, modules, 96);
				const history = m.sharedInputs ??= [];
				if (history.length >= 16) history.shift();
				history.push({ name: g.group, ...counts, retainedUnits: prior.units });
			}
			m.complete += index.size;
			const hit = d => {
				if (!allowedLayouts.has(d.layout) || !d.vertex || d.layout === 'auto' ||
					!Object.keys(d).every(k => ['vertex', 'fragment', 'layout', 'primitive', 'multisample', 'depthStencil', 'label']
						.includes(k)) ||
					![d.vertex, d.fragment].every(x => !x || (codes.has(x.module) && allowedShaders.has(x.module)))) return;
				const k = JSON.stringify(canonical(d, v => codes.has(v) ? original(codes.get(v)) : layouts.get(v)));
				return index.get(k);
			};
			hit.covers = code => used.has(code);
			return hit;
		};
	}

	// A profiling hint can change when we prepare a descriptor, never what we return.
	// An asynchronous demand starts its exact job synchronously and then joins the normal
	// prepared map. A synchronous miss stays on the original native path.
	function orderedDemand(env, device, plan, base, pack, canonical, codeIndex, valid, prepare, stats, demandOnly = false) {
		if (!plan || !Object.isFrozen(plan) || !Object.isFrozen(plan.order) || !Array.isArray(plan.order) ||
			!plan.order.length || plan.order.length > 128 || plan.base !== base || !/^[a-f0-9]{64}$/.test(base) ||
			plan.count !== pack.pipelines.length || plan.canvas !== env.navigator.gpu.getPreferredCanvasFormat() ||
			typeof env.requestAnimationFrame !== 'function' || typeof plan.cool !== 'function' ||
			env.__godotWebGPUStartup?.poolSizes?.[0] !== plan.workers || env.__godotXRSession ||
			!valid() || env.document.hidden || pack.pipelines.some(p => p.group)) return;
		const pending = new Map(), indices = new Set();
		for (const i of plan.order) {
			if (!Number.isSafeInteger(i) || i < 0 || i >= pack.pipelines.length || indices.has(i)) return;
			const row = pack.pipelines[i], d = row.desc;
			if (row.kind !== 'render' || !d.vertex || !Number.isInteger(d.layout?.p) ||
				!Array.isArray(pack.pls[d.layout.p]) || !Array.isArray(d.fragment?.targets) || (!d.fragment.targets.length && !d.depthStencil) ||
				!d.fragment.targets.every(t => t && ['rgb10a2unorm','rg11b10ufloat','r16float','rg16float','r32float','rg32float'].includes(t.format))) return;
			const layouts = pack.pls[d.layout.p].map(r => pack.bgls[r.g]);
			if (layouts.some(l => !Array.isArray(l))) return;
			const desc = {...d, layout:'l' + JSON.stringify(canonical(layouts, () => undefined))};
			for (const stage of ['fragment','vertex']) {
				const code = pack.modules[d[stage]?.module?.m];
				if (typeof code !== 'string' || !codeIndex.has(code)) return;
				desc[stage] = {...d[stage],module:'m' + codeIndex.get(code)};
			}
			const key = 'render' + JSON.stringify(canonical(desc, () => undefined));
			if (pending.has(key)) return;
			pending.set(key, i);
			indices.add(i);
		}
		let started = false, stopped = false, last = 0, good = 0;
		stats.followScheduled = pending.size;
		stats.followDemand = stats.followSubmitted = stats.followHeld = 0;
		function stop() {
			stopped = true;
			pending.clear();
			if (env.__godotBeginOrderedDemand === begin) delete env.__godotBeginOrderedDemand;
		}
		function issue(key, demand) {
			if (!pending.has(key) || !valid() || stopped) return;
			const index = pending.get(key);
			pending.delete(key);
			if (demand) stats.followDemand++;
			stats.followSubmitted++;
			const result = prepare(pack.pipelines[index], index);
			if (!pending.size) stop();
			return result;
		}
		function schedule() {
			if (!stopped && pending.size) env.requestAnimationFrame(pump);
		}
		function pump(now) {
			if (stopped || !valid()) return stop();
			const gap = now - last;
			last = now;
			let allowed = false;
			try {
				allowed = !env.document.hidden && !env.__godotXRSession && plan.cool() === true &&
					gap > 0 && gap <= 41 && !env.__godotWebGPUCompilesPending &&
					!env.__godotWebGPUPackPending && !env.__godotWebGPUHoldPending;
			} catch (_) { return stop(); }
			if (!allowed) {
				stats.followHeld++;
				good = 0;
				return schedule();
			}
			if (++good < 3) return schedule();
			good = 0;
			const job = issue(pending.keys().next().value, false);
			Promise.resolve(job).then(schedule, stop);
		}
		function begin(owner) {
			if (started || owner !== device || stopped || !valid()) return;
			started = true;
			schedule();
		}
		// A profile measured through the next transition can omit
		// speculation entirely. Exact asynchronous demand remains active.
		if (!demandOnly) env.__godotBeginOrderedDemand = begin;
		return {has:i => indices.has(i), revealed:() => started, demand:key => issue(key, true), stop};
	}


	// Scheduling is a hint bound to the pack and the recorded first view.
	// Reject the entire hint on any mismatch. Never defer a synchronous
	// dependency, a required prefix entry or an independently named group.
	function initialSchedule(plan, extra, rows) {
		const hint = plan?.schedule;
		if (!hint || !Object.isFrozen(plan) || !Object.isFrozen(hint) || !Array.isArray(hint.deferred) ||
			!Object.isFrozen(hint.deferred) || plan.pack !== extra.pack || plan.renderPlan !== extra.sha ||
			!Number.isSafeInteger(hint.sync) || hint.sync < 1 || hint.sync > 32 ||
			!Number.isSafeInteger(plan.requests) || plan.requests < hint.sync ||
			!Number.isSafeInteger(plan.expected) || plan.expected < plan.requests ||
			plan.expected + hint.deferred.length !== rows.length || hint.deferred.length > 128 ||
			new Set(hint.deferred).size !== hint.deferred.length || rows.some(row => row.group) ||
			!hint.deferred.every(i => Number.isSafeInteger(i) && i >= plan.requests && i < rows.length)) return null;
		return hint;
	}

	// Resolve fixed overrides only for an exporter-produced late-stage table
	// bound to these exact descriptors. Malformed data uses original modules.
	function appendLateTrim(info, late, trim, pack, codes) {
		const table = info?.trim;
		if (!table || !Array.isArray(table.modules) || !Array.isArray(table.stages) ||
			!table.modules.length || table.modules.length > 8 || !table.modules.every(x => typeof x === 'string' && x.length > 0 && x.length <=
				524288) ||
			table.stages.length !== late.entries.length) return false;
		const offset = trim.modules.length;
		const compiled = [];
		const sources = new Set();
		for (const [i, stages] of table.stages.entries()) {
			if (!stages || typeof stages !== 'object' || Array.isArray(stages)) return false;
			const mapped = {};
			for (const [key, stage] of Object.entries(stages)) {
				if (!['vertex', 'fragment'].includes(key) || !stage || !Number.isSafeInteger(stage.m) || stage.m < 0 ||
					stage.m >= table.modules.length || typeof stage.entryPoint !== 'string' || !stage.entryPoint.length ||
					!late.entries[i].desc[key]) return false;
				const index = late.entries[i].desc[key].module.m - pack.modules.length;
				if (index < 0 || index >= late.modules.length) return false;
				mapped[key] = {
					m: offset + stage.m,
					entryPoint: stage.entryPoint
				};
				sources.add(late.modules[index]);
			}
			compiled.push(mapped);
		}
		trim.modules.push(...table.modules);
		for (const code of sources) codes.add(code);
		compiled.forEach((stages, i) => {
			trim.pipelines[-4096 - i] = stages
		});
		return true;
	}

	function waitForInitial() {
		const stats = window['__godotWebGPUPackStats'];
		const rows = window['__godotWebGPUPipelineTimings'];
		const count = stats?.initialCount;
		if (!count || !Array.isArray(rows) || stats.overlap_status !== 'verified') return;
		const required = rows.filter(row => row.index >= 0 && row.index < count);
		if (required.length !== count || new Set(required.map(row => row.index)).size !== count) return;
		const start = performance.now();
		return new Promise(resolve => {
			function next() {
				const used = performance.now() - start;
				if (used >= 400 || stats !== window['__godotWebGPUPackStats'] || stats.failed || stats.trim_failed ||
					window['__godotXRSession'] || document.hidden || required.every(row => row.end_ms)) {
					stats.drain_ms = used;
					resolve();
				} else setTimeout(next, 4);
			}
			next();
		});
	}

	function unpack(text) {
		const split = text.indexOf('\n');
		if (split < 0) {

			return;
		}
		const header = JSON.parse(text.slice(0, split));
		// An exporter with the trimming tools adds a third line.
		const second = text.indexOf('\n', split + 1);
		const pack = JSON.parse(text.slice(split + 1, second < 0 ? undefined : second));
		const extra = second < 0 ? null : JSON.parse(text.slice(second + 1));
		return {
			header,
			pack,
			extra,
			text
		};
	}
	// One promise per launch. Device and feature checks stay on the owning device.
	function readBoot(bytes, source) {
		const plan = {
			pack: source.pack,
			sha: source.sha,
			data: source.data
		};
		return bytes.then(async value => {
			const text = new TextDecoder().decode(value);
			const valid = checkExtras(text, plan, window.crypto?.subtle);
			const result = unpack(text);
			return result ? {
				...result,
				plan,
				info: await valid
			} : null;
		}).catch(() => null);
	}

	// Keep XR preparation separate from covered desktop demand tracking.
	// Limit outstanding driver work and spread submissions across the approach.
	// A crossing joins its own batch. Loss, visibility changes or cancellation
	// retire unsent work. An ordinary render request always has its normal fallback.
	function xrBatches(env, owner, groups, prepare, report, alive) {
		// The recording was verified before dispatch. Reuse only successful or
		// still-running rows on this device, never an obsolete readiness result.
		const batches = new Map(), rows = new Map(), running = new Set();
		function issue(index) {
			if (rows.has(index)) return rows.get(index);
			const work = Promise.resolve(prepare(index)).then(Boolean, () => false).then(ok => {
				running.delete(work);
				if (!ok) rows.delete(index);
				return ok;
			});
			rows.set(index, work);
			running.add(work);
			report();
			return work;
		}
		const valid = task => alive() && !task.signal?.aborted && !env.document.hidden &&
			task.session === env.__godotXRSession && (!task.session || task.session.visibilityState === 'visible');
		return function(name, signal, speculative) {
			const indices = groups.get(name);
			const job = { signal, session: env.__godotXRSession, hint: !!speculative };
			if (!indices || !valid(job) || (job.hint && !job.session)) return Promise.resolve(false);
			const active = batches.get(name);
			if (active && valid(active)) {
				if (active.hint && !job.hint) {
					// Demand assumes ownership. Aborting an old hint cannot now
					// cancel a crossing or keep it waiting behind the hint timer.
					active.signal = signal;
					active.hint = false;
					active.wake?.();
					owner.xr_promoted = (owner.xr_promoted || 0) + 1;
				}
				return active.promise;
			}
			const current = () => batches.get(name) === job && valid(job);
			owner.groups_started++;
			job.promise = Promise.resolve().then(async () => {
				const own = [];
				for (const index of indices) {
					while (current() && !rows.has(index)) {
						if (running.size >= 12) {
							await Promise.race(running);
							continue;
						}
						// Never wait on the completion of another group. A hint
						// yields its next submission slot to an urgent crossing.
						if (job.hint && Array.from(batches.values()).some(b => !b.hint && !b.finished && valid(b))) {
							await pause();
							continue;
						}
						break;
					}
					if (!current()) return false;
					const fresh = !rows.has(index);
					own.push(issue(index));
					if (fresh && job.hint && index !== indices[indices.length - 1]) await pause();
				}
				const results = await Promise.all(own);
				return current() && results.every(Boolean);
			}).catch(() => false).then(ok => {
				job.finished = true;
				if (!ok && batches.get(name) === job) batches.delete(name);
				return ok;
			});
			function pause() {
				return new Promise(resolve => {
					job.wake = () => {
						clearTimeout(timer);
						delete job.wake;
						resolve();
					};
					const timer = setTimeout(job.wake, 12);
				});
			}
			batches.set(name, job);
			return job.promise;
		};
	}

	// A different vertex fetch layout can require another render pipeline
	// while using exactly the same shader programs. Reuse only the export's
	// specialization recipe. WebGPU validates each new pipeline separately.
	function coveredSpecializations(pack, trim, covered) {
		const empty = [];
		if (!covered.length || !Array.isArray(trim?.pipelines) || !Array.isArray(trim.modules)) return empty;
		const key = entry => {
			const d = entry?.desc;
			if (entry?.kind !== 'render' || !d?.vertex || !d.fragment || !Array.isArray(d.vertex.buffers) ||
					!Number.isInteger(d.layout?.p)) return null;
			const vertex = { ...d.vertex, buffers: undefined };
			return JSON.stringify(canonical({ ...d, vertex }, () => undefined));
		};
		const recipes = new Map();
		for (let i = 0; i < pack.pipelines.length; i++) {
			const stages = trim.pipelines[i];
			if (!stages || !stages.vertex || !stages.fragment || Object.keys(stages).length !== 2) continue;
			if (![stages.vertex, stages.fragment].every(stage =>
					Number.isSafeInteger(stage.m) && stage.m >= 0 && typeof trim.modules[stage.m] === 'string' &&
					trim.modules[stage.m].length && typeof stage.entryPoint === 'string' && stage.entryPoint.length)) continue;
			const id = key(pack.pipelines[i]);
			if (id === null) continue;
			// A conflicting recording cannot authorize either recipe.
			const prior = recipes.get(id);
			if (!prior && !recipes.has(id)) recipes.set(id, stages);
			else if (prior && ['vertex', 'fragment'].some(k => prior[k].m !== stages[k].m ||
					prior[k].entryPoint !== stages[k].entryPoint)) recipes.set(id, null);
		}
		return covered.map(entry => recipes.get(key(entry)) || null);
	}

	// Optional startup-only descriptors. Use the same shader modules, explicit
	// layouts and exact demand lookup as the original verified desktop pack.
	// Never modify the base manifest, ordinary ordinals, XR pack or group pins.
	// Additional exporter-generated fragment specializations for a verified
	// repeat launch. Bind to the original pack AND the ordered covered rows.
	// Never mutate the base pack or replace a stage it already specialized.
	async function repeatFragments(env, pack, trim, covered, recipes, plan) {
		const extra = plan?.['fragments'];
		const source = extra?.['data'];
		const digest = extra?.['sha'];
		if (!covered.length || !env['__godotWebGPUStartup']?.['launchWorker'] ||
				typeof source !== 'string' || !source.length || source.length > 524288 ||
				typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
				!Array.isArray(trim?.modules) || !Array.isArray(trim.pipelines)) return null;
		try {
			const bytes = await env.crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
			if (Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, '0')).join('') !== digest ||
					env['__godotCoveredDemand'] !== plan || plan.fragments !== extra ||
					extra.data !== source || extra.sha !== digest) return null;
			const data = JSON.parse(source);
			const size = pack.pipelines.length;
			if (data.v !== 1 || data.covered !== plan.sha || data.count !== size ||
					!Array.isArray(data.modules) || !data.modules.length || data.modules.length > 16 ||
					!data.modules.every(code => typeof code === 'string' && code.length > 0) ||
					!Array.isArray(data.rows) || !data.rows.length || data.rows.length > 16) return null;
			const pipelines = trim.pipelines.slice(0, size);
			const stages = recipes.slice();
			const ids = new Set();
			const codes = new Set();
			for (const row of data.rows) {
				const i = row.index;
				if (!Number.isSafeInteger(i) || i < 0 || i >= size + covered.length || ids.has(i) ||
						!Number.isSafeInteger(row.m) || row.m < 0 || row.m >= data.modules.length ||
						typeof row.entryPoint !== 'string' || !row.entryPoint.length) return null;
				const entry = i < size ? pack.pipelines[i] : covered[i - size];
				const prior = i < size ? pipelines[i] : stages[i - size];
				const frag = entry?.desc?.fragment;
				if (prior?.fragment || entry?.kind !== 'render' || !frag || frag.entryPoint !== 'main' ||
						!Number.isSafeInteger(frag.module?.m) || !pack.modules[frag.module.m]) return null;
				ids.add(i);
				codes.add(pack.modules[frag.module.m]);
				const result = { ...prior, fragment: { m: row.m + trim.modules.length, entryPoint: row.entryPoint } };
				if (i < size) pipelines[i] = result;
				else stages[i - size] = result;
			}
			return { table: { ...trim, pipelines, modules: trim.modules.concat(data.modules) }, stages, codes, count: ids.size };
		} catch (_) {
			return null;
		}
	}

	async function coveredDemand(env, device, proof, stats, source, pack, valid, follow) {
		const plan = env['__godotCoveredDemand'], startup = env['__godotWebGPUStartup'];
		const current = () => plan && valid() && env['__godotCoveredDemand'] === plan &&
			env['__godotWebGPUStartup'] === startup && startup?.desktopQueue === true &&
			startup.imageQueueOwner?.has(device) && !env.document.hidden && !env['__godotXRSession'] &&
			!env['__godotReadyPlan'] && proof && !proof.watch && proof.stats === stats &&
			env['__godotWebGPUPackStats'] === stats && env['__godotWebGPUWarmOwners']?.get(device) === proof;
		try {
			if (!current() || !env.crypto?.subtle || typeof plan.data !== 'string' || plan.data.length > 65536 ||
				typeof plan.sha !== 'string' || !/^[0-9a-f]{64}$/.test(plan.sha)) return [];
			const data = plan.data, sha = plan.sha;
			const sum = await env.crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
			if (!current() || data !== plan.data || sha !== plan.sha ||
				Array.from(new Uint8Array(sum), x => x.toString(16).padStart(2, '0')).join('') !== sha) return [];
			const spec = JSON.parse(data);
			if (spec.v !== 1 || spec.base !== source || !/^[a-f0-9]{64}$/.test(source) ||
				spec.count !== pack.pipelines.length || !Array.isArray(spec.rows) ||
				!spec.rows.length || spec.rows.length > 16) return [];
			const seen = new Set(pack.pipelines.map(e => JSON.stringify(canonical(e.desc, () => undefined))));
			for (const row of spec.rows) {
				const d = row.desc;
				if (row.kind !== 'render' || Object.keys(row).length !== 2 || !d?.vertex ||
					!Number.isInteger(d.layout?.p) || !pack.pls[d.layout.p] || Object.keys(d.layout).length !== 1 ||
					!Object.keys(d).every(k => ['vertex','fragment','layout','primitive','multisample','depthStencil'].includes(k))) return [];
				for (const stage of [d.vertex, d.fragment]) {
					if (stage === undefined) continue;
					if (!Number.isInteger(stage.module?.m) || !pack.modules[stage.module.m] ||
						Object.keys(stage.module).length !== 1 || stage.entryPoint !== 'main') return [];
				}
				const key = JSON.stringify(canonical(d, () => undefined));
				if (seen.has(key)) return [];
				seen.add(key);
			}
			// Optional later-use ordinals share the verified base digest.
			// An invalid schedule must not discard valid first-view rows.
			const after = spec.after;
			if (startup['launchWorker'] && follow && after && Array.isArray(after.order) &&
				after.order.length > 0 && after.order.length * 3 <= spec.count &&
				after.canvas === env.navigator?.gpu?.getPreferredCanvasFormat() &&
				Number.isInteger(after.workers) && after.workers > 0 && startup.poolSizes?.[0] === after.workers) {
				follow.order = Object.freeze(after.order);
				follow.demandOnly = after.demandOnly === true;
				follow.workers = after.workers;
				follow.canvas = after.canvas;
			}
			return spec.rows;
		} catch (_) { return []; }
	}

	async function verifiedXRPack(text, digest, subtle) {
		if (!subtle || !/^[a-f0-9]{64}$/.test(digest)) return false;
		const hash = await subtle.digest('SHA-256', new TextEncoder().encode(text));
		return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('') === digest;
	}

	function compile(device, url, compression, download, trackDemand, preflight, xrDigest) {
		let companion = null;
		const manifest = window.__godotRenderGroups;
		const plan = window['__earlyCompute'];
		const extraEnabled = extrasAllowed(new URLSearchParams(window.location.search), trackDemand, plan);
		const latePlan = window['__webgpuFirstRender'];
		const lateQuery = new URLSearchParams(window.location.search);
		const deferGroupModules = lateQuery.get('group_modules') !== '0';
		const overlap = !!(latePlan && trackDemand && device['lost'] && lateQuery.get('ready_overlap') === '1' &&
			lateQuery.get('pack_focus') === '1' && !lateQuery.has('recordpipelines') && !lateQuery.has('notrim'));
		const hasGroups = !!(trackDemand && device.lost && manifest?.v === 1 && manifest.groups &&
			lateQuery.get('group_exact') === '1' && lateQuery.get('pack_groups') === '1' &&
			!lateQuery.has('recordpipelines') && !window.__godotXRSession && window.crypto?.subtle);
		const allowedGroups = (extraEnabled || overlap || hasGroups) && new WeakSet();
		const allowedLayouts = (extraEnabled || overlap || hasGroups) && new WeakSet();
		const allowedShaders = (extraEnabled || overlap || hasGroups) && new WeakSet();
		// This evidence belongs to one explicit pack and one GPUDevice. Never
		// carry it across a loss, a new device, or another preparation.
		delete window['__godotWebGPUPrepareGroup'];
		const proof = trackDemand ? {
			'expected': 0,
			'requested': 0
		} : null;
		if (proof) {
			const owners = new WeakMap();
			owners.set(device, proof);
			window['__godotWebGPUWarmOwners'] = owners;
		} else if (window['__godotWebGPUWarmOwners']) {
			delete window['__godotWebGPUWarmOwners'];
		}
		// The wrappers retain this map for the device's lifetime. A local array
		// referenced only by finished promises can be collected during download.
		const prepared = new Map();
		let motion = null;
		const create = {};
		const stats = {
			'compiled': 0,
			'reused': 0,
			'sync_reused': 0,
			'failed': 0,
			'modules_reused': 0,
			'started_ms': performance.now(),
			'module_call_ms': 0,
			'submit_call_ms': 0,
			'slowest': []
		};
		const timings = [];
		if (proof) {
			proof['stats'] = stats;
		}
		window['__godotWebGPUPackStats'] = stats;
		if (overlap && proof && window['__godotReadyPlan'] && lateQuery.get('verified_frame') === '1' &&
			window['__godotReadyPlan'].pack === latePlan.pack && window['__godotReadyPlan'].renderPlan === latePlan.sha &&
			lateQuery.get('clean_reveal') === '1' && lateQuery.get('stable_cover') === '1' && lateQuery.get('delivery') !== '1' && lateQuery.get(
				'early_compute') !== '1' && !extraEnabled && !window['__godotXRSession']) {
			try {
				coveredFrame(window, device, proof, window['__godotReadyPlan']);
			} catch (_) {}
		}
		window['__godotWebGPUPipelineTimings'] = timings;
		if (window['__godotWebGPUStartup']) {
			// Keep the phone startup record small. Full per-pipeline records
			// are captured separately by the automatic export tooling.
			window['__godotWebGPUStartup']['pipeline_preparation'] = stats;
		}
		let pending = 0;
		let checked = false;
		// A pack recorded before a shader, material or light setting changed
		// compiles pipelines nobody asks for, while the real ones wait behind
		// them. Nothing looks wrong, the start is only seconds longer.
		const checkUse = function() {
			const unused = timings.filter(function(row) {
				return row['requests'] === 0;
			}).length;
			stats['unused'] = unused;
			if (unused < timings.length && unused * 4 >= timings.length) {
				console.warn(
					`WebGPU: the game did not ask for ${unused} of the ${timings.length} pipelines in its pipeline pack, which slows down its start. If shaders, materials or graphics settings changed since, record the pack again (?recordpipelines=fresh).`
					); // eslint-disable-line no-console
			}
		};
		const report = function() {
			window['__godotWebGPUPackPending'] = pending;
			if (pending === 0) {
				stats['finished_ms'] = performance.now();
				if (stats['groups'] && !stats['boot_finished_ms']) {
					stats['boot_finished_ms'] = stats['finished_ms'];
				}
				if (!checked && typeof setTimeout === 'function') {
					checked = true;
					setTimeout(checkUse, 10000);
				}
			}
		};
		const finishTiming = function(row, error) {
			row['end_ms'] = performance.now();
			row['elapsed_ms'] = row['end_ms'] - row['start_ms'];
			if (error) {
				row['error'] = String(error);
			}
			stats['slowest'].push(row);
			stats['slowest'].sort(function(a, b) {
				return b['elapsed_ms'] - a['elapsed_ms'];
			});
			stats['slowest'].length = Math.min(8, stats['slowest'].length);
		};
		const requested = function(entry) {
			if (!proof?.watch && proof?.prefetchMore && entry.timing.index >= proof.followAt) {
				proof.prefetchMore();
			}
			if (entry.timing['requests']++ === 0) {
				// Both optional plans use negative indices. Only original pack demand is coverage.
				if (proof && entry.timing.index >= 0) {
					proof['requested']++;
				}
				entry.timing['first_request_ms'] = performance.now();
			}
		};

		// The engine's side: shader code and layouts by object, so its
		// pipeline requests can be keyed like the pack's, including requests
		// after the download finishes and the pack has already compiled.
		const codes = new WeakMap();
		const layouts = new WeakMap();
		const bglEntries = new WeakMap();
		const reusableModules = new Map();
		let deviceLost = false;
		let codeIndex = new Map();
		const engineRef = function(v) {
			const code = codes.get(v);
			if (code !== undefined) {
				const i = codeIndex.get(code);
				return i === undefined ? '?' : `m${i}`;
			}
			return layouts.get(v);
		};
		const createModule = device['createShaderModule'].bind(device);
		// Shader code the pack replaces with a trimmed version for every
		// pipeline that uses it (see `trimmed` below). The browser would read
		// the full code for nothing, so a stand-in is handed out and the
		// module is only created if a pipeline outside the pack needs it.
		const trimmedCodes = new Set();
		const standIns = new WeakMap();
		const standIn = function(desc, group = false) {
			const object = {
				'label': desc['label'] || '',
				'getCompilationInfo': function() {
					if (group) {
						const held = standIns.get(object);
						held.module ||= createModule(held.desc);
						return held.module['getCompilationInfo']();
					}
					return Promise.resolve({
						'messages': []
					});
				}
			};
			standIns.set(object, {
				desc: desc,
				module: null
			});
			codes.set(object, desc['code']);
			return object;
		};
		// `skip`: stages that get another module anyway.
		const withModules = function(desc, skip) {
			let result = desc;
			['vertex', 'fragment', 'compute'].forEach(function(stage) {
				const held = desc[stage] && !(skip && skip[stage]) && standIns.get(desc[stage]['module']);
				if (held) {
					held.module = held.module || createModule(held.desc);
					result = result === desc ? Object.assign({}, desc) : result;
					result[stage] = Object.assign({}, desc[stage], {
						'module': held.module
					});
				}
			});
			return result;
		};
		device['createShaderModule'] = function(desc) {
			if (desc && trimmedCodes.has(desc['code']) && !deviceLost) {
				const held = standIn(desc);
				if (companion && Object.keys(desc).every(k => k === 'label' || k === 'code')) allowedShaders.add(held);
				return held;
			}
			// Reuse only validated, unnamed modules from this device's pack.
			// Named modules and compilation hints retain their normal API path.
			// In particular, an invalid/pending module must not hide validation
			// errors that belong to the engine's own request/error scope.
			const cached = desc && reusableModules.get(desc['code']);
			if (cached && cached.valid && !deviceLost && cached.module['label'] === '' && (desc['label'] === undefined || desc['label'] === '') &&
				(desc['compilationHints'] === undefined || (Array.isArray(desc['compilationHints']) && desc['compilationHints'].length === 0)) &&
				Object.keys(desc).every(function(key) {
					return key === 'code' || key === 'label' || key === 'compilationHints';
				})) {
				stats['modules_reused']++;
				if (companion && Object.keys(desc).every(k => k === 'label' || k === 'code')) allowedShaders.add(cached.module);
				return cached.module;
			}
			// The prepared render pipeline already owns its stages. Avoid sending
			// large original WGSL to the driver a second time during a crossing.
			// A different layout, entry point or specialization falls through to
			// withModules, even after the group is evicted. Snapshot input now.
			if (deferGroupModules && companion && !deviceLost && desc && typeof desc.code === 'string' &&
				(desc.label === undefined || desc.label === '') && desc.compilationHints === undefined &&
				Object.keys(desc).every(k => k === 'code' || k === 'label') && companion.covers(desc.code)) {
				const held = standIn({ 'code': desc.code, 'label': desc.label }, true);
				allowedShaders.add(held);
				stats['group_modules_deferred'] = (stats['group_modules_deferred'] || 0) + 1;
				return held;
			}
			const module = createModule(desc);
			codes.set(module, desc['code']);
			if ((extraEnabled || overlap || hasGroups) && Object.keys(desc).every(k => k === 'label' || k === 'code') && !desc.compilationHints)
				allowedShaders.add(module);
			return module;
		};
		wrapMethod(device, 'createBindGroupLayout', function(desc, layout) {
			bglEntries.set(layout, canonical(desc['entries'], engineRef));
			if ((extraEnabled || overlap || hasGroups) && Object.keys(desc).every(k => k === 'label' || k === 'entries') && Array.isArray(desc
					.entries)) allowedGroups.add(layout);
		});
		wrapMethod(device, 'createPipelineLayout', function(desc, layout) {
			if ((extraEnabled || overlap || hasGroups) && exactLayout(desc, allowedGroups)) allowedLayouts.add(layout);
			layouts.set(layout, `l${JSON.stringify(desc['bindGroupLayouts'].map(function (g) {
					return bglEntries.get(g);
				}))}`);
		});
		let ordered = null, exactOffscreen = null;
		const lookup = function(kind, desc, asyncDemand = false) {
			// Auto layouts are exclusive to their pipeline. Only explicitly
			// described, group-equivalent layouts can share prepared objects.
			if (!desc['layout'] || desc['layout'] === 'auto') {
				proof?.watch?.request(kind, null, () => {
					if (desc.layout !== 'auto') throw Error('unsupported');
					for (const e of [desc.compute, desc.vertex, desc.fragment])
						if (e && !codes.has(e.module)) throw Error('untracked auto module');
					return JSON.stringify(canonical(desc, v => codes.get(v)))
				});
				return undefined;
			}
			const key = kind + JSON.stringify(canonical(desc, engineRef));
			if (asyncDemand && ordered && !prepared.has(key)) ordered.demand(key);
			const entry = prepared.get(key);
			if (!entry && kind === 'render' && companion && !proof.watch) {
				const match = companion.lookup(desc);
				if (match) return match;
			}
			proof?.watch?.request(kind, entry, () => {
				if (!allowedLayouts?.has(desc.layout)) throw Error('unknown layout');
				for (const stage of [desc.compute, desc.vertex, desc.fragment]) {
					if (stage && !codes.has(stage.module)) throw Error('unknown shader');
				}
				return JSON.stringify(canonical(desc, v => codes.has(v) ? codes.get(v) : layouts.get(v)));
			});
			if (entry && entry.timing.index <= -4096) {
				if (!overlap || deviceLost || proof.stats !== window['__godotWebGPUPackStats'] ||
					!lateExact(desc, allowedLayouts, allowedShaders)) return undefined;
				stats['overlap_requests']++;
				if (entry.pipeline) stats['overlap_hits']++;
			} else if (entry && entry.timing.index < 0) {
				if (deviceLost || proof.stats !== window['__godotWebGPUPackStats'] ||
					!exactCompute(desc, allowedLayouts, allowedShaders)) return undefined;
				stats['early_requests']++;
			}
			return entry;
		};
		// Demand tracking is disabled on XR, recording and incompatible devices.
		if (proof && new URLSearchParams(window.location.search).get('pack_adopt') === '1') {
			stats['adopted'] = 0;
			stats['adopt_miss'] = 0;
			proof['readyRender'] = function(desc) {
				if (deviceLost || proof['stats'] !== window['__godotWebGPUPackStats']) return null;
				if (motion?.size && !proof.watch && !window.__godotXRSession && lateExact(desc, allowedLayouts, allowedShaders)) {
					const hit = motion.get('render' + JSON.stringify(canonical(desc, engineRef)));
					if (hit) {
						stats.motionHits++;
						return hit;
					}
				}
				// A canvas mismatch cannot certify the base pack. Only a demanded,
				// verified offscreen group or a validated exact post-reveal match can supply it.
				const grouped = !proof['expected'];
				if (grouped && (!companion?.offscreenOnly || proof.watch)) return null;
				const local = grouped && exactOffscreen?.(desc);
				const entry = local || (grouped ? companion.lookup(desc) : lookup('render', desc));
				if (local) stats['followAdopted'] = (stats['followAdopted'] || 0) + 1;
				if (!entry || !entry.pipeline) {
					stats['adopt_miss']++;
					return null;
				}
				requested(entry);
				stats['reused']++;
				stats['adopted']++;
				if (grouped) stats['offscreen_adopted'] = (stats['offscreen_adopted'] || 0) + 1;
				return entry.pipeline;
			};
		}
		['createRenderPipelineAsync', 'createComputePipelineAsync'].forEach(function(name) {
			const orig = device[name].bind(device);
			create[name] = orig;
			const kind = name === 'createRenderPipelineAsync' ? 'render' : 'compute';
			device[name] = function(desc) {
				const entry = lookup(kind, desc, true);
				if (entry) {
					requested(entry);
				}
				return entry ? entry.promise.then(function(pipeline) {
					if (pipeline) {
						stats['reused']++;
						return pipeline;
					}
					return orig(withModules(desc, null)); // A failed preparation must not suppress the engine request.
				}) : orig(withModules(desc, null));
			};
		});
		['createRenderPipeline', 'createComputePipeline'].forEach(function(name) {
			const orig = device[name].bind(device);
			const kind = name === 'createRenderPipeline' ? 'render' : 'compute';
			device[name] = function(desc) {
				const entry = lookup(kind, desc);
				if (entry) {
					requested(entry);
				}
				if (entry && entry.pipeline) {
					stats['reused']++;
					stats['sync_reused']++;
					return entry.pipeline;
				}
				return orig(withModules(desc, null)); // A synchronous request cannot wait for a pending compile.
			};
		});
		if (device['lost']) {
			device['lost'].then(function() {
				deviceLost = true;
				ordered?.stop();
				companion?.shutdown();
				companion = null;
				if (proof) {
					proof['expected'] = 0;
					if (window['__godotWebGPUPackStats'] === stats) {
						delete window['__godotWebGPUPrepareGroup'];
					}
				}
				motion?.clear();
				prepared.clear();
				codeIndex.clear();
				reusableModules.clear();
				trimmedCodes.clear();
			});
		}

		window['__godotWebGPUPackPending'] = -1;
		// The gzip copy the export wrote, decoded here (as the preloader does
		// for the game files); a host serving brotli negotiates it itself.
		const gzip = compression === 'gzip' && typeof DecompressionStream !== 'undefined';
		let ahead = null;
		const text = preflight ? preflight.then(parsed => {
			ahead = parsed;
			return parsed?.text || download(url).then(bytes => new TextDecoder().decode(bytes));
		}) : download ? download(url).then(function(bytes) {
			return new TextDecoder().decode(bytes);
		}) : fetch(gzip ? `${url}.gz` : url).then(function(response) {
			if (!response.ok) {
				return '';
			}
			if (gzip && !response.headers.get('content-encoding')) {
				return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).text();
			}
			return response.text();
		});
		submitted = text.then(async function(text) {
			stats['download_end_ms'] = performance.now();
			if (deviceLost) {
				report();
				return;
			}
			if (xrDigest && (trackDemand || !await verifiedXRPack(text, xrDigest, window.crypto?.subtle) || deviceLost)) {
				stats.xr_status = 'unverified';
				report();
				return;
			}
			const parsed = ahead || unpack(text);
			if (!parsed) {
				report();
				return
			}
			const {
				header,
				pack,
				extra
			} = parsed;
			if (ahead) stats.unpack_ahead = 1;
			if (header['features'].join() !== shaderFeatures(device).join()) {
				console.log(
				'WebGPU: the pipeline pack was recorded on a device with other features; compiling as the game needs instead.'); // eslint-disable-line no-console
				report();
				return;
			}
			const canvas = navigator['gpu']['getPreferredCanvasFormat']();
			if (xrDigest && (header.canvas !== canvas || header.version !== 1)) {
				stats.xr_status = 'incompatible';
				report();
				return;
			}
			let late = null,
				lateInfo = null;
			if (overlap && header.canvas === canvas && pack && extra) {
				const info = ahead && ahead.plan.pack === latePlan.pack && ahead.plan.sha === latePlan.sha && ahead.plan.data === latePlan
					.data ?
					ahead.info : await checkExtras(text, latePlan, window.crypto?.subtle);
				if (deviceLost || window['__godotWebGPUPackStats'] !== stats) return;
				try {
					late = lateLayoutRows(info, header, pack);
					lateInfo = info;
				} catch (_) {
					late = null;
				}
				stats['overlap_status'] = late ? 'verified' : 'ordinary';
				if (!late) proof?.watch?.abort('unverified descriptors');
			}
			// Groups also work without a recorded first frame. Verify the
			// exact pack before trusting its exported companion.
			let groupsVerified = hasGroups && header.canvas === canvas && late && manifest.base === latePlan.pack;
			const offscreenGroups = hasGroups && !xrDigest && header.version === 1 && header.canvas !== canvas &&
				[canvas, header.canvas].every(fmt => ['rgba8unorm', 'bgra8unorm'].includes(fmt)) &&
				lateQuery.get('pack_offscreen_groups') === '1' && lateQuery.get('pack_groups') === '1' &&
				lateQuery.get('gate_prepare') === '1';
			if (hasGroups && (header.canvas === canvas || offscreenGroups) && !groupsVerified && /^[a-f0-9]{64}$/.test(manifest.base)) {
				try {
					const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
					const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
					groupsVerified = hash === manifest.base;
				} catch (_) {
					groupsVerified = false;
				}
				if (deviceLost || window.__godotWebGPUPackStats !== stats) return;
			}
			let added = null;
			if (extraEnabled && header['canvas'] === canvas && pack && extra) {
				const info = await checkExtras(text, plan, window.crypto?.subtle);
				if (deviceLost || window['__godotWebGPUPackStats'] !== stats) return;
				// Optional render entries are appended before compute. Derive the
				// compute offsets against that final prefix without changing the
				// original pack, group ordinals, or the digest inputs.
				try {
					const prefix = late ? {
						modules: pack.modules.concat(late.modules),
						bgls: pack.bgls.concat(late.groups),
						pls: pack.pls.concat(late.layouts),
					} : pack;
					added = extraRows(prefix, info, header);
				} catch (_) {
					added = null;
				}
				stats['early_status'] = added ? 'verified' : 'ordinary';
			}
			codeIndex = new Map(pack['modules'].map(function(code, i) {
				return [code, i];
			}));
			// Pipelines whose shaders the exporter trimmed to what their
			// constants use: the engine asks for the full ones, and gets
			// these. `?notrim` compiles the full ones, for A/B, and so does a
			// recording, which must keep what the engine asks for.
			const search = window.location.search;
			let trim = search.indexOf('notrim') < 0 && search.indexOf('recordpipelines') < 0 ? extra : null;
			if (extra && !trim) {
				console.log(
					'WebGPU: this visit compiles the full shaders, not the trimmed ones, and starts slower (?recordpipelines or ?notrim).'
					); // eslint-disable-line no-console
			}
			if (trim) {
				const full = new Set();
				pack['pipelines'].forEach(function(entry, index) {
					const stages = trim['pipelines'][index] || {};
					['vertex', 'fragment', 'compute'].forEach(function(stage) {
						const state = entry['desc'][stage];
						if (state) {
							(stages[stage] ? trimmedCodes : full).add(pack['modules'][state['module']['m']]);
						}
					});
				});
				full.forEach(function(code) {
					trimmedCodes.delete(code);
				});
			}
			const trimmedModules = [],
				sharedCode = new Map();
			const trimmed = function(desc, stages) {
				const result = Object.assign({}, withModules(desc, stages));
				Object.keys(stages).forEach(function(stage) {
					const i = stages[stage]['m'];
					if (!trimmedModules[i]) {
						const code = trim.modules[i];
						if (!sharedCode.has(code)) sharedCode.set(code, createModule({
							code
						}));
						trimmedModules[i] = sharedCode.get(code);
					}
					result[stage] = Object.assign({}, desc[stage], {
						'module': trimmedModules[i],
						'entryPoint': stages[stage]['entryPoint'],
						'constants': {}
					});
				});
				return result;
			};
			const modules = [];
			const bgls = [];
			const pls = [];
			const module = function(i) {
				if (!modules[i]) {
					const start = performance.now();
					modules[i] = device['createShaderModule']({
						'code': pack['modules'][i]
					});
					stats['module_call_ms'] += performance.now() - start;
					const entry = {
						module: modules[i],
						valid: false
					};
					reusableModules.set(pack['modules'][i], entry);
				}
				return modules[i];
			};
			const bgl = function(i) {
				return bgls[i] || (bgls[i] = device['createBindGroupLayout']({
					'entries': pack['bgls'][i]
				}));
			};
			const pl = function(i) {
				return pls[i] || (pls[i] = device['createPipelineLayout']({
					'bindGroupLayouts': pack['pls'][i].map(function(r) {
						return bgl(r['g']);
					})
				}));
			};
			// Only layout and stage-module members are object references.
			// Shader constants named "m" or "p" are ordinary user values.
			const build = function(source) {
				const desc = JSON.parse(JSON.stringify(source));
				if (desc['layout'] && desc['layout']['p'] !== undefined) {
					desc['layout'] = pl(desc['layout']['p']);
				}
				['vertex', 'fragment', 'compute'].forEach(function(stage) {
					if (desc[stage]) {
						desc[stage]['module'] = module(desc[stage]['module']['m']);
					}
				});
				return desc;
			};
			const prepare = function(entry, index, recipe) {
				// Pipelines drawing to the recording's canvas format are of no
				// use on a device with another one.
				const text = JSON.stringify(entry['desc']);
				if (canvas !== header['canvas'] && text.indexOf(`"format":"${header['canvas']}"`) >= 0) {
					return;
				}
				let promise;
				let key;
				const usedModules = [];
				const row = {
					'index': index,
					'kind': entry['kind'],
					'start_ms': performance.now(),
					'requests': 0
				};
				try {
					const desc = build(entry['desc']);
					['vertex', 'fragment', 'compute'].forEach(function(stage) {
						if (desc[stage]) {
							usedModules.push(reusableModules.get(codes.get(desc[stage]['module'])));
						}
					});
					key = entry['kind'] + JSON.stringify(canonical(desc, engineRef));
					if (prepared.has(key)) {
						return;
					}
					row['submitted_ms'] = performance.now();
					const make = create[entry['kind'] === 'render' ? 'createRenderPipelineAsync' : 'createComputePipelineAsync'];
					const stages = recipe === undefined ? trim && trim['pipelines'][index] : recipe;
					if (stages) {
						promise = make(trimmed(desc, stages)).catch(function() {
							stats['trim_failed'] = (stats['trim_failed'] || 0) + 1;
							return make(withModules(desc, null));
						});
					} else {
						promise = make(withModules(desc, null));
					}
					row['submit_call_ms'] = performance.now() - row['submitted_ms'];
					stats['submit_call_ms'] += row['submit_call_ms'];
				} catch (e) {
					timings.push(row);
					finishTiming(row, e);
					stats['failed']++;
					return;
				}
				timings.push(row);
				pending++;
				const cached = {
					pipeline: null,
					promise: null,
					timing: row
				};
				const done = function() {
					pending--;
					report();
				};
				cached.promise = promise.then(function(pipeline) {
					// Successful async pipeline creation validates its shader
					// modules. No extra diagnostics request or blocking wait is
					// needed; unfinished/failed preparations stay on the native path.
					if (!deviceLost) {
						usedModules.forEach(function(moduleEntry) {
							if (moduleEntry) {
								moduleEntry.valid = true;
							}
						});
					}
					usedModules.length = 0;
					finishTiming(row, null);
					cached.pipeline = pipeline;
					stats['compiled']++;
					done();
					return pipeline;
				}, function(error) {
					finishTiming(row, error);
					prepared.delete(key);
					stats['failed']++;
					done();
					return null;
				});
				prepared.set(key, cached);
				return cached.promise;
			};
			// First-bind groups only schedule speculation. A request before its
			// group (or after a failed compile) still follows ordinary demand.
			// Keep the complete descriptor and trim indexing for that fallback.
			const options = proof && !deviceLost && new URLSearchParams(search);
			const sameCanvas = canvas === header['canvas'];
			const xrReplay = !!xrDigest && sameCanvas && header.version === 1 && !deviceLost;
			const groupReplay = xrReplay || (options && options.get('pack_groups') === '1');
			// A named group records later use. On a format mismatch it may
			// schedule only explicit offscreen targets. The pack cannot prove
			// coverage or supply readyRender on this path. Never remap a format.
			const offscreen = groupReplay && !sameCanvas && header['version'] === 1 &&
				options.get('pack_offscreen_groups') === '1' && !options.has('recordpipelines') &&
				[canvas, header['canvas']].every(function(format) {
					return format === 'rgba8unorm' || format === 'bgra8unorm';
				});
			if (offscreen) {
				stats['offscreen_deferred'] = 0;
			}
			const offscreenPass = function(entry) {
				const desc = entry['desc'];
				const layout = desc && desc['layout'];
				if (entry['kind'] !== 'render' || !layout || !Number.isInteger(layout['p']) || !pack['pls'][layout['p']]) {
					return false;
				}
				const targets = desc['fragment'] ? desc['fragment']['targets'] : [];
				if (!Array.isArray(targets) || !targets.length) {
					return Array.isArray(targets) && desc['depthStencil'] &&
						['depth16unorm', 'depth24plus', 'depth24plus-stencil8', 'depth32float', 'depth32float-stencil8'].includes(desc[
							'depthStencil']['format']);
				}
				// Be conservative with unknown formats, sparse and mixed targets.
				return targets.every(function(target) {
					return target && ['rgb10a2unorm', 'rg11b10ufloat', 'r16float', 'rg16float', 'r32float', 'rg32float'].includes(
						target['format']);
				});
			};
			const groups = new Map();
			const planForBoot = window['__godotReadyPlan'];
			const schedule = late && proof?.watch && sameCanvas && trim && groupReplay &&
				initialSchedule(planForBoot, latePlan, pack.pipelines);
			const sentSync = !!schedule;
			if (schedule?.scene_only === true && !window.__godotXRSession && !document.hidden) {
				proof['scenePlan'] = planForBoot;
			}
			if (sentSync) {
				stats.initialCount = schedule.sync;
				for (let i = 0; i < schedule.sync; i++) prepare(pack.pipelines[i], i);
				await Promise.race([device.queue.onSubmittedWorkDone().catch(() => {}), new Promise(resolve => setTimeout(resolve, 18))]);
				if (deviceLost || window.__godotWebGPUPackStats !== stats) return;
			}
			// Submit the long post-fence stage after dispatching the synchronous set. The learned entries keep
			// ordinary compilation, full stage code, exact lookup and error handling.
			if (late && proof && !deviceLost && window['__godotWebGPUPackStats'] === stats) {
				stats['overlap_requests'] = stats['overlap_hits'] = stats['overlap_done'] = stats['overlap_submitted'] = 0;
				if (trim && appendLateTrim(lateInfo, late, trim, pack, trimmedCodes)) stats.postTrimmed = late.entries.length;
				for (const code of late.modules) {
					codeIndex.set(code, pack.modules.length);
					pack.modules.push(code);
				}
				pack.bgls.push(...late.groups);
				pack.pls.push(...late.layouts);
				[...late.entries.keys()].reverse().forEach(n => {
					const entry = late.entries[n];
					const job = prepare(entry, -4096 - n);
					if (job) {
						stats['overlap_submitted']++;
						job.then(pipe => {
							if (pipe && !deviceLost && window['__godotWebGPUPackStats'] === stats) stats['overlap_done']++
						});
					}
				});
			}
			const reserve = schedule ? schedule.deferred : [];
			if (reserve.length && proof.watch) {
				proof.followAt = planForBoot.requests;
				const start = () => {
					if (!proof.prefetchMore || deviceLost || window.__godotXRSession || window.document.hidden ||
						window.__godotWebGPUWarmOwners?.get(device) !== proof || proof.stats !== window.__godotWebGPUPackStats) return;
					delete proof.prefetchMore;
					stats.followStart = performance.now();
					const activePlan = window.__godotReadyPlan;
					const verified = window.__firstFrameStats;
					if (reserve.length > 4 && activePlan?.schedule?.scene_only === true && proof.scenePlan === activePlan &&
							verified?.state === 'verified-visible' && verified.signature === activePlan.signature &&
							verified.pixels === activePlan.pixels && window.__godotWebGPUStartup?.desktopQueue === true &&
							new URLSearchParams(window.location.search).get('pace_follow') === '1') {
						paceFollow(window, reserve, () => !deviceLost && !stats.failed && !stats.trim_failed &&
							!proof.watch && window.__godotReadyPlan === activePlan && window.__firstFrameStats === verified &&
							window.__godotWebGPUWarmOwners?.get(device) === proof && window.__godotWebGPUPackStats === stats,
							i => prepare(pack.pipelines[i], i), report, stats, lateQuery.get('headroom_follow') === '1');
						return;
					}
					const promises = reserve.map(i => prepare(pack.pipelines[i], i));
					report();
					Promise.all(promises).then(p => {
						stats.followEnd = performance.now();
						stats.followCount = p.filter(Boolean).length
					});
				};
				proof.prefetchMore = start;
			}
			if (groupsVerified && offscreenGroups && offscreen && !xrDigest && !extraEnabled &&
				!schedule && !late && !proof?.watch && proof && trim && trackDemand && !deviceLost) {
				const plan = window.__godotOrderedDemand;
				try {
					ordered = orderedDemand(window, device, plan, manifest.base, pack, canonical, codeIndex,
						() => !deviceLost && proof.stats === stats && window.__godotWebGPUPackStats === stats &&
							window.__godotWebGPUWarmOwners?.get(device) === proof && window.__godotOrderedDemand === plan,
						(row, i) => { const work = prepare(row, i); report(); return work; }, stats);
					if (ordered && plan.adopt === true) {
						// Coverage remains unverified for the canvas. Only a fully
						// compiled, identical offscreen descriptor may be adopted.
						exactOffscreen = d => {
							if (!ordered.revealed() || deviceLost || stats.failed || stats.trim_failed ||
								window.__godotWebGPUWarmOwners?.get(device) !== proof ||
								window.__godotOrderedDemand !== plan || window.__godotRenderGroups !== manifest ||
								window.__godotXRSession || !allowedLayouts.has(d.layout) || !d.vertex ||
								!Object.keys(d).every(k => ['vertex','fragment','layout','primitive','multisample','depthStencil','label'].includes(k)) ||
								![d.vertex,d.fragment].every(x => !x || (codes.has(x.module) && allowedShaders.has(x.module)))) return;
							const hit = prepared.get('render' + JSON.stringify(canonical(d, engineRef)));
							const index = hit?.timing?.index;
							if (hit?.pipeline && Number.isSafeInteger(index) && index >= 0 &&
								index < plan.count && offscreenPass(pack.pipelines[index])) return hit;
						};
					}
				} catch (_) { ordered = null; }
			}
			let covered = [];
			if (window['__godotCoveredDemand'] && groupsVerified && sameCanvas && groupReplay &&
				!xrDigest && !late && !ordered && !extraEnabled && !schedule && trim && trackDemand && !proof?.watch) {
				const base = manifest.base;
				const valid = () => !deviceLost && window.__godotRenderGroups === manifest && manifest.base === base;
				const follow = {};
				const plan = window['__godotCoveredDemand'];
				const tag = plan?.sha;
				const original = plan?.data;
				covered = await coveredDemand(window, device, proof, stats, base, pack, valid, follow);
				let recipes = options.has('no_covered_reuse') ? [] : coveredSpecializations(pack, trim, covered);
				const reuse = recipes.filter(Boolean).length;
				const extra = !options.has('no_covered_reuse') && !options.has('no_repeat_fragments') && plan?.fragments ?
						await repeatFragments(window, pack, trim, covered, recipes, plan) : null;
				if (plan !== window['__godotCoveredDemand'] || plan?.sha !== tag || plan?.data !== original ||
						!window['__godotWebGPUStartup']?.imageQueueOwner?.has(device) || window['__godotReadyPlan']) covered = [];
				if (!valid() || window.__godotWebGPUPackStats !== stats || window.__godotXRSession ||
					window.document.hidden || window.__godotWebGPUWarmOwners?.get(device) !== proof) covered = [];
				if (covered.length) {
					stats['coveredDemand'] = covered.length;
					stats['coveredSpecializations'] = reuse;
					if (extra) {
						trim = extra.table;
						recipes = extra.stages;
						stats['repeatFragments'] = extra.count;
						// withModules still materializes any stage needed by a
						// different pipeline or a rejected asynchronous compile.
						for (const code of extra.codes) trimmedCodes.add(code);
					}
					covered.forEach((entry, i) => prepare(entry, pack.pipelines.length + i, recipes[i] || null));
					// The existing ordered loader validates every offscreen
					// descriptor and handles early demand by its original key.
					// The host owns the reveal and the idle-frame predicate.
					const host = window.__godotOrderedDemand;
					if (follow.order && typeof host?.cool === 'function' &&
						!options.has('no_screen_follow') && !window.__godotBeginOrderedDemand) {
						const hint = Object.freeze({ base, count: pack.pipelines.length, ...follow, cool: () => host.cool() });
						try {
							ordered = orderedDemand(window, device, hint, base, pack, canonical, codeIndex,
								() => valid() && window.__godotOrderedDemand === host &&
									window['__godotWebGPUPackStats'] === stats && window.__godotWebGPUWarmOwners?.get(device) === proof,
								(row, i) => {
									const job = prepare(row, i);
									if (job) proof['expected']++;
									report();
									return job;
								}, stats, follow.demandOnly);
							if (ordered) stats['screenFollow'] = follow.order.length;
						} catch (_) { ordered = null; }
					}
				}
			}
			pack['pipelines'].forEach(function(entry, index) {
				if (proof?.prefetchMore && reserve.includes(index)) return;
				if (ordered?.has(index)) return;
				if (sentSync && index < schedule.sync) return;
				const name = entry['group'];
				if (!groupReplay || typeof name !== 'string' || !name.length || name.length > 96 ||
					(!sameCanvas && (!offscreen || !name.trim() || !offscreenPass(entry)))) {
					prepare(entry, index);
					return;
				}
				if (offscreen) {
					stats['offscreen_deferred']++;
				}
				if (!groups.has(name)) {
					groups.set(name, []);
				}
				groups.get(name).push(index);
			});
			if (groups.size) {
				stats['groups'] = groups.size;
				stats['boot_submitted'] = timings.length;
				stats['groups_started'] = 0;
				const batches = new Map();
				window['__godotWebGPUPrepareGroup'] = xrReplay ? xrBatches(window, stats, groups,
					index => prepare(pack['pipelines'][index], index), report,
					() => !deviceLost && window['__godotWebGPUPackStats'] === stats) : function(name) {
					if (deviceLost || window['__godotWebGPUPackStats'] !== stats) {
						return Promise.resolve(false);
					}
					if (batches.has(name)) {
						return batches.get(name);
					}
					const indices = groups.get(name);
					if (!indices) {
						return Promise.resolve(false);
					}
					groups.delete(name);
					stats['groups_started']++;
					const batch = Promise.all(indices.map(function(index) {
						return prepare(pack['pipelines'][index], index);
					})).then(function(results) {
						return !deviceLost && window['__godotWebGPUPackStats'] === stats && results.every(Boolean);
					});
					batches.set(name, batch);
					report();
					return batch;
				};
			}
			if (added && proof && !deviceLost && window['__godotWebGPUPackStats'] === stats) {
				stats['early_submitted'] = 0;
				stats['early_requests'] = 0;
				stats['early_ready'] = 0;
				for (const code of added.modules) {
					codeIndex.set(code, pack.modules.length);
					pack.modules.push(code);
				}
				pack.bgls.push(...added.bgls);
				pack.pls.push(...added.pls);
				added.ready.forEach(function(item, i) {
					const job = prepare(item, -1 - i);
					if (job) {
						stats['early_submitted']++;
						job.then(function(ready) {
							if (ready && !deviceLost) stats['early_ready']++;
						});
					}
				});
			}
			if (proof && !deviceLost && canvas === header['canvas']) {
				proof['expected'] = pack['pipelines'].length - reserve.length + covered.length - (stats['screenFollow'] || 0);
			}
			if (proof && !deviceLost && groupsVerified && groupReplay && (sameCanvas || offscreenGroups) &&
					!stats.groups && !window.__godotXRSession && window.__godotRenderGroups === manifest) {
				companion = installRenderGroups(window, proof, manifest, header, url,
					() => !deviceLost && window.__godotWebGPUWarmOwners?.get(device) === proof,
					buildRenderGroup(device, createModule, create.createRenderPipelineAsync, codes, layouts, allowedLayouts,
						allowedShaders, window['godotShareGroupInputs'] === true),
					lateQuery.get('gate_prepare') === '1', !sameCanvas);
			}
			// Optional movement recordings can introduce new light counts for
			// already resident meshes. Only start after the application reveals
			// the scene. Never change startup accounting or wait on speculation.
			if (groupsVerified && companion && proof?.readyRender && !xrDigest) {
				proof['prepareMotion'] = async (plan) => {
					if (motion || !plan || plan.base !== manifest.base || !Array.isArray(plan.rows) ||
							!plan.rows.length || plan.rows.length > 24) return;
					const valid = () => !deviceLost && !window.__godotXRSession && !window.document.hidden &&
						window.__godotWebGPUWarmOwners?.get(device) === proof &&
						window.__godotWebGPUPackStats === stats && window.__godotRenderGroups === manifest;
					if (!valid() || proof.watch) return;
					motion = new Map();
					stats.motionReady = stats.motionHits = stats.motionFailed = 0;
					// Leave the first prepares and any transition demand alone. A
					// live draw is never behind these jobs in an application queue.
					const busy = () => window.__godotRenderGroupStats?.active ||
						window.__godotWebGPUCompilesPending || window.__godotWebGPUPackPending ||
						window.__godotWebGPUHoldPending;
					try {
						for (const [index, constants] of plan.rows) {
							do {
								await new Promise(resolve => window.requestAnimationFrame(() => window.setTimeout(resolve, 0)));
								if (!valid()) return;
							} while (busy() || window['godotFrameBudget']?.admit('motion', performance.now()) === false);
							const row = pack.pipelines[index];
							if (!Number.isSafeInteger(index) || row?.kind !== 'render' || !constants ||
									!row.desc.fragment?.targets?.length ||
									!offscreenGroup([{ d: { ...row.desc, layout: row.desc.layout?.p } }])) continue;
							const sameKeys = stage => stage?.constants && Object.keys(stage.constants).length === Object.keys(constants).length &&
								Object.keys(constants).every(k => /^\d+$/.test(k) && Object.hasOwn(stage.constants, k) &&
									Number.isSafeInteger(constants[k]) && constants[k] >= 0 && constants[k] <= 0xffffffff);
							if (!sameKeys(row.desc.vertex) || !sameKeys(row.desc.fragment)) continue;
							const desc = build(row.desc);
							desc.vertex.constants = desc.fragment.constants = { ...constants };
							const key = 'render' + JSON.stringify(canonical(desc, engineRef));
							if (motion.has(key) || prepared.has(key)) continue;
							const pipeline = await create.createRenderPipelineAsync(withModules(desc, null));
							if (!valid()) return;
							motion.set(key, pipeline);
							stats.motionReady++;
						}
					} catch (_) {
						stats.motionFailed++;
					}
				};
			}
			report();
		}).catch(function(err) {
			// A late setup error may leave real promises outstanding.
			// Let each one retire its own counter exactly once.
			report();
			console.warn(`WebGPU: could not use the pipeline pack: ${err}`); // eslint-disable-line no-console
		});
		return submitted;
	}

	// Resolves once the pack's pipelines are with the device, or after `limit`
	// milliseconds. The engine keeps the page's thread busy from its start to
	// the first scene, so a pack that is still being unpacked then waits for
	// all of that, and the engine compiles the same pipelines meanwhile.
	function ready(limit) {
		return submitted ? Promise.race([submitted, new Promise(function (resolve) {
			setTimeout(resolve, limit);
		})]) : Promise.resolve();
	}

	return { 'waitForInitial': waitForInitial, 'readBoot':readBoot, 'record': record, 'compile': compile, 'share': share, 'ready': ready };
}());
