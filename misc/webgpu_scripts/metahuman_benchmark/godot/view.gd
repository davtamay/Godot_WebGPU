extends Node3D
## Slow orbit around the character with a benchmark readout.
## One finger or the mouse turns him, a pinch or the wheel zooms.

const FOCUS_NEAR := Vector3(0.0, 1.76, 0.02)
const FOCUS_FAR := Vector3(0.0, 1.22, 0.0)
const AUTO_SPEED := 0.12
## Phones draw the 3D view at this share of their very dense screens.
const PHONE_SCALE := 0.7
## And no less than this when a close view is too much for them.
const LEAST_SCALE := 0.55

## Counts from opening the page to the first drawn frame.
const LOAD_REPORT := """(() => {
	const t = window.coolguyTimes || (window.coolguyTimes = {});
	t.seen = t.seen || performance.now();
	const s = (ms) => (ms / 1000).toFixed(1);
	const shown = Math.max(t.seen, t.shown || 0);
	return `Loaded in ${s(shown)} s: download ${s(t.downloaded || 0)}, start ${s((t.started || 0) - (t.downloaded || 0))}, last shaders ${s(shown - (t.started || 0))}`;
})()"""

@onready var camera: Camera3D = $Camera
@onready var label: Label = $UI/Label

var yaw := 0.35
var pitch := 0.03
var distance := 1.05
var idle_time := 0.0
var drift := 0.0
var frames := 0
var elapsed := 0.0
var slowest := 0.0
var fingers := {}
var seen := false
var reports := 0
## While the speed test runs the camera stands still.
var held := false
var best_rate := 0.0
var slow_seconds := 0
## One row a second: frames, slowest ms, GPU ms, distance, fingers down, width, height, scale.
var session: Array[Array] = []


func _ready() -> void:
	if OS.has_feature("web_android") or OS.has_feature("web_ios"):
		get_viewport().scaling_3d_scale = PHONE_SCALE
	RenderingServer.viewport_set_measure_render_time(get_viewport().get_viewport_rid(), true)
	label.add_theme_font_size_override("font_size", roundi(13.0 * maxf(1.0, DisplayServer.screen_get_scale())))
	var player: AnimationPlayer = $CoolGuy/AnimationPlayer
	var clip := player.get_animation_list()[0]
	var idle := player.get_animation(clip)
	idle.loop_mode = Animation.LOOP_LINEAR
	_smooth_body(idle)
	player.play(clip)
	for argument in OS.get_cmdline_user_args():
		if argument.begins_with("--shot="):
			_take_shots(argument.trim_prefix("--shot="))
	_place_camera()


## The clip holds 15 poses a second. Straight lines between them make the head jerk, so what
## carries it moves in curves. The face stays as it is: where a clip skips poses, as for
## eyelids between two blinks, a curve swings far past them.
func _smooth_body(idle: Animation) -> void:
	for track in idle.get_track_count():
		var bone := idle.track_get_path(track).get_concatenated_subnames()
		for part in ["pelvis", "spine_", "neck_", "head", "clavicle_"]:
			if bone.begins_with(part):
				idle.track_set_interpolation_type(track, Animation.INTERPOLATION_CUBIC)


func _process(delta: float) -> void:
	if not seen:
		seen = true
		if OS.has_feature("web"):
			JavaScriptBridge.eval(LOAD_REPORT, true)
	idle_time += delta * float(not held)
	if idle_time > 2.0:
		drift += delta * AUTO_SPEED
	_place_camera()
	frames += 1
	elapsed += delta
	slowest = maxf(slowest, delta)
	if elapsed >= 1.0:
		_report()
		reports += 1
		_log_second()
		_keep_pace()
		frames = 0
		elapsed = 0.0
		slowest = 0.0


func _report() -> void:
	var view := get_viewport()
	var drawn := Vector2i(view.get_visible_rect().size * view.scaling_3d_scale)
	var gpu := RenderingServer.viewport_get_measured_render_time_gpu(view.get_viewport_rid())
	label.text = "%d fps, slowest frame %d ms\nGPU %s, %d x %d\n%s" % [
		roundi(frames / elapsed), roundi(slowest * 1000.0),
		"%.1f ms" % gpu if gpu > 0.0 else "time not reported", drawn.x, drawn.y,
		RenderingServer.get_current_rendering_method() + " on " + RenderingServer.get_current_rendering_driver_name()]
	if OS.has_feature("web"):
		label.text += "\n" + str(JavaScriptBridge.eval(LOAD_REPORT, true))


