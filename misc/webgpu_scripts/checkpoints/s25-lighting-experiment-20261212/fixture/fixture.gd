extends Node3D

func box(pos: Vector3, size: Vector3, tint: Color) -> void:
	var m := MeshInstance3D.new()
	var mesh := BoxMesh.new()
	mesh.size = size
	m.mesh = mesh
	var mat := StandardMaterial3D.new()
	mat.albedo_color = tint
	m.material_override = mat
	add_child(m)
	m.position = pos

func shot(stage: String) -> void:
	for frame in 32: await RenderingServer.frame_post_draw
	var img := get_viewport().get_texture().get_image()
	var file := OS.get_cmdline_user_args()[0].path_join(stage + ".png")
	if img.save_png(file) != OK: get_tree().quit(1)

func _ready() -> void:
	var c := Camera3D.new()
	add_child(c)
	c.position = Vector3(5, 3, 7)
	c.look_at(Vector3(0, 0.6, 0))
	var world := WorldEnvironment.new()
	var env := Environment.new()
	world.environment = env
	env.background_mode = Environment.BG_COLOR
	env.background_color = Color(0.15, 0.16, 0.2)
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	env.ambient_light_color = Color(0.35, 0.35, 0.35)
	env.ssil_enabled = true
	add_child(world)
	box(Vector3(0, -0.15, 0), Vector3(12, 0.3, 12), Color.WHITE)
	box(Vector3(0, 1, 0), Vector3(1, 2, 1), Color.CRIMSON)
	box(Vector3(-1.6, 0.6, 1.5), Vector3(1, 1.2, 1), Color.GREEN)
	box(Vector3(0, 2, -2.5), Vector3(7, 4, 0.25), Color.BEIGE)
	var spot := SpotLight3D.new()
	add_child(spot)
	spot.position = Vector3(-2, 4, 3)
	spot.look_at(Vector3.ZERO)
	spot.spot_range = 12
	spot.light_energy = 8
	spot.shadow_enabled = true
	var fill := SpotLight3D.new()
	add_child(fill)
	fill.position = Vector3(3, 3, -1)
	fill.look_at(Vector3.ZERO)
	fill.spot_range = 10
	fill.light_energy = 2
	fill.shadow_enabled = true
	for quality in [RenderingServer.ENV_SSIL_QUALITY_HIGH, RenderingServer.ENV_SSIL_QUALITY_ULTRA, RenderingServer.ENV_SSIL_QUALITY_HIGH]:
		RenderingServer.environment_set_ssil_quality(quality, false, 0.5, 4, 50, 300)
		await shot("quality-%d-%s" % [quality, spot.position.x])
		spot.position.x += 0.5
		spot.look_at(Vector3.ZERO)
	await shot("both")
	spot.shadow_enabled = false
	await shot("shadow-off")
	env.ssil_enabled = false
	await shot("ssil-off")
	get_tree().quit()
