extends Node
## Measures what each part of the picture costs on this device. Holds a zoomed-in view, shows
## one change at a time and the normal picture between them, and compares the GPU's time.
## The button is the page's: this engine is built without Godot's own.

const SETTLE := 0.9
const MEASURE := 1.6
## More pixels than usual, so that the phone does not lower its clock to save power.
const SCALE := 1.15
const VIEW_YAW := 0.35
const VIEW_DISTANCE := 0.67

@onready var view: Node3D = get_parent()
@onready var body: Node3D = view.get_node("CoolGuy/Skeleton3D")
@onready var hair: MeshInstance3D = body.get_node("Hair")
@onready var brows: MeshInstance3D = body.get_node("Eyebrows")
@onready var lashes: MeshInstance3D = body.get_node("Lashes")
@onready var mustache: MeshInstance3D = body.get_node("Mustache")

var rows: Array[Dictionary] = []


func _ready() -> void:
	if not OS.has_feature("web"):
		return
	# The page saves the list of shaders the normal picture uses after 8 seconds.
	await get_tree().create_timer(10.0).timeout
	_say("Speed test")
	while true:
		await get_tree().create_timer(0.25).timeout
		if JavaScriptBridge.eval("(() => { const wanted = window.coolguyTestWanted === true; window.coolguyTestWanted = false; return wanted; })()", true):
			await _run()


## What the page's button says; it can be pressed only while it offers the test.
func _say(text: String) -> void:
	if OS.has_feature("web"):
		JavaScriptBridge.eval("window.coolguyTest && window.coolguyTest(%s)" % JSON.stringify(text), true)


func _run() -> void:
	var viewport := get_viewport()
	var usual_scale := viewport.scaling_3d_scale
	var usual_msaa := viewport.msaa_3d
	view.hold(VIEW_YAW, VIEW_DISTANCE)
	viewport.scaling_3d_scale = SCALE
	var changes := _changes()
	# A phone starts fast and settles once it is warm.
	_say("Warming up")
	await get_tree().create_timer(10.0).timeout
	var before := await _measure("")
	for i in changes.size():
		_say("Testing %d of %d" % [i + 1, changes.size()])
		changes[i][1].call()
		var row := await _measure(changes[i][0])
		changes[i][2].call()
		var after := await _measure("")
		row["normal_ms"] = snappedf((before["ms"] + after["ms"]) * 0.5, 0.01)
		row["normal_fps"] = snappedf((before["fps"] + after["fps"]) * 0.5, 0.1)
		rows.push_back(row)
		view.save_data({"speed_test": rows.map(func(r: Dictionary) -> String: return JSON.stringify(r)), "speed_size": str(viewport.get_visible_rect().size * SCALE)})
		before = after
	viewport.scaling_3d_scale = usual_scale
	viewport.msaa_3d = usual_msaa
	view.release()
	_say("Done, thank you")
	await get_tree().create_timer(4.0).timeout
	rows.clear()
	_say("Speed test")


## Some phones lose the graphics device when settings change while shaders compile.
func _compiled() -> void:
	for i in 100:
		if not OS.has_feature("web") or JavaScriptBridge.eval("!window.__godotWebGPUCompilesPending", true):
			return
		await get_tree().create_timer(0.1).timeout


func _measure(title: String) -> Dictionary:
	# A changed picture can need new shaders: they start compiling with its first frames.
	await get_tree().create_timer(0.3).timeout
	await _compiled()
	await get_tree().create_timer(SETTLE).timeout
	var rid := get_viewport().get_viewport_rid()
	var times: Array[float] = []
	var start := Time.get_ticks_usec()
	while Time.get_ticks_usec() - start < MEASURE * 1e6:
		await get_tree().process_frame
		times.push_back(RenderingServer.viewport_get_measured_render_time_gpu(rid))
	var seconds := (Time.get_ticks_usec() - start) / 1e6
	var frames := times.size()
	times.sort()
	return {"what": title, "ms": snappedf(times[frames / 2], 0.01), "fps": snappedf(frames / seconds, 0.1)}


## Each: name, how to change it, how to change it back. Those that need every shader anew come
## last, as they are the ones a phone's driver may not survive; each result is saved at once.
func _changes() -> Array[Array]:
	var viewport := get_viewport()
	var skin: MeshInstance3D = body.get_node("Skin")
	var key: Light3D = view.get_node("Key")
	var teal: Light3D = view.get_node("RimTeal")
	var fine: Array[MeshInstance3D] = [brows, lashes, mustache]
	return [
		_swap("hair edges lit per pixel", [hair], "pixel"),
		_swap("hair without soft edges", [hair], "bare"),
		_swap("fine hair lit per pixel", fine, "pixel"),
		_toggle("no hair", [hair]),
		_toggle("no fine hair", fine),
		_toggle("no skin", [skin]),
		_toggle("no teal light", [teal]),
		["no shadow", func() -> void: key.shadow_enabled = false, func() -> void: key.shadow_enabled = true],
		["teal shadow computed", func() -> void: teal.shadow_enabled = true, func() -> void: teal.shadow_enabled = false],
		["flickering shadow edges", func() -> void: RenderingServer.positional_soft_shadow_filter_set_quality(RenderingServer.SHADOW_QUALITY_SOFT_VERY_LOW),
			func() -> void: RenderingServer.positional_soft_shadow_filter_set_quality(RenderingServer.SHADOW_QUALITY_SOFT_LOW)],
		["softer shadow edges", func() -> void: RenderingServer.positional_soft_shadow_filter_set_quality(RenderingServer.SHADOW_QUALITY_SOFT_MEDIUM),
			func() -> void: RenderingServer.positional_soft_shadow_filter_set_quality(RenderingServer.SHADOW_QUALITY_SOFT_LOW)],
		["small shadow map", func() -> void:
			viewport.positional_shadow_atlas_size = 2048
			viewport.set_positional_shadow_atlas_quadrant_subdiv(0, Viewport.SHADOW_ATLAS_QUADRANT_SUBDIV_4), func() -> void:
			viewport.positional_shadow_atlas_size = 4096
			viewport.set_positional_shadow_atlas_quadrant_subdiv(0, Viewport.SHADOW_ATLAS_QUADRANT_SUBDIV_1)],
		["2 samples", func() -> void: viewport.msaa_3d = Viewport.MSAA_2X, func() -> void: viewport.msaa_3d = Viewport.MSAA_4X],
		["1 sample", func() -> void: viewport.msaa_3d = Viewport.MSAA_DISABLED, func() -> void: viewport.msaa_3d = Viewport.MSAA_4X],
	]


func _toggle(title: String, nodes: Array) -> Array:
	return [title, func() -> void: _show_all(nodes, false), func() -> void: _show_all(nodes, true)]


func _show_all(nodes: Array, shown: bool) -> void:
	for node: Node3D in nodes:
		node.visible = shown


## With the materials in mat/test. They are files because the export prepares shaders only for
## materials it finds.
func _swap(title: String, meshes: Array, version: String) -> Array:
	var usual := meshes.map(func(mesh: MeshInstance3D) -> Material: return mesh.get_surface_override_material(0))
	var other := meshes.map(func(mesh: MeshInstance3D) -> Material: return load("res://mat/test/%s_%s.tres" % [mesh.name.to_lower(), version]))
	return [title, func() -> void: _wear(meshes, other), func() -> void: _wear(meshes, usual)]


func _wear(meshes: Array, materials: Array) -> void:
	for i in meshes.size():
		meshes[i].set_surface_override_material(0, materials[i])
