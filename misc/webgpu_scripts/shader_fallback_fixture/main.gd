# One object per way a material that is made at run time reaches a renderer.
# Everything stands still, so that a picture can be compared with the one of an
# export that baked the same shaders. shader-fallback-smoke.mjs plays it.
extends Node3D

@export var baked: Material

# With ?absent only what the export knows is there: the picture a player sees
# while the other shaders are being compiled.
var absent := false

const LIT := "shader_type spatial;\nuniform float strength = 0.5;\nvoid vertex() { VERTEX *= 0.9 + 0.1 * strength; }\nvoid fragment() { ALBEDO = vec3(%s) * (0.5 + 0.5 * step(0.5, fract(UV.x * 4.0))); ROUGHNESS = strength; }\n"
# As many values of its own as a phone lets a shader pass to fragment(), and a
# texture whose mip levels differ in color: a wrong value or level shows.
const FULL := "shader_type spatial;\nrender_mode unshaded;\nuniform sampler2D levels : filter_linear_mipmap;\nvarying vec4 a;\nvarying vec3 b;\nvarying mat3 c;\nvarying float d[2];\nvarying flat int e;\nvoid vertex() { a = vec4(1.0, 2.0, 3.0, VERTEX.x); b = vec3(4.0); c = mat3(vec3(7.0), vec3(8.0), vec3(9.0)); d[0] = 10.0; d[1] = 11.0; e = 12; }\nvoid fragment() { float wrong = distance(a.xyz, vec3(1.0, 2.0, 3.0)) + distance(b, vec3(4.0)) + distance(c[0], vec3(7.0)) + distance(c[1], vec3(8.0)) + distance(c[2], vec3(9.0)) + abs(d[0] - 10.0) + abs(d[1] - 11.0) + abs(float(e) - 12.0); ALBEDO = wrong > 0.01 ? vec3(0.0, 1.0, 0.0) : texture(levels, UV).rgb; }\n"
const CANVAS := "shader_type canvas_item;\nvoid fragment() { COLOR = vec4(UV, 0.0, 1.0); }\n"
const SKY := "shader_type sky;\nvoid sky() { COLOR = mix(vec3(0.1, 0.2, 0.3), vec3(0.2, 0.4, 0.8), EYEDIR.y * 0.5 + 0.5); }\n"
const FOG := "shader_type fog;\nvoid fog() { DENSITY = 0.4; ALBEDO = vec3(1.0, 0.4, 0.8); EMISSION = vec3(0.1, 0.0, 0.05); }\n"
const PARTICLES := "shader_type particles;\nvoid start() { TRANSFORM[3].xyz = vec3(float(INDEX) * 0.3 - 0.3, 1.5, 0.0); COLOR = vec4(1.0, 0.5, 0.0, 1.0); }\nvoid process() { VELOCITY = vec3(0.0); }\n"


