extends RefCounted

const STYLES := {
	"Nessa": preload("res://hair/Nessa.tscn"),
	"Hale": preload("res://hair/Hale.tscn"),
	"Aster": preload("res://hair/Aster.tscn"),
	"Galen": preload("res://hair/Galen.tscn"),
	"Iris": preload("res://hair/Iris.tscn"),
	"Ellis": preload("res://hair/Ellis.tscn"),
	"Maris": preload("res://hair/Maris.tscn"),
	"Fenn": preload("res://hair/Fenn.tscn"),
}

static func apply(sk: Skeleton3D, name: String) -> bool:
	if sk == null or not STYLES.has(name):
		return false
	var idx := sk.find_bone(&"head")
	if idx == -1:
		return false
	var fitted := (STYLES[name] as PackedScene).instantiate() as MeshInstance3D
	if not fitted:
		return false
	var mount := sk.get_node_or_null(^"HairMount730") as BoneAttachment3D
	if mount == null:
		mount = BoneAttachment3D.new()
		mount.name = "HairMount730"
		sk.add_child(mount)
		mount.bone_name = &"head"
		mount.bone_idx = idx
		mount.transform = sk.get_bone_global_pose(idx)
	else:
		for child in mount.get_children():
			mount.remove_child(child)
			child.queue_free()
	fitted.transform = sk.get_bone_global_rest(idx).affine_inverse()
	mount.add_child(fitted)
	var original := sk.get_node_or_null(^"Hair") as MeshInstance3D
	if original:
		original.hide()
	return true
