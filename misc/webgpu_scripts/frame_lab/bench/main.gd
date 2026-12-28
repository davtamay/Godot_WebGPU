extends Node3D

const Fixtures = preload("res://fixtures.gd")
const QUERY := """JSON.stringify(Object.fromEntries(new URLSearchParams(window.location.search)))"""
const READ_COUNTERS := """
(function(){
 const x = window.__godotWebGPUPerf;
 if (!x || x === window.__frameLabWindow) return "";
 window.__frameLabWindow = x;
 return JSON.stringify(x);
})()
"""
var fixture := Fixtures.new()
var args := {}
var report := {}
var scene := "cockpit"
var frames := 600
var warmup := 120
var samples := []
var windows := []
var last_tick := 0
var last_update := 0.0
var tick := 0
var web := OS.has_feature("web")
var headless := DisplayServer.get_name() == "headless"
var xr: XRInterface
var telemetry := true
var ready_time := Time.get_ticks_usec()
var running := false
var completed := false
var viewport_rid: RID
var trigger: Button


func fail(reason: String) -> void:
	running = false
	push_error(reason)
	if web:
		JavaScriptBridge.eval("console.error(" + JSON.stringify(reason) + ")")
	else:
		get_tree().quit(2)


func _ready() -> void:
	if web:
		args = JSON.parse_string(JavaScriptBridge.eval(QUERY))
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--") and "=" in arg:
			var pair := arg.trim_prefix("--").split("=",true,1)
			args[pair[0]] = pair[1]
	scene = args.get("scene","cockpit")
	if not Fixtures.COUNTS.has(scene):
		fail("Unknown scene " + scene)
		return
	for key in ["frames","warmup","count","seed","telemetry","xr"]:
		if args.has(key) and not str(args[key]).is_valid_int():
			fail("Expected an integer for " + key)
			return
	frames = int(args.get("frames",600))
	warmup = int(args.get("warmup",120))
	var count := int(args.get("count",Fixtures.COUNTS[scene]))
	var seed_value := int(args.get("seed",42))
	for key in ["telemetry","xr"]:
		if args.has(key) and str(args[key]) not in ["0","1"]:
			fail("Expected 0 or 1 for " + key)
			return
	telemetry = int(args.get("telemetry",1)) == 1
	if frames < 1 or frames > 1000000 or warmup < 0 or warmup > 1000000 or count < 0 or count > 1000000 or (scene != "empty" and count == 0):
		fail("Invalid frames, warmup or count")
		return
	if scene in ["empty","cockpit","golf"] and count != Fixtures.COUNTS[scene]:
		fail("This preset uses a fixed count")
		return
	var immersive := int(args.get("xr",0)) == 1
	if immersive and not web:
		fail("Use a WebXR export for xr=1")
		return
	var view: Node3D
	if immersive:
		var origin := XROrigin3D.new()
		add_child(origin)
		origin.add_child(XRCamera3D.new())
		view = origin
	else:
		view = Camera3D.new()
		add_child(view)
	add_child(fixture)
	fixture.build(scene,count,seed_value,view)
	viewport_rid = get_viewport().get_viewport_rid()
	report = {
		"schema_version":1,"scene":scene,"count":count,"seed":seed_value,
		"engine":Engine.get_version_info().string,
		"backend":"headless" if headless else RenderingServer.get_current_rendering_driver_name(),
		"device":"headless" if headless else RenderingServer.get_video_adapter_name(),
		"build":args.get("build","unlabeled"),"frames":frames,"warmup":warmup,
		"telemetry":telemetry,"headless":headless,"xr":immersive,
		"samples":samples,"driver_windows":windows,
		"browser":JavaScriptBridge.eval("navigator.userAgent") if web else null,
		"app_ready_ms":(Time.get_ticks_usec()-ready_time)/1000.0,
		"first_input_ms":null,"presentation_misses":null,"worker_wait_ms":null,
		"wasm_calls":null,"pass_count":null,"bundle_miss_reasons":null,
	}
	if immersive:
		xr = XRServer.find_interface("WebXR")
		if not xr:
			fail("Missing WebXR interface")
			return
		xr.session_mode = "immersive-vr"
		xr.requested_reference_space_types = "local"
		xr.required_features = "local"
		xr.connect("session_started",start)
		xr.connect("session_failed",fail)
		xr.connect("session_ended",on_exit)
		trigger = Button.new()
		trigger.text = "Start WebXR benchmark"
		trigger.size = Vector2(320,90)
		add_child(trigger)
		trigger.pressed.connect(func():
			trigger.hide()
			if not xr.initialize():
				fail("WebXR initialization failed")
		)
	else:
		start()


