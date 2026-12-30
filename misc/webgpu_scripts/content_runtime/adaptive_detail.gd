extends RefCounted
## Main-thread controller for verified static scenes. It selects only the
## renderer's existing native mesh LODs. It never loads or swaps a resource.
const SCAN_STEPS := 64
const EVALUATIONS := 32
const DETAIL_USEC := 350
const NEAR := 6.0
const MAX_ADJUSTED := 256

var _groups := {}
var _ids: Array[String] = []
var _scanning: Array[String] = []
var _cursor := 0
var _scan := 0
var _active := {}
var _tracked := 0
var _views: Array = []
var _mode := "inactive"
var _camera := 0
var _previous := 0
var _target := 0.0
var _calibration: Array[int] = []
var _samples := 0
var _late := 0
var _bad := 0
var _good := 0
var _level := 0
var _observed := 0
var _changes := 0
var _skipped := 0
var _last_origin := Vector3.ZERO
var _world_scale := 1.0
var _display_hz := 0.0
var _refresh_at := 0
var _explicit := false

func track(key: String, roots: Array, eligible_mesh_paths: Variant = null) -> void:
	untrack(key)
	# An offline index can prove which resources actually have native LODs.
	# Never copy surface payloads or read back GPU data on the frame thread.
	var eligible: Variant = null
	if eligible_mesh_paths != null:
		if typeof(eligible_mesh_paths) not in [TYPE_ARRAY,TYPE_PACKED_STRING_ARRAY]: return
		eligible = {}
		for path in eligible_mesh_paths:
			if path is String and path.begins_with("res://"): eligible[path] = true
		if eligible.is_empty(): return
	var stack := []
	for root in roots:
		if is_instance_valid(root) and root is Node:
			stack.append([root.get_instance_id(),-1])
	if stack.is_empty(): return
	_groups[key] = {"stack":stack,"items":[],"cursor":0,"eligible":eligible}
	_scanning.append(key)

func _restore(entry: Dictionary) -> void:
	if not _active.erase(entry.id): return
	var mesh := instance_from_id(entry.id) as MeshInstance3D
	if mesh != null and is_equal_approx(mesh.lod_bias,entry.applied):
		mesh.lod_bias = entry.base
	entry.applied = entry.base

func _restore_all() -> void:
	for entry in _active.values(): _restore(entry)

func untrack(key: String) -> void:
	if not _groups.has(key): return
	var items: Array = _groups[key].items
	for entry in items: _restore(entry)
	_tracked -= items.size()
	_groups.erase(key)
	_ids.erase(key)
	_scanning.erase(key)

func suspend() -> void:
	_restore_all()
	_views = []
	_camera = 0
	_mode = "inactive"
	_previous = 0
	_target = 0.0
	_refresh_at = 0
	_calibration.clear()
	_reset_pressure()

func clear() -> void:
	suspend()
	_ids.clear()
	_scanning.clear()
	_groups.clear()
	_tracked = 0
	_cursor = 0
	_scan = 0

func metrics() -> Dictionary:
	return {"mode":_mode,"views":_views.size(),"target_hz":_target,"samples":_observed,
		"level":_level,"changes":_changes,"tracked":_tracked,"adjusted":_active.size(),
		"groups":_groups.size(),"rejected_samples":_skipped}

func _reset_pressure() -> void:
	_samples = 0
	_late = 0
	_bad = 0
	_good = 0
	_level = 0

func _observe(usec: int, hz: float) -> void:
	if usec <= 0 or usec >= 250000:
		_skipped += 1
		_reset_pressure()
		_restore_all()
		return
	# Web's screen_get_refresh_rate() can return -1. Infer a steady flat
	# cadence only when a sample window has a coherent fast half.
	if hz == 0.0 and _target == 0.0 and _mode == "flat":
		_calibration.append(usec)
		if _calibration.size() < 45: return
		_calibration.sort()
		var fast := _calibration[9]
		var stable := _calibration[22] <= fast*1.12
		_calibration.clear()
		if not stable or fast < 4166 or fast > 42000: return
		hz = clampf(roundf(1000000.0/fast),24.0,240.0)
	if hz > 0.0 and absf(hz-_target) > 0.5:
		_target = hz
		_reset_pressure()
		_restore_all()
	if _target == 0.0: return
	_observed += 1
	_samples += 1
	if usec*_target > 1200000.0: _late += 1
	if _samples < maxi(18,roundi(_target*0.5)): return
	_bad = _bad+1 if _late*5 >= _samples else 0
	_good = _good+1 if _late*20 <= _samples else 0
	_samples = 0
	_late = 0
	var old := _level
	if _bad >= 2:
		_level = mini(2,_level+1)
		_bad = 0
	elif _good >= 6:
		_level = maxi(0,_level-1)
		_good = 0
	if old != _level:
		_changes += 1
		if _level == 0: _restore_all()

