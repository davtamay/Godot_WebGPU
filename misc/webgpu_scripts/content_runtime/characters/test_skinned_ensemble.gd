extends SceneTree
## Run headless in a project containing both scripts.
const Ensemble = preload("skinned_ensemble.gd")

func _initialize() -> void:
	call_deferred("_check")


func _check() -> void:
	var sk := Skeleton3D.new()
	root.add_child(sk)
	sk.add_bone("ankle")
	sk.add_bone("toe")
	sk.set_bone_parent(1, 0)
	var offset := Vector3(0, -0.06, 0.16)
	sk.set_bone_rest(1, Transform3D(Basis.IDENTITY, offset))
	for i in 240:
		# A procedural write on a channel left unkeyed by the next clip.
		sk.set_bone_pose_scale(0, Vector3(0.95, 1.0, 1.05))
		sk.set_bone_pose_position(1, offset * 1.02)
		Ensemble.begin_pose(sk)
		sk.set_bone_pose_rotation(0, Quaternion(Vector3.RIGHT, sin(i * 0.1)))
		assert(is_equal_approx(sk.get_bone_global_pose(1).origin.length(), offset.length()))

	var mesh := BoxMesh.new()
	var skin := Skin.new()
	skin.add_bind(0, Transform3D.IDENTITY)
	var body := MeshInstance3D.new()
	body.mesh = mesh
	body.skeleton = NodePath("..")
	body.skin = skin
	sk.add_child(body)
	var cloth := MeshInstance3D.new()
	cloth.mesh = mesh
	cloth.skeleton = NodePath("..")
	cloth.skin = skin
	sk.add_child(cloth)
	var parts := [body, cloth]
	var limits := AABB(Vector3(-1, -1, -1), Vector3(2, 2, 2))
	assert(not Ensemble.bind(parts, AABB()))
	assert(not Ensemble.bind(parts, AABB(Vector3.ZERO, Vector3.ONE)))
	cloth.position.y = 1.0
	assert(not Ensemble.bind(parts, limits))
	cloth.position.y = 0.0
	cloth.skin = Skin.new()
	assert(not Ensemble.bind(parts, limits))
	cloth.skin = skin
	cloth.custom_aabb = limits.grow(0.05)
	assert(not Ensemble.bind(parts, limits))
	assert(body.custom_aabb == AABB())
	cloth.custom_aabb = AABB()
	assert(Ensemble.bind(parts, limits))
	assert(body.custom_aabb == limits and cloth.custom_aabb == limits)
	assert(mesh.get_aabb() != limits)
	assert(not body.ignore_occlusion_culling and not cloth.ignore_occlusion_culling)
	sk.free()
	print("PASS skinned ensemble")
	quit()
