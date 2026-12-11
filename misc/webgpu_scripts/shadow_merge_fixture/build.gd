extends SceneTree

func _initialize() -> void:
	var root := Node3D.new()
	root.name = "Fixture"
	root.set_script(load("res://main.gd"))
	get_root().add_child(root)
	var environment := WorldEnvironment.new()
	environment.name = "Environment"
	environment.environment = Environment.new()
	environment.environment.background_mode = Environment.BG_COLOR
	environment.environment.background_color = Color(.07, .11, .17)
	environment.environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.environment.ambient_light_color = Color(.4, .45, .55)
	environment.environment.ambient_light_energy = .3
	add_owned(root, environment)
	var material := StandardMaterial3D.new()
	material.albedo_color = Color(.6, .44, .25)
	material.roughness = .63
	var floor_mat := StandardMaterial3D.new()
	floor_mat.albedo_color = Color(.52, .58, .65)
	floor_mat.roughness = .8
	var ground := MeshInstance3D.new()
	ground.name = "Ground"
	var ground_mesh := BoxMesh.new()
	ground_mesh.size = Vector3(60, .5, 65)
	ground.mesh = ground_mesh
	ground.material_override = floor_mat
	ground.position = Vector3(0, -.4, -15)
	add_owned(root, ground)
	var mesh := BoxMesh.new()
	mesh.size = Vector3(1.3, 2.5, 1.3)
	for i in range(80):
		var box := MeshInstance3D.new()
		box.name = "Caster%d" % i
		box.mesh = mesh
		box.material_override = material
		box.position = Vector3((i % 10 - 5) * 3.1, 1.1 + (i % 3) * .2, -(i / 10) * 4.0)
		box.rotation.y = (i % 7) * .11
		add_owned(root, box)
	var sun := DirectionalLight3D.new()
	sun.name = "Sun"
	sun.rotation_degrees = Vector3(-52, -25, 0)
	sun.shadow_enabled = true
	sun.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS
	sun.directional_shadow_max_distance = 65
	sun.light_energy = 1.2
	add_owned(root, sun)
	for i in range(8):
		var spot := SpotLight3D.new()
		spot.name = "Spot%d" % i
		spot.position = Vector3((i % 4 - 1.5) * 9, 8, -(i / 4) * 15 - 4)
		spot.rotation_degrees.x = -75
		spot.spot_range = 28
		spot.spot_angle = 48
		spot.light_energy = 7
		spot.light_color = Color(.7 + (i % 2) * .3, .65, 1 - (i % 2) * .4)
		spot.shadow_enabled = true
		add_owned(root, spot)
	var camera := Camera3D.new()
	camera.name = "Camera"
	camera.position = Vector3(10, 13, 19)
	camera.far = 90
	add_owned(root, camera)
	camera.look_at_from_position(camera.position, Vector3(0, 0, -12))
	var packed := PackedScene.new()
	assert(packed.pack(root) == OK)
	assert(ResourceSaver.save(packed, "res://main.tscn") == OK)
	root.free()
	quit()

func add_owned(root: Node, node: Node) -> void:
	root.add_child(node)
	node.owner = root