## Transform each camera's projection into world space. Missing, invalid
## or single-pass stereo data never authorizes reducing native detail.
func _capture(head: Transform3D, projections: Array, offsets: Array, height: float, stereo: bool) -> Array:
	var count := 2 if stereo else 1
	if projections.size() != count or offsets.size() != count or not head.is_finite() or not is_finite(height) or height <= 0: return []
	var result := []
	for i in count:
		var projection: Projection = projections[i]
		var pose: Transform3D = head * offsets[i]
		if not pose.is_finite() or not is_equal_approx(pose.basis.determinant(),1.0): return []
		if not projection.x.is_finite() or not projection.y.is_finite() or not projection.z.is_finite() or not projection.w.is_finite(): return []
		if not is_zero_approx(projection.w.w) or projection.y.y <= 0.0 or projection.x.x <= 0.0 or is_zero_approx(projection.determinant()): return []
		var planes: Array[Plane] = []
		for side in 6:
			var plane: Plane = pose * projection.get_projection_plane(side)
			if not plane.is_finite() or not plane.normal.is_normalized(): return []
			planes.append(plane)
		result.append({"planes":planes,"origin":pose.origin,"forward":-pose.basis.z,"focal":height*projection.y.y*0.5})
	return result

func _read_views(camera: Camera3D, stereo: bool) -> Array:
	var viewport := camera.get_viewport()
	var size := viewport.get_visible_rect().size
	if size.x <= 0 or size.y <= 0: return []
	var pose := camera.get_camera_transform()
	if not stereo:
		_world_scale = 1.0
		return _capture(pose,[camera.get_camera_projection()],[Transform3D.IDENTITY],size.y,false)
	if not camera.is_class("XRCamera3D") or not viewport.use_xr: return []
	var xr := Engine.get_singleton("XRServer")
	if xr == null or xr.is_camera_locked_to_origin(): return []
	var interface: Object = xr.get_primary_interface()
	if interface == null or not interface.is_initialized() or interface.get_view_count() != 2: return []
	var tracker: Object = xr.get_tracker(camera.get("tracker"))
	if tracker == null or not tracker.has_method("get_pose"): return []
	var head_pose: Object = tracker.get_pose(&"default")
	if head_pose == null or not head_pose.has_tracking_data: return []
	_world_scale = xr.world_scale
	var target: Vector2 = interface.get_render_target_size()
	if target.x <= 0 or target.y <= 0: return []
	var projections: Array = xr.get_camera_projections(camera.get("tracker"),size.x/size.y,camera.near,camera.far)
	var offsets: Array = xr.get_camera_offsets(camera.get("tracker"))
	return _capture(pose,projections,offsets,target.y,true)

func stereo_planes() -> Array:
	if _views.size() != 2: return []
	return [_views[0].planes,_views[1].planes]

func _scan_one(group: Dictionary) -> void:
	var stack: Array = group.stack
	var top: Array = stack.back()
	var node := instance_from_id(top[0]) as Node
	if node == null or not node.is_inside_tree():
		stack.pop_back()
		return
	if top[1] < 0:
		if node.get_meta("adaptive_detail_exclude",false) == true or node is Skeleton3D:
			stack.pop_back()
			return
		top[1] = 0
		if node is MeshInstance3D and node.mesh is ArrayMesh and node.skin == null and node.get_blend_shape_count() == 0 and node.lod_bias > 0.0 \
				and (group.eligible == null or group.eligible.has(node.mesh.resource_path)):
			group.items.append({"id":top[0],"mesh":node.mesh.get_instance_id(),"base":node.lod_bias,"applied":node.lod_bias})
			_tracked += 1
	if top[1] >= node.get_child_count():
		stack.pop_back()
		return
	var child := node.get_child(top[1])
	top[1] += 1
	stack.append([child.get_instance_id(),-1])

