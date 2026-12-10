extends Node
## Reusable bounded runtime measurements. Main-loop intervals are not GPU timings.

const BIN_MS := 0.25
const BIN_COUNT := 4001
var running := false
var current_phase := "idle"
var metadata: Dictionary = {}
var phases: Dictionary = {}
var latest: Dictionary = {}
var result: Dictionary = {}
var _started := 0
var _timer := 0.0
var _last_frame_usec := 0
var _frame_samples: Array = []
var _slow_frames: Array = []
var _measure_render := false

func start(label: String, config: Dictionary = {}) -> void:
	metadata = config.duplicate(true)
	metadata.merge({"label":label,"engine":Engine.get_version_info().hash,
		"renderer":RenderingServer.get_current_rendering_method(),
		"adapter":RenderingServer.get_video_adapter_name(),
		"viewport":str(get_viewport().get_visible_rect().size),
		"scope":"Engine main-loop intervals and engine counters; not GPU execution or presentation time",
		"histogram_resolution_ms":BIN_MS,"counter_sample_hz":4,"quantiles":"Histogram upper bounds; overflow uses maximum"},true)
	phases.clear()
	result.clear()
	latest.clear()
	_frame_samples.clear()
	_slow_frames.clear()
	_measure_render = bool(config.get("measure_render_time", true))
	RenderingServer.viewport_set_measure_render_time(get_viewport().get_viewport_rid(), _measure_render)
	metadata["render_timing"] = "Viewport CPU and asynchronous GPU timestamps; zero GPU time may mean unavailable. Counters describe latest completed work, not necessarily this interval." if _measure_render else "disabled"
	_started = Time.get_ticks_usec()
	_timer = 0
	_last_frame_usec = 0
	running = true
	set_phase("start")
	print("ENGINE_BENCHMARK_BEGIN ",JSON.stringify(metadata))

func set_phase(value: String) -> void:
	if value == current_phase and phases.has(value): return
	if not phases.has(value):
		if phases.size() >= 32: value = "other"
		if not phases.has(value):
			var bins := PackedInt32Array()
			bins.resize(BIN_COUNT)
			phases[value] = {"bins":bins,"frames":0,"sum_ms":0.0,"max_ms":0.0,"over_33_ms":0,"over_50_ms":0,"over_100_ms":0,"peaks":{}}
	current_phase = value
	if running: print("ENGINE_BENCHMARK_PHASE ",JSON.stringify({"phase":value,"elapsed_ms":(Time.get_ticks_usec()-_started)/1000.0}))

func record_frame(milliseconds: float) -> void:
	if not running or milliseconds < 0 or not is_finite(milliseconds): return
	var bucket: Dictionary = phases[current_phase]
	var bin := mini(BIN_COUNT-1,int(ceil(milliseconds/BIN_MS)))
	bucket.bins[bin] += 1
	bucket.frames += 1
	bucket.sum_ms += milliseconds
	bucket.max_ms = maxf(bucket.max_ms,milliseconds)
	if milliseconds > 1000.0/30: bucket.over_33_ms += 1
	if milliseconds > 50: bucket.over_50_ms += 1
	if milliseconds > 100: bucket.over_100_ms += 1

func counters() -> Dictionary:
	return {"draw_calls":Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME),
		"primitives":Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME),
		"objects":Performance.get_monitor(Performance.RENDER_TOTAL_OBJECTS_IN_FRAME),
		"process_ms":Performance.get_monitor(Performance.TIME_PROCESS)*1000.0,
		"physics_ms":Performance.get_monitor(Performance.TIME_PHYSICS_PROCESS)*1000.0,
		"render_setup_cpu_ms":RenderingServer.get_frame_setup_time_cpu(),
		"viewport_cpu_ms":RenderingServer.viewport_get_measured_render_time_cpu(get_viewport().get_viewport_rid()) if _measure_render else 0.0,
		"viewport_gpu_ms":RenderingServer.viewport_get_measured_render_time_gpu(get_viewport().get_viewport_rid()) if _measure_render else 0.0,
		"active_physics":Performance.get_monitor(Performance.PHYSICS_3D_ACTIVE_OBJECTS),
		"collision_pairs":Performance.get_monitor(Performance.PHYSICS_3D_COLLISION_PAIRS),
		"resources":Performance.get_monitor(Performance.OBJECT_RESOURCE_COUNT),
		"nodes":Performance.get_monitor(Performance.OBJECT_NODE_COUNT),
		"gpu_texture_bytes":Performance.get_monitor(Performance.RENDER_TEXTURE_MEM_USED),
		"gpu_buffer_bytes":Performance.get_monitor(Performance.RENDER_BUFFER_MEM_USED)}

