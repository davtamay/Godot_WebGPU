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
	function compile(device, url, compression, download, trackDemand) {
		// This evidence belongs to one explicit pack and one GPUDevice. Never
		// carry it across a loss, a new device, or another preparation.
		delete window['__godotWebGPUPrepareGroup'];
		const proof = trackDemand ? { 'expected': 0, 'requested': 0 } : null;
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
		const create = {};
		const stats = { 'compiled': 0, 'reused': 0, 'sync_reused': 0, 'failed': 0, 'modules_reused': 0, 'started_ms': performance.now(), 'module_call_ms': 0, 'submit_call_ms': 0, 'slowest': [] };
		const timings = [];
		if (proof) {
			proof['stats'] = stats;
		}
		window['__godotWebGPUPackStats'] = stats;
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
		const checkUse = function () {
			const unused = timings.filter(function (row) {
				return row['requests'] === 0;
			}).length;
			stats['unused'] = unused;
			if (unused < timings.length && unused * 4 >= timings.length) {
				console.warn(`WebGPU: the game did not ask for ${unused} of the ${timings.length} pipelines in its pipeline pack, which slows down its start. If shaders, materials or graphics settings changed since, record the pack again (?recordpipelines=fresh).`); // eslint-disable-line no-console
			}
		};
		const report = function () {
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
		const finishTiming = function (row, error) {
			row['end_ms'] = performance.now();
			row['elapsed_ms'] = row['end_ms'] - row['start_ms'];
			if (error) {
				row['error'] = String(error);
			}
			stats['slowest'].push(row);
			stats['slowest'].sort(function (a, b) { return b['elapsed_ms'] - a['elapsed_ms']; });
			stats['slowest'].length = Math.min(8, stats['slowest'].length);
		};
		const requested = function (entry) {
			if (entry.timing['requests']++ === 0) {
				if (proof) {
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
		const engineRef = function (v) {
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
		const standIn = function (desc) {
			const object = { 'label': desc['label'] || '', 'getCompilationInfo': function () {
				return Promise.resolve({ 'messages': [] });
			} };
			standIns.set(object, { desc: desc, module: null });
			codes.set(object, desc['code']);
			return object;
		};
		// `skip`: stages that get another module anyway.
		const withModules = function (desc, skip) {
			let result = desc;
			['vertex', 'fragment', 'compute'].forEach(function (stage) {
				const held = desc[stage] && !(skip && skip[stage]) && standIns.get(desc[stage]['module']);
				if (held) {
					held.module = held.module || createModule(held.desc);
					result = result === desc ? Object.assign({}, desc) : result;
					result[stage] = Object.assign({}, desc[stage], { 'module': held.module });
				}
			});
			return result;
		};
		device['createShaderModule'] = function (desc) {
			if (desc && trimmedCodes.has(desc['code']) && !deviceLost) {
				return standIn(desc);
			}
			// Reuse only validated, unnamed modules from this device's pack.
			// Named modules and compilation hints retain their normal API path.
			// In particular, an invalid/pending module must not hide validation
			// errors that belong to the engine's own request/error scope.
			const cached = desc && reusableModules.get(desc['code']);
			if (cached && cached.valid && !deviceLost && cached.module['label'] === '' && (desc['label'] === undefined || desc['label'] === '')
					&& (desc['compilationHints'] === undefined || (Array.isArray(desc['compilationHints']) && desc['compilationHints'].length === 0))
					&& Object.keys(desc).every(function (key) { return key === 'code' || key === 'label' || key === 'compilationHints'; })) {
				stats['modules_reused']++;
				return cached.module;
			}
			const module = createModule(desc);
			codes.set(module, desc['code']);
			return module;
		};
		wrapMethod(device, 'createBindGroupLayout', function (desc, layout) {
			bglEntries.set(layout, canonical(desc['entries'], engineRef));
		});
		wrapMethod(device, 'createPipelineLayout', function (desc, layout) {
			layouts.set(layout, `l${JSON.stringify(desc['bindGroupLayouts'].map(function (g) {
				return bglEntries.get(g);
			}))}`);
		});
		const lookup = function (kind, desc) {
			// Auto layouts are exclusive to their pipeline. Only explicitly
			// described, group-equivalent layouts can share prepared objects.
			if (!desc['layout'] || desc['layout'] === 'auto') {
				return undefined;
			}
			return prepared.get(kind + JSON.stringify(canonical(desc, engineRef)));
		};
		// Demand tracking is disabled on XR, recording and incompatible devices.
		if (proof && new URLSearchParams(window.location.search).get('pack_adopt') === '1') {
			stats['adopted'] = 0;
			stats['adopt_miss'] = 0;
			proof['readyRender'] = function (desc) {
				if (deviceLost || !proof['expected'] || proof['stats'] !== window['__godotWebGPUPackStats']) {
					return null;
				}
				const entry = lookup('render', desc);
				if (!entry || !entry.pipeline) {
					stats['adopt_miss']++;
					return null;
				}
				requested(entry);
				stats['reused']++;
				stats['adopted']++;
				return entry.pipeline;
			};
		}
		['createRenderPipelineAsync', 'createComputePipelineAsync'].forEach(function (name) {
			const orig = device[name].bind(device);
			create[name] = orig;
			const kind = name === 'createRenderPipelineAsync' ? 'render' : 'compute';
			device[name] = function (desc) {
				const entry = lookup(kind, desc);
				if (entry) {
					requested(entry);
				}
				return entry ? entry.promise.then(function (pipeline) {
					if (pipeline) {
						stats['reused']++;
						return pipeline;
					}
					return orig(withModules(desc, null)); // A failed preparation must not suppress the engine request.
				}) : orig(withModules(desc, null));
			};
		});
		['createRenderPipeline', 'createComputePipeline'].forEach(function (name) {
			const orig = device[name].bind(device);
			const kind = name === 'createRenderPipeline' ? 'render' : 'compute';
			device[name] = function (desc) {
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
			device['lost'].then(function () {
				deviceLost = true;
				if (proof) {
					proof['expected'] = 0;
					if (window['__godotWebGPUPackStats'] === stats) {
						delete window['__godotWebGPUPrepareGroup'];
					}
				}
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
		const text = download ? download(url).then(function (bytes) {
			return new TextDecoder().decode(bytes);
		}) : fetch(gzip ? `${url}.gz` : url).then(function (response) {
			if (!response.ok) {
				return '';
			}
			if (gzip && !response.headers.get('content-encoding')) {
				return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).text();
			}
			return response.text();
		});
		submitted = text.then(function (text) {
			stats['download_end_ms'] = performance.now();
			if (deviceLost) {
				report();
				return;
			}
			const split = text.indexOf('\n');
			if (split < 0) {
				report();
				return;
			}
			const header = JSON.parse(text.slice(0, split));
			// An exporter with the trimming tools adds a third line.
			const second = text.indexOf('\n', split + 1);
			const pack = JSON.parse(text.slice(split + 1, second < 0 ? undefined : second));
			const extra = second < 0 ? null : JSON.parse(text.slice(second + 1));
			if (header['features'].join() !== shaderFeatures(device).join()) {
				console.log('WebGPU: the pipeline pack was recorded on a device with other features; compiling as the game needs instead.'); // eslint-disable-line no-console
				report();
				return;
			}
			const canvas = navigator['gpu']['getPreferredCanvasFormat']();
			codeIndex = new Map(pack['modules'].map(function (code, i) {
				return [code, i];
			}));
			// Pipelines whose shaders the exporter trimmed to what their
			// constants use: the engine asks for the full ones, and gets
			// these. `?notrim` compiles the full ones, for A/B, and so does a
			// recording, which must keep what the engine asks for.
			const search = window.location.search;
			const trim = search.indexOf('notrim') < 0 && search.indexOf('recordpipelines') < 0 ? extra : null;
			if (extra && !trim) {
				console.log('WebGPU: this visit compiles the full shaders, not the trimmed ones, and starts slower (?recordpipelines or ?notrim).'); // eslint-disable-line no-console
			}
			if (trim) {
				const full = new Set();
				pack['pipelines'].forEach(function (entry, index) {
					const stages = trim['pipelines'][index] || {};
					['vertex', 'fragment', 'compute'].forEach(function (stage) {
						const state = entry['desc'][stage];
						if (state) {
							(stages[stage] ? trimmedCodes : full).add(pack['modules'][state['module']['m']]);
						}
					});
				});
				full.forEach(function (code) {
					trimmedCodes.delete(code);
				});
			}
			const trimmedModules = [];
			const trimmed = function (desc, stages) {
				const result = Object.assign({}, withModules(desc, stages));
				Object.keys(stages).forEach(function (stage) {
					const i = stages[stage]['m'];
					trimmedModules[i] = trimmedModules[i] || createModule({ 'code': trim['modules'][i] });
					result[stage] = Object.assign({}, desc[stage], { 'module': trimmedModules[i], 'entryPoint': stages[stage]['entryPoint'], 'constants': {} });
				});
				return result;
			};
			const modules = [];
			const bgls = [];
			const pls = [];
			const module = function (i) {
				if (!modules[i]) {
					const start = performance.now();
					modules[i] = device['createShaderModule']({ 'code': pack['modules'][i] });
					stats['module_call_ms'] += performance.now() - start;
					const entry = { module: modules[i], valid: false };
					reusableModules.set(pack['modules'][i], entry);
				}
				return modules[i];
			};
			const bgl = function (i) {
				return bgls[i] || (bgls[i] = device['createBindGroupLayout']({ 'entries': pack['bgls'][i] }));
			};
			const pl = function (i) {
				return pls[i] || (pls[i] = device['createPipelineLayout']({ 'bindGroupLayouts': pack['pls'][i].map(function (r) {
					return bgl(r['g']);
				}) }));
			};
			// Only layout and stage-module members are object references.
			// Shader constants named "m" or "p" are ordinary user values.
			const build = function (source) {
				const desc = JSON.parse(JSON.stringify(source));
				if (desc['layout'] && desc['layout']['p'] !== undefined) {
					desc['layout'] = pl(desc['layout']['p']);
				}
				['vertex', 'fragment', 'compute'].forEach(function (stage) {
					if (desc[stage]) {
						desc[stage]['module'] = module(desc[stage]['module']['m']);
					}
				});
				return desc;
			};
			const prepare = function (entry, index) {
				// Pipelines drawing to the recording's canvas format are of no
				// use on a device with another one.
				const text = JSON.stringify(entry['desc']);
				if (canvas !== header['canvas'] && text.indexOf(`"format":"${header['canvas']}"`) >= 0) {
					return;
				}
				let promise;
				let key;
				const usedModules = [];
				const row = { 'index': index, 'kind': entry['kind'], 'start_ms': performance.now(), 'requests': 0 };
				try {
					const desc = build(entry['desc']);
					['vertex', 'fragment', 'compute'].forEach(function (stage) {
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
					if (trim && trim['pipelines'][index]) {
						promise = make(trimmed(desc, trim['pipelines'][index])).catch(function () {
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
				const cached = { pipeline: null, promise: null, timing: row };
				const done = function () {
					pending--;
					report();
				};
				cached.promise = promise.then(function (pipeline) {
					// Successful async pipeline creation validates its shader
					// modules. No extra diagnostics request or blocking wait is
					// needed; unfinished/failed preparations stay on the native path.
					if (!deviceLost) {
						usedModules.forEach(function (moduleEntry) {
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
				}, function (error) {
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
			const groupReplay = options && options.get('pack_groups') === '1';
			const sameCanvas = canvas === header['canvas'];
			// A named group records later use. On a format mismatch it may
			// schedule only explicit offscreen targets. The pack cannot prove
			// coverage or supply readyRender on this path. Never remap a format.
			const offscreen = groupReplay && !sameCanvas && header['version'] === 1
					&& options.get('pack_offscreen_groups') === '1' && !options.has('recordpipelines')
					&& [canvas, header['canvas']].every(function (format) {
						return format === 'rgba8unorm' || format === 'bgra8unorm';
					});
			if (offscreen) {
				stats['offscreen_deferred'] = 0;
			}
			const offscreenPass = function (entry) {
				const desc = entry['desc'];
				const layout = desc && desc['layout'];
				if (entry['kind'] !== 'render' || !layout || !Number.isInteger(layout['p']) || !pack['pls'][layout['p']]) {
					return false;
				}
				const targets = desc['fragment'] ? desc['fragment']['targets'] : [];
				if (!Array.isArray(targets) || !targets.length) {
					return Array.isArray(targets) && desc['depthStencil']
							&& ['depth16unorm', 'depth24plus', 'depth24plus-stencil8', 'depth32float', 'depth32float-stencil8'].includes(desc['depthStencil']['format']);
				}
				// Be conservative with unknown formats, sparse and mixed targets.
				return targets.every(function (target) {
					return target && ['rgb10a2unorm', 'rg11b10ufloat', 'r16float', 'rg16float', 'r32float', 'rg32float'].includes(target['format']);
				});
			};
			const groups = new Map();
			pack['pipelines'].forEach(function (entry, index) {
				const name = entry['group'];
				if (!groupReplay || typeof name !== 'string' || !name.length || name.length > 96
						|| (!sameCanvas && (!offscreen || !name.trim() || !offscreenPass(entry)))) {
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
				window['__godotWebGPUPrepareGroup'] = function (name) {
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
					const batch = Promise.all(indices.map(function (index) {
						return prepare(pack['pipelines'][index], index);
					})).then(function (results) {
						return !deviceLost && window['__godotWebGPUPackStats'] === stats && results.every(Boolean);
					});
					batches.set(name, batch);
					report();
					return batch;
				};
			}
			if (proof && !deviceLost && canvas === header['canvas']) {
				proof['expected'] = pack['pipelines'].length;
			}
			report();
		}).catch(function (err) {
			pending = 0;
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

	return { 'record': record, 'compile': compile, 'share': share, 'ready': ready };
}());
