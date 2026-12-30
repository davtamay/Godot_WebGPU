// Optional per-runtime diagnostic. All timing comes from actual engine
// iterations. Never add a second animation loop, submit work or read pixels.
const WebFrameTrace = (function () {
	let active = null;
	const capacity = 360;
	const round = n => Math.round(n * 1000) / 1000;
	function attach(host, runtime) {
		if (active) active['stop']('replacement');
		active = null;
		const search = new URLSearchParams(host.location.search);
		if (search.get('frame_trace') !== '1') return;

		const device = runtime['preinitializedWebGPUDevice'];
		const doc = host.document;
		const startup = host['__godotWebGPUStartup'];
		let driver = 'pending';
		let features = [];
		let immediateLimit = null;
		let gpuTiming = false;
		let phase = '';
		let reason = '';
		let last = null;
		let lastSession = null;
		let lastRate = 0;
		let sequence = 0;
		let input = null;
		const inputs = [];
		const stalls = [];
		let observer = null;
		// Capture timing only. Never retain key values, coordinates, nodes or scripts.
		function onInput(event) {
			if (reason || doc.hidden || event.repeat || event.isPrimary === false) return;
			const at = host.performance?.now?.();
			if (!Number.isFinite(at)) return;
			input = { 'id': ++sequence, 'kind': event.type, 'dispatchMs': round(at), 'iteration': null,
				'submitted': null, 'acquired': null, 'responseMs': null };
			inputs.push(input);
			if (inputs.length > 48) inputs.shift();
		}
		function response(id) {
			if (reason || !input || input['id'] !== id || input['responseMs'] !== null) return false;
			input['responseMs'] = round(host.performance.now());
			return true;
		}
		const pointer = host.PointerEvent ? 'pointerdown' : 'touchstart';
		let count = 0;
		let intervals = 0;
		let over50 = 0;
		let peakMemory = 0;
		let missed = 0;
		let measuredXR = 0;
		let stereo = 0;
		let missing = 0;
		const ring = Array.from({ length: capacity }, () => ({}));
		const peaks = [];
		const transfers = {};
		const first = [];
		const reset = () => {
			last = null;
			lastSession = null;
		};
		const watch = session => {
			if (lastSession === session) return;
			if (lastSession) {
				lastSession.removeEventListener('visibilitychange', pause);
				lastSession.removeEventListener('end', pause);
			}
			reset();
			lastSession = session;
			if (session) {
				session.addEventListener('visibilitychange', pause);
				session.addEventListener('end', pause);
			}
		};
		function pause() {
			input = null;
			watch(null);
			reset();
		}
		function stop(why) {
			if (reason) return;
			reason = why;
			observer?.disconnect();
			host.removeEventListener('keydown', onInput, true);
			host.removeEventListener(pointer, onInput, true);
			pause();
			doc.removeEventListener('visibilitychange', pause);
			host.removeEventListener('pagehide', pause);
		}
		function mode(webgpu) {
			if (reason) return 0;
			driver = webgpu ? 'webgpu' : 'webgl2';
			if (webgpu && device) {
				features = Array.from(device.features || []).sort();
				const limit = device['limits']?.['maxImmediateSize'];
				if (Number.isSafeInteger(limit) && limit >= 0) immediateLimit = limit;
				gpuTiming = search.get('trace_gpu') === '1' && features.includes('timestamp-query');
				if (device.lost) device.lost.then(() => stop('device-lost'), () => stop('device-lost'));
			}
			return gpuTiming ? 2 : 1;
		}
		function push(start, end, gpu, memory, fields, i, session, views, target, binding) {
			if (reason) return;
			if ((session ? session.visibilityState && session.visibilityState !== 'visible' : doc.hidden) ||
					!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
				pause();
				return;
			}
			watch(session);
			const hz = session && session.frameRate;
			const rate = Number.isFinite(hz) && hz >= 24 && hz <= 240 ? hz : 0;
			const row = ring[count % capacity];
			const gap = last !== null && rate === lastRate && start > last ? start - last : 0;
			const slots = gap && rate ? Math.max(0, Math.round(gap * rate / 1000) - 1) : 0;
			const group = host['__godotRenderGroupStats'];
			row['frame'] = ++count;
			// Threaded Emscripten may use an epoch-based clock. Export page-relative times.
			const origin = host.performance?.timeOrigin;
			row['startMs'] = round(origin && start >= origin ? start - origin : start);
			row['gapMs'] = gap ? round(gap) : null;
			row['iterationMs'] = round(end - start);
			row['lastResolvedGpuMs'] = gpuTiming && gpu > 0 && gpu < 60000 ? round(gpu) : null;
			row['wasmBytes'] = memory;
			row['phase'] = phase;
			row['textureMs'] = round(fields[i]);
			row['textureSourceBytes'] = fields[i + 1];
			row['arrayMs'] = round(fields[i + 2]);
			row['arraySourceBytes'] = fields[i + 3];
			row['directLayers'] = fields[i + 4];
			row['geometryMs'] = round(fields[i + 5]);
			row['geometryCopyBytes'] = fields[i + 6];
			row['stagingFlushMs'] = round(fields[i + 7]);
			row['syncPipelineRequests'] = fields[i + 8];
			row['bundleBuilds'] = fields[i + 9];
			row['bundleHits'] = fields[i + 10];
			row['renderSyncMs'] = round(fields[i + 11]);
			row['renderDrawMs'] = round(fields[i + 12]);
			row['submits'] = fields[i + 13];
			row['acquisitions'] = fields[i + 14];
			row['inputId'] = input?.['id'] ?? null;
			if (input && row['startMs'] >= input['dispatchMs']) {
				input['iteration'] ??= count;
				if (row['submits']) input['submitted'] ??= count;
				if (row['acquisitions']) input['acquired'] ??= count;
			}
			row['packRaw'] = host['__godotWebGPUPackPending'] ?? null;
			row['pending'] = host['__godotWebGPUCompilesPending'] || 0;
			row['packPending'] = Math.max(0, host['__godotWebGPUPackPending'] || 0);
			row['groupHits'] = group?.['hits'] || 0;
			row['groupMisses'] = group?.['miss'] || 0;
			row['xr'] = session ? binding : null;
			row['views'] = views;
			row['target'] = target;
			row['hz'] = rate || null;
			row['estimatedMissedIntervals'] = rate && gap ? slots : null;
			if (session) {
				if (views === 2 && target) stereo++;
				else missing++;
				if (gap && rate) measuredXR++;
				missed += slots;
			}
			if (gap) {
				intervals++;
				if (gap > 50) over50++;
				if (peaks.length < 12 || gap > peaks[11]['frame']['gapMs']) {
					// The gap precedes this callback. Preserve both sides of it.
					const previous = ring[(count + capacity - 2) % capacity];
					peaks.push({ 'before': { ...previous }, 'frame': { ...row } });
					peaks.sort((a, b) => b['frame']['gapMs'] - a['frame']['gapMs']);
					if (peaks.length > 12) peaks.pop();
				}
			}
			for (const key of ['arraySourceBytes', 'textureSourceBytes', 'geometryCopyBytes', 'stagingFlushMs']) {
				if (row[key] > (transfers[key]?.[key] || 0)) transfers[key] = { ...row };
			}
			if (first.length < 16) first.push({ ...row });
			last = start;
			lastRate = rate;
			peakMemory = Math.max(peakMemory, memory);
		}
		function read() {
			const rows = [];
			for (let n = Math.max(0, count - capacity); n < count; n++) rows.push(ring[n % capacity]);
			return JSON.parse(JSON.stringify({
				'version': 2, 'inputs': inputs, 'stalls': stalls,
				'driver': driver, 'features': features, 'maxImmediateSize': immediateLimit, 'gpuTiming': gpuTiming, 'end': reason || null,
				'marks': startup?.['marks'] || {}, 'count': count, 'intervals': intervals, 'over50': over50,
				'peakWasmBytes': peakMemory, 'stereoFrames': stereo, 'missingStereoTarget': missing,
				'measuredXRIntervals': measuredXR, 'estimatedMissedXRIntervals': measuredXR ? missed : null, 'first': first, 'peaks': peaks, 'recent': rows, 'transfers': transfers,
			}));
		}
		host.addEventListener('keydown', onInput, true);
		host.addEventListener(pointer, onInput, { capture: true, passive: true });
		const Observer = host.PerformanceObserver;
		const type = ['long-animation-frame', 'longtask'].find(name => Observer?.supportedEntryTypes?.includes(name));
		if (type) {
			try {
				observer = new Observer(list => {
					if (reason || doc.hidden) return;
					for (const e of list.getEntries()) {
						stalls.push({ 'kind': type, 'startMs': round(e.startTime), 'durationMs': round(e.duration) });
						if (stalls.length > 48) stalls.shift();
					}
				});
				observer.observe({ type });
			} catch (_) { observer?.disconnect(); }
		}
		doc.addEventListener('visibilitychange', pause);
		host.addEventListener('pagehide', pause);
		active = runtime['godotFrameTrace'] = {
			'mode': mode, 'push': push, 'response': response, 'inputId': () => input?.['id'] ?? null, 'stop': stop, 'read': read,
			'phase': name => { phase = typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,48}$/.test(name) ? name : ''; },
		};
	}
	return {
		'attach': attach,
		'inputId': () => active?.['inputId']() ?? null,
		'response': id => active?.['response'](id) ?? false,
		'read': () => active ? active['read']() : null,
		'phase': name => active?.['phase'](name),
	};
}());
