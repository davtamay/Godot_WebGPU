// This view's compacted order and indexed-indirect records stay on the device.
mergeInto(LibraryManager.library, {
	$GodotInstances__deps: ['$WebGPU'],
	$GodotInstances: {
		state: null,
		code: function () { return "// One ordered, compatible existing draw per group. No global atomics.\nstruct Box { center: vec4f, extent: vec4f }\nstruct Scene {\n    clip: mat4x4f,\n    order: array<u32,4096>,\n    runs: array<vec4u,256>,\n    boxes: array<Box,576>,\n}\n@group(0) @binding(0) var<storage,read> scene: Scene;\n@group(0) @binding(1) var<storage,read> models: array<mat4x4f>;\n@group(0) @binding(2) var<storage,read_write> ids: array<u32>;\n@group(0) @binding(3) var<storage,read_write> commands: array<u32>;\nvar<workgroup> scan: array<u32,128>;\n\nfn outside(p:vec4f,b:Box)->bool {\n    let d=dot(p.xyz,b.center.xyz)+p.w+dot(abs(p.xyz),b.extent.xyz);\n    let scale=dot(abs(p.xyz),abs(b.center.xyz)+b.extent.xyz)+abs(p.w);\n    return d < -0.002-0.0001*scale;\n}\nfn intersects(t:mat4x4f,b:Box)->bool {\n    return !(outside(t[3]+t[0],b)||outside(t[3]-t[0],b)||\n             outside(t[3]+t[1],b)||outside(t[3]-t[1],b)||\n             outside(t[3]+t[2],b)||outside(t[3]-t[2],b));\n}\nfn visible(t:mat4x4f,start:u32)->bool {\n    if !intersects(t,scene.boxes[start]) {return false;}\n    for(var i=1u;i<=8u;i++){\n        let box=scene.boxes[start+i];\n        if box.center.w>0.0 && intersects(t,box) {return true;}\n    }\n    return false;\n}\n@compute @workgroup_size(128)\nfn compact(@builtin(workgroup_id) group:vec3u, @builtin(local_invocation_index) lane:u32){\n    let run=scene.runs[group.x];\n    var id=0u;\n    var keep=false;\n    if lane<run.y {\n        id=scene.order[run.x+lane];\n        keep=visible(transpose(scene.clip*models[id&0x7fffffffu]),run.w*9u);\n    }\n    scan[lane]=select(0u,1u,keep);\n    workgroupBarrier();\n    for(var stride=1u;stride<128u;stride*=2u){\n        var addend=0u;\n        if lane>=stride {addend=scan[lane-stride];}\n        workgroupBarrier();\n        scan[lane]+=addend;\n        workgroupBarrier();\n    }\n    if keep {ids[run.x+scan[lane]-1u]=id;}\n    if lane==127u {\n        let offset=group.x*8u;\n        commands[offset]=run.z;\n        commands[offset+1u]=scan[127];\n        commands[offset+2u]=0u;\n        commands[offset+3u]=0u;\n        commands[offset+4u]=0u;\n        commands[offset+5u]=run.y;\n        commands[offset+6u]=run.x;\n        commands[offset+7u]=run.w;\n    }\n}\n"; },
		eligible: function (s) {
			return s && !s.failed && s.device === Module['preinitializedWebGPUDevice'] && s.owners.has(s.device) &&
				!(typeof GodotWebXR !== 'undefined' && GodotWebXR.session);
		},
		fail: function (s, error) {
			s.failed = true;
			if (s.stats) s.stats['error'] = String(error && error.message || error);
			console.warn('WebGPU instance fallback', error);
		},
		start: function (owners) {
			const device = Module['preinitializedWebGPUDevice'];
			const selection = window['__godotClusterTriangles'];
			if (!owners.has(device) || !Array.isArray(selection) || !selection.length || selection.length > 64 ||
					device.limits.maxStorageBuffersPerShaderStage < 4 || device.limits.maxStorageBufferBindingSize < 262144 ||
					device.limits.maxBufferSize < 262144 || device.limits.maxComputeInvocationsPerWorkgroup < 128 ||
					device.limits.maxComputeWorkgroupSizeX < 128 || device.limits.maxComputeWorkgroupsPerDimension < 256) return null;
			const s = { device, owners, selected: new Set(selection), previous: new Uint32Array(9744) };
			GodotInstances.state = s;
			if (new URLSearchParams(window.location.search).get('veg_stats') === '1') {
				s.stats = { 'active': 0, 'samples': [], 'bytes': 0, 'records': 0, 'writes': 0 };
				window['__godotInstanceStats'] = s.stats;
			}
			device.lost.then(function () {
				s.failed = true;
				if (GodotInstances.state === s) GodotInstances.state = null;
			});
			try {
				const module = device.createShaderModule({ label: 'Ordered instances', code: GodotInstances.code() });
				device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'compact' } }).then(function (pipeline) {
					s.pipeline = pipeline;
				}, function (e) { GodotInstances.fail(s, e); });
			} catch (e) {
				GodotInstances.fail(s, e);
			}
			return s;
		},
		prepare: function (s, slots, args) {
			const device = s.device;
			device.pushErrorScope('out-of-memory');
			device.pushErrorScope('validation');
			try {
				s.input = device.createBuffer({ label: 'Instance input', size: 38976, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
				s.models = device.createBuffer({ label: 'Instance models', size: 262144, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
				s.slots = slots;
				s.args = args;
				s.group = device.createBindGroup({ label: 'Ordered instances', layout: s.pipeline.getBindGroupLayout(0),
					entries: [s.input, s.models, slots, args].map(function (buffer, binding) { return { binding, resource: { buffer } }; }) });
			} finally {
				Promise.all([device.popErrorScope(), device.popErrorScope()]).then(function (result) {
					if (result[0] || result[1]) GodotInstances.fail(s, result[0] || result[1]);
					else if (GodotInstances.eligible(s)) s.ready = true;
				});
			}
		},
		// Flush one changed interval per logical table. Unused regions remain private.
		update: function (s, data, first, end) {
			while (first < end && s.previous[first] === data[first]) first++;
			while (first < end && s.previous[end - 1] === data[end - 1]) end--;
			if (first === end) return;
			s.previous.set(data.subarray(first, end), first);
			s.device.queue.writeBuffer(s.input, first * 4, data, first, end - first);
			s.bytes += (end - first) * 4;
			s.writes++;
		},
		trace: function (s, buffer, count, size, original) {
			const stats = s.stats;
			const report = { 'active': stats['active'], 'commands': [], 'input': original, 'bytes': s.bytes, 'records': s.records, 'writes': s.writes };
			buffer.mapAsync(GPUMapMode.READ).then(function () {
				const data = new Uint32Array(buffer.getMappedRange());
				for (let i = 0; i < count; i++) report['commands'].push(Array.from(data.subarray(i * 8, i * 8 + 8)));
				report['order'] = Array.from(data.subarray(count * 8, count * 8 + size));
				stats['samples'].push(report);
				buffer.unmap();
			}).catch(function (e) { stats['error'] = String(e); }).finally(function () { buffer.destroy(); stats['busy'] = false; });
		},
	},
	godot_js_instances_stream__sig: 'ii',
	godot_js_instances_stream: function (out) {
		const startup = window['__godotWebGPUStartup'];
		const owners = startup && startup['instanceDevices'];
		const counts = window['__godotClusterTriangles'];
		if (!owners || !owners.has(Module['preinitializedWebGPUDevice']) ||
				new URLSearchParams(window.location.search).get('stream_instances') !== '1' ||
				!Array.isArray(counts) || counts.length > 64 ||
				!counts.every(n => Number.isInteger(n) && n >= 1024 && n <= 131072)) return 0;
		for (let i = 0; i < counts.length; i++) HEAPU32[(out >>> 2) + i] = counts[i] * 3;
		return counts.length;
	},
	godot_js_instances_accept__deps: ['$GodotInstances'],
	godot_js_instances_accept__sig: 'ii',
	godot_js_instances_accept: function (count) {
		const startup = window['__godotWebGPUStartup'];
		const owners = startup && startup['instanceDevices'];
		if (!owners) return 0;
		const s = GodotInstances.state || GodotInstances.start(owners);
		return GodotInstances.eligible(s) && s.selected.has(count / 3) ? 1 : 0;
	},
	godot_js_instances_ready__deps: ['$GodotInstances'],
	godot_js_instances_ready__sig: 'i',
	godot_js_instances_ready: function () {
		const s = GodotInstances.state;
		return GodotInstances.eligible(s) && s.pipeline ? 1 : 0;
	},
	godot_js_instances_submit__deps: ['$GodotInstances', '$WebGPU'],
	godot_js_instances_submit__sig: 'iiiiiiii',
	godot_js_instances_submit: function (input, models, dirty, size, count, slotsId, argsId) {
		const s = GodotInstances.state;
		if (!GodotInstances.eligible(s) || !s.pipeline || size < 1 || size > 4096 || count < 1 || count > 256) return 0;
		try {
			const d = s.device, slots = WebGPU.getJsObject(slotsId), args = WebGPU.getJsObject(argsId);
			if (!slots || !args || slots.size < 16384 || args.size < 8192) return 0;
			if (!s.group) { GodotInstances.prepare(s, slots, args); return 0; }
			if (!s.ready || slots !== s.slots || args !== s.args) return 0;
			const data = HEAPU32.subarray(input >>> 2, (input >>> 2) + 9744);
			s.records = s.bytes = s.writes = 0;
			GodotInstances.update(s, data, 0, 16);
			GodotInstances.update(s, data, 16, 16 + size);
			GodotInstances.update(s, data, 4112, 4112 + 4 * count);
			GodotInstances.update(s, data, 5136, 9744);
			for (let i = 0; i < 4096;) {
				if (!HEAPU8[dirty + i]) { i++; continue; }
				const first = i++;
				while (i < 4096 && HEAPU8[dirty + i]) i++;
				d.queue.writeBuffer(s.models, first * 64, HEAPU32, (models >>> 2) + first * 16, (i - first) * 16);
				s.writes++;
				s.records += i - first;
				s.bytes += (i - first) * 64;
			}
			const encoder = d.createCommandEncoder({ label: 'Instance visibility' });
			// Unselected and direct spans keep every original slot, including layout tags.
			encoder.copyBufferToBuffer(s.input, 64, slots, 0, size * 4);
			const pass = encoder.beginComputePass();
			pass.setPipeline(s.pipeline);
			pass.setBindGroup(0, s.group);
			pass.dispatchWorkgroups(count);
			pass.end();
			let read = null;
			if (s.stats && s.stats['capture'] && !s.stats['busy'] && s.stats['samples'].length < 16) {
				s.stats['capture'] = false;
				s.stats['busy'] = true;
				read = d.createBuffer({ size: count * 32 + size * 4, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
				encoder.copyBufferToBuffer(args, 0, read, 0, count * 32);
				encoder.copyBufferToBuffer(slots, 0, read, count * 32, size * 4);
			}
			d.queue.submit([encoder.finish()]);
			if (s.stats) {
				s.stats['active']++;
				s.stats['records'] += s.records;
				s.stats['bytes'] += s.bytes;
				s.stats['writes'] += s.writes;
				if (read) GodotInstances.trace(s, read, count, size, Array.from(data.subarray(16, 16 + size)));
			}
			return 1;
		} catch (e) {
			GodotInstances.fail(s, e);
			return 0;
		}
	},
	godot_js_instances_finish__deps: ['$GodotInstances'],
	godot_js_instances_finish__sig: 'v',
	godot_js_instances_finish: function () {
		const s = GodotInstances.state;
		if (s) {
			s.failed = true;
			if (s.input) s.input.destroy();
			if (s.models) s.models.destroy();
			GodotInstances.state = null;
		}
	},
});
