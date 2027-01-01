extends SceneTree

const Hair = preload("res://hair/attach.gd")
func _initialize() -> void:
	run.call_deferred()

func run() -> void:
	var doc := GLTFDocument.new()
	var state := GLTFState.new()
	var err := doc.append_from_file(ProjectSettings.globalize_path("res://../stress730/project/actors/Hale/coolguy.glb").simplify_path(),state)
	if err != OK:
		quit(1)
		return
	var model := doc.generate_scene(state)
	root.add_child(model)
	var sk := model.find_children("*","Skeleton3D",true,false)[0] as Skeleton3D
	var idx := sk.find_bone(&"head")
	print("Skeleton ",sk.get_bone_count()," head ",idx," children ",sk.get_children())
	if idx < 0 or Hair.apply(sk,"Fake"):
		quit(1)
		return
	sk.reset_bone_poses()
	for key in Hair.STYLES.keys():
		if not Hair.apply(sk,key):
			quit(1)
			return
		await process_frame
		var mount := sk.get_node("HairMount730") as BoneAttachment3D
		var fitted := mount.get_child(0) as MeshInstance3D
		var pose := sk.global_transform.affine_inverse() * fitted.global_transform
		print(key," ",fitted.mesh.get_aabb()," ",pose.origin)
		if (mount.get_child_count() != 1 or sk.get_node("Hair").visible or fitted.mesh.get_surface_count()!=1 or pose.origin.length()>0.001):
			quit(1)
			return
	sk.set_bone_pose_rotation(idx,sk.get_bone_pose_rotation(idx)*Quaternion(Vector3.UP,0.29))
	await process_frame
	await process_frame
	var local : Transform3D = sk.global_transform.affine_inverse() * sk.get_node("HairMount730/FittedHair").global_transform
	var expected := sk.get_bone_global_pose(idx)*sk.get_bone_global_rest(idx).affine_inverse()
	if not local.is_equal_approx(expected) or local.is_equal_approx(Transform3D.IDENTITY):
		print("Mount failure ",local," ",expected)
		quit(1)
		return
	print("PASS attachment, replacement, bone, all profiles.")
	quit(0)