## Fewer pixels while the phone cannot keep up, all of them again once he is further away.
## Each step costs a hitch, so it takes few and never goes back and forth.
func _keep_pace() -> void:
	var view := get_viewport()
	if held or reports < 4 or not (OS.has_feature("web_android") or OS.has_feature("web_ios")):
		slow_seconds = 0
		return
	var rate := frames / elapsed
	best_rate = maxf(best_rate, rate)
	slow_seconds = slow_seconds + 1 if rate < best_rate * 0.92 else 0
	if slow_seconds >= 2 and view.scaling_3d_scale > LEAST_SCALE + 0.01:
		view.scaling_3d_scale -= 0.075
		slow_seconds = 0
	elif distance > 1.0 and slow_seconds == 0 and view.scaling_3d_scale < PHONE_SCALE - 0.01:
		view.scaling_3d_scale = PHONE_SCALE


func _log_second() -> void:
	var view := get_viewport()
	var size := view.get_visible_rect().size
	session.push_back([roundi(frames / elapsed), roundi(slowest * 1000.0),
		snappedf(RenderingServer.viewport_get_measured_render_time_gpu(view.get_viewport_rid()), 0.1),
		snappedf(distance, 0.01), fingers.size(), int(size.x), int(size.y), snappedf(view.scaling_3d_scale, 0.001)])
	if reports in [8, 20, 40, 60, 90, 120, 180]:
		save_data({"idle": label.text, "session": session.map(func(row: Array) -> String: return ",".join(row.map(str)))})


## Hand the numbers to the page, which keeps them with the artifact.
func save_data(data: Dictionary) -> void:
	if OS.has_feature("web"):
		JavaScriptBridge.eval("window.coolguySave && window.coolguySave(%s)" % JSON.stringify(data), true)


func hold(at_yaw: float, at_distance: float) -> void:
	held = true
	idle_time = 0.0
	drift = 0.0
	yaw = at_yaw
	pitch = 0.03
	distance = at_distance


func release() -> void:
	held = false


func _unhandled_input(event: InputEvent) -> void:
	if held:
		return
	# Touches also arrive as made-up mouse events, which would turn him twice.
	if event.device == InputEvent.DEVICE_ID_EMULATION:
		return
	if event is InputEventScreenTouch:
		if event.pressed:
			fingers[event.index] = event.position
		else:
			fingers.erase(event.index)
	elif event is InputEventScreenDrag:
		_drag_finger(event)
	elif event is InputEventMouseMotion and event.button_mask & MOUSE_BUTTON_MASK_LEFT:
		_turn(event.relative)
	elif event is InputEventMouseButton and event.pressed:
		if event.button_index == MOUSE_BUTTON_WHEEL_UP:
			_zoom(0.92)
		elif event.button_index == MOUSE_BUTTON_WHEEL_DOWN:
			_zoom(1.08)


func _drag_finger(event: InputEventScreenDrag) -> void:
	if fingers.size() < 2:
		_turn(event.relative)
	else:
		var other := Vector2.ZERO
		for index: int in fingers:
			if index != event.index:
				other = fingers[index]
		var before: float = event.position.distance_to(other) - (event.relative.dot((event.position - other).normalized()))
		_zoom(clampf(before / maxf(event.position.distance_to(other), 1.0), 0.8, 1.25))
	fingers[event.index] = event.position


func _turn(relative: Vector2) -> void:
	idle_time = 0.0
	var turn := relative / maxf(1.0, get_viewport().get_visible_rect().size.x)
	yaw -= turn.x * 4.5
	pitch = clampf(pitch + turn.y * 2.5, -0.3, 0.6)


func _zoom(factor: float) -> void:
	idle_time = 0.0
	distance = clampf(distance * factor, 0.42, 3.6)


func _place_camera() -> void:
	# Tall screens need more room at the sides, so step back part of the way.
	var view := get_viewport().get_visible_rect().size
	var reach := distance * maxf(1.0, 0.72 * view.y / view.x)
	var focus := FOCUS_NEAR.lerp(FOCUS_FAR, smoothstep(0.9, 3.2, distance))
	var angle := yaw + 0.55 * sin(drift)
	var direction := Vector3(sin(angle) * cos(pitch), sin(pitch), cos(angle) * cos(pitch))
	camera.look_at_from_position(focus + direction * reach, focus)


## Save fixed views for checking the look: angle, tilt, distance.
func _take_shots(folder: String) -> void:
	set_process(false)
	var views := [[0.35, 0.03, 1.05], [0.05, 0.0, 0.5], [1.35, 0.03, 0.9], [0.3, 0.05, 3.0]]
	for i in views.size():
		yaw = views[i][0]
		pitch = views[i][1]
		distance = views[i][2]
		_place_camera()
		_report()
		for f in 4:
			await get_tree().process_frame
		await RenderingServer.frame_post_draw
		get_viewport().get_texture().get_image().save_png("%s/%d.png" % [folder, i])
	get_tree().quit()
