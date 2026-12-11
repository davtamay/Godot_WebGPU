extends Node3D
## Isolated rendering-cost fixture: original resources, fixed poses and time.
## It is not a gameplay/frame-pacing benchmark. Run gameplay separately.

var config: Dictionary
var camera: Camera3D
var lights: Array[SpotLight3D] = []
var settle := 180
var phase := 0
var last_sample := 0

func _ready() -> void:
	config = JSON.parse_string(FileAccess.get_file_as_string("res://render-cost.json"))
	Engine.max_fps = 60
	Engine.time_scale = 0.0
	for node in get_tree().root.get_children():
		if node != self:
			node.process_mode = Node.PROCESS_MODE_DISABLED
	var scene: Node = load(config.scene).instantiate()
	freeze(scene)
	add_child(scene)
	if config.has("stream_manifest"):
		var manifest: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(config.stream_manifest))
		for area_id in config.areas:
			var area: Node = load(manifest.areas[area_id].root).instantiate()
			scene.add_child(area)
			for id in manifest.areas[area_id].cells:
				var cell: Dictionary = manifest.cells[id]
				var instance: Node = load(cell.scene).instantiate()
				var parent: Node = area.get_node(cell.get("parent", "."))
				for child in instance.get_children():
					instance.remove_child(child)
					freeze(child)
					parent.add_child(child)
				instance.free()
	for override_ in config.get("properties", []):
		scene.get_node(override_.path).set(override_.property, override_.value)
	camera = Camera3D.new()
	add_child(camera)
	camera.fov = config.get("fov", 65.0)
	camera.near = config.get("near", 0.12)
	camera.far = config.get("far", 230.0)
	camera.make_current()
	set_pose(0)
	RenderingServer.viewport_set_measure_render_time(get_viewport().get_viewport_rid(), true)
	print("RENDER_COST_SETUP ", JSON.stringify({"label": config.label, "spots": lights.size(), "msaa": get_viewport().msaa_3d, "scale": get_viewport().scaling_3d_scale, "engine": Engine.get_version_info().hash}))

func freeze(node: Node) -> void:
	# No gameplay scripts run in this isolated cost fixture. Assets are unchanged.
	if node.get_script() != null:
		node.set_script(null)
	node.process_mode = Node.PROCESS_MODE_DISABLED
	if node is RigidBody3D:
		node.freeze = true
	if node is GPUParticles3D:
		node.use_fixed_seed = true
		node.seed = 1729
		node.preprocess = node.lifetime
	if node is SpotLight3D and node.shadow_enabled:
		lights.append(node)
	for child in node.get_children():
		freeze(child)

func set_pose(index: int) -> void:
	phase = index
	var pose: Dictionary = config.poses[index]
	var eye: Array = pose.eye
	var target: Array = pose.target
	camera.look_at_from_position(Vector3(eye[0], eye[1], eye[2]), Vector3(target[0], target[1], target[2]))
	settle = 180

func _process(_delta: float) -> void:
	# Static transforms would cache positional shadows. Dirty the same maps each
	# frame, without changing light state or pixels, to retain shadow draw cost.
	for light in lights:
		light.shadow_enabled = true
	if settle > 0:
		settle -= 1
		if settle == 0:
			print("RENDER_COST_READY ", JSON.stringify({"phase": phase, "pose": config.poses[phase]}))
	var now := Time.get_ticks_msec()
	if settle == 0 and now - last_sample >= 250:
		last_sample = now
		print("RENDER_COST_SAMPLE ", JSON.stringify({"phase": phase, "ticks_ms": now, "gpu_ms": RenderingServer.viewport_get_measured_render_time_gpu(get_viewport().get_viewport_rid()), "cpu_ms": RenderingServer.viewport_get_measured_render_time_cpu(get_viewport().get_viewport_rid()), "draws": Performance.get_monitor(Performance.RENDER_TOTAL_DRAW_CALLS_IN_FRAME), "primitives": Performance.get_monitor(Performance.RENDER_TOTAL_PRIMITIVES_IN_FRAME)}))

func _unhandled_key_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		var index: int = event.keycode - KEY_1
		if index >= 0 and index < config.poses.size():
			set_pose(index)
