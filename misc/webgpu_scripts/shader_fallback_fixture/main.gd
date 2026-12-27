# Two rows of four cells, 100 pixels to the unit; shader-fallback-smoke.mjs
# looks at the middle of each. The mirror between them shows what a reflection
# probe recorded once. Only the grey material of the lower left two and the
# mirror's are resources, so they are the only ones the exporter knows.
extends Node3D

const SPATIAL := "shader_type spatial;\nrender_mode unshaded%s;\nvoid fragment() { ALBEDO = vec3(%s); }\n"
const LIT := "shader_type spatial;\nvoid vertex() { VERTEX.y += 0.1; }\nvoid fragment() { ALBEDO = vec3(1.0, 0.5, 0.0); }\n"
const CANVAS := "shader_type canvas_item;\nuniform vec4 tint : source_color;\nvoid fragment() { COLOR = tint; }\n"
const PARTICLES := "shader_type particles;\nvoid start() { TRANSFORM = EMISSION_TRANSFORM; }\n"
const SKY := "shader_type sky;\nvoid sky() { COLOR = vec3(0.0, 0.0, 0.1); }\n"
const FOG := "shader_type fog;\nvoid fog() { DENSITY = 4.0; ALBEDO = vec3(0.0); EMISSION = vec3(0.5, 0.0, 0.5); }\n"

## The sky before the one whose shader is missing.
@export var baked_sky: ShaderMaterial

func _ready() -> void:
	if JavaScriptBridge.eval("location.search.includes('shadow')", true):
		await _show_shadow()
		return
	if JavaScriptBridge.eval("location.search.includes('swap')", true):
		await _show_swap()
		return

	var forward_plus := RenderingServer.get_current_rendering_method() == "forward_plus"

	var camera := Camera3D.new()
	_place(camera)

	var sky := Sky.new()
	sky.sky_material = _shader_material(SKY)
	sky.radiance_size = Sky.RADIANCE_SIZE_32
	var environment := Environment.new()
	environment.background_mode = Environment.BG_SKY
	environment.sky = sky
	if forward_plus:
		environment.volumetric_fog_enabled = true
		environment.volumetric_fog_density = 0.0
		environment.volumetric_fog_length = 20.0
		environment.volumetric_fog_temporal_reprojection_enabled = false
	var world := WorldEnvironment.new()
	world.environment = environment
	add_child(world)

	# Lights the default material, which stands in for a shader that is missing.
	# The mirror has a layer of its own, or it would show the light's glare.
	var light := DirectionalLight3D.new()
	light.light_cull_mask = 1
	add_child(light)
	$Mirror.layers = 4

	# Behind the camera, on a layer that only the probe sees.
	camera.cull_mask = 1 | 4
	var reflected := MeshInstance3D.new()
	reflected.mesh = QuadMesh.new()
	reflected.mesh.size = Vector2(8, 8)
	reflected.material_override = _shader_material(SPATIAL % [", cull_disabled", "1.0, 0.5, 0.0"])
	reflected.position.z = 3
	reflected.layers = 2
	add_child(reflected)
	var probe := ReflectionProbe.new()
	probe.size = Vector3(10, 10, 8)
	probe.interior = true
	probe.ambient_mode = ReflectionProbe.AMBIENT_DISABLED
	probe.cull_mask = 2
	probe.position.z = 0.5
	add_child(probe)

	var standard := StandardMaterial3D.new()
	standard.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	standard.cull_mode = BaseMaterial3D.CULL_DISABLED
	standard.grow = true
	standard.albedo_color = Color(1, 0, 0)
	_add_square(Vector3(-2.4, 0.9, 0), standard)

	# Behind the camera: only for the list of missing shaders, which
	# the export for _show_shadow() bakes from.
	_add_square(Vector3(0, 0, 20), _shader_material(LIT))

	_add_square(Vector3(-0.8, 0.9, 0), _shader_material(SPATIAL % ["", "0.0, 1.0, 0.0"]))

	# New code for a shader that is in use.
	var changed := _shader_material(SPATIAL % ["", "0.0, 1.0, 0.0"])
	_add_square(Vector3(0.8, 0.9, 0), changed)
	await get_tree().process_frame
	await get_tree().process_frame
	changed.shader.code = SPATIAL % ["", "0.0, 0.0, 1.0"]

	# A parameter set while the shader is not there has to count later.
	var rect := ColorRect.new()
	var canvas := _shader_material(CANVAS)
	rect.material = canvas
	rect.position = Vector2(510, 40)
	rect.size = Vector2(100, 100)
	add_child(rect)
	await get_tree().process_frame
	canvas.set_shader_parameter("tint", Color(1, 1, 0))

	var square: QuadMesh = $NextPass.mesh
	var with_next_pass: StandardMaterial3D = square.material.duplicate()
	with_next_pass.next_pass = _shader_material(SPATIAL % [", blend_add", "0.0, 1.0, 1.0"])
	$NextPass.material_override = with_next_pass
	$Overlay.material_overlay = _shader_material(SPATIAL % [", blend_sub", "0.0, 1.0, 1.0"])

	var particles := GPUParticles3D.new()
	particles.amount = 1
	particles.lifetime = 600.0
	particles.explosiveness = 1.0
	particles.process_material = _shader_material(PARTICLES)
	particles.draw_pass_1 = square
	particles.position = Vector3(0.8, -0.9, 0)
	add_child(particles)

	if forward_plus:
		var fog := FogVolume.new()
		fog.shape = RenderingServer.FOG_VOLUME_SHAPE_BOX
		fog.size = Vector3(1, 1, 2)
		fog.material = _shader_material(FOG)
		fog.position = Vector3(2.4, -0.9, 0)
		add_child(fog)

	if JavaScriptBridge.eval("location.search.includes('lowpower')", true):
		# From here on a frame is drawn only when something asks for it.
		OS.low_processor_usage_mode = true
	if JavaScriptBridge.eval("location.search.includes('taa')", true):
		# A renderer feature that needs a further group of shader variants.
		# It compiles effects synchronously, so it waits as a game has to.
		await get_tree().create_timer(1.0).timeout
		while JavaScriptBridge.eval("window.__godotWebGPUCompilesPending", true) > 0:
			await get_tree().process_frame
		get_viewport().use_taa = true
		print("TAA ON")
	print("FIXTURE READY")