func _bias(box: AABB, reduced: bool) -> float:
	var center := box.get_center()
	var half := box.size*0.5
	var diameter := box.size.length()
	if not box.is_finite() or diameter <= 0.0: return 1.0
	var pixels := 0.0
	for view in _views:
		var visible := true
		for plane: Plane in view.planes:
			if plane.distance_to(center) > plane.normal.abs().dot(half):
				visible = false
				break
		if not visible: continue
		var depth: float = view.forward.dot(center-view.origin) - view.forward.abs().dot(half)
		if depth <= NEAR*_world_scale: return 1.0
		pixels = maxf(pixels,diameter*view.focal/depth)
	if pixels <= 0.0 or pixels >= (112.0 if reduced else 80.0): return 1.0
	return 0.6 if _level == 2 else 0.8

func _evaluate(entry: Dictionary) -> void:
	if entry.id == 0: return
	var node := instance_from_id(entry.id) as MeshInstance3D
	if node == null or not node.is_inside_tree() or node.mesh == null or node.mesh.get_instance_id() != entry.mesh or not is_equal_approx(node.lod_bias,entry.applied):
		# An external edit wins. Never reapply the old authored value over it.
		_restore(entry)
		entry.id = 0
		return
	if not _active.has(entry.id) and _active.size() >= MAX_ADJUSTED: return
	if not node.is_visible_in_tree() or node.get_meta("adaptive_detail_exclude",false) == true:
		_restore(entry)
		return
	var bounds := node.custom_aabb if node.custom_aabb != AABB() else node.get_aabb()
	var scale := _bias(node.global_transform*bounds,_active.has(entry.id))
	if scale == 1.0:
		_restore(entry)
		return
	var value: float = entry.base*scale
	if not is_equal_approx(value,entry.applied):
		node.lod_bias = value
		entry.applied = node.lod_bias
		_active[entry.id] = entry

func _work() -> void:
	if _scanning.is_empty() and (_ids.is_empty() or _level == 0): return
	var until := Time.get_ticks_usec()+DETAIL_USEC
	for i in SCAN_STEPS:
		if _scanning.is_empty(): break
		var key := _scanning[_scan%_scanning.size()]
		var group: Dictionary = _groups[key]
		_scan += 1
		var empty: bool = group.items.is_empty()
		_scan_one(group)
		if empty and not group.items.is_empty(): _ids.append(key)
		if group.stack.is_empty(): _scanning.erase(key)
		if Time.get_ticks_usec() >= until-int(DETAIL_USEC*0.5): break
	if _level == 0 or _ids.is_empty(): return
	for i in mini(_tracked,EVALUATIONS):
		var group: Dictionary = _groups[_ids[_cursor%_ids.size()]]
		_cursor += 1
		_evaluate(group.items[group.cursor%group.items.size()])
		group.cursor += 1
		if Time.get_ticks_usec() >= until: break

func update(camera: Camera3D, target_hz: float = 0.0) -> void:
	if not is_instance_valid(camera) or not camera.is_inside_tree() or not camera.is_current() or camera.get_tree().paused:
		suspend()
		return
	var stereo := camera.is_class("XRCamera3D") or camera.get_viewport().use_xr
	var mode := "xr" if stereo else "flat"
	if _camera != camera.get_instance_id() or mode != _mode or _explicit != (target_hz != 0.0):
		suspend()
		_mode = mode
		_camera = camera.get_instance_id()
		_explicit = target_hz != 0.0
	var now := Time.get_ticks_usec()
	var elapsed := now-_previous
	var first := _previous == 0
	_previous = now
	_views = _read_views(camera,stereo)
	if _views.is_empty() or camera.get_viewport().mesh_lod_threshold <= 0.0:
		_reset_pressure()
		_restore_all()
		_target = 0.0
		_calibration.clear()
		return
	if target_hz == 0.0:
		if stereo:
			var interface: Object = Engine.get_singleton("XRServer").get_primary_interface()
			if interface.has_method("get_display_refresh_rate"): target_hz = interface.get_display_refresh_rate()
		else:
			if now >= _refresh_at:
				_display_hz = maxf(0.0,DisplayServer.screen_get_refresh_rate())
				_refresh_at = now+1000000
			target_hz = _display_hz
			if Engine.max_fps > 0: target_hz = minf(target_hz,Engine.max_fps)
	if not is_finite(target_hz) or target_hz > 240.0 or (target_hz < 24.0 and (stereo or target_hz != 0.0)):
		_reset_pressure()
		_restore_all()
		_target = 0.0
		_calibration.clear()
		return
	if not first: _observe(elapsed,target_hz)
	if camera.global_position.distance_to(_last_origin) > NEAR*_world_scale: _restore_all()
	_last_origin = camera.global_position
	_work()
