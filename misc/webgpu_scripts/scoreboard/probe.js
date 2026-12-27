// Counts what a page asks of WebGPU, the same way for every engine. Load it
// before the engine. The scene calls begin(), end() and finish(); the runner
// reads window.scoreboard.
//
// Work is counted, not timed: these numbers are the same on a slow software
// renderer and on a fast GPU, so CI can hold a build to them.
(() => {
	'use strict';

	const zero = () => ({
		calls: 0, // Calls that encode, upload or submit.
		draws: 0, // Draws the GPU gets, those inside render bundles included.
		draws_encoded: 0, // Draws the page encoded, one by one, in the window.
		color_triangles: 0, // In passes with a color attachment.
		depth_triangles: 0, // In the others: shadows, depth prepass.
		indirect_draws: 0, // Those of the draws whose parameters are in a buffer.
		passes: 0,
		submits: 0,
		upload_bytes: 0,
		bind_groups_created: 0,
		buffers_created: 0,
		textures_created: 0,
		pipelines_created: 0,
	});

	const board = window.scoreboard = {
		counting: false,
		done: false,
		errors: [],
		info: {},
		result: null,
		// Staging buffers are taken from a pool that grows while the GPU is busy, so
		// their size depends on the time and not only on the work.
		memory: { buffer_bytes: 0, texture_bytes: 0, staging_bytes: 0 },
	};
	let work = zero();
	let created = 0;

	window.addEventListener('error', (e) => board.errors.push(String(e.message)));
	window.addEventListener('unhandledrejection', (e) => board.errors.push(String(e.reason)));

	// Scenes repeat their warm-up until this many rounds in a row need no new
	// pipeline. One is not enough: Godot holds its last ones back until several
	// frames were quiet, and what engines cache takes a few rounds to fill.
	const QUIET_ROUNDS = 6;
	let quietRounds = 0;
	board.settled = () => {
		const quiet = created === 0 && !(window.__godotWebGPUCompilesPending > 0) && !(window.__godotWebGPUWarmPending > 0);
		created = 0;
		quietRounds = quiet ? quietRounds + 1 : 0;
		return quietRounds >= QUIET_ROUNDS;
	};
	board.unsettle = () => {
		quietRounds = 0;
	};
	board.begin = (info) => {
		Object.assign(board.info, info);
		work = zero();
		board.counting = true;
	};
	// Called at the same point of a frame as begin(), that many frames later.
	board.end = (frames) => {
		board.counting = false;
		const perFrame = {};
		for (const [name, value] of Object.entries(work)) {
			perFrame[name] = Math.round(value / frames * 100) / 100;
		}
		board.result = { frames, per_frame: perFrame, memory: { ...board.memory } };
	};
	// The picture stands still from here on.
	board.finish = () => {
		board.done = true;
	};

	if (!window.GPUDevice) {
		board.errors.push('WebGPU is not available');
		return;
	}

	// Resources have counters of their own.
	const UNCOUNTED = new Set(['createBuffer', 'createTexture', 'destroy']);
	// Calls the original first, so a call that throws is not counted.
	const wrap = (type, name, after) => {
		const proto = window[type]?.prototype;
		const original = proto?.[name];
		if (!original) {
			return;
		}
		proto[name] = function (...args) {
			const value = original.apply(this, args);
			if (board.counting && !UNCOUNTED.has(name)) {
				work.calls += 1;
			}
			after?.call(this, value, args);
			return value;
		};
	};

	// Memory. A resource nobody destroys stays counted, although the browser may
	// free it once it is garbage.
	const sizes = new WeakMap();
	const staging = new WeakSet();
	const TEXEL = { r8: 1, rg8: 2, r16: 2, rgba8: 4, bgra8: 4, rg16: 4, r32: 4, rgb10a2: 4, rg11b10: 4, rgb9e5: 4,
		rgba16: 8, rg32: 8, rgba32: 16, stencil8: 1, depth16: 2, depth24: 4, depth32: 4 };
	const BLOCK_8 = /^(bc1|bc4|etc2-rgb8|eac-r11)/;
	function textureBytes(d) {
		const s = d.size;
		let [w, h, layers] = Array.isArray(s) ? [s[0], s[1] ?? 1, s[2] ?? 1] : [s.width, s.height ?? 1, s.depthOrArrayLayers ?? 1];
		const block = /^(bc|etc2|eac|astc)/.test(d.format);
		const family = d.format.match(/^(depth\d+|stencil8|rgb10a2|rg11b10|rgb9e5|[rgba]+\d+)/)?.[1];
		const texel = block ? (BLOCK_8.test(d.format) ? 8 : 16) : TEXEL[family];
		if (!texel) {
			board.errors.push(`probe.js does not know the size of ${d.format}`);
			return 0;
		}
		const [bw, bh] = block ? (d.format.match(/astc-(\d+)x(\d+)/)?.slice(1).map(Number) ?? [4, 4]) : [1, 1];
		let bytes = 0;
		for (let mip = 0; mip < (d.mipLevelCount ?? 1); mip++) {
			bytes += Math.ceil(w / bw) * Math.ceil(h / bh) * layers * texel;
			w = Math.max(1, w >> 1);
			h = Math.max(1, h >> 1);
			if (d.dimension === '3d') {
				layers = Math.max(1, layers >> 1);
			}
		}
		return bytes * (d.sampleCount ?? 1);
	}
	const track = (kind, resource, bytes) => {
		sizes.set(resource, bytes);
		board.memory[kind] += bytes;
	};
	const untrack = (kind) => function () {
		board.memory[staging.has(this) ? 'staging_bytes' : kind] -= sizes.get(this) ?? 0;
		sizes.delete(this);
	};
	const count = (name) => () => {
		if (name === 'pipelines_created') {
			created += 1;
		}
		if (board.counting) {
			work[name] += 1;
		}
	};
	const upload = (bytes) => {
		if (board.counting) {
			work.upload_bytes += bytes;
		}
	};

	const MAP_WRITE = 2;
	const INDIRECT = 256;
	const parameters = new WeakMap(); // What was written to a buffer of draw parameters.
	wrap('GPUDevice', 'createBuffer', (buffer, [d]) => {
		if (d.usage & MAP_WRITE) {
			staging.add(buffer);
			track('staging_bytes', buffer, d.size);
			return;
		}
		track('buffer_bytes', buffer, d.size);
		count('buffers_created')();
		if (d.mappedAtCreation) {
			upload(d.size);
		}
		if (d.usage & INDIRECT) {
			parameters.set(buffer, new Uint8Array(d.size));
		}
	});
	wrap('GPUDevice', 'createTexture', (texture, [d]) => {
		track('texture_bytes', texture, textureBytes(d));
		count('textures_created')();
	});
	wrap('GPUBuffer', 'destroy', untrack('buffer_bytes'));
	wrap('GPUTexture', 'destroy', untrack('texture_bytes'));
	wrap('GPUQueue', 'writeBuffer', (_, [buffer, at, data, offset, size]) => {
		const element = data.BYTES_PER_ELEMENT ?? 1;
		const skipped = (offset ?? 0) * element;
		const bytes = size !== undefined ? size * element : data.byteLength - skipped;
		upload(bytes);
		parameters.get(buffer)?.set(new Uint8Array(data.buffer ?? data, (data.byteOffset ?? 0) + skipped, bytes), at);
	});
	wrap('GPUQueue', 'writeTexture', (_, [, data]) => upload(data.byteLength));
	wrap('GPUDevice', 'createBindGroup', count('bind_groups_created'));

	// Draws. What a bundle holds is remembered, and added when a pass runs it.
	const strips = new WeakSet();
	const lines = new WeakSet();
	const seePipeline = (pipeline, topology) => {
		if (topology === 'triangle-strip') {
			strips.add(pipeline);
		} else if (topology && topology !== 'triangle-list') {
			lines.add(pipeline);
		}
	};
	wrap('GPUDevice', 'createRenderPipeline', (pipeline, [d]) => {
		seePipeline(pipeline, d.primitive?.topology);
		count('pipelines_created')();
	});
	wrap('GPUDevice', 'createRenderPipelineAsync', (promise, [d]) => {
		promise.then((pipeline) => seePipeline(pipeline, d.primitive?.topology), () => {});
		count('pipelines_created')();
	});
	wrap('GPUDevice', 'createComputePipeline', count('pipelines_created'));
	wrap('GPUDevice', 'createComputePipelineAsync', count('pipelines_created'));

	const encoders = new WeakMap(); // Pass or bundle encoder: what it holds.
	const bundles = new WeakMap();
	const held = (color) => ({ draws: 0, triangles: 0, indirect: [], color, pipeline: null });
	const trianglesOf = (pipeline, elements, instances) => (lines.has(pipeline) ? 0
		: strips.has(pipeline) ? Math.max(0, elements - 2) : Math.floor(elements / 3)) * instances;
	let ended = []; // Passes that wait for their submit.
	wrap('GPUCommandEncoder', 'beginRenderPass', (pass, [d]) => {
		encoders.set(pass, held([...(d.colorAttachments ?? [])].some(Boolean)));
		count('passes')();
	});
	wrap('GPUCommandEncoder', 'beginComputePass', count('passes'));
	wrap('GPUDevice', 'createRenderBundleEncoder', (encoder) => encoders.set(encoder, held(false)));
	const encoded = () => {
		if (board.counting) {
			work.draws_encoded += 1;
		}
	};
	function direct(_, [elements, instances]) {
		const e = encoders.get(this);
		encoded();
		e.draws += 1;
		e.triangles += trianglesOf(e.pipeline, elements, instances ?? 1);
	}
	function indirect(_, [buffer, offset]) {
		const e = encoders.get(this);
		encoded();
		e.draws += 1;
		e.indirect.push({ buffer, offset, pipeline: e.pipeline });
	}
	for (const type of ['GPURenderPassEncoder', 'GPURenderBundleEncoder']) {
		wrap(type, 'setPipeline', function (_, [pipeline]) {
			encoders.get(this).pipeline = pipeline;
		});
		wrap(type, 'draw', direct);
		wrap(type, 'drawIndexed', direct);
		wrap(type, 'drawIndirect', indirect);
		wrap(type, 'drawIndexedIndirect', indirect);
		for (const name of ['setBindGroup', 'setVertexBuffer', 'setIndexBuffer']) {
			wrap(type, name);
		}
	}
	wrap('GPURenderBundleEncoder', 'finish', function (bundle) {
		bundles.set(bundle, encoders.get(this));
	});
	wrap('GPURenderPassEncoder', 'executeBundles', function (_, [list]) {
		const pass = encoders.get(this);
		for (const bundle of list) {
			const b = bundles.get(bundle);
			pass.draws += b.draws;
			pass.triangles += b.triangles;
			pass.indirect.push(...b.indirect);
		}
	});
	wrap('GPURenderPassEncoder', 'end', function () {
		ended.push(encoders.get(this));
	});
	// With ?dry the GPU gets nothing to do. The browser still checks every command
	// as it is encoded, and the counts are the same without the wait.
	if (new URLSearchParams(location.search).has('dry')) {
		const submit = GPUQueue.prototype.submit;
		GPUQueue.prototype.submit = function () {
			submit.call(this, []);
		};
	}
	// Only here do buffers hold what the draws will read.
	wrap('GPUQueue', 'submit', () => {
		if (board.counting) {
			work.submits += 1;
			for (const pass of ended) {
				let triangles = pass.triangles;
				for (const { buffer, offset, pipeline } of pass.indirect) {
					const [elements, instances] = new Uint32Array(parameters.get(buffer).buffer, offset, 2);
					triangles += trianglesOf(pipeline, elements, instances);
				}
				work.draws += pass.draws;
				work.indirect_draws += pass.indirect.length;
				work[pass.color ? 'color_triangles' : 'depth_triangles'] += triangles;
			}
		}
		ended = [];
	});
	for (const name of ['setViewport', 'setScissorRect', 'setBlendConstant', 'setStencilReference']) {
		wrap('GPURenderPassEncoder', name);
	}
	for (const name of ['setPipeline', 'setBindGroup', 'dispatchWorkgroups', 'dispatchWorkgroupsIndirect', 'end']) {
		wrap('GPUComputePassEncoder', name);
	}
	for (const name of ['copyTextureToBuffer', 'copyTextureToTexture', 'clearBuffer', 'resolveQuerySet', 'finish']) {
		wrap('GPUCommandEncoder', name);
	}

	wrap('GPUCommandEncoder', 'copyBufferToBuffer', (_, [source, ...rest]) => {
		if (staging.has(source)) {
			// (source, offset, target, offset, size) or (source, target, size).
			upload((typeof rest[0] === 'object' ? rest[1] : rest[3]) ?? sizes.get(source));
		}
	});
	wrap('GPUCommandEncoder', 'copyBufferToTexture', (_, [source, , size]) => {
		if (staging.has(source.buffer)) {
			const [, h, layers] = Array.isArray(size) ? size : [0, size.height, size.depthOrArrayLayers];
			upload((source.bytesPerRow ?? 0) * (source.rowsPerImage ?? h ?? 1) * (layers ?? 1));
		}
	});

	const requestDevice = GPUAdapter.prototype.requestDevice;
	GPUAdapter.prototype.requestDevice = async function (...args) {
		const device = await requestDevice.apply(this, args);
		device.addEventListener('uncapturederror', (e) => board.errors.push(e.error.message.slice(0, 500)));
		device.lost.then((lost) => lost.reason !== 'destroyed' && board.errors.push(`device lost: ${lost.message}`));
		return device;
	};
})();
