/**
 * Projects exported for the Web expose the :js:class:`Engine` class to the JavaScript environment, that allows
 * fine control over the engine's start-up process.
 *
 * This API is built in an asynchronous manner and requires basic understanding
 * of `Promises <https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Using_promises>`__.
 *
 * @module Engine
 * @header Web export JavaScript reference
 */
const Engine = (function () {
	const preloader = new Preloader();

	let loadPromise = null;
	let loadPath = '';
	let initPromise = null;

	// Per-page opt-in for exports sharing the same first scene across presentation
	// modes. The ordinary verifier owns these bytes. No adapter or XR choice here.
	let sceneLead = null;

	function sceneKey(config, file) {
		const parts = config.mainPackParts;
		const size = config.fileSizes?.[file];
		const scene = config.mainPackScene;
		const start = config.mainPackStart;
		const unit = 8 * 1024 * 1024;
		if (!Number.isSafeInteger(size) || size > 128 * 1024 * 1024 || size <= 3 * unit ||
				!Number.isSafeInteger(start) || start < 1 || start > unit ||
				!Number.isSafeInteger(scene) || scene < 2 * unit || scene > size ||
				!Array.isArray(parts) || parts.length !== Math.ceil(size / unit) ||
				!parts.every(h => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h))) return null;
		const url = new URL(file, window.location.href);
		if (url.origin !== window.location.origin || url.username || url.password || url.search || url.hash) return null;
		return JSON.stringify([file, url.href, size, start, scene, parts, window['__godotSceneTail']]);
	}

	function takeSceneLead(config, file, enabled, slots) {
		const job = sceneLead;
		if (!job) return null;
		sceneLead = null;
		clearTimeout(job.timer);
		if (!enabled || config.compression || window['__godotXRSession'] ||
				(slots && slots < 3) || sceneKey(config, file) !== job.key || job.failed) {
			job.worker.terminate();
			return null;
		}
		preloader.observeStream(file, job.status);
		const metrics = window['__godotWebGPUStartup'];
		if (metrics) metrics['sceneLead'] = { start: job.start, adopted: performance.now(), bytes: job.status.loaded, parts: job.parts };
		job.worker.postMessage('resume');
		return job.ready.then(function () {
			preloader.preloadedFiles.push(...job.loader.preloadedFiles);
			preloader.streamed = job.loader.streamed;
			preloader.whole = job.loader.whole;
		}, function (err) {
			// A blocked worker can be retried through the ordinary loader.
			// Integrity and stream failures remain fatal.
			if (!job.blocked) throw err;
			return preloader.preloadStreamed(file, file, config.fileSizes[file], config.mainPackStart,
					config.mainPackScene, config.mainPackParts, slots);
		});
	}

	function prepareSceneLead(config, options) {
		try {
			if (sceneLead || initPromise || !config?.webgpuAdaptiveStartup || !config.webgpuStreamParts ||
					!config.experimentalWebGPU || !config.executable || config.engineRest || config.compression ||
					document.hidden || !window.isSecureContext || !window.crossOriginIsolated || !navigator.gpu ||
					window['__godotXRSession'] || WebSplitEngine.isRecording() ||
					!(navigator.hardwareConcurrency >= 8) || !(navigator.deviceMemory >= 8) ||
					!window.crypto?.subtle || typeof Worker !== 'function' || typeof SharedArrayBuffer !== 'function') return false;
			const conn = navigator.connection;
			const query = new URLSearchParams(window.location.search);
			if (conn?.saveData || conn?.type === 'cellular' || /^(slow-2g|2g|3g)$/.test(conn?.effectiveType) ||
					query.has('recordpipelines') || query.has('no_cached_launch') || query.has('no_scene_lead') ||
					query.has('nostreampack') || query.has('nofirstimages') ||
					(query.has('pack_parts') && query.get('pack_parts') !== '1')) return false;
			const file = config.mainPack || config.executable + '.pck';
			const key = sceneKey(config, file);
			if (!key) return false;
			const count = options?.['parts'] === 1 ? 1 : 2;
			const job = { key, loader: new Preloader(), parts: count, start: performance.now(), failed: false };
			job.ready = job.loader.preloadStreamed(file, file, config.fileSizes[file], config.mainPackStart,
					config.mainPackScene, config.mainPackParts, 3, job);
			if (!job.worker) return false;
			sceneLead = job;
			job.ready.catch(function () { job.failed = true; });
			job.timer = setTimeout(function () {
				if (sceneLead === job) {
					sceneLead = null;
					job.worker.terminate();
				}
			}, 30000);
			return true;
		} catch (_) {
			return false;
		}
	}

	/**
	 * @classdesc The ``Engine`` class provides methods for loading and starting exported projects on the Web. For default export
	 * settings, this is already part of the exported HTML page. To understand practical use of the ``Engine`` class,
	 * see :ref:`Custom HTML page for Web export <doc_customizing_html5_shell>`.
	 *
	 * @description Create a new Engine instance with the given configuration.
	 *
	 * @global
	 * @constructor
	 * @param {?EngineConfig} initConfig The initial config for this instance.
	 */
	function Engine(initConfig) { // eslint-disable-line no-shadow
		this.config = new InternalConfig(initConfig);
		this.rtenv = null;
		this.delivery = null;
		this.deliveryLocked = false;
		if (this.config.experimentalWebGPU && this.config.webgpuAdaptive) {
			this.delivery = WebAdaptive.create(this.config.webgpuAdaptive);
			const initial = this.delivery;
			initial.ready.then((result) => {
				if (this.delivery !== initial || this.deliveryLocked || !this.config.webgpuPrepareDevice ||
						(result !== 'absent' && result !== 'unsupported' && result !== 'screen')) return;
				const flat = Object.assign({}, this.config, { requiresWebXR: false });
				if (canPrepareDevice(flat)) prepareDevice(this, flat);
			});
			return;
		}
		// Start on construction so WASM fetch, feature detection and the
		// application's own loading UI can overlap device acquisition.
		if (this.config.webgpuPrepareDevice && canPrepareDevice(this.config)) {
			prepareDevice(this);
		}
	}

	/**
	 * Load the engine from the specified base path.
	 *
	 * @export
	 * @param {string} basePath Base path of the engine to load.
	 * @param {number=} [size=0] The file size if known.
	 * @return {!Promise} A Promise that resolves once the engine is loaded.
	 *
	 * @function Engine.load
	 */
	Engine.load = function (basePath, size) {
		if (loadPromise == null) {
			loadPath = basePath;
			loadPromise = preloader.loadPromise(`${loadPath}${WebSplitEngine.isRecording() ? '.recorder' : ''}.wasm`, size, true);
			requestAnimationFrame(preloader.animateProgress);
		}
		return loadPromise;
	};

	/**
	 * Unload the engine to free memory.
	 *
	 * This method will be called automatically depending on the configuration. See :js:attr:`unloadAfterInit`.
	 *
	 * @export
	 * @function Engine.unload
	 */
	Engine.unload = function () {
		loadPromise = null;
	};

	/**
	 * Request a WebGPU device ahead of engine start-up (async browser API) and
	 * stash it on the runtime environment; resolves after logging the WebGL
	 * fallback when WebGPU is unavailable.
	 * @ignore
	 */
	// The engine renders immersive WebXR sessions through the WebGPU backend
	// on browsers with the WebXR-WebGPU Binding (XRGPUBinding); others keep
	// the WebGL driver so the project's XR path works everywhere.
	const ENGINE_WEBXR_WEBGPU_SUPPORTED = true;
	// Share of the loading bar the download fills in a WebGPU build.
	const WEBGPU_DOWNLOAD_SHARE = 0.8;
	// How long the start waits for a pipeline pack that is still under way.
	const PIPELINE_PACK_WAIT_MS = 300;

	function usePackParts(config, query) {
		const mode = query.get('pack_parts');
		return config.experimentalWebGPU && !config.requiresWebXR && (mode === '1' || (mode === null && config.webgpuStreamParts));
	}

	function canPrepareDevice(config) {
		return config.experimentalWebGPU && !config.requiresWebXR && typeof window !== 'undefined'
			&& typeof navigator !== 'undefined' && navigator['gpu'] && !window['__godotXRSession']
			&& !document.hidden && !new URLSearchParams(window.location.search).has('recordpipelines');
	}

	// A device belongs to one Engine instance. Expiring an unused request
	// also retires a late resolution. A changed XR mode always requests anew.
	const preparedDevices = new WeakMap();
	function prepareDevice(engine, config = engine.config) {
		const pending = initWebGPUDevice(config);
		preparedDevices.set(engine, pending);
		pending.then((device) => {
			// Do not hand out a device lost before the config was consumed.
			if (device && preparedDevices.get(engine) === pending) {
				const key = new WeakRef(engine);
				device.lost.then(() => {
					const owner = key.deref();
					if (owner && preparedDevices.get(owner) === pending) {
						preparedDevices.delete(owner);
					}
				});
			}
		});
		setTimeout(function () {
			if (preparedDevices.get(engine) === pending) {
				preparedDevices.delete(engine);
				pending.then((device) => device?.destroy());
			}
		}, 3000);
	}

	// startGame can supply the preset as an override. Once either consumer
	// starts, keep manual init/start overrides on the same adapter and pack.
	function selectDelivery(engine) {
		if (!engine.deliveryLocked) {
			const mode = engine.config.experimentalWebGPU && engine.config.webgpuAdaptive;
			if (!mode) {
				engine.delivery = null;
				return null;
			}
			if (engine.delivery?.mode !== mode) engine.delivery = WebAdaptive.create(mode);
			engine.deliveryLocked = true;
		}
		engine.delivery.apply(engine.config);
		return engine.delivery.select(engine.config);
	}

	function takeDevice(engine) {
		const pending = preparedDevices.get(engine);
		if (pending) {
			preparedDevices.delete(engine);
			if (engine.config.webgpuPrepareDevice && canPrepareDevice(engine.config)) {
				return pending;
			}
			pending.then((device) => device?.destroy());
		}
		return initWebGPUDevice(engine.config);
	}

	// Extra startup images are prioritization hints only. The normal PCK verifier
	// and CTEX loader own all data and still decide whether a worker result is usable.
	function orderRecordedImages(env, device, startup, config, query, plan) {
		if (!startup || !plan || !config.experimentalWebGPU || config.requiresWebXR || !device.lost ||
			!env.crypto?.subtle || env.__godotXRSession || startup.recordImages || startup.fallbackDevices ||
			query.has('nofirstimages') || query.has('recordpipelines') || query.get('boot_fast') === '1' ||
			!usePackParts(config, query) || query.get('parallel_images') !== '1' || query.get('first_order') !== '1' ||
			typeof plan.data !== 'string' || plan.data.length > 32768 || !Array.isArray(startup.imageHints)) return;
		const paths = startup.imageHints,
			parts = config.mainPackParts,
			text = plan.data,
			code = plan.sha;
		if (!Array.isArray(parts) || parts.length < 1 || parts.length > 256) return;
		let active = true,
			applied = null;
		const restore = () => {
			active = false;
			if (applied && startup.imageHints === applied) {
				startup.imageHints = paths;
				startup.fallbackDevices?.delete(device)
			}
			env.removeEventListener('pagehide', restore);
		};
		env.addEventListener('pagehide', restore, {
			once: true
		});
		device.lost.then(restore, restore);
		return env.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(bytes => {
			if (Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, '0')).join('') !== code) return;
			const v = JSON.parse(text);
			// A v2 plan is exported only after checking each hinted texture's
			// byte range against the scene boundary. It cannot waive the part
			// verifier, authorize speculative reads or change a file offset.
			const split = v.v === 2 && config.webgpuAdaptiveStartup === true &&
				v.file === (config.mainPack || config.executable + '.pck') &&
				Number.isSafeInteger(v.scene) && v.scene >= config.mainPackStart && v.scene > 0 &&
				v.scene <= v.length && v.scene === config.mainPackScene;
			if ((!split && (v.v !== 1 || config.mainPackScene !== v.length)) || v.length !== config.fileSizes[v.file] ||
				!Array.isArray(v.parts) || parts.length !== v.parts.length || v.parts.length !== Math.ceil(v.length / 8388608) ||
				!v.parts.every((h, i) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h) && h === parts[i]) ||
				!Array.isArray(v.prefix) || (!split && !v.prefix.length) || v.prefix.length > 32 || new Set(v.prefix).size !== v.prefix.length ||
				!v.prefix.every(p => typeof p === 'string' && p.length <= 255 && /^res:\/\/\.godot\/imported\/[A-Za-z0-9_. -]+\.ctex$/.test(
					p) && !p.includes('..') && !paths.includes(p))) return;
			const next = v.prefix.concat(paths);
			if (next.length > 128 || next.join('\n').length >= 16383 || !active || env.__godotXRSession ||
				env.__godotWebGPUStartup !== startup || startup.imageHints !== paths || startup.fallbackDevices ||
				config.mainPackParts !== parts || plan !== env.__godotImageOrder || plan.sha !== code || plan.data !== text) return;
			applied = next;
			startup.imageHints = next;
			startup.firstOrder = {
				prefix: v.prefix.length,
				hints: next.length
			};
			if (!device.features || device.features.has('texture-compression-etc2') || !Array.isArray(v.fallback) ||
				!v.fallback.length || v.fallback.length > 64 || new Set(v.fallback).size !== v.fallback.length ||
				!v.fallback.every(p => typeof p === 'string' && p.length <= 255 &&
					/^res:\/\/\.godot\/imported\/[A-Za-z0-9_. -]+\.etc2\.ctex$/.test(p) && !p.includes('..') && !next.includes(p))) return;
			const all = next.concat(v.fallback);
			if (all.length > 128 || all.join('\n').length >= 16383) return;
			const owners = new WeakSet([device]);
			device.lost.then(() => owners.delete(device));
			startup.fallbackDevices = owners;
			startup.imageHints = applied = all;
			startup.firstOrder.extra = v.fallback.length;
			const info = device.adapterInfo;
			startup.desktopQueue = !!(query.get('desktop_queue') === '1' && query.get('verified_frame') === '1' && env.__godotReadyPlan
				?.parts === parts.length &&
				info && !info.isFallbackAdapter && env.__godotReadyPlan?.profile?.arch === info.architecture &&
				!!info.architecture && env.__godotReadyPlan.blocks?.every((v, i) => v === parts[i]) &&
				navigator.hardwareConcurrency >= 12 && navigator.deviceMemory >= 8 &&
				device.limits.maxBufferSize >= 268435456 && env.crossOriginIsolated);
			// Use the existing bounded 192 MiB image queue on a high-capacity
			// adapter. An image plan never grants a recorded-frame proof.
			const wide = split && !env.document.hidden && !navigator.connection?.saveData &&
				navigator.hardwareConcurrency >= 16 && navigator.deviceMemory >= 8 &&
				config.godotPoolSize === 8 && config.emscriptenPoolSize >= 12 &&
				info && info.architecture && !info.isFallbackAdapter && device.limits.maxBufferSize >= 268435456 &&
				env.crossOriginIsolated && !env.__godotReadyPlan;
			if (wide) {
				startup.desktopQueue = true;
				startup.imageQueueOwner = owners;
			}
			startup.firstOrder.wide = startup.desktopQueue;
		}).catch(() => {});
	}

	// Resolves to the WebGPU device the engine will use, or nothing (WebGL).
	function initWebGPUDevice(config) {
		if (!config.experimentalWebGPU || !navigator['gpu']) {
			if (config.experimentalWebGPU) {
				console.warn('WebGPU is not available in this browser; falling back to WebGL.'); // eslint-disable-line no-console
			}
			return Promise.resolve();
		}
		if (config.requiresWebXR && navigator['xr'] && !(ENGINE_WEBXR_WEBGPU_SUPPORTED && Features.isWebXRWebGPUAvailable())) {
			// A canvas is locked to its first context type, so the driver
			// choice is boot-time only. Some browsers expose the experimental
			// XRGPUBinding a moment after page start; give it a short grace
			// before keeping WebGL for the immersive path, and name what was
			// missing so fallbacks are attributable.
			if (!ENGINE_WEBXR_WEBGPU_SUPPORTED || !navigator['gpu']) {
				console.warn('This browser supports WebXR but cannot render immersive sessions through WebGPU; keeping the WebGL driver.'); // eslint-disable-line no-console
				return Promise.resolve();
			}
			return new Promise(function (resolve) {
				const deadline = Date.now() + (config.webgpuAdaptive ? 100 : 600);
				function poll() {
					if (Features.isWebXRWebGPUAvailable()) {
						resolve(true);
						return;
					}
					if (Date.now() > deadline) {
						resolve(false);
						return;
					}
					setTimeout(poll, 50);
				}
				poll();
			}).then(function (available) {
				if (!available) {
					console.warn('This browser supports WebXR but cannot render immersive sessions through WebGPU; keeping the WebGL driver (gpu:' + ('gpu' in navigator) + ' xr:' + ('xr' in navigator) + ' XRGPUBinding:' + ('XRGPUBinding' in window) + ').'); // eslint-disable-line no-console
					return Promise.resolve();
				}
				return initWebGPUDevice(config);
			});
		}
		// Ask for the discrete GPU. Without a preference the browser is free
		// to pick the power-saving adapter, which on a hybrid-graphics
		// laptop means the integrated chip renders the whole game - a large
		// silent performance loss. XRGPUBinding additionally refuses devices
		// whose adapter was not requested as XR-compatible; both members are
		// harmless where unsupported (unknown members are ignored).
		const adapterOptions = { 'powerPreference': 'high-performance' };
		if (config.requiresWebXR) {
			adapterOptions['xrCompatible'] = true;
		}
		return navigator['gpu']['requestAdapter'](adapterOptions).then(function (adapter) {
			if (!adapter) {
				return null;
			}
			// Request the adapter's own limits for the values the engine's
			// renderer exceeds under the defaults. Storage buffers per stage stay
			// at the core default (8): the scene shaders of every web export are
			// baked for that budget (their compact binding layout), so a larger
			// device budget would select shaders the pack does not carry.
			const requiredLimits = {};
			[
				'maxSampledTexturesPerShaderStage',
				'maxSamplersPerShaderStage',
				'maxUniformBuffersPerShaderStage',
				'maxStorageTexturesPerShaderStage',
				'maxBindingsPerBindGroup',
				'maxStorageBufferBindingSize',
				'maxUniformBufferBindingSize',
				'maxBufferSize',
				'maxColorAttachmentBytesPerSample',
				'maxComputeInvocationsPerWorkgroup',
				'maxComputeWorkgroupSizeX',
				'maxComputeWorkgroupSizeY',
				'maxComputeWorkgroupSizeZ',
				'maxComputeWorkgroupStorageSize',
				'maxInterStageShaderVariables',
			].forEach((name) => {
				if (adapter['limits'] && adapter['limits'][name] !== undefined) {
					requiredLimits[name] = adapter['limits'][name];
				}
			});
			// Float32 textures are unfilterable without this feature; the
			// engine's renderers filter them freely.
			const requiredFeatures = [];
			if (adapter['features'] && adapter['features'].has('float32-filterable')) {
				requiredFeatures.push('float32-filterable');
			}
			// Half-precision shader math: the engine selects its baked FP16
			// shader variants only when the device reports this feature.
			if (adapter['features'] && adapter['features'].has('shader-f16')) {
				requiredFeatures.push('shader-f16');
			}
			// Native wave operations for the clustered light loop; the driver
			// falls back to per-invocation shader variants without it.
			if (adapter['features'] && adapter['features'].has('subgroups')) {
				requiredFeatures.push('subgroups');
			}
			// GPU timing. Without this the engine's per-viewport render-time
			// profiling reads zero on the web. Note browsers quantize the
			// values for security unless launched with developer flags, so
			// they are useful for development rather than on user devices.
			const profileGPU = config.webgpuTimestampQueries !== false || config.requiresWebXR ||
					new URLSearchParams(window.location.search).get('trace_gpu') === '1';
			if (profileGPU && adapter['features'] && adapter['features'].has('timestamp-query')) {
				requiredFeatures.push('timestamp-query');
			}
			// Native texture view swizzles (stable since Chrome 143). With
			// this the engine's swizzled textures (font atlases and other
			// luminance/alpha layouts) keep their real formats instead of
			// being promoted to RGBA8 and expanded texel-by-texel at upload.
			if (adapter['features'] && adapter['features'].has('texture-component-swizzle')) {
				requiredFeatures.push('texture-component-swizzle');
			}
			// Texture format tiers (Chrome 142+). Tier1 adds storage access
			// for rgb10a2 and friends (the compute octmap path); tier2 adds
			// read-write storage for the rgba8/16/32 families (dynamic-object
			// VoxelGI relighting, SDFGI probe integration, compute depth of
			// field). The engine's capability probes select the fallback
			// paths wherever a tier is missing.
			if (adapter['features'] && adapter['features'].has('texture-formats-tier1')) {
				requiredFeatures.push('texture-formats-tier1');
			}
			if (adapter['features'] && adapter['features'].has('texture-formats-tier2')) {
				requiredFeatures.push('texture-formats-tier2');
			}
			// Depth clamping. Renderers that rasterize proxy volumes (the
			// clustered light/decal/probe builder) rely on geometry crossing
			// the near plane being clamped rather than clipped away.
			if (adapter['features'] && adapter['features'].has('depth-clip-control')) {
				requiredFeatures.push('depth-clip-control');
			}
			// Block-compressed textures (desktop GPUs). Without this any
			// VRAM-compressed import (BC6H lightmaps and HDR panoramas most
			// commonly) fails texture creation outright; with it such
			// content uploads at a quarter of the memory and bandwidth of
			// the RGBA fallback.
			if (adapter['features'] && adapter['features'].has('texture-compression-bc')) {
				requiredFeatures.push('texture-compression-bc');
			}
			// Nonzero firstInstance in indirect draws. The renderer's cached
			// render bundles read draw parameters through indirect arguments;
			// without this feature, draws carrying a first instance fall back
			// to literal recording.
			if (adapter['features'] && adapter['features'].has('indirect-first-instance')) {
				requiredFeatures.push('indirect-first-instance');
			}
			// The mobile compressed-texture families. With these, exports
			// carrying ETC2/ASTC imports upload at a quarter of the memory
			// and bandwidth of the RGBA fallback on phone and standalone
			// headset GPUs - the devices where both are scarcest.
			if (adapter['features'] && adapter['features'].has('texture-compression-etc2')) {
				requiredFeatures.push('texture-compression-etc2');
			}
			if (adapter['features'] && adapter['features'].has('texture-compression-astc')) {
				requiredFeatures.push('texture-compression-astc');
			}
			return adapter['requestDevice']({ 'requiredLimits': requiredLimits, 'requiredFeatures': requiredFeatures });
		}).catch(function () {
			return null;
		}).then(function (device) {
			if (!device) {
				console.warn('WebGPU adapter or device request failed; falling back to WebGL.'); // eslint-disable-line no-console
			}
			return device;
		});
	}

	/**
	 * Safe Engine constructor, creates a new prototype for every new instance to avoid prototype pollution.
	 * @ignore
	 * @constructor
	 */
	function SafeEngine(initConfig) {
		const proto = /** @lends Engine.prototype */ {
			/**
			 * Initialize the engine instance. Optionally, pass the base path to the engine to load it,
			 * if it hasn't been loaded yet. See :js:meth:`Engine.load`.
			 *
			 * @export
			 * @param {string=} basePath Base path of the engine to load.
			 * @return {!Promise} A Promise that resolves once the engine is loaded and initialized.
			 */
			init: function (basePath) {
				if (initPromise) {
					return initPromise;
				}
				WebGPUStartup['begin'](this.config.experimentalWebGPU);
				// Frame demand can vary with worker partitioning, even on the same GPU.
				// Capture both settings before starting the WebAssembly worker pool.
				let workerLaunch = false;
				const startupWorkers = window['__godotWebGPUStartup'];
				const delivery = selectDelivery(this);
				if (startupWorkers && this.config.experimentalWebGPU && !delivery && !this.config.requiresWebXR) {
					startupWorkers['poolSizes'] = Object.freeze([this.config.godotPoolSize, this.config.emscriptenPoolSize]);
				}
				preloader.setCompression(this.config.compression);
				if (loadPromise == null) {
					if (!basePath) {
						initPromise = Promise.reject(new Error('A base path must be provided when calling `init` and the engine is not loaded.'));
						return initPromise;
					}
					const file = `${basePath}.wasm`;
					const size = this.config.fileSizes[file];
					const job = this.compileOnWorker && WebGPUStartup['compileLaunch'](file, size);
					if (job) {
						workerLaunch = true;
						if (startupWorkers) {
							startupWorkers['launchWorker'] = true;
							startupWorkers['launchPages'] = this.launchPages || 0;
						}
						loadPath = basePath;
						loadPromise = job.then(module => module || preloader.loadPromise(file, size, true));
						requestAnimationFrame(preloader.animateProgress);
					} else {
						Engine.load(basePath, size);
					}
				}
				const me = this;
				// The device is requested now rather than once the engine has
				// downloaded, so a pipeline pack compiles during the download
				// (see WebGPUPipelinePack).
				let url;
				let aheadPack = null;
				function acquire() {
					if (delivery && startupWorkers && !me.config.requiresWebXR) {
						startupWorkers['poolSizes'] = Object.freeze([me.config.godotPoolSize, me.config.emscriptenPoolSize]);
					}
					const options = new URLSearchParams(window.location.search);
					url = me.config.pipelinePack;
					const plan = window['__webgpuFirstRender'];
					// On a verified repeat launch, unpack the base while the device is
					// pending. Compile still checks format, demand and group digests.
					if (url && !plan && me.cachedLaunch && me.delivery && window['__godotCoveredDemand'] &&
							window['__godotPrefetchCovered'] === true && canPrepareDevice(me.config) &&
							options.get('pack_focus') === '1' && !options.has('notrim')) {
						aheadPack = WebGPUPipelinePack['readBoot'](preloader.fetchFile(url), {});
					}
					if (url && plan && canPrepareDevice(me.config) && options.get('verified_frame') === '1'
							&& options.get('ready_overlap') === '1' && options.get('desktop_queue') === '1'
							&& options.get('pack_focus') === '1' && !options.has('notrim')) {
						aheadPack = WebGPUPipelinePack['readBoot'](preloader.fetchFile(url), plan);
					}
					return takeDevice(me);
				}
				// WASM compilation is independent of the immersive support check.
				const devicePromise = (delivery ? delivery.then(acquire) : acquire()).then(function (device) {
					me.delivery?.device(device);
					WebGPUStartup['mark']('device_ready');
					if (!device && me.config.experimentalWebGPU && navigator['gpu'] && !Features.isWebGLAvailable(2)) {
						// The page leaves this check to the fallback (see
						// Features.getMissingFeatures).
						throw new Error('This browser could start neither WebGPU nor WebGL 2. Check that hardware acceleration is on and that the browser and graphics driver are up to date.');
					}
					if (device) {
						const search = new URLSearchParams(window.location.search);
						const recording = search.has('recordpipelines');
						const preparing = search.get('recordpipelines') === 'prepare' && !!me.config.pipelinePack;
						const startup = window['__godotWebGPUStartup'];
						if (startup && !me.config.requiresWebXR) {
							startup['meshPace'] = !recording && search.get('mesh_pace') === '1';
							if (!recording && search.get('own_pack') === '1' && device['lost']) {
								const owners = new WeakSet([device]);
								startup['packFileDevices'] = owners;
								device['lost'].then(function () { owners.delete(device); });
							}
							if (!recording && search.get('instance_cull') === '1' && device['lost']) {
								const instanceOwners = new WeakSet([device]);
								startup['instanceDevices'] = instanceOwners;
								device['lost'].then(function () { instanceOwners.delete(device); });
							} else if (!recording && search.get('veg_cull') === '1' && device['lost']) {
								const owners = new WeakSet([device]);
								startup['clusterDevices'] = owners;
								device['lost'].then(function () { owners.delete(device); });
							}
							if (!recording && (search.get('first_upload') === '1' || (!search.has('first_upload') && me.config.webgpuInitialUpload)) && device['lost']) {
								const live = new WeakSet([device]);
								startup['uploadDevices'] = live;
								startup['arrayUpload'] = search.get('array_upload') === '1';
								device['lost'].then(function () { live.delete(device); });
							}
							startup['recordImages'] = recording && search.get('record_images') === '1';
							if (!recording && search.get('parallel_images') === '1') {
								startup['imageHints'] = me.config.firstImageHints;
								orderRecordedImages(window, device, startup, me.config, search, window['__godotImageOrder']);
								// The exporter records verified dependency paths in demand order.
								const extra = window['__fallbackPaths'];
								if (search.get('boot_fast') === '1' && device['lost'] && device.features &&
										!device.features.has('texture-compression-etc2') && Array.isArray(extra) &&
										extra.length && extra.length <= 64 && Array.isArray(me.config.firstImageHints)) {
									const live = new WeakSet([device]);
									startup['fallbackDevices'] = live;
									device['lost'].then(function () { live.delete(device); });
									startup['imageHints'] = me.config.firstImageHints.concat(extra);
								}
							}
						}
						WebGPUPipelinePack['share'](device);
						if (recording) {
							// XR crossings also wait for asynchronous scene fallbacks that
							// were created but never bound on the training visit.
							const xrCreated = me.config.requiresWebXR && search.get('recordpipelines') === 'xr';
							WebGPUPipelinePack['record'](device, preparing || xrCreated);
						}
						if (me.config.pipelinePack && (!recording || preparing)) {
							WebGPUPipelinePack['compile'](device, me.config.pipelinePack, me.config.compression, function (url) {
								return preloader.fetchFile(url);
							}, !me.config.requiresWebXR && !recording && search.get('pack_focus') === '1', url === me.config.pipelinePack ? aheadPack : null,
							me.config.requiresWebXR && !recording ? me.config.xrPipelinePackSHA256 : '');
						}
					}
					return device;
				});
				function doInit(promise) {
					// Care! Promise chaining is bogus with old emscripten versions.
					// This caused a regression with the Mono build (which uses an older emscripten version).
					// Make sure to test that when refactoring.
					return new Promise(function (resolve, reject) {
						promise.then(function (response) {
							const cloned = new Response(response.clone().body, { 'headers': [['content-type', 'application/wasm']] });
							Godot(me.config.getModuleConfig(loadPath, cloned)).then(function (module) {
								const paths = me.config.persistentPaths;
								devicePromise.then(function (device) {
									if (device) {
										module['preinitializedWebGPUDevice'] = device;
									}
									return module['initFS'](paths);
								}).then(function (err) {
									me.rtenv = module;
									if (me.config.unloadAfterInit) {
										Engine.unload();
									}
									resolve();
								});
							});
						});
					});
				}
				let onProgress = this.config.onProgress;
				if (typeof onProgress === 'function' && this.config.experimentalWebGPU && navigator['gpu']) {
					// A WebGPU build prepares its shaders after the download,
					// behind a copy of the same loading screen that fills the
					// rest of the bar (see GodotWebGPUHold), so the download
					// reports only the first WEBGPU_DOWNLOAD_SHARE of it.
					const pageProgress = onProgress;
					onProgress = function (current, total) {
						pageProgress(current, total > 0 ? Math.ceil(total / WEBGPU_DOWNLOAD_SHARE) : total);
					};
				}
				preloader.setProgressFunc(onProgress);
				initPromise = this.config.experimentalWebGPU
					? WebGPUStartup['init'](this.config, loadPath, loadPromise, devicePromise, function (response, error) {
						return preloader.recoverResponse(response, error, `${loadPath}${WebSplitEngine.isRecording() ? '.recorder' : ''}.wasm`, me.config.fileSizes[`${loadPath}.wasm`]).then(function (bytes) {
							if (!me.config.unloadAfterInit) {
								// Retain recovered bytes, not the interrupted response,
								// when the caller explicitly requests reusable loading.
								loadPromise = Promise.resolve(new Response(bytes, { 'headers': [['content-type', 'application/wasm']] }));
							}
							return bytes;
						});
					}, function () {
						return me.cachedLaunch?.menuFirst && !me.startRequested && !me.config.requiresWebXR &&
								!window['__godotXRSession'] && !document.hidden;
					}, workerLaunch).then(function (module) {
						me.rtenv = module;
						if (me.config.unloadAfterInit) {
							Engine.unload();
						}
					}).catch(function (error) {
						Engine.unload();
						initPromise = null;
						throw error;
					}) : doInit(loadPromise);
				return initPromise;
			},

			/**
			 * Load a file so it is available in the instance's file system once it runs. Must be called **before** starting the
			 * instance.
			 *
			 * If not provided, the ``path`` is derived from the URL of the loaded file.
			 *
			 * @param {string|!ArrayBuffer} file The file to preload.
			 *
			 * If a ``string`` the file will be loaded from that path.
			 *
			 * If an ``ArrayBuffer`` or a view on one, the buffer will used as the content of the file.
			 *
			 * @export
			 * @param {string=} path Path by which the file will be accessible. Required, if ``file`` is not a string.
			 * @return {!Promise} A Promise that resolves once the file is loaded.
			 */
			preloadFile: function (file, path) {
				preloader.setCompression(this.config.compression);
				const size = typeof (file) == 'string' ? this.config.fileSizes[file] : 0;
				return preloader.preload(file, path, size);
			},

			/**
			 * Preload the main pack, only as far as the engine needs to start
			 * when the export allows it (see mainPackStart).
			 *
			 * @ignore
			 * @param {string} pack
			 * @return {!Promise}
			 */
			preloadMainPack: function (pack) {
				preloader.setCompression(this.config.compression);
				const delivery = selectDelivery(this);
				const load = () => {
					const enable = usePackParts(this.config, new URLSearchParams(window.location.search));
					const parts = enable ? this.config.mainPackParts : null;
					const slots = this.delivery?.requests(Array.isArray(parts) && parts.length > 1);
					return takeSceneLead(this.config, pack, enable, slots) || preloader.preloadStreamed(pack, pack, this.config.fileSizes[pack], this.config.mainPackStart, this.config.mainPackScene, parts, slots);
				};
				return delivery ? delivery.then(load) : load();
			},

			/** Last immersive quality decision, or null on a fixed preset. */
			'getWebFoveationProfile': function () {
				return this.rtenv?.['godotAdaptiveFoveation']?.['read']() || null;
			},

			'getWebDeliveryProfile': function () {
				return this.delivery?.read() || null;
			},

			/**
			 * Start the engine instance using the given override configuration (if any).
			 * :js:meth:`startGame <Engine.prototype.startGame>` can be used in typical cases instead.
			 *
			 * This will initialize the instance if it is not initialized. For manual initialization, see :js:meth:`init <Engine.prototype.init>`.
			 * The engine must be loaded beforehand.
			 *
			 * Fails if a canvas cannot be found on the page, or not specified in the configuration.
			 *
			 * @export
			 * @param {?EngineConfig} override An optional configuration override.
			 * @return {!Promise} A Promise that resolves once the engine started.
			 */
			start: function (override) {
				this.config.update(override);
				if (this.deliveryLocked) this.delivery.apply(this.config);
				const me = this;
				return me.init().then(function () {
					if (WebSplitEngine.first) {
						WebSplitEngine.prepare(me.config);
					}
					// A build without WebGPU needs the whole pack.
					return me.rtenv && !me.rtenv['streamToFS'] ? preloader.whole : null;
				}).then(function () {
					return WebFirstImages.ready();
				}).then(function () {
					return WebGPUPipelinePack['ready'](PIPELINE_PACK_WAIT_MS);
				}).then(function () {
					const startup = window['__godotWebGPUStartup'];
					if (startup?.desktopQueue && me.config.experimentalWebGPU && !me.config.requiresWebXR) {
						return WebGPUPipelinePack['waitForInitial']();
					}
					return undefined;
				}).then(function () {
					if (!me.rtenv) {
						return Promise.reject(new Error('The engine must be initialized before it can be started'));
					}

					let config = {};
					let removeFullscreenListeners = null;
					try {
						config = me.config.getGodotConfig(function () {
							if (removeFullscreenListeners) {
								removeFullscreenListeners();
							}
							me.rtenv?.['godotFrameTrace']?.['stop']('exit');
							me.rtenv = null;
						});
					} catch (e) {
						return Promise.reject(e);
					}
					// start() may override the settings supplied to init().
					const workerState = window['__godotWebGPUStartup'];
					if (workerState?.['poolSizes'] && (workerState['poolSizes'][0] !== config['godotPoolSize'] ||
							workerState['poolSizes'][1] !== me.config.emscriptenPoolSize)) {
						workerState['poolSizes'] = null;
					}
					// Godot configuration.
					me.rtenv['initConfig'](config);

					// Preload GDExtension libraries.
					if (me.config.gdextensionLibs.length > 0 && !me.rtenv['loadDynamicLibrary']) {
						return Promise.reject(new Error('GDExtension libraries are not supported by this engine version. '
							+ 'Enable "Extensions Support" for your export preset and/or build your custom template with "dlink_enabled=yes".'));
					}
					return new Promise(function (resolve, reject) {
						WebGPUStartup['mark']('copy_to_fs_start');
						for (const file of preloader.preloadedFiles) {
							if (file.state && me.rtenv['streamToFS']) {
								me.rtenv['streamToFS'](file.path, file.bytes, file.state);
							} else {
								me.rtenv['copyToFS'](file.path, file.buffer || file.bytes);
							}
						}
						preloader.preloadedFiles.length = 0; // Clear memory
						WebGPUStartup['mark']('copy_to_fs_end');
						WebGPUStartup['mark']('main_start');
						const rest = WebSplitEngine.first && !WebSplitEngine.hasJoined ? WebSplitEngine.join(me.config) : null;
						if (rest && me.rtenv['holdGame']) {
							me.rtenv['holdGame']();
						}
						if (typeof WebFrameTrace !== 'undefined' && me.config.experimentalWebGPU) {
							WebFrameTrace['attach'](window, me.rtenv);
						}
						if (me.config.webgpuAdaptiveFoveation && me.config.requiresWebXR && me.delivery) {
							me.rtenv['godotAdaptiveFoveation'] = WebAdaptive.foveation();
						}
						const args = WebGPUStartup['repeatArguments'](me.config.args, window, me.launchStamp);
						me.rtenv['callMain'](args);
						WebGPUStartup['mark']('main_returned');
						const streamed = preloader.streamed;
						const whole = preloader.whole;
						preloader.streamed = null;
						preloader.whole = null;
						// The engine loads the project once it is whole itself and
						// the main scene's part of the pack is there.
						Promise.all([streamed, rest]).then(async function () {
							// Let queued pipeline callbacks run before the next synchronous
							// scene load. Only the original, covered desktop owns this turn.
							const runtime = me.rtenv;
							const startup = window['__godotWebGPUStartup'];
							const stats = window['__godotWebGPUPackStats'];
							const plan = window['__godotReadyPlan'];
							const device = runtime?.['preinitializedWebGPUDevice'];
							const owner = window['__godotWebGPUWarmOwners']?.get(device);
							if (streamed && !rest && runtime?.['streamedToFS'] && device && me.config.experimentalWebGPU &&
									!me.config.requiresWebXR && !window['__godotXRSession'] && !document.hidden &&
									startup?.desktopQueue === true && owner?.watch && owner.stats === stats &&
									owner.scenePlan === plan && plan?.schedule?.scene_only === true && owner.expected === plan.expected &&
									stats?.overlap_status === 'verified' && !stats.failed && !stats.trim_failed &&
									window['__godotWebGPUPackPending'] > 0 && new URLSearchParams(window.location.search).get('scene_turn') === '1') {
								WebGPUStartup['mark']('scene_turn_start');
								await new Promise(resolve => setTimeout(resolve, 0));
								if (me.rtenv !== runtime || window['__godotWebGPUStartup'] !== startup) {
									throw new Error('Startup changed during scene preparation');
								}
								WebGPUStartup['mark']('scene_turn_end');
							}
							if (streamed) {
								WebGPUStartup['mark']('main_pack_scene');
							}
							if ((streamed || rest) && me.rtenv && me.rtenv['streamedToFS']) {
								me.rtenv['streamedToFS']();
							}
							// It does so in its next frame, which comes before this one.
							return rest ? new Promise(function (loaded) {
								requestAnimationFrame(loaded);
							}) : null;
						}).then(function () {
							if (window['__godotFirstImages']) {
								window['__godotFirstImages']['finish']();
							}
							if (me.rtenv) {
								removeFullscreenListeners = me.config.installFullscreenOnInteraction();
							}
							initPromise = null;
							resolve();
							// These download the pack again, for later visits.
							return whole;
						}).then(function () {
							if (whole) {
								WebGPUStartup['mark']('main_pack_complete');
								const tag = me.launchStamp;
								if (tag && window['__godotImageOrder']?.sha === tag.stamp) {
									try {
										window.localStorage.setItem(tag.key, tag.stamp);
										// Only retain a bounded page count for the current content stamp.
										const size = me.rtenv?.['HEAP8']?.byteLength;
										if (size && window['__godotWebGPUStartup']?.desktopQueue === true) {
											window.localStorage.setItem(tag.key + ':pages', tag.stamp + ':' + Math.min(1792, size / 65536));
										}
									} catch (_) {}
								}
							}
							me.installServiceWorker();
							GodotBackgroundDownload.finish(me.config);
						}).catch(reject);
					});
				}).catch(function (error) {
					if (WebSplitEngine.missed(error)) {
						return new Promise(function () {}); // The page reloads.
					}
					throw error;
				});
			},

			/**
			 * Optional repeat-visit preparation. Only call from a launch page whose
			 * assets may be loaded before the Play gesture. No game loop or XR request.
			 */
			'prepareCachedGame': function (options) {
				// Explicit opt-in for smaller worker pools after a complete, verified
				// visit. Respect the original screen/XR decision and user data policy.
				const compact = options?.['allowCompactPool'] === true &&
						navigator.connection?.type !== 'cellular';
				const me = this;
				const config = me.config;
				if (!me.delivery || !config.experimentalWebGPU || !config.webgpuAdaptiveStartup ||
						!config.webgpuStreamParts || !config.executable || config.engineRest ||
						!Array.isArray(config.mainPackParts) || !config.mainPackParts.length ||
						!window.crossOriginIsolated || !navigator.gpu || me.deliveryLocked || me.cachedLaunch) return;
				const query = new URLSearchParams(window.location.search);
				if (query.has('recordpipelines') || query.has('nofirstimages') || query.has('no_cached_launch')) return;
				const exe = config.executable;
				const pack = config.mainPack || exe + '.pck';
				const stamp = window['__godotImageOrder']?.sha;
				if (!/^[a-f0-9]{64}$/.test(stamp)) return;
				// A content stamp contains no player data. A cache hit on the loader
				// is an additional hint, never a substitute for verifying the pack.
				const script = new URL(exe + '.js', document.baseURI).href;
				const key = 'godot:web:ready:' + script;
				me.launchStamp = { key, stamp };
				try {
					if (window.localStorage.getItem(key) !== stamp) return;
					if (!performance.getEntriesByName(script).some(r => r.transferSize === 0 && r.decodedBodySize > 0)) return;
				} catch (_) { return; }
				const source = me.delivery;
				source.ready.then(function (status) {
					if ((status !== 'absent' && status !== 'unsupported' && status !== 'screen') || me.delivery !== source || me.deliveryLocked ||
							me.startRequested || me.cachedLaunch || window['__godotXRSession'] || document.hidden ||
							!Number.isInteger(navigator.hardwareConcurrency) || navigator.hardwareConcurrency < (compact ? 8 : 16) ||
							!(navigator.deviceMemory >= 8) || navigator.connection?.saveData ||
							/^(slow-2g|2g|3g)$/.test(navigator.connection?.effectiveType) ||
							window['__godotImageOrder']?.sha !== stamp) return;
					// source.ready has confirmed a screen launch above. requiresWebXR
					// still holds the export default until delivery.select resolves.
					me.compileOnWorker = options?.['workerCompile'] === true && config.unloadAfterInit &&
							!config.compression && !WebSplitEngine.isRecording() &&
							navigator.hardwareConcurrency >= 16 && navigator.connection?.type !== 'cellular';
					if (me.compileOnWorker && !query.has('no_launch_reserve')) {
						try {
							const hint = window.localStorage.getItem(key + ':pages');
							if (hint?.startsWith(stamp + ':')) me.launchPages = Number(hint.slice(stamp.length + 1));
						} catch (_) {}
					}
					// Resume the verified lead before scheduling the compiler's
					// worker pool on eligible repeat starts. Both remain required.
					const work = Promise.all(me.compileOnWorker ?
							[me.preloadMainPack(pack), me.init(exe)] : [me.init(exe), me.preloadMainPack(pack)]);
					me.compileOnWorker = false;
					// An early rejection remains observable to startGame.
					work.catch(function () {});
					// Desktop opt-in only. Avoid requesting the entire pthread pool while
					// the menu, browser WASM cache and device are still being prepared.
					const menuFirst = options?.['menuFirst'] === true && navigator.userAgentData?.mobile === false &&
							navigator.connection?.type !== 'cellular' && navigator.hardwareConcurrency >= 16;
					me.cachedLaunch = { exe, pack, stamp, work, parts: config.mainPackParts, menuFirst };
				}).catch(function () {});
			},

			/**
			 * Start the game instance using the given configuration override (if any).
			 *
			 * This will initialize the instance if it is not initialized. For manual initialization, see :js:meth:`init <Engine.prototype.init>`.
			 *
			 * This will load the engine if it is not loaded, and preload the main pck.
			 *
			 * This method expects the initial config (or the override) to have both the :js:attr:`executable` and :js:attr:`mainPack`
			 * properties set (normally done by the editor during export).
			 *
			 * Optional host data can load concurrently with the engine. The promise
			 * must resolve after publishing the data read by the first scene. Keep
			 * it independent of the main loop, which starts only after it resolves.
			 *
			 * @export
			 * @param {?EngineConfig} override An optional configuration override.
			 * @param {Promise=} hostReady Optional prerequisite for the first scene.
			 * @return {!Promise} A Promise that resolves once the game started.
			 */
			startGame: function (override, hostReady) {
				this.startRequested = true;
				this.config.update(override);
				// Add main-pack argument.
				const exe = this.config.executable;
				const pack = this.config.mainPack || `${exe}.pck`;
				this.config.args = ['--main-pack', pack].concat(this.config.args);
				// Start and init with execName as loadPath if not inited. A first
				// visit may hand the large files to a background download before
				// anything is requested (see backgroundDownload).
				const me = this;
				const share = this.config.experimentalWebGPU && navigator['gpu'] ? WEBGPU_DOWNLOAD_SHARE : 1;
				const preparation = GodotBackgroundDownload.prepare(this.config, share).then(function () {
					if (me.config.engineRest && !WebSplitEngine.isRecording()) {
						WebSplitEngine.prepare(me.config).catch(function () {}); // join() tries again.
					}
					if (me.cachedLaunch) {
						const cached = me.cachedLaunch;
						me.cachedLaunch = null;
						if (cached.exe !== exe || cached.pack !== pack || cached.parts !== me.config.mainPackParts ||
								window['__godotImageOrder']?.sha !== cached.stamp) {
							throw new Error('Web export changed during preparation. Reload the page.');
						}
						return cached.work;
					}
					return Promise.all([
						me.init(exe),
						me.preloadMainPack(pack),
					]);
				});
				const ready = hostReady == null ? preparation : Promise.all([preparation, hostReady]);
				return ready.then(function () {
					return me.start.apply(me);
				});
			},

			/**
			 * Create a file at the specified ``path`` with the passed as ``buffer`` in the instance's file system.
			 *
			 * @export
			 * @param {string} path The location where the file will be created.
			 * @param {!ArrayBuffer} buffer The content of the file.
			 */
			copyToFS: function (path, buffer) {
				if (this.rtenv == null) {
					throw new Error('Engine must be inited before copying files');
				}
				this.rtenv['copyToFS'](path, buffer);
			},

			/**
			 * Request that the current instance quit.
			 *
			 * This is akin the user pressing the close button in the window manager, and will
			 * have no effect if the engine has crashed, or is stuck in a loop.
			 *
			 * @export
			 */
			requestQuit: function () {
				if (this.rtenv) {
					this.rtenv['request_quit']();
				}
			},

			/**
			 * Forcibly exit the current instance.
			 *
			 * This is akin to terminating the process on a regular OS, and *may* be able to terminate
			 * the engine and free resources even if the engine has crashed, or is stuck in a loop.
			 *
			 * @export
			 */
			forceQuit: function () {
				if (this.rtenv) {
					this.rtenv['force_quit']();
				}
			},

			/**
			 * Editor-Only.
			 *
			 * Adds a new EditorDebuggerSession connected via the given port.
			 *
			 * @export
			 * @param {!MessagePort} port The port used for the debugger session.
			 */
			addDebuggerSession: function (port) {
				if (this.rtenv) {
					this.rtenv['add_debugger_session'](port);
				}
			},

			/**
			 * Install the progressive-web app service worker.
			 *
			 * @export
			 * @return {!Promise} The service worker registration promise.
			 */
			installServiceWorker: function () {
				if (this.config.serviceWorker && 'serviceWorker' in navigator) {
					try {
						return navigator.serviceWorker.register(this.config.serviceWorker);
					} catch (e) {
						return Promise.reject(e);
					}
				}
				return Promise.resolve();
			},
		};

		proto['streamWebGPUMaterial'] = function (serializedPin, limit) {
			return WebGPUTextureStream.material(() => this.rtenv, serializedPin, limit);
		};
		proto['streamWebGPUTexture'] = function (pin, options) {
			return WebGPUTextureStream.open(() => this.rtenv, pin, options);
		};
		Engine.prototype = proto;
		return new Engine(initConfig);
	}

	// Closure compiler exported static methods.
	SafeEngine['prepareSceneLead'] = prepareSceneLead;
	SafeEngine['load'] = Engine.load;
	/**
	 * Hint a same-origin shared WASM binary while screen and XR remain undecided.
	 * Optional on launch pages that already start downloading game content.
	 * No device acquisition, runtime, threads, or pack reads. A miss is harmless.
	 */
	SafeEngine['preloadLaunchBinary'] = function (config) {
		try {
			if (!config?.experimentalWebGPU || !config.webgpuAdaptiveStartup || !config.executable ||
					config.engineRest || document.hidden || !window.isSecureContext || !window.crossOriginIsolated ||
					!navigator.gpu || window['__godotXRSession'] || WebSplitEngine.isRecording()) return false;
			const connection = navigator.connection;
			if (connection?.saveData || connection?.type === 'cellular' ||
					/^(slow-2g|2g|3g)$/.test(connection?.effectiveType)) return false;
			const query = new URLSearchParams(window.location.search);
			if (query.has('recordpipelines') || query.has('no_cached_launch') || query.has('no_binary_hint')) return false;
			const file = config.executable + '.wasm';
			if (!(config.fileSizes?.[file] > 0)) return false;
			const url = new URL(file, document.baseURI);
			if (url.origin !== window.location.origin || url.search || url.hash || url.username || url.password) return false;
			if (document.querySelector('link[data-godot-launch-binary]')) return false;
			const link = document.createElement('link');
			if (!link.relList?.supports?.('preload')) return false;
			link.rel = 'preload';
			link.as = 'fetch';
			link.crossOrigin = 'anonymous';
			link.type = 'application/wasm';
			link.href = url.href;
			link.setAttribute('data-godot-launch-binary', '');
			document.head.appendChild(link);
			return true;
		} catch (_) {
			return false;
		}
	};

	SafeEngine['unload'] = Engine.unload;
	SafeEngine['verifyWebGPUZone'] = function (bytes, size, digest, signal) {
		return WebGPUZone.verify(bytes, size, digest, signal);
	};
	SafeEngine['prepareWebGPUGroup'] = function (name, signal, speculative = false) {
		return window['__godotWebGPUPrepareGroup']?.(name, signal, speculative) || Promise.resolve(false);
	};
	// A host with its own transition cover can pause the next speculative
	// fallback until the destination is visible. Return this predicate to
	// godotCoveredScreen only while a verified, joined group owns the cover.
	// Required binds, the existing pending counters and fences stay active.
	SafeEngine['createWebGPUTransitionGuard'] = function (name, count, covered, budgetMs = 500) {
		const group = window['__godotWebGPUPrepareGroup'];
		const check = group?.['isPrepared'];
		if (typeof check !== 'function' || typeof covered !== 'function' ||
				typeof name !== 'string' || !name || !Number.isSafeInteger(count) || count < 1 ||
				!Number.isFinite(budgetMs) || budgetMs <= 0 || budgetMs > 500) return null;
		const start = performance.now();
		let active = true;
		function guard() {
			if (!active) return false;
			try {
				const age = performance.now() - start;
				active = age >= 0 && age < budgetMs && !document.hidden && !window['__godotXRSession'] &&
						group === window['__godotWebGPUPrepareGroup'] && check === group['isPrepared'] &&
						covered() === true && check.call(group, name, count) === true;
			} catch (_) {
				active = false;
			}
			return active;
		}
		return guard() ? guard : null;
	};
	// Only extend a host's optional input recheck when the verified group
	// is ready and a single compile is draining. This cannot authorize entry.
	SafeEngine['canRetryWebGPUTransition'] = function (name, count) {
		if (document.hidden || window['__godotXRSession'] ||
				window['__godotWebGPUCompilesPending'] !== 1 || window['__godotWebGPUPackPending'] !== 0 ||
				(window['__godotWebGPUHoldPending'] ?? 0) !== 0 ||
				typeof name !== 'string' || !name || !Number.isSafeInteger(count) || count < 1) return false;
		try {
			return window['__godotWebGPUPrepareGroup']?.['isPrepared']?.(name, count) === true;
		} catch (_) {
			return false;
		}
	};
	SafeEngine['updateWebGPUApproach'] = function (name, metres, verified, generation) {
		window['__godotWebGPUApproach']?.(name, metres, verified, generation);
	};

	// These remain inert unless the running export opted into frame tracing.
	SafeEngine['getWebFrameTrace'] = function () {
		return typeof WebFrameTrace !== 'undefined' ? WebFrameTrace['read']() : null;
	};
	SafeEngine['getWebInputId'] = function () {
		return typeof WebFrameTrace !== 'undefined' ? WebFrameTrace['inputId']() : null;
	};
	SafeEngine['markWebResponse'] = function (id) {
		return typeof WebFrameTrace !== 'undefined' && WebFrameTrace['response'](id);
	};
	SafeEngine['setWebFramePhase'] = function (phase) {
		if (typeof WebFrameTrace !== 'undefined') WebFrameTrace['phase'](phase);
	};

	// Feature-detection utilities.
	SafeEngine['isWebGLAvailable'] = Features.isWebGLAvailable;
	SafeEngine['isWebGPUAvailable'] = Features.isWebGPUAvailable;
	SafeEngine['isWebXRWebGPUAvailable'] = Features.isWebXRWebGPUAvailable;
	SafeEngine['isFetchAvailable'] = Features.isFetchAvailable;
	SafeEngine['isSecureContext'] = Features.isSecureContext;
	SafeEngine['isCrossOriginIsolated'] = Features.isCrossOriginIsolated;
	SafeEngine['isSharedArrayBufferAvailable'] = Features.isSharedArrayBufferAvailable;
	SafeEngine['isAudioWorkletAvailable'] = Features.isAudioWorkletAvailable;
	SafeEngine['getMissingFeatures'] = Features.getMissingFeatures;

	return SafeEngine;
}());
if (typeof window !== 'undefined') {
	window['Engine'] = Engine;
}
