# Plays a scene that never stands still and adds one material after another that
# the export did not see. page.js measures: this only says what appears when and
# where. Test objects hang before the camera on a black board, so that a pixel
# at a fixed place tells whether one is drawn.
extends Node3D

@export var scenery: Material
@export var backdrop: Material
@export var sky: Material

const LIT := "shader_type spatial;\nuniform float strength = 0.5;\nvoid vertex() { VERTEX *= 0.9 + 0.1 * strength; }\nvoid fragment() { ALBEDO = vec3(0.2, 0.9, 0.2); ROUGHNESS = strength; }\n"
# As many values of its own as a phone lets a shader pass to fragment(). Green if one is wrong.
const FULL := "shader_type spatial;\nrender_mode unshaded;\nvarying vec4 a;\nvarying vec3 b;\nvarying mat3 c;\nvarying float d[2];\nvarying flat int e;\nvoid vertex() { a = vec4(1.0, 2.0, 3.0, VERTEX.x); b = vec3(4.0); c = mat3(vec3(7.0), vec3(8.0), vec3(9.0)); d[0] = 10.0; d[1] = 11.0; e = 12; }\nvoid fragment() { float wrong = distance(a.xyz, vec3(1.0, 2.0, 3.0)) + distance(b, vec3(4.0)) + distance(c[0], vec3(7.0)) + distance(c[1], vec3(8.0)) + distance(c[2], vec3(9.0)) + abs(d[0] - 10.0) + abs(d[1] - 11.0) + abs(float(e) - 12.0); ALBEDO = wrong > 0.01 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 1.0); }\n"
const WAVES := "shader_type spatial;\nvoid vertex() { VERTEX += NORMAL * sin(VERTEX.y * 40.0) * 0.02; }\nvoid fragment() { ALBEDO = vec3(0.1, 0.8, 0.9); METALLIC = 0.2; RIM = 0.5; }\n"
const PARTICLES := "shader_type particles;\nvoid start() { TRANSFORM[3].xyz = vec3(0.0); }\nvoid process() { VELOCITY = vec3(0.0); }\n"
const NEW_SKY := "shader_type sky;\nvoid sky() { COLOR = mix(vec3(0.9, 0.4, 0.5), vec3(0.45, 0.2, 0.5), clamp(EYEDIR.y * 2.0, 0.0, 1.0)); }\n"
const DISTANCE := 8.0
const WIDTH_DEGREES := 36.0
const STEP_SECONDS := 2.5

var camera: Camera3D
var stage: Node3D
var environment: Environment
var half_width := DISTANCE * tan(deg_to_rad(WIDTH_DEGREES / 2.0))


func _ready() -> void:
	camera = Camera3D.new()
	camera.keep_aspect = Camera3D.KEEP_WIDTH
	camera.fov = WIDTH_DEGREES
	camera.rotation_degrees.x = -12 # The scene shows above the results.
	camera.position.y = 1.5
	add_child(camera)

	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-40, 25, 0)
	sun.shadow_enabled = true
	add_child(sun)

	environment = Environment.new()
	environment.background_mode = Environment.BG_SKY
	environment.sky = Sky.new()
	environment.sky.sky_material = sky
	var world := WorldEnvironment.new()
	world.environment = environment
	add_child(world)

	stage = Node3D.new()
	stage.position.z = -12
	add_child(stage)
	var ground := CylinderMesh.new()
	ground.top_radius = 9
	ground.bottom_radius = 9
	ground.height = 0.2
	_add(stage, ground, Vector3(0, -0.6, 0), scenery)
	for i in 60:
		var angle := i * 2.4
		_add(stage, BoxMesh.new() if i % 2 else SphereMesh.new(), Vector3(cos(angle), 0, sin(angle)) * (1.0 + i * 0.12), scenery)

	await get_tree().create_timer(1.0).timeout
	_run()


func _process(delta: float) -> void:
	stage.rotate_y(delta * 0.6)


