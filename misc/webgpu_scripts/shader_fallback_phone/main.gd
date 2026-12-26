# A floor, a sun with shadows and a crowd of moving things, all baked. Then
# three objects one after the other whose materials are made here, so that the
# exporter has never seen their shaders. page.html times them.
extends Node3D

const WAVES := "shader_type spatial;
uniform vec3 one : source_color = vec3(1.0, 0.0, 0.6);
uniform vec3 two : source_color = vec3(0.8, 0.0, 0.9);
void vertex() { VERTEX += NORMAL * 0.08 * sin(VERTEX.y * 12.0 + TIME * 3.0); }
void fragment() { ALBEDO = mix(one, two, step(0.5, fract(UV.y * 8.0))); ROUGHNESS = 0.4; }
"

@export var floor_material: Material
@export var crowd_materials: Array[Material]
@export var sky_material: Material

var crowd: Array[MeshInstance3D] = []
var camera := Camera3D.new()


func _ready() -> void:
	camera.keep_aspect = Camera3D.KEEP_WIDTH
	camera.fov = 50.0
	add_child(camera)
	camera.look_at_from_position(Vector3(0, 5, 11), Vector3(0, 2.4, 0))

	var world := WorldEnvironment.new()
	world.environment = Environment.new()
	world.environment.background_mode = Environment.BG_SKY
	world.environment.sky = Sky.new()
	world.environment.sky.sky_material = sky_material
	add_child(world)

	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-50, -35, 0)
	sun.shadow_enabled = true
	sun.directional_shadow_max_distance = 40.0
	add_child(sun)

	var ground := PlaneMesh.new()
	ground.size = Vector2(60, 60)
	_add(ground, floor_material, Vector3.ZERO)

	var shapes: Array[Mesh] = [BoxMesh.new(), SphereMesh.new(), CylinderMesh.new(), TorusMesh.new()]
	var size: int = JavaScriptBridge.eval("Check.crowd", true)
	for i in size:
		var thing := _add(shapes[i % shapes.size()], crowd_materials[i % crowd_materials.size()], Vector3.ZERO)
		thing.scale = Vector3.ONE * 0.45
		crowd.append(thing)

	_run()


func _process(_delta: float) -> void:
	# Rings that turn behind the place where the late objects appear.
	var time := Time.get_ticks_msec() / 1000.0
	for i in crowd.size():
		var ring := i % 10
		var angle := TAU * i / crowd.size() * 10.0 + time * (0.1 + 0.02 * ring) * (1 if ring % 2 else -1)
		var radius := 3.0 + ring * 0.8
		crowd[i].position = Vector3(cos(angle) * radius, 0.6 + 0.4 * sin(time * 2.0 + i) + ring * 0.12, sin(angle) * radius - 9.0)
		crowd[i].rotation = Vector3(time + i, time * 0.7, 0)


func _run() -> void:
	while not JavaScriptBridge.eval("Check.shown()", true):
		await get_tree().create_timer(0.1).timeout
	await get_tree().create_timer(5.0).timeout

	var coat := StandardMaterial3D.new()
	coat.albedo_color = Color(1.0, 0.35, 0.0)
	coat.clearcoat_enabled = true
	coat.rim_enabled = true
	await _late("Coated ball", Vector3(-2.5, 1.1, 2.0), SphereMesh.new(), coat, "r")

	var waves := ShaderMaterial.new()
	waves.shader = Shader.new()
	waves.shader.code = WAVES
	await _late("Waving pillar", Vector3(0, 1.1, 2.0), CapsuleMesh.new(), waves, "m")

	var glow := StandardMaterial3D.new()
	glow.albedo_color = Color(0.0, 0.8, 0.2, 0.85)
	glow.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	glow.emission_enabled = true
	glow.emission = Color(0.0, 0.3, 0.05)
	await _late("Glowing box", Vector3(2.5, 1.1, 2.0), BoxMesh.new(), glow, "g")

	JavaScriptBridge.eval("Check.finish()", true)


# Adds an object and waits until the page has seen its colour on the screen.
func _late(title: String, at: Vector3, mesh: Mesh, material: Material, color: String) -> void:
	var place := camera.unproject_position(at) / get_viewport().get_visible_rect().size
	JavaScriptBridge.eval("Check.start('%s', %f, %f, '%s')" % [title, place.x, place.y, color], true)
	_add(mesh, material, at).scale = Vector3.ONE * 1.4
	while not JavaScriptBridge.eval("Check.arrived()", true):
		await get_tree().process_frame
	await get_tree().create_timer(3.0).timeout


func _add(mesh: Mesh, material: Material, at: Vector3) -> MeshInstance3D:
	var instance := MeshInstance3D.new()
	instance.mesh = mesh
	instance.material_override = material
	instance.position = at
	add_child(instance)
	return instance