func _shader_material(code: String) -> ShaderMaterial:
	var material := ShaderMaterial.new()
	material.shader = Shader.new()
	material.shader.code = code
	return material


func _add_square(at: Vector3, material: Material) -> void:
	var square := MeshInstance3D.new()
	square.mesh = QuadMesh.new()
	square.material_override = material
	square.position = at
	add_child(square)


func _place(camera: Camera3D) -> void:
	camera.position = Vector3(0, 0, 10)
	camera.fov = rad_to_deg(2.0 * atan(0.18))
	add_child(camera)


# A lit square before a wall, and its shadow beside it. It moves its vertices,
# so its shadow needs a variant of its own: with other shaders the engine draws
# the default material's.
func _show_shadow() -> void:
	_place(Camera3D.new())
	for resource: Node3D in [$NextPass, $Overlay, $Mirror]:
		resource.hide()

	# The filter's loops take a software renderer a minute to compile.
	RenderingServer.directional_soft_shadow_filter_set_quality(RenderingServer.SHADOW_QUALITY_HARD)

	var wall := MeshInstance3D.new()
	wall.mesh = QuadMesh.new()
	wall.mesh.size = Vector2(20, 20)
	wall.material_override = StandardMaterial3D.new() # The same shader as the mirror's.
	wall.position.z = -1
	add_child(wall)

	_add_square(Vector3(-1, 0, 1), _shader_material(LIT))

	var light := DirectionalLight3D.new()
	light.rotation.y = -PI / 4
	light.light_energy = 0.5
	light.shadow_enabled = true
	light.directional_shadow_mode = DirectionalLight3D.SHADOW_ORTHOGONAL
	light.directional_shadow_max_distance = 20.0
	add_child(light)

	await get_tree().process_frame
	OS.low_processor_usage_mode = true
	print("FIXTURE READY")


# A game that goes on: a sky and a square are there, and while the page holds
# back the pipelines that compile in the background, the sky changes to one whose
# shader is missing, and a multimesh appears that shares the square's material.
func _show_swap() -> void:
	_place(Camera3D.new())
	$Overlay.hide()

	var sky := Sky.new()
	sky.sky_material = baked_sky
	sky.radiance_size = Sky.RADIANCE_SIZE_32
	var world := WorldEnvironment.new()
	world.environment = Environment.new()
	world.environment.background_mode = Environment.BG_SKY
	world.environment.sky = sky
	add_child(world)
	print("FIXTURE READY")

	while not JavaScriptBridge.eval("Boolean(window.swapNow)", true):
		await get_tree().process_frame

	# Its node is where the first cell is, and its only instance at the last.
	var multimesh := MultiMesh.new()
	multimesh.transform_format = MultiMesh.TRANSFORM_3D
	multimesh.mesh = $NextPass.mesh
	multimesh.instance_count = 1
	multimesh.set_instance_transform(0, Transform3D(Basis(), Vector3(4.8, 0, 0)))
	var instances := MultiMeshInstance3D.new()
	instances.multimesh = multimesh
	instances.position = Vector3(-2.4, 0.9, 0)
	add_child(instances)
	sky.sky_material = _shader_material(SKY)
	print("SWAPPED")
