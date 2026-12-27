extends Node3D
# The scoreboard scene in Godot. ../playcanvas/scene.js is its counterpart: both
# read scene.json and draw the same random numbers in the same order.

# In a file, so that the export bakes its shader.
const MATERIAL: StandardMaterial3D = preload("res://material.tres")

var spec: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://scene.json"))
var object_count := 500
var unique := false
var moving := false
var random_state: int = int(spec.seed)
var objects: Array[MeshInstance3D] = []
var places: PackedVector3Array = []
var camera := Camera3D.new()
var frame := 0
# Warm-up rounds repeat the same views. The round that counts goes on from there
# to views nothing has drawn before, as a moving camera does: with old ones, what
# an engine keeps from frame to frame would look better than it is.
var warm_round := 0
var counting := false
# The engine remembers what it drew while shaders were compiling, which differs from
# run to run. So the views that count are played once before (which makes the
# push-constant buffer grow, if they need that), and then the render targets are made
# anew, as what the driver knows about a target goes with it.
var rehearsing := false
var rehearsed := false
var targets_halved := false
var frames_after := 0


func _ready() -> void:
	object_count = int(_query("n", "500"))
	unique = _query("unique", "0") == "1"
	moving = _query("moving", "0") == "1"
	_build()


func _query(p_name: String, p_default: String) -> String:
	if not OS.has_feature("web"):
		return p_default
	var value: Variant = JavaScriptBridge.eval("new URLSearchParams(location.search).get('%s')" % p_name, true)
	return value if value is String else p_default


func _process(_delta: float) -> void:
	if frames_after > 0:
		frames_after += 1
		if frames_after == 5:
			_tell("scoreboard.finish()")
		return
	if targets_halved:
		_scale_targets(1.0)
		targets_halved = false
	if rehearsing and frame == 2 * int(spec.frames):
		rehearsing = false
		rehearsed = true
		_scale_targets(0.5)
		targets_halved = true
		_tell("scoreboard.unsettle()")
		frame = 0
	if counting and frame == 2 * int(spec.frames):
		_tell("scoreboard.end(%d)" % int(spec.frames))
		frames_after = 1
		return
	if not counting and not rehearsing and frame == int(spec.frames):
		warm_round += 1
		if _tell("scoreboard.settled()"):
			if rehearsed:
				counting = true
				_begin()
			else:
				rehearsing = true
		elif warm_round == int(spec.warm_rounds):
			_tell("scoreboard.errors.push('The engine does not settle')")
			frame = 0
		else:
			frame = 0
	_pose()
	frame += 1


func _scale_targets(p_scale: float) -> void:
	get_viewport().scaling_3d_scale = p_scale
	RenderingServer.directional_shadow_atlas_set_size(int(spec.sun.shadow_size * p_scale), true)


func _begin() -> void:
	_tell("scoreboard.begin(%s)" % JSON.stringify({
		"engine": "Godot %s" % Engine.get_version_info().string,
		"renderer": RenderingServer.get_current_rendering_method(),
		"objects": object_count,
		"random": "%.6f" % _random(), # Equal in both engines if all before it was.
		"warm_rounds": warm_round,
		"width": get_window().size.x,
		"height": get_window().size.y,
	}))


func _tell(p_script: String) -> Variant:
	return JavaScriptBridge.eval(p_script, true) if OS.has_feature("web") else null


func _pose() -> void:
	var angle := deg_to_rad(frame * float(spec.camera.degrees_per_frame))
	var radius: float = spec.camera.radius
	camera.look_at_from_position(Vector3(sin(angle) * radius, spec.camera.height, cos(angle) * radius), Vector3(0, spec.camera.target_height, 0))
	if moving:
		var phase := frame * float(spec.motion.radians_per_frame)
		var height: float = spec.motion.height
		for i in objects.size():
			objects[i].position.y = places[i].y + height * (1.0 + sin(phase + i))


