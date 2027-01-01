extends RefCounted
## Helpers for characters whose body and clothes share the same skeleton.
## The caller supplies a conservative envelope in skeleton space covering all
## supported poses. Only co-located parts with the same skin may share it.
## Apply once after instancing, never to the shared Mesh resource.

static func bind(parts: Array, bounds: AABB) -> bool:
	if parts.size() < 2 or not bounds.is_finite() or not bounds.has_volume():
		return false
	var first := parts[0] as MeshInstance3D
	if not first or not first.skin or not first.get_parent() is Skeleton3D:
		return false
	for item in parts:
		var part := item as MeshInstance3D
		if not part or not part.mesh or part.skin != first.skin or part.get_parent() != first.get_parent():
			return false
		if part.get_node_or_null(part.skeleton) != first.get_parent() or part.transform != Transform3D.IDENTITY:
			return false
		if not bounds.encloses(part.mesh.get_aabb()) or part.custom_aabb != AABB():
			return false
	for part in parts:
		part.custom_aabb = bounds
	return true


## Call immediately before sampling a manual clip and applying procedural IK.
## Sparse animation tracks can leave the last solve's scale or translation in
## place. Use only on rigs that own their full pose, before additive layers.
static func begin_pose(skeleton: Skeleton3D) -> void:
	skeleton.reset_bone_poses()
