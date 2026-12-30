extends RefCounted
## Opt-in inspection of one baked LightmapGI. Recreate after rebaking or moving the volume.
## Returns linear SH data, never a display-space brightness or an occlusion guarantee.

var _points: PackedVector3Array
var _coefficients: PackedColorArray
var _indices: PackedInt32Array
var _nodes: PackedInt32Array
var _planes: PackedFloat32Array
var _local := Transform3D.IDENTITY
var _bounds := AABB()


func load_volume(volume: LightmapGI) -> bool:
	reset()
	if not volume or not volume.is_inside_tree() or not volume.light_data:
		return false
	var data := volume.light_data
	if not data.has_method(&"_get_probe_data"):
		return false
	if not load_capture(data.call(&"_get_probe_data")):
		return false
	_local = volume.global_transform.affine_inverse()
	return true


func reset() -> void:
	_points = PackedVector3Array()
	_coefficients = PackedColorArray()
	_indices = PackedInt32Array()
	_nodes = PackedInt32Array()
	_planes = PackedFloat32Array()
	_local = Transform3D.IDENTITY
	_bounds = AABB()


func load_capture(data: Dictionary) -> bool:
	reset()
	if not data.get("bounds") is AABB or not data.get("points") is PackedVector3Array:
		return false
	if not data.get("sh") is PackedColorArray or not data.get("tetrahedra") is PackedInt32Array:
		return false
	if not data.get("bsp") is PackedInt32Array or data.bsp.size() < 6 or data.bsp.size() % 6:
		return false
	if data.points.size() < 4 or data.sh.size() != data.points.size() * 9:
		return false
	if data.tetrahedra.size() < 4 or data.tetrahedra.size() % 4 or not data.bounds.has_volume():
		return false
	_points = data.points
	_coefficients = data.sh
	_nodes = data.bsp
	_planes = _nodes.to_byte_array().to_float32_array()
	_indices = data.tetrahedra
	_bounds = data.bounds
	return true


func inspect(world_position: Vector3) -> Dictionary:
	var p := _local * world_position
	if _nodes.is_empty() or not p.is_finite() or not _bounds.has_point(p):
		return {}
	# Mirror the packed six-word BSP node format in LightStorage::lightmap_tap_sh_light.
	var node := 0
	while node >= 0:
		var offset := node * 6
		if offset + 5 >= _nodes.size():
			return {}
		var normal := Vector3(_planes[offset], _planes[offset+1], _planes[offset+2])
		var distance := _planes[offset+3]
		if not normal.is_finite() or not is_finite(distance):
			return {}
		var child := _nodes[offset + (4 if normal.dot(p) > distance else 5)]
		if child >= 0 and child <= node:
			return {}
		node = child
	if node == -2147483648:
		return {}
	var first := (-node - 1) * 4
	if first + 3 >= _indices.size():
		return {}
	var ids := _indices.slice(first, first + 4)
	for id in ids:
		if id < 0 or id >= _points.size():
			return {}
	var d := _points[ids[3]]
	var mat := Basis(_points[ids[0]] - d, _points[ids[1]] - d, _points[ids[2]] - d)
	if not d.is_finite() or not mat.is_finite() or absf(mat.determinant()) < 1e-10:
		return {}
	var v := mat.inverse() * (p - d)
	var weights := Vector4(v.x, v.y, v.z, 1.0 - v.x - v.y - v.z)
	if not weights.is_finite() or weights[weights.min_axis_index()] < -0.001:
		return {}
	var sh := PackedColorArray()
	sh.resize(9)
	sh.fill(Color(0, 0, 0, 0))
	for i in 4:
		for k in 9:
			sh[k] += _coefficients[ids[i] * 9 + k] * clampf(weights[i], 0.0, 1.0)
	for c in sh:
		if not Vector3(c.r, c.g, c.b).is_finite():
			return {}
	return {"indices": ids, "weights": weights, "sh": sh, "dc": sh[0].get_luminance()}


## Check a pre-reviewed route once on room entry, never switch per frame.
## Limits are author-selected SH coefficient units dependent on the bake.
func qualify(route: PackedVector3Array, low: float, high: float) -> bool:
	if route.is_empty() or not is_finite(low) or not is_finite(high) or low <= 0 or high <= low:
		return false
	for position in route:
		var sample := inspect(position)
		if sample.is_empty() or sample.dc < low or sample.dc > high:
			return false
	return true


func enable_for_room(parts: Array, route: PackedVector3Array, low: float, high: float) -> bool:
	if RenderingServer.get_current_rendering_method() == "gl_compatibility":
		return false
	if parts.is_empty() or not qualify(route, low, high):
		return false
	for part in parts:
		if not is_instance_valid(part) or not part is MeshInstance3D:
			return false
		if not part.is_inside_tree() or part.gi_mode != GeometryInstance3D.GI_MODE_DISABLED:
			return false
	for part in parts:
		part.gi_mode = GeometryInstance3D.GI_MODE_DYNAMIC
	return true
