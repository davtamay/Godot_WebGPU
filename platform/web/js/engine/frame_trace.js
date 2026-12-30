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
		let gpuTiming = false;
		let phase = '';
		let reason = '';
		let last = null;
		let lastSession = null;
		let lastRate = 0;
		let count = 0;
		let intervals = 0;
		let over50 = 0;
		let peakMemory = 0;
		let missed = 0;
		let stereo = 0;
		let missing = 0;
		const ring = Array.from({ length: capacity }, () => ({}));
		const peaks = [];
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
			watch(null);
			reset();
		}
		function stop(why) {
			if (reason) return;
			reason = why;
			pause();
			doc.removeEventListener('visibilitychange', pause);
			host.removeEventListener('pagehide', pause);
		}
		function mode(webgpu) {
			if (reason) return 0;
			driver = webgpu ? 'webgpu' : 'webgl2';
			if (webgpu && device) {
				features = Array.from(device.features || []).sort();
				gpuTiming = search.get('trace_gpu') === '1' && features.includes('timestamp-query');
				if (device.lost) device.lost.then(() => stop('device-lost'), () => stop('device-lost'));
			}
			return gpuTiming ? 2 : 1;
		}
		function push(start, end, gpu, memory, fields, i, session, views, target, binding) {
			if (reason) return;
			if (doc.hidden || (session && session.visibilityState && session.visibilityState !== 'visible') ||
					!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
				pause();
				return;
			}
			watch(session);
			const hz = session && session.frameRate;
			const rate = Number.isFinite(hz) && hz >= 24 && hz <= 240 ? hz : 0;
			const row = ring[count % capacity];
			const gap = last && rate === lastRate && start > last ? start - last : 0;
			const slots = gap && rate ? Math.max(0, Math.round(gap * rate / 1000) - 1) : 0;
			const group = host['__godotRenderGroupStats'];
			row['frame'] = ++count;
			row['startMs'] = round(start);
			row['gapMs'] = gap ? round(gap) : null;
			row['iterationMs'] = round(end - start);
			row['lastResolvedGpuMs'] = gpuTiming && gpu > 0 && gpu < 60000 ? round(gpu) : null;
			row['wasmBytes'] = memory;
			row['phase'] = phase;
			row['textureMs'] = round(fields[i]);
			row['textureBytes'] = fields[i + 1];
			row['arrayMs'] = round(fields[i + 2]);
			row['arrayBytes'] = fields[i + 3];
			row['directLayers'] = fields[i + 4];
			row['geometryMs'] = round(fields[i + 5]);
			row['geometryBytes'] = fields[i + 6];
			row['stagingFlushMs'] = round(fields[i + 7]);
			row['syncPipelineRequests'] = fields[i + 8];
			row['bundleBuilds'] = fields[i + 9];
			row['bundleHits'] = fields[i + 10];
			row['pending'] = host['__godotWebGPUCompilesPending'] || 0;
			row['packPending'] = host['__godotWebGPUPackPending'] || 0;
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
			if (first.length < 16) first.push({ ...row });
			last = start;
			lastRate = rate;
			peakMemory = Math.max(peakMemory, memory);
		}
		function read() {
			const rows = [];
			for (let n = Math.max(0, count - capacity); n < count; n++) rows.push(ring[n % capacity]);
			return JSON.parse(JSON.stringify({
				'version': 1, 'driver': driver, 'features': features, 'gpuTiming': gpuTiming, 'end': reason || null,
				'marks': startup?.['marks'] || {}, 'count': count, 'intervals': intervals, 'over50': over50,
				'peakWasmBytes': peakMemory, 'stereoFrames': stereo, 'missingStereoTarget': missing,
				'estimatedMissedXRIntervals': missed, 'first': first, 'peaks': peaks, 'recent': rows,
			}));
		}
		doc.addEventListener('visibilitychange', pause);
		host.addEventListener('pagehide', pause);
		active = runtime['godotFrameTrace'] = {
			'mode': mode, 'push': push, 'stop': stop, 'read': read,
			'phase': name => { phase = typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,48}$/.test(name) ? name : ''; },
		};
	}
	return {
		'attach': attach,
		'read': () => active ? active['read']() : null,
		'phase': name => active?.['phase'](name),
	};
}());
