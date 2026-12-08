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
 * engine makes while the pack is still compiling the same pipeline waits for
 * that compile: an identical request still running is compiled again.
 *
 * Recording: open the export with ?recordpipelines, play through what should
 * be ready at start, then call __godotWebGPUSavePipelinePack() in the
 * console and add the downloaded webgpu_pipelines.pack to the project. The
 * export ships it next to the game when it was recorded with the same
 * engine build.
 *
 * File format: a JSON header line (engine build, device features, canvas
 * format), then a JSON body (shader code, bind group layouts, pipeline
 * layouts, pipeline descriptors referring to them by index).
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
	function canonical(value, refOf) {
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
			if (k !== 'label' && value[k] !== undefined) {
				out[k] = canonical(value[k], refOf);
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
	function record(device) {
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
					}, function () {});
				} else {
					pipelineEntries.set(result, entry);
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
					const key = JSON.stringify(entry);
					if (!seen.has(key)) {
						seen.add(key);
						pipelines.push(entry);
					}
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
		window['__godotWebGPUSavePipelinePack'] = function () {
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
			const blob = new Blob([JSON.stringify(header), '\n', JSON.stringify(body)], { type: 'application/octet-stream' });
			const link = /** @type {!HTMLAnchorElement} */ (document.createElement('a'));
			link.href = URL.createObjectURL(blob);
			link.download = 'webgpu_pipelines.pack';
			document.body.appendChild(link);
			link.click();
			link.remove();
			return `${pipelines.length} pipelines, ${body['modules'].length} shaders`;
		};
		console.log('WebGPU: recording a pipeline pack; call __godotWebGPUSavePipelinePack() to save it.'); // eslint-disable-line no-console
	}

	// Compiles the pack at `url` on `device` and makes the engine's identical
	// requests wait for those compiles (see the file comment).
	function compile(device, url, compression) {
		const inflight = new Map();
		const keep = [];
		let pending = 0;
		let active = true;
		const report = function () {
			window['__godotWebGPUPackPending'] = pending;
		};

		// The engine's side: shader code and layouts by object, so its
		// pipeline requests can be keyed like the pack's. Only while the pack
		// is compiling.
		const codes = new WeakMap();
		const layouts = new WeakMap();
		const bglEntries = new WeakMap();
		let codeIndex = new Map();
		const engineRef = function (v) {
			const code = codes.get(v);
			if (code !== undefined) {
				const i = codeIndex.get(code);
				return i === undefined ? '?' : `m${i}`;
			}
			return layouts.get(v);
		};
		wrapMethod(device, 'createShaderModule', function (desc, module) {
			if (active) {
				codes.set(module, desc['code']);
			}
		});
		wrapMethod(device, 'createBindGroupLayout', function (desc, layout) {
			if (active) {
				bglEntries.set(layout, canonical(desc['entries'], engineRef));
			}
		});
		wrapMethod(device, 'createPipelineLayout', function (desc, layout) {
			if (active) {
				layouts.set(layout, `l${JSON.stringify(desc['bindGroupLayouts'].map(function (g) {
					return bglEntries.get(g);
				}))}`);
			}
		});
		['createRenderPipelineAsync', 'createComputePipelineAsync'].forEach(function (name) {
			const orig = device[name].bind(device);
			const kind = name === 'createRenderPipelineAsync' ? 'render' : 'compute';
			device[name] = function (desc) {
				if (inflight.size === 0) {
					return orig(desc);
				}
				const wait = inflight.get(kind + JSON.stringify(canonical(desc, engineRef)));
				return wait ? wait.then(function () {
					return orig(desc);
				}) : orig(desc);
			};
		});

		window['__godotWebGPUPackPending'] = -1;
		// The gzip copy the export wrote, decoded here (as the preloader does
		// for the game files); a host serving brotli negotiates it itself.
		const gzip = compression === 'gzip' && typeof DecompressionStream !== 'undefined';
		return fetch(gzip ? `${url}.gz` : url).then(function (response) {
			if (!response.ok) {
				return '';
			}
			if (gzip && !response.headers.get('content-encoding')) {
				return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).text();
			}
			return response.text();
		}).then(function (text) {
			const split = text.indexOf('\n');
			if (split < 0) {
				return;
			}
			const header = JSON.parse(text.slice(0, split));
			const pack = JSON.parse(text.slice(split + 1));
			if (header['features'].join() !== shaderFeatures(device).join()) {
				console.log('WebGPU: the pipeline pack was recorded on a device with other features; compiling as the game needs instead.'); // eslint-disable-line no-console
				return;
			}
			const canvas = navigator['gpu']['getPreferredCanvasFormat']();
			codeIndex = new Map(pack['modules'].map(function (code, i) {
				return [code, i];
			}));
			const modules = [];
			const bgls = [];
			const pls = [];
			const module = function (i) {
				return modules[i] || (modules[i] = device['createShaderModule']({ 'code': pack['modules'][i] }));
			};
			const bgl = function (i) {
				return bgls[i] || (bgls[i] = device['createBindGroupLayout']({ 'entries': pack['bgls'][i] }));
			};
			const pl = function (i) {
				return pls[i] || (pls[i] = device['createPipelineLayout']({ 'bindGroupLayouts': pack['pls'][i].map(function (r) {
					return bgl(r['g']);
				}) }));
			};
			// Pack references to objects for creating, and to keys for
			// matching the engine's requests.
			const build = function (v) {
				if (v === null || typeof v !== 'object') {
					return v;
				}
				if (Array.isArray(v)) {
					return v.map(build);
				}
				if (v['m'] !== undefined) {
					return module(v['m']);
				}
				if (v['p'] !== undefined) {
					return pl(v['p']);
				}
				const out = {};
				Object.keys(v).forEach(function (k) {
					out[k] = build(v[k]);
				});
				return out;
			};
			const packRef = function (v) {
				if (v['m'] !== undefined) {
					return `m${v['m']}`;
				}
				if (v['p'] !== undefined) {
					return `l${JSON.stringify(pack['pls'][v['p']].map(function (r) {
						return pack['bgls'][r['g']];
					}))}`;
				}
				return undefined;
			};
			pack['pipelines'].forEach(function (entry) {
				// Pipelines drawing to the recording's canvas format are of no
				// use on a device with another one.
				const text = JSON.stringify(entry['desc']);
				if (canvas !== header['canvas'] && text.indexOf(`"format":"${header['canvas']}"`) >= 0) {
					return;
				}
				let promise;
				try {
					const desc = build(entry['desc']);
					promise = entry['kind'] === 'render' ? device['createRenderPipelineAsync'](desc) : device['createComputePipelineAsync'](desc);
				} catch (e) {
					return;
				}
				const key = entry['kind'] + JSON.stringify(canonical(entry['desc'], packRef));
				pending++;
				const done = function () {
					inflight.delete(key);
					pending--;
					report();
					if (pending === 0) {
						active = false;
					}
				};
				// The browser reuses a compiled pipeline only while an object
				// for it exists, so the pack keeps its own.
				inflight.set(key, promise.then(function (p) {
					keep.push(p);
					done();
				}, done));
			});
			report();
			if (pending === 0) {
				active = false;
			}
		}).catch(function (err) {
			active = false;
			pending = 0;
			report();
			console.warn(`WebGPU: could not use the pipeline pack: ${err}`); // eslint-disable-line no-console
		});
	}

	return { 'record': record, 'compile': compile };
}());