func _input(event: InputEvent) -> void:
	if not report.is_empty() and report.first_input_ms == null and event.is_pressed():
		report.first_input_ms = (Time.get_ticks_usec() - ready_time) / 1000.0


func start() -> void:
	if xr:
		get_viewport().use_xr = true
	var size := xr.get_render_target_size() if xr else get_viewport().get_visible_rect().size
	report.resolution = [int(size.x), int(size.y)]
	if not headless and telemetry:
		RenderingServer.viewport_set_measure_render_time(viewport_rid,true)
	running = true


func on_exit() -> void:
	get_viewport().use_xr = false
	if not completed:
		fail("XR session ended before capture finished")


func _process(_delta: float) -> void:
	if not running:
		return
	var now := Time.get_ticks_usec()
	var index := tick - warmup
	if index > 0:
		var row := {
			"frame":index-1, "frame_ms":(now-last_tick)/1000.0,
			"cpu_update_ms":last_update,"gpu_ms":null,"cpu_render_ms":null,"cpu_setup_ms":null,
			"draw_calls":null,"objects":null,"primitives":null,"memory_bytes":null
		}
		if telemetry:
			var memory := OS.get_static_memory_usage()
			row.memory_bytes = memory if memory > 0 else null
			if not headless:
				row.cpu_setup_ms = RenderingServer.get_frame_setup_time_cpu()
				row.cpu_render_ms = RenderingServer.viewport_get_measured_render_time_cpu(viewport_rid)
				var gpu := RenderingServer.viewport_get_measured_render_time_gpu(viewport_rid)
				row.gpu_ms = gpu if gpu > 0 else null
				row.draw_calls = RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_DRAW_CALLS_IN_FRAME)
				row.objects = RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_OBJECTS_IN_FRAME)
				row.primitives = RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_PRIMITIVES_IN_FRAME)
		samples.append(row)
	if web and telemetry and index >= 0 and (index % 30 == 0 or index == frames):
		var raw: String = JavaScriptBridge.eval(READ_COUNTERS)
		if raw != "" and index > 0:
			windows.append({"observed_after":index,"counters":JSON.parse_string(raw)})
	if index == frames:
		finish()
		return
	last_tick = now
	var before := Time.get_ticks_usec()
	fixture.step(index)
	last_update = (Time.get_ticks_usec()-before)/1000.0
	tick += 1


func finish() -> void:
	running = false
	completed = true
	if not headless and telemetry:
		RenderingServer.viewport_set_measure_render_time(viewport_rid,false)
	var peak := 0
	for sample in samples:
		if sample.memory_bytes != null:
			peak = maxi(peak,sample.memory_bytes)
	report.peak_sampled_memory_bytes = peak if peak > 0 else null
	var payload := JSON.stringify(report)
	if web:
		JavaScriptBridge.eval("window.frameLabReport = " + payload + "; void 0")
		if xr:
			xr.uninitialize()
		var download := Button.new()
		download.text = "Download " + scene + " trace"
		download.size = Vector2(320,90)
		download.pressed.connect(func():
			JavaScriptBridge.download_buffer(payload.to_utf8_buffer(),scene+".json","application/json")
		)
		add_child(download)
	else:
		var filename: String = args.get("out","user://"+scene+".json")
		var file := FileAccess.open(filename,FileAccess.WRITE)
		if file == null:
			fail("Cannot open " + filename)
			return
		file.store_string(payload)
		file.flush()
		if file.get_error() != OK:
			fail("Write failed " + filename)
			return
		file.close()
		print("FRAME_LAB ", filename)
		get_tree().quit()