func _ready() -> void:
	absent = "absent" in str(JavaScriptBridge.eval("window.location.search"))
	var camera := Camera3D.new()
	camera.position = Vector3(0, 1.6, 7)
	camera.rotation_degrees.x = -10
	camera.fov = 45
	add_child(camera)

	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-50, 30, 0)
	sun.shadow_enabled = true
	add_child(sun)

	var sky_material := ShaderMaterial.new()
	sky_material.shader = null if absent else _shader(SKY)
	var environment := Environment.new()
	environment.sky = Sky.new()
	environment.sky.sky_material = null if absent else sky_material
	environment.background_mode = Environment.BG_SKY
	environment.volumetric_fog_enabled = RenderingServer.get_current_rendering_method() == "forward_plus"
	environment.volumetric_fog_density = 0.0
	environment.volumetric_fog_temporal_reprojection_enabled = false
	var world := WorldEnvironment.new()
	world.environment = environment
	add_child(world)

	var floor_mesh := PlaneMesh.new()
	floor_mesh.size = Vector2(12, 6)
	_add(floor_mesh, Vector3(0, -0.5, 0), baked)

	# Built-in material with a combination of features no resource has.
	var standard := StandardMaterial3D.new()
	standard.albedo_color = Color(0.9, 0.2, 0.2)
	standard.rim_enabled = true
	standard.clearcoat_enabled = true
	standard.emission_enabled = true
	standard.emission = Color(0.1, 0, 0)
	_add(SphereMesh.new(), Vector3(-2.8, 0, 0), standard)

	var custom := _material(LIT % "0.2, 0.9, 0.2")
	_add(BoxMesh.new(), Vector3(-1.4, 0, 0), custom)

	var glass := StandardMaterial3D.new()
	glass.albedo_color = Color(0.3, 0.5, 1.0, 0.5)
	glass.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	glass.cull_mode = BaseMaterial3D.CULL_DISABLED
	glass.rim_enabled = true
	_add(SphereMesh.new(), Vector3(0, 0, 0), glass)

	# On top of a material that the export knows.
	var outline := StandardMaterial3D.new()
	outline.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	outline.cull_mode = BaseMaterial3D.CULL_FRONT
	outline.grow = true
	outline.grow_amount = 0.08
	outline.albedo_color = Color(1, 1, 0)
	var with_next: Material = baked.duplicate()
	with_next.next_pass = outline
	_add(BoxMesh.new(), Vector3(1.4, 0, 0), baked if absent else with_next)

	var tint := _material("shader_type spatial;\nrender_mode unshaded, blend_add;\nvoid fragment() { ALBEDO = vec3(0.0, 0.0, 0.4); }\n")
	var covered := _add(SphereMesh.new(), Vector3(2.8, 0, 0), baked)
	covered.material_overlay = null if absent else tint

	var full := _material(FULL)
	full.set_shader_parameter("levels", _levels())
	_add(BoxMesh.new(), Vector3(2.8, 1.5, 0), full)

	var fog := FogVolume.new()
	fog.shape = RenderingServer.FOG_VOLUME_SHAPE_BOX
	fog.size = Vector3(1.2, 1.2, 1.2)
	fog.position = Vector3(1.4, 1.3, 0)
	fog.material = _material(FOG)
	fog.visible = not absent
	add_child(fog)

	var particles := GPUParticles3D.new()
	particles.amount = 3
	particles.lifetime = 600.0
	particles.explosiveness = 1.0
	particles.process_material = _material(PARTICLES)
	particles.draw_pass_1 = SphereMesh.new()
	particles.draw_pass_1.radius = 0.12
	particles.draw_pass_1.height = 0.24
	particles.position = Vector3(0, 1.3, 0)
	particles.visible = not absent
	add_child(particles)

	var rect := ColorRect.new()
	rect.material = _material(CANVAS)
	rect.position = Vector2(10, 10)
	rect.size = Vector2(80, 60)
	rect.visible = not absent
	add_child(rect)

	# Gone before its shader can be ready, and one that changes its mind. Only
	# these two shaders have this render mode: whether their compiles still fail
	# in time to be reported depends on the speed of the machine.
	var short_lived := _add(BoxMesh.new(), Vector3(0, 0, -1), _material(_gone("1.0, 0.0, 1.0")))
	var changed := _material(_gone("0.0, 1.0, 1.0"))
	_add(PrismMesh.new(), Vector3(-1.4, 1.3, 0), changed)
	for i in 3:
		await get_tree().process_frame
	short_lived.queue_free()
	changed.shader.code = LIT % "0.9, 0.6, 0.1"
	print("FIXTURE READY")


func _gone(color: String) -> String:
	return (LIT % color).insert(LIT.find("uniform"), "render_mode diffuse_lambert;\n")


# A texture with one color per mip level.
func _levels() -> ImageTexture:
	var data := PackedByteArray()
	var size := 256
	var level := 0
	while size > 0:
		for i in size * size:
			data.append_array([255 if level & 1 else 60, 255 if level & 2 else 60, 255 if level & 4 else 60, 255])
		size /= 2
		level += 1
	return ImageTexture.create_from_image(Image.create_from_data(256, 256, true, Image.FORMAT_RGBA8, data))


func _shader(code: String) -> Shader:
	var shader := Shader.new()
	shader.code = code
	return shader


func _material(code: String) -> ShaderMaterial:
	var material := ShaderMaterial.new()
	material.shader = _shader(code)
	return material


func _add(mesh: Mesh, at: Vector3, material: Material) -> MeshInstance3D:
	var instance := MeshInstance3D.new()
	instance.mesh = mesh
	instance.material_override = material
	instance.position = at
	instance.visible = not absent or material == baked
	add_child(instance)
	return instance