func quantile(bucket: Dictionary, fraction: float) -> float:
	if bucket.frames == 0: return 0
	var target := maxi(1,int(ceil(bucket.frames*fraction)))
	var count := 0
	for i in range(BIN_COUNT):
		count += bucket.bins[i]
		if count >= target: return i*BIN_MS if i<BIN_COUNT-1 else bucket.max_ms
	return bucket.max_ms

func phase_summary(name_: String) -> Dictionary:
	if not phases.has(name_): return {}
	var b: Dictionary = phases[name_]
	return {"frames":b.frames,"mean_ms":b.sum_ms/maxi(1,b.frames),"p50_ms":quantile(b,.5),
		"p95_ms":quantile(b,.95),"p99_ms":quantile(b,.99),"max_ms":b.max_ms,
		"over_33_ms":b.over_33_ms,"over_50_ms":b.over_50_ms,"over_100_ms":b.over_100_ms,"peaks":b.peaks.duplicate()}

func _process(delta: float) -> void:
	if not running: return
	var now := Time.get_ticks_usec()
	var interval := (now-_last_frame_usec)/1000.0 if _last_frame_usec > 0 else 0.0
	if _last_frame_usec > 0: record_frame(interval)
	_last_frame_usec = now
	_timer += delta
	# Counters sampled at 4 Hz; frame intervals count every engine frame.
	if _timer >= .25:
		_timer = 0
		latest = counters()
		if _frame_samples.size() < 2048:
			_frame_samples.append({"elapsed_ms":(now-_started)/1000.0,"phase":current_phase,"interval_ms":interval,"counters":latest.duplicate()})
		var peaks: Dictionary = phases[current_phase].peaks
		for key in latest: peaks[key] = maxf(peaks.get(key,0),latest[key])
	if interval > 1000.0/30.0:
		_slow_frames.append({"elapsed_ms":(now-_started)/1000.0,"phase":current_phase,"interval_ms":interval,"counters":counters()})
		_slow_frames.sort_custom(func(a: Dictionary,b: Dictionary) -> bool: return a.interval_ms > b.interval_ms)
		if _slow_frames.size() > 64: _slow_frames.resize(64)

func finish(outcome: Dictionary = {}) -> Dictionary:
	running = false
	RenderingServer.viewport_set_measure_render_time(get_viewport().get_viewport_rid(), false)
	var summaries: Dictionary = {}
	for key in phases: summaries[key] = phase_summary(key)
	result = {"version":1,"metadata":metadata,"wall_ms":(Time.get_ticks_usec()-_started)/1000.0,
		"phases":summaries,"outcome":outcome.duplicate(true),
		"frame_samples":_frame_samples.duplicate(true),"slow_frames":_slow_frames.duplicate(true)}
	if OS.has_feature("web"):
		var web: Variant = JavaScriptBridge.eval("JSON.stringify({page:location.pathname,user_agent:navigator.userAgent,startup:window.__godotWebGPUStartup,driver:window.__godotWebGPUPerf,pipeline_stats:window.__godotWebGPUPackStats})",true)
		if web is String: result["web_runtime"] = JSON.parse_string(web)
	print("ENGINE_BENCHMARK_RESULT ",JSON.stringify(result))
	return result

func save_report() -> void:
	if result.is_empty(): return
	var encoded := JSON.stringify(result,"\t").to_utf8_buffer()
	if OS.has_feature("web"):
		JavaScriptBridge.download_buffer(encoded,"engine-benchmark.json","application/json")
	else:
		var file := FileAccess.open("user://engine-benchmark.json",FileAccess.WRITE)
		if file: file.store_buffer(encoded)
