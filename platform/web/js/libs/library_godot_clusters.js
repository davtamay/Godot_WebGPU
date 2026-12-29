// Render-thread WebGPU bridge for ordered static triangle visibility.
// No new canvas, scene pipeline or frame callbacks.
mergeInto(LibraryManager.library, {
	$GodotClusters__deps: ['$WebGPU'],
	$GodotClusters: {
		state: null,
		code: function () {
			return "// Exact stable compaction of 128-triangle patches. One group per instance,\n// then one group per patch. No cross-workgroup synchronization within a dispatch.\nstruct Job {\n    clip: mat4x4<f32>,\n    source_id: u32, first: u32, slot: u32, count: u32,\n}\n@group(0) @binding(0) var<storage, read> src: array<u32>;\n@group(0) @binding(1) var<storage, read> jobs: array<Job>;\n@group(0) @binding(2) var<storage, read_write> args: array<u32>;\n@group(0) @binding(3) var<storage, read_write> output_indices: array<u32>;\n@group(0) @binding(4) var<storage, read_write> offsets: array<u32>;\nvar<workgroup> scan: array<u32,128>;\n\nfn vector(i: u32) -> vec3f {\n    return bitcast<vec3f>(vec3u(src[i], src[i+1u], src[i+2u]));\n}\n\nfn exterior(plane: vec4f, c: vec3f, e: vec3f) -> bool {\n    let upper = dot(plane.xyz, c) + plane.w + dot(abs(plane.xyz), e);\n    let scale = dot(abs(plane.xyz), abs(c)+e) + abs(plane.w);\n    // Include touching boxes, finite precision slack and near-plane crossings.\n    return upper < -0.002 - 0.0001*scale;\n}\n\nfn visible(m: mat4x4f, at: u32) -> bool {\n    let c = vector(at);\n    let e = vector(at+4u);\n    // Godot camera projection before reverse-Z correction, +/-w on each axis.\n    let t = transpose(m);\n    return !(exterior(t[3]+t[0], c, e) || exterior(t[3]-t[0], c, e) ||\n             exterior(t[3]+t[1], c, e) || exterior(t[3]-t[1], c, e) ||\n             exterior(t[3]+t[2], c, e) || exterior(t[3]-t[2], c, e));\n}\n\n@compute @workgroup_size(128)\nfn classify(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) lane: u32) {\n    let job = jobs[g.x];\n    let leaves = (job.count+383u)/384u;\n    let per_lane = (leaves+127u)/128u;\n    var mask = 0u;\n    var kept = 0u;\n    for (var i=0u; i<per_lane; i++) {\n        let leaf = lane*per_lane+i;\n        if (leaf<leaves && visible(job.clip, job.count+leaf*8u)) {\n            mask |= 1u << i;\n            kept += min(384u, job.count-leaf*384u);\n        }\n    }\n    scan[lane] = kept;\n    workgroupBarrier();\n    for (var stride=1u; stride<128u; stride*=2u) {\n        var inc = 0u;\n        if (lane>=stride) { inc = scan[lane-stride]; }\n        workgroupBarrier();\n        scan[lane] += inc;\n        workgroupBarrier();\n    }\n    var out_at = job.first + scan[lane] - kept;\n    for (var i=0u; i<per_lane; i++) {\n        let leaf = lane*per_lane+i;\n        if (leaf<leaves) {\n            let keep = (mask & (1u<<i))!=0u;\n            offsets[job.slot*1024u+leaf] = select(0xffffffffu, out_at, keep);\n            if (keep) { out_at += 384u; }\n        }\n    }\n    if (lane==127u) {\n        let at = job.slot*8u;\n        args[at] = scan[lane];\n        args[at+1u] = 1u;\n        args[at+2u] = job.first;\n        args[at+3u] = 0u;\n        args[at+4u] = 0u;\n        args[at+5u] = job.count;\n        args[at+6u] = leaves;\n        args[at+7u] = (scan[lane]+383u)/384u;\n    }\n}\n\n@compute @workgroup_size(64)\nfn scatter(@builtin(workgroup_id) g: vec3u, @builtin(local_invocation_index) lane: u32) {\n    let job = jobs[g.y];\n    let dest = offsets[job.slot*1024u+g.x];\n    if (dest==0xffffffffu) { return; }\n    let start = g.x*384u;\n    let n = min(job.count-start, 384u);\n    for (var i=lane; i<n; i+=64u) { output_indices[dest+i] = src[start+i]; }\n}\n";
		},
		eligible: function (s) {
			return s && !s.failed && s.device === Module['preinitializedWebGPUDevice'] &&
				s.owners.has(s.device) && !(typeof GodotWebXR !== 'undefined' && GodotWebXR.session);
		},
		fail: function (s, error) {
			s.failed = true;
			if (s.stats) {
				s.stats['error'] = String(error && error.message || error);
			}
			console.warn('WebGPU cluster fallback', error);
		},
		start: function () {
			const startup = window['__godotWebGPUStartup'];
			const owners = startup && startup['clusterDevices'];
			const device = Module['preinitializedWebGPUDevice'];
			const selection = window['__godotClusterTriangles'];
			if (!owners || !owners.has(device) || !Array.isArray(selection) || !selection.length ||
					selection.length > 64 || device.limits.maxStorageBuffersPerShaderStage < 5 ||
					device.limits.maxStorageBufferBindingSize < 50331648 || device.limits.maxBufferSize < 50331648 ||
					device.limits.maxComputeInvocationsPerWorkgroup < 128 || device.limits.maxComputeWorkgroupSizeX < 128) {
				return null;
			}
			const s = { owners, device, selected: new Set(selection), objects: new Map(), failed: false, bytes: 0 };
			if (new URLSearchParams(window.location.search).get('veg_stats') === '1') {
				s.stats = { 'active': 0, 'registered': [], 'dispatches': 0, 'samples': [], 'capture': false };
				window['__godotClusterStats'] = s.stats;
			}
			GodotClusters.state = s;
			device.lost.then(function () {
				s.failed = true;
				if (GodotClusters.state === s) {
					GodotClusters.state = null;
				}
			});
			try {
				const module = device.createShaderModule({ label: 'Cluster visibility', code: GodotClusters.code() });
				s.layout = device.createBindGroupLayout({ entries: [0, 1, 2, 3, 4].map(function (binding) {
					return { binding, visibility: GPUShaderStage.COMPUTE, buffer: { type: binding < 2 ? 'read-only-storage' : 'storage' } };
				}) });
				const layout = device.createPipelineLayout({ bindGroupLayouts: [s.layout] });
				Promise.all(['classify', 'scatter'].map(function (entryPoint) {
					return device.createComputePipelineAsync({ label: 'Cluster ' + entryPoint, layout, compute: { module, entryPoint } });
				})).then(function (pipes) {
					s.pipes = pipes;
				}, function (error) { GodotClusters.fail(s, error); });
			} catch (error) {
				GodotClusters.fail(s, error);
			}
			return s;
		},
		validate: function (s, build, ready) {
			// No indirect draws until resource creation has succeeded.
			const device = s.device;
			device.pushErrorScope('out-of-memory');
			device.pushErrorScope('validation');
			try {
				build();
			} catch (error) {
				GodotClusters.fail(s, error);
			} finally {
				Promise.all([device.popErrorScope(), device.popErrorScope()]).then(function (errors) {
					const error = errors[0] || errors[1];
					if (error) {
						GodotClusters.fail(s, error);
					} else if (GodotClusters.eligible(s)) {
						ready();
					}
				});
			}
		},
		trace: function (s, buffer, count) {
			const stats = s.stats;
			buffer.mapAsync(GPUMapMode.READ).then(function () {
				const words = new Uint32Array(buffer.getMappedRange());
				const rows = [];
				for (let i = 0; i < count; i++) {
					rows.push(Array.from(words.subarray(i * 8, i * 8 + 8)));
				}
				stats['samples'].push(rows);
				buffer.unmap();
			}).catch(function (e) {
				stats['error'] = String(e);
			}).finally(function () {
				buffer.destroy();
				stats['busy'] = false;
			});
		},
	},

	godot_js_cluster_accept__deps: ['$GodotClusters'],
	godot_js_cluster_accept__sig: 'ii',
	godot_js_cluster_accept: function (count) {
		const startup = window['__godotWebGPUStartup'];
		if (!startup || !startup['clusterDevices']) {
			return 0;
		}
		const s = GodotClusters.state || GodotClusters.start();
		return GodotClusters.eligible(s) && s.selected.has(count / 3) ? 1 : 0;
	},

	godot_js_cluster_add__deps: ['$GodotClusters'],
	godot_js_cluster_add__sig: 'iiiii',
	godot_js_cluster_add: function (id, ptr, words, count) {
		const s = GodotClusters.state;
		if (!GodotClusters.eligible(s) || s.bytes + words * 4 > 16777216 || s.objects.has(id)) {
			return 0;
		}
		const obj = { count, words, data: new Uint32Array(256 * 20), used: 0 };
		s.objects.set(id, obj);
		s.bytes += words * 4;
		GodotClusters.validate(s, function () {
			obj.src = s.device.createBuffer({ size: words * 4, usage: GPUBufferUsage.STORAGE, mappedAtCreation: true });
			new Uint32Array(obj.src.getMappedRange()).set(HEAPU32.subarray(ptr >>> 2, (ptr >>> 2) + words));
			obj.src.unmap();
			obj.jobs = s.device.createBuffer({ size: obj.data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
		}, function () { obj.ready = true; });
		if (s.stats) {
			s.stats['registered'].push(count / 3);
		}
		return 1;
	},

	godot_js_cluster_remove__deps: ['$GodotClusters'],
	godot_js_cluster_remove__sig: 'vi',
	godot_js_cluster_remove: function (id) {
		const s = GodotClusters.state;
		const obj = s && s.objects.get(id);
		if (obj) {
			if (obj.src) obj.src.destroy();
			if (obj.jobs) obj.jobs.destroy();
			s.bytes -= obj.words * 4;
			s.objects.delete(id);
		}
	},

	godot_js_cluster_ready__deps: ['$GodotClusters'],
	godot_js_cluster_ready__sig: 'i',
	godot_js_cluster_ready: function () {
		const s = GodotClusters.state;
		return GodotClusters.eligible(s) && s.pipes ? 1 : 0;
	},

	godot_js_cluster_submit__deps: ['$GodotClusters', '$WebGPU'],
	godot_js_cluster_submit__sig: 'iiiii',
	godot_js_cluster_submit: function (ptr, n, out, args) {
		const s = GodotClusters.state;
		if (!GodotClusters.eligible(s) || !s.pipes || n < 1 || n > 256) {
			return 0;
		}
		try {
			const device = s.device;
			const index = WebGPU.getJsObject(out);
			const indirect = WebGPU.getJsObject(args);
			if (!index || !indirect || index.size < 50331648 || indirect.size < n * 32) {
				return 0;
			}
			s.objects.forEach(function (obj) { obj.used = 0; });
			const groups = [];
			const start = ptr >>> 2;
			for (let i = 0; i < n; i++) {
				const at = start + i * 20;
				const obj = s.objects.get(HEAPU32[at + 16]);
				if (!obj || !obj.ready || obj.count !== HEAPU32[at + 19]) {
					return 0;
				}
				if (!obj.used) groups.push(obj);
				obj.data.set(HEAPU32.subarray(at, at + 20), obj.used++ * 20);
			}
			const fresh = groups.filter(function (obj) { return !obj.bound; });
			if (fresh.length) {
				GodotClusters.validate(s, function () {
					s.offsets = s.offsets || device.createBuffer({ size: 256 * 1024 * 4, usage: GPUBufferUsage.STORAGE });
					fresh.forEach(function (obj) {
						obj.bound = device.createBindGroup({ layout: s.layout,
							entries: [obj.src, obj.jobs, indirect, index, s.offsets].map(function (buffer, binding) {
								return { binding, resource: { buffer } };
							}) });
						obj.index = index;
						obj.indirect = indirect;
					});
				}, function () { fresh.forEach(function (obj) { obj.valid = true; }); });
				return 0;
			}
			if (groups.some(function (obj) { return !obj.valid || obj.index !== index || obj.indirect !== indirect; })) {
				return 0;
			}
			const encoder = device.createCommandEncoder({ label: 'Static visibility' });
			const pass = encoder.beginComputePass();
			for (const obj of groups) {
				device.queue.writeBuffer(obj.jobs, 0, obj.data, 0, obj.used * 20);
				pass.setBindGroup(0, obj.bound);
				pass.setPipeline(s.pipes[0]);
				pass.dispatchWorkgroups(obj.used);
				pass.setPipeline(s.pipes[1]);
				pass.dispatchWorkgroups(Math.ceil(obj.count / 384), obj.used);
			}
			pass.end();
			let read = null;
			if (s.stats && s.stats['capture'] && !s.stats['busy'] && s.stats['samples'].length < 24) {
				s.stats['capture'] = false;
				s.stats['busy'] = true;
				read = device.createBuffer({ size: n * 32, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
				encoder.copyBufferToBuffer(indirect, 0, read, 0, n * 32);
			}
			// Submitted ahead of the owning view's RD draw list on the same queue.
			device.queue.submit([encoder.finish()]);
			if (s.stats) {
				s.stats['active']++;
				s.stats['dispatches'] += groups.length * 2;
				s.stats['jobs'] = n;
				if (read) GodotClusters.trace(s, read, n);
			}
			return 1;
		} catch (error) {
			GodotClusters.fail(s, error);
			return 0;
		}
	},

	godot_js_cluster_finish__deps: ['$GodotClusters', 'godot_js_cluster_remove'],
	godot_js_cluster_finish__sig: 'v',
	godot_js_cluster_finish: function () {
		const s = GodotClusters.state;
		if (s) {
			s.objects.forEach(function (obj, id) { _godot_js_cluster_remove(id); });
			if (s.offsets) s.offsets.destroy();
			s.failed = true;
			GodotClusters.state = null;
		}
	},
});
