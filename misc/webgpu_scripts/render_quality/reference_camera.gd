extends RefCounted
## Locked single-eye reference capture helper. Use on a diagnostic Camera3D.
## Route format in meters: [x, y, z, look_x, look_y, look_z, vertical_fov_degrees].

static func apply(camera: Camera3D, route: Array, size: Vector2i) -> bool:
	if not camera or not camera.is_inside_tree() or not camera.is_current():
		return false
	if size.x <= 0 or size.y <= 0 or route.size() != 7:
		return false
	var viewport := camera.get_viewport()
	if viewport.use_xr or Vector2i(viewport.get_visible_rect().size) != size:
		return false
	for value in route:
		if typeof(value) not in [TYPE_FLOAT, TYPE_INT] or not is_finite(float(value)):
			return false
	var origin := Vector3(route[0], route[1], route[2])
	var target := Vector3(route[3], route[4], route[5])
	var direction := (target - origin).normalized()
	var vertical_fov := float(route[6])
	if direction.is_zero_approx() or absf(direction.y) > 0.99999:
		return false
	if vertical_fov < 1.0 or vertical_fov > 179.0:
		return false
	camera.keep_aspect = Camera3D.KEEP_HEIGHT
	camera.h_offset = 0.0
	camera.v_offset = 0.0
	camera.set_perspective(vertical_fov, camera.near, camera.far)
	camera.look_at_from_position(origin, target, Vector3.UP)
	return true


static func receipt(camera: Camera3D) -> Dictionary:
	if not camera or not camera.is_inside_tree() or not camera.is_current():
		return {}
	var size := camera.get_viewport().get_visible_rect().size
	var view := camera.get_camera_transform()
	var projection := camera.get_camera_projection()
	var vfov := 2.0 * atan(1.0 / projection.y.y)
	var hfov := 2.0 * atan(1.0 / projection.x.x)
	var o := view.origin
	var d := -view.basis.z
	var up := view.basis.y
	return {
		"position": [o.x, o.y, o.z],
		"direction": [d.x, d.y, d.z],
		"up": [up.x, up.y, up.z],
		"horizontal_fov": rad_to_deg(hfov),
		"vertical_fov": rad_to_deg(vfov),
		"size": [int(size.x), int(size.y)],
		"near": camera.near, "far": camera.far,
		"scale": camera.get_viewport().scaling_3d_scale,
	}