func _build() -> void:
	var environment := Environment.new()
	environment.background_mode = Environment.BG_COLOR
	environment.background_color = _color(spec.background)
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.ambient_light_color = Color.WHITE
	environment.ambient_light_energy = spec.ambient
	environment.tonemap_mode = Environment.TONE_MAPPER_ACES
	var world := WorldEnvironment.new()
	world.environment = environment
	add_child(world)

	camera.fov = spec.camera.fov
	camera.near = spec.camera.near
	camera.far = spec.camera.far
	add_child(camera)

	RenderingServer.directional_shadow_atlas_set_size(int(spec.sun.shadow_size), true)
	var sun := DirectionalLight3D.new()
	sun.light_energy = spec.sun.energy
	sun.shadow_enabled = true
	sun.directional_shadow_mode = DirectionalLight3D.SHADOW_ORTHOGONAL
	sun.directional_shadow_max_distance = spec.sun.shadow_distance
	add_child(sun)
	sun.look_at_from_position(Vector3(spec.sun.from[0], spec.sun.from[1], spec.sun.from[2]), Vector3.ZERO)

	var grid := int(spec.lights.grid)
	var center := (grid - 1) / 2.0
	for j in grid:
		for i in grid:
			var light := OmniLight3D.new()
			light.position = Vector3((i - center) * spec.lights.spacing, spec.lights.height, (j - center) * spec.lights.spacing)
			light.light_color = _color(spec.materials[(i + j * grid) % spec.materials.size()].color)
			light.light_energy = spec.lights.energy
			light.omni_range = spec.lights.range
			add_child(light)

	# In tiles, because the Mobile renderer lights a mesh with 8 omni lights at most.
	var tiles := int(spec.floor_tiles)
	var tile_size: float = spec.floor_size / tiles
	var plane := PlaneMesh.new()
	plane.size = Vector2.ONE * tile_size
	var floor_material := _material(_color(spec.floor.color), spec.floor.metallic, spec.floor.roughness)
	for j in tiles:
		for i in tiles:
			var tile := MeshInstance3D.new()
			tile.mesh = plane
			tile.material_override = floor_material
			tile.position = Vector3((i - (tiles - 1) / 2.0) * tile_size, 0, (j - (tiles - 1) / 2.0) * tile_size)
			tile.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
			add_child(tile)

	# Rings and segments that give PlayCanvas's triangle counts.
	var sphere := SphereMesh.new()
	sphere.radial_segments = 32
	sphere.rings = 15
	var torus := TorusMesh.new()
	torus.inner_radius = 0.25
	torus.outer_radius = 0.5
	torus.rings = 24
	torus.ring_segments = 12
	var meshes: Array[Mesh] = [BoxMesh.new(), sphere, torus]
	var materials: Array[StandardMaterial3D] = []
	for m: Dictionary in spec.materials:
		materials.append(_material(_color(m.color), m.metallic, m.roughness))

	for i in object_count:
		var kind := int(_random() * meshes.size())
		var x := (_random() - 0.5) * float(spec.spread)
		var z := (_random() - 0.5) * float(spec.spread)
		var size := 0.4 + _random() * 0.8
		var turn := _random() * TAU
		var material := int(_random() * materials.size())
		var object := MeshInstance3D.new()
		object.mesh = meshes[kind]
		object.material_override = _unique_material(i) if unique else materials[material]
		object.position = Vector3(x, size * 0.5, z)
		object.rotation.y = turn
		object.scale = Vector3.ONE * size
		add_child(object)
		objects.append(object)
		places.append(object.position)


func _color(p_rgb: Array) -> Color:
	return Color(p_rgb[0], p_rgb[1], p_rgb[2])


func _material(p_color: Color, p_metallic: float, p_roughness: float) -> StandardMaterial3D:
	var material: StandardMaterial3D = MATERIAL.duplicate()
	material.albedo_color = p_color
	material.metallic = p_metallic
	material.roughness = p_roughness
	return material


# No two objects can share a draw.
func _unique_material(p_index: int) -> StandardMaterial3D:
	var color := Color.from_hsv(fmod(p_index * 0.6180339887, 1.0), 0.6, 0.9)
	return _material(color, p_index % 2, 0.3 + 0.5 * ((p_index * 7) % 13) / 13.0)


# mulberry32, on 32 bits of GDScript's 64.
func _random() -> float:
	random_state = (random_state + 0x6D2B79F5) & 0xFFFFFFFF
	var t := _multiply(random_state ^ (random_state >> 15), random_state | 1)
	t = ((t + _multiply(t ^ (t >> 7), t | 61)) & 0xFFFFFFFF) ^ t
	return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0


func _multiply(p_a: int, p_b: int) -> int:
	return ((p_a & 0xFFFF) * p_b + ((((p_a >> 16) * (p_b & 0xFFFF)) & 0xFFFF) << 16)) & 0xFFFFFFFF