func _run() -> void:
	var size := get_viewport().get_visible_rect().size
	var top := half_width * size.y / size.x - 1.3
	var board := QuadMesh.new()
	# Farther away than the objects, so larger to cover the same part of the screen.
	var farther := (DISTANCE + 0.8) / DISTANCE
	board.size = Vector2(half_width * 2.0, 2.6) * farther
	_add(camera, board, Vector3(0, (top - 0.6) * farther, -DISTANCE * farther), backdrop)

	var red := StandardMaterial3D.new()
	red.albedo_color = Color(0.9, 0.2, 0.2)
	red.rim_enabled = true
	red.clearcoat_enabled = true

	var glass := StandardMaterial3D.new()
	glass.albedo_color = Color(0.3, 0.5, 1.0, 0.6)
	glass.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	glass.rim_enabled = true

	var textured := StandardMaterial3D.new()
	var image := Image.create(64, 64, true, Image.FORMAT_RGBA8)
	image.fill(Color(1.0, 0.7, 0.1))
	textured.albedo_texture = ImageTexture.create_from_image(image)
	textured.uv1_triplanar = true
	textured.normal_enabled = true

	var colored := StandardMaterial3D.new()
	colored.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	colored.albedo_color = Color(0.5, 1.0, 0.7)
	colored.grow = true
	colored.grow_amount = 0.02

	var particles := GPUParticles3D.new()
	particles.amount = 1
	particles.lifetime = 600.0
	particles.local_coords = true
	particles.explosiveness = 1.0
	particles.process_material = _material(PARTICLES)
	particles.draw_pass_1 = _sphere()
	particles.draw_pass_1.material = scenery

	var steps: Array[Array] = [
		["Standard material, clearcoat and rim", red],
		["Custom lit shader", _material(LIT)],
		["Transparent material", glass],
		["Shader at the phone's varying limit", _material(FULL)],
		["Textured, triplanar, normal map", textured],
		["Moving vertices, metallic", _material(WAVES)],
		["Unshaded, grown", colored],
		["Particle shader", particles],
	]
	_tell("plan", {"steps": steps.map(func(step): return step[0]) + ["Sky shader"], "renderer": RenderingServer.get_current_rendering_method()})
	# The smoothness to compare with.
	_tell("baseline", {})
	await get_tree().create_timer(5.0).timeout
	for i in steps.size():
		var at := Vector3((i % 4 - 1.5) * 1.25, top - 1.2 * (i / 4), -DISTANCE)
		_tell("step", {"index": i, "at": _on_screen(at)})
		if steps[i][1] is Material:
			_add(camera, _sphere(), at, steps[i][1])
		else:
			steps[i][1].position = at
			camera.add_child(steps[i][1])
		await get_tree().create_timer(STEP_SECONDS).timeout
	_tell("step", {"index": steps.size(), "at": _on_screen(Vector3(0, top - 2.2, -DISTANCE)), "sky": true})
	var new_sky := _material(NEW_SKY)
	environment.sky.sky_material = new_sky
	_tell("last", {})


func _tell(event: String, data: Dictionary) -> void:
	data["event"] = event
	JavaScriptBridge.eval("window.phoneTest && window.phoneTest.tell(%s)" % JSON.stringify(data))


func _on_screen(at: Vector3) -> Array:
	var point := camera.unproject_position(camera.global_transform * at) / get_viewport().get_visible_rect().size
	return [point.x, point.y]


func _sphere() -> SphereMesh:
	var mesh := SphereMesh.new()
	mesh.radius = 0.5
	mesh.height = 1.0
	return mesh


func _material(code: String) -> ShaderMaterial:
	var material := ShaderMaterial.new()
	material.shader = Shader.new()
	material.shader.code = code
	return material


func _add(parent: Node3D, mesh: Mesh, at: Vector3, material: Material) -> void:
	var instance := MeshInstance3D.new()
	instance.mesh = mesh
	instance.material_override = material
	instance.position = at
	parent.add_child(instance)
