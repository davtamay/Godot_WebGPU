extends Node
## Engine-owned predictive residency policy. Games declare bounds/dependencies
## and supply streaming sources; they retain ownership of gameplay state.
signal cell_activated(id: String, area: String)
signal cell_retiring(id: String, area: String)

var config: Dictionary
var settings: Dictionary
var cells: Dictionary
var areas: Dictionary = {}
var sources: Dictionary = {}
var activating := false
var paused := false
var accept_node: Callable
var pinned_areas: Dictionary = {}
var _prefetch_cell := ""
var _plan_prefetch := ""
var visibility_camera: Camera3D
var content: Node
var _rows: Array = []
# Keep the order of the published plan. Slot state remains owned by the store.
var _lease_rank: Dictionary = {}
var _visible_count := 0
var _required_count := 0
var _prediction_count := 0
var _plan_committed := false
var _compact := false
var _plan_compact := false
var _previous_demand: Dictionary = {}
# Bounds are immutable for the lifetime of one configured world. Index only
# static bounds, never lease state, movement permissions or collision results.
const GRID_WIDTH := 32.0
const GRID_MAX_BUCKETS := 16
const GRID_COORD_LIMIT := 100000000.0
var _grid: Dictionary = {}
var _spanning: Array[int] = []
var _grid_ids: Array = []
var _grid_radius := -1.0
var _grid_cursor := 0
var _grid_build_ids: Array = []
var _last_needed: Dictionary = {}
var _retry_at: Dictionary = {}
var _preparing := 0
var _tick := 0.0
var _activation_cost := 0.25
var _prepare_seconds := 0.2
var _clock := 0.0
var _report_at := 0.0
var _peak_frame_work_ms := 0.0
var _over_budget := 0
var _activated := 0
var _retired := 0
var _budget_pressure := false
var _planning := false
var _plan_ids: Array = []
var _plan_cursor := 0
var _plan_rows: Array = []
var _plan_costs: Dictionary = {}
var _plan_priorities: Dictionary = {}
var _plan_demand: Dictionary = {}
var _memory_cost: Dictionary = {}
var _reserved_bytes := 0.0
var _frustum: Array[Plane] = []
var _last_priorities: Dictionary = {}
var _graphics_idle_frames := 0
var _graphics_wait_frames := 0
var _warming_view := false
var _view_variant := ""
var _view_generation := 0
var _view_started := 0.0
var _view_status: Dictionary = {"ready":false,"required":0,"resident":0,"seconds":0.0,"generation":0}
var _invalidated: Dictionary = {}
var _camera_id := 0
var _camera_rotation := Quaternion.IDENTITY
var _camera_velocity := Vector3.ZERO
var _camera_origin := Vector3.ZERO
var _turn_frusta: Array = []
var _visible_missing := 0
var _predicted_cells := 0

func prepare_view(variant: String = "") -> void:
	# Opt-in: applications can activate the opening view behind their menu.
	# A new selection invalidates only instantiated units; prepared resources
	# and verified downloads remain reusable. Filtering happens at activation.
	if _view_generation > 0 and variant == _view_variant:
		_warming_view = true
		_update_view()
		return
	if _view_generation > 0:
		for id in cells:
			if content.state(id) == "ready": _invalidated[id] = true
	_view_variant = variant
	_view_generation += 1
	_view_started = _clock
	_warming_view = true
	_view_status = {"ready":false,"required":0,"resident":0,"seconds":0.0,"generation":_view_generation}
	_rows.clear()
	_lease_rank.clear()
	_plan_committed = false
	_planning = false
	_tick = 0.0
	print("ENGINE_STREAM_VIEW ",JSON.stringify({"event":"requested","variant":variant,"generation":_view_generation}))

func view_status() -> Dictionary:
	return _view_status.duplicate()

func entry_ready() -> bool:
	# Interactive entry needs the occupied gameplay volume. A conservative
	# camera frustum can span the whole map; use view_status for applications
	# that explicitly need a completely populated view before starting.
	if sources.is_empty(): return false
	for stream_source in sources.values():
		if not blocking_cell(stream_source.position).is_empty(): return false
	return true

func _sample_camera(delta: float) -> void:
	if not is_instance_valid(visibility_camera):
		_camera_id = 0
		_camera_velocity = Vector3.ZERO
		return
	var rotation := visibility_camera.global_basis.get_rotation_quaternion()
	if _camera_id == visibility_camera.get_instance_id() and delta > 0.0001:
		var change := (rotation * _camera_rotation.inverse()).normalized()
		if change.w < 0.0: change = -change
		var angle := change.get_angle()
		var velocity := Vector3.ZERO
		if angle > 0.0001:
			velocity = change.get_axis() * minf(angle / delta, deg_to_rad(180.0))
		_camera_velocity = _camera_velocity.lerp(velocity, 1.0-exp(-delta*12.0))
	else:
		_camera_velocity = Vector3.ZERO
	_camera_id = visibility_camera.get_instance_id()
	_camera_rotation = rotation

func _activation_distance(prioritize_required: bool) -> float:
	var radius: float = settings.get("activation_distance",18.0)
	# Gameplay may require a wider radius than an authored preload setting.
	return maxf(radius,settings.get("required_distance",6.0)) if prioritize_required else radius

func _required_now(cell: Dictionary, frustum: Array, current_sources: Array, radius: float) -> bool:
	if pinned_areas.has(cell.area) or _in_frustum(cell.box,frustum): return true
	for stream_source in current_sources:
		if _distance(cell.box,stream_source.position) <= radius: return true
	return false

func _use_lease_index() -> bool:
	return not _lease_rank.is_empty() and settings.get("index_leases",false) and _prioritize_required_cells()

func _publish_rows(available: Dictionary) -> void:
	_plan_rows.sort_custom(func(a: Dictionary,b: Dictionary) -> bool: return a.priority > b.priority)
	var indexed: bool = settings.get("index_leases",false) and _prioritize_required_cells() \
		and _plan_rows.size() > int(settings.get("max_prepared_cells",96)) and content.has_method("lease_ids")
	_lease_rank.clear()
	_visible_count = 0
	_required_count = 0
	_prediction_count = 0
	for rank in _plan_rows.size():
		var row: Dictionary = _plan_rows[rank]
		row.transfer_ready = true
		for bundle in cells[row.id].bundles:
			if not available.get(bundle,false): row.transfer_ready = false
		if indexed:
			_lease_rank[row.id] = rank
			if row.visible: _visible_count += 1
			if row.required: _required_count += 1
			if row.predicted: _prediction_count += 1
	_rows = _plan_rows

# Match priority order, including ties. No stale node, material or slot references.
func _lease_rows() -> Array:
	var ranks: Array[int] = []
	for id in content.lease_ids():
		if _lease_rank.has(id): ranks.append(_lease_rank[id])
	ranks.sort()
	var rows := []
	for rank in ranks: rows.append(_rows[rank])
	return rows

func _update_view() -> void:
	_visible_missing = 0
	_predicted_cells = 0
	var required := 0
	var resident := 0
	var current_frustum: Array = visibility_camera.get_frustum() if _warming_view and is_instance_valid(visibility_camera) else []
	var current_sources: Array = sources.values() if _warming_view else []
	var radius := _activation_distance(_prioritize_required_cells()) if _warming_view else 0.0
	if _use_lease_index():
		_visible_missing = _visible_count
		_predicted_cells = _prediction_count
		if not _warming_view: required = _required_count
		for id in content.lease_ids():
			if not _lease_rank.has(id) or content.state(id) != "ready" or _invalidated.has(id): continue
			var row: Dictionary = _rows[_lease_rank[id]]
			if row.visible: _visible_missing -= 1
			if not _warming_view and row.required: resident += 1
	else:
		for row in _rows:
			var ready: bool = content.state(row.id) == "ready" and not _invalidated.has(row.id)
			if row.visible and not ready: _visible_missing += 1
			if row.predicted: _predicted_cells += 1
			if not _warming_view and row.required:
				required += 1
				if ready: resident += 1
	# Never accept an old compact working set as evidence of current coverage.
	if _warming_view and _plan_committed:
		for id in cells:
			if _required_now(cells[id],current_frustum,current_sources,radius):
				required += 1
				if content.state(id) == "ready" and not _invalidated.has(id): resident += 1
	if _view_generation == 0: return
	var settled := _plan_committed and required == resident and _invalidated.is_empty() and _graphics_idle_frames >= 2
	if settled and not _view_status.ready:
		print("ENGINE_STREAM_VIEW ",JSON.stringify({"event":"ready","variant":_view_variant,"generation":_view_generation,"seconds":_clock-_view_started,"required":required}))
	_view_status = {"ready":settled,"required":required,"resident":resident,"seconds":_clock-_view_started,"generation":_view_generation}
	if activating: _warming_view = false

func configure(manifest: Dictionary, parent: Node, store: Node = null) -> void:
	assert(manifest.get("version") == 1)
	config = manifest
	settings = config.settings
	cells = config.cells
	content = store if store != null else get_tree().root.get_node("StreamContent")
	content.begin_transfer_plan()
	for id in config.areas:
		var root: Node = load(config.areas[id].root).instantiate()
		parent.add_child(root)
		areas[id] = root
	for id in cells:
		var item: Dictionary = cells[id]
		var lo: Array = item.bounds[0]
		var hi: Array = item.bounds[1]
		item.box = AABB(Vector3(lo[0],lo[1],lo[2]), Vector3(hi[0]-lo[0],hi[1]-lo[1],hi[2]-lo[2]))
		item.bundles = [item.bundle]
		item.bundles.append_array(item.dependencies)
		_last_needed[id] = 0.0
	set_process(true)

func source(id: String, position: Vector3, velocity: Vector3) -> void:
	var previous: Dictionary = sources.get(id, {})
	var heading: Vector3 = previous.get("heading", Vector3.FORWARD)
	# A jump beyond the activation radius can invalidate the entire prefetch
	# order. Coalesce changes into the next budgeted turn. Never restart a
	# partially completed plan or perform transfer work in the source callback.
	if _tick > 0.0 and not previous.is_empty() and settings.get("prioritize_required_cells",false):
		var radius := _activation_distance(true)
		if radius > 0.0 and position.distance_squared_to(previous.position) > radius*radius and _prioritize_required_cells():
			_tick = 0.0
	if velocity.length() > 0.2: heading = velocity.normalized()
	sources[id] = {"position":position, "velocity":velocity, "heading":heading}

func remove_source(id: String) -> void:
	sources.erase(id)

func cell_roots(id: String) -> Array:
	if not cells.has(id) or _invalidated.has(id): return []
	return content.scene_roots(id)

func prefetch_cell(id: String) -> void:
	# A gate can nominate one cell. Hints confer neither visibility nor a pin.
	if not id.is_empty() and not cells.has(id): return
	if _prefetch_cell == id: return
	_prefetch_cell = id
	_tick = 0.0

func area(id: String) -> Node:
	return areas.get(id)

func area_ready(id: String) -> bool:
	for cell in config.areas[id].cells:
		if content.state(cell) != "ready": return false
	return true

func area_state(id: String) -> String:
	var any_live := false
	for cell in config.areas[id].cells:
		var state: String = content.state(cell)
		if state != "absent": any_live = true
	if area_ready(id): return "ready"
	return "partial" if any_live else "absent"

func _distance(box: AABB, point: Vector3) -> float:
	return point.distance_to(point.clamp(box.position, box.end))

func _in_frustum(box: AABB, planes: Array, margin: float = 0.0) -> bool:
	if planes.is_empty(): return false
	var center := box.get_center()
	var half := box.size*0.5
	for index in range(planes.size()):
		var plane: Plane = planes[index]
		# Near/far planes are unchanged. Side padding anticipates small turns
		# even before angular motion is observed, without extending draw distance.
		var padding := center.distance_to(_camera_origin)*margin if index >= 2 else 0.0
		if plane.distance_to(center) > plane.normal.abs().dot(half)+padding: return false
	return true

func _visible(box: AABB) -> bool:
	return _in_frustum(box, _frustum)

func _predicted(box: AABB) -> bool:
	var margin := sin(deg_to_rad(clampf(settings.get("camera_margin_degrees",10.0),0.0,30.0)))
	if margin > 0.0 and _in_frustum(box,_frustum,margin): return true
	for planes in _turn_frusta:
		if _in_frustum(box,planes,margin): return true
	return false

func _advance_index(deadline_usec: int) -> void:
	# A new plan never discards progress on this immutable spatial index.
	# Publish only after the last bound. No partially built grid is queried.
	while _grid_cursor < _grid_build_ids.size() and Time.get_ticks_usec() < deadline_usec:
		_index_bounds(_grid_cursor, cells[_grid_build_ids[_grid_cursor]].box)
		_grid_cursor += 1
	if _grid_cursor == _grid_build_ids.size():
		_grid_ids = _grid_build_ids
		_grid_build_ids = []

func _index_bounds(ordinal: int, box: AABB) -> void:
	# Expand in scalar precision. Keep one slightly conservative border for the
	# float32 distance test. Large or out-of-range boxes use a shared spill list.
	var pad := _grid_radius + maxf(0.0001, _grid_radius * 0.00001)
	var left := box.position.x - pad
	var top := box.position.z - pad
	var right := box.end.x + pad
	var bottom := box.end.z + pad
	if not (left >= -GRID_COORD_LIMIT and top >= -GRID_COORD_LIMIT and right <= GRID_COORD_LIMIT and bottom <= GRID_COORD_LIMIT):
		_spanning.append(ordinal)
		return
	var x0 := floori(left / GRID_WIDTH)
	var x1 := floori(right / GRID_WIDTH)
	var z0 := floori(top / GRID_WIDTH)
	var z1 := floori(bottom / GRID_WIDTH)
	if (x1-x0+1)*(z1-z0+1) > GRID_MAX_BUCKETS:
		_spanning.append(ordinal)
		return
	for z in range(z0,z1+1):
		for x in range(x0,x1+1):
			var key := Vector2i(x,z)
			if not _grid.has(key): _grid[key] = []
			_grid[key].append(ordinal)

func _indexed_candidates(position: Vector3) -> Variant:
	# Merge two ordered lists. Authored order also determines which missing
	# bundle the UI reports. Do not sort or mutate the shared grid buckets.
	var key := Vector2i(floori(position.x / GRID_WIDTH), floori(position.z / GRID_WIDTH))
	var local: Array = _grid.get(key, [])
	# An unusually dense stack of floors or many giant bounds can make the
	# linear scan cheaper than materializing a long list of candidate IDs.
	if local.size() + _spanning.size() > 128: return cells
	var ids: Array[String] = []
	var a := 0
	var b := 0
	while a < local.size() or b < _spanning.size():
		if b == _spanning.size() or (a < local.size() and local[a] < _spanning[b]):
			ids.append(_grid_ids[local[a]])
			a += 1
		else:
			ids.append(_grid_ids[_spanning[b]])
			b += 1
	return ids

func blocking_cell(position: Vector3, movement: Vector3 = Vector3.ZERO) -> String:
	# Required volume is smaller than the activation volume. Moving away from
	# unavailable content remains possible; collision/gameplay stays authoritative.
	var radius: float = settings.get("required_distance", 6.0)
	# Keep the complete scan until publication or when the original query
	# assumptions no longer hold. Both paths share the same narrow phase.
	var candidates: Variant = cells
	if settings.get("index_movement", false) and _grid_ids.size() == cells.size() and radius == _grid_radius:
		if position.is_finite() and absf(position.x) <= GRID_COORD_LIMIT and absf(position.z) <= GRID_COORD_LIMIT:
			candidates = _indexed_candidates(position)
	for id in candidates:
		if content.state(id) == "ready" and not _invalidated.has(id): continue
		var box: AABB = cells[id].box
		var distance := _distance(box, position)
		if distance >= radius: continue
		if movement.length_squared() > 0.001 and _distance(box, position + movement) > distance + 0.001: continue
		return id
	return ""

func progress_text(id: String) -> String:
	return content.progress_text(id, cells[id].bundles)

func _begin_plan() -> void:
	_plan_prefetch = _prefetch_cell
	_planning = true
	_plan_ids = cells.keys()
	_plan_compact = settings.get("compact_plans",false) and _single_view()
	_previous_demand.clear()
	if _plan_compact:
		# The old plan can start a lease after its cell has been visited in
		# this incremental scan. Keep that row for at least one handoff.
		for row in _rows:
			if row.needed: _previous_demand[row.id] = true
	_plan_cursor = 0
	_plan_rows = []
	_plan_costs = {}
	_plan_priorities = {}
	_plan_demand = {}
	_frustum.clear()
	_turn_frusta.clear()
	if is_instance_valid(visibility_camera):
		_frustum.append_array(visibility_camera.get_frustum())
		_camera_origin = visibility_camera.global_position
		var turn := minf(_camera_velocity.length()*clampf(settings.get("camera_lookahead_seconds",0.5),0.0,2.0),deg_to_rad(60.0))
		if turn > 0.001:
			for fraction in [0.5,1.0]:
				var rotation := Basis(_camera_velocity.normalized(),turn*fraction)
				var planes: Array[Plane] = []
				for plane in _frustum:
					var normal := rotation*plane.normal
					var point := _camera_origin+rotation*(plane.normal*plane.d-_camera_origin)
					planes.append(Plane(normal,normal.dot(point)))
				_turn_frusta.append(planes)

func _advance_plan(deadline_usec: int) -> void:
	var activation_distance := _activation_distance(_prioritize_required_cells())
	while _plan_cursor < _plan_ids.size() and Time.get_ticks_usec() < deadline_usec:
		var id: String = _plan_ids[_plan_cursor]
		_plan_cursor += 1
		var cell: Dictionary = cells[id]
		for bundle in cell.bundles:
			if not _plan_costs.has(bundle): _plan_costs[bundle] = content.estimate_seconds([bundle])
		var distance := INF
		var arrival := INF
		for stream_source in sources.values():
			var position: Vector3 = stream_source.position
			var box: AABB = cell.box
			var gap := _distance(box, position)
			distance = minf(distance, gap)
			var toward := position.clamp(box.position, box.end) - position
			if gap <= activation_distance:
				arrival = 0.0
			elif toward.normalized().dot(stream_source.heading) > 0.1:
				var speed := maxf(stream_source.velocity.length(), settings.get("nominal_speed",7.5))
				arrival = minf(arrival, (gap-activation_distance)/speed)
		var preparation := _prepare_seconds + float(settings.get("safety_seconds",3.0))
		for bundle in cell.bundles: preparation += float(_plan_costs[bundle])
		var pinned: bool = pinned_areas.has(cell.area)
		var visible := _visible(cell.box)
		var predicted := not visible and _predicted(cell.box)
		# Visibility is immediate demand, including when the camera looks away
		# from travel direction. Prepared distant content must not pop in only
		# when the player crosses the proximity activation radius.
		if visible: arrival = 0.0
		var required := pinned or visible or distance <= activation_distance
		var needed := required or predicted or arrival <= minf(preparation, settings.get("lookahead_seconds",60.0))
		if needed: _last_needed[id] = _clock
		var priority := 10000.0 - minf(arrival, 1000.0)*100.0 - distance
		if distance <= activation_distance: priority += 10000.0
		elif visible: priority += 5000.0
		elif predicted: priority = maxf(priority,5000.0-distance)
		if id == _plan_prefetch and not id.is_empty() and not required and not _budget_pressure:
			needed = true
			_last_needed[id] = _clock
			priority = maxf(priority,4500.0)
		# Transfer priorities still account for every cell and shared bundle.
		# Only dormant cells with no possible lease are outside the frame loop.
		if not _plan_compact or needed or _previous_demand.has(id) or content.state(id) != "absent":
			_plan_rows.append({"id":id,"distance":distance,"needed":needed,"activate":required or predicted,"required":required,"visible":visible,"predicted":predicted,"priority":priority})
		for bundle in cell.bundles:
			_plan_priorities[bundle] = maxf(_plan_priorities.get(bundle,-INF),priority)
			if needed: _plan_demand[bundle] = true
	if _plan_cursor == _plan_ids.size():
		var available: Dictionary = {}
		for bundle in _plan_priorities:
			# Skip updates for transfers this scheduler has never
			# requested. Previously demanded work may still be queued.
			if _plan_compact and not _plan_demand.has(bundle) and not _last_priorities.has(bundle):
				continue
			if absf(float(_plan_priorities[bundle])-float(_last_priorities.get(bundle,-INF))) >= 1.0:
				content.prioritize([bundle], _plan_priorities[bundle])
				_last_priorities[bundle] = _plan_priorities[bundle]
			if _plan_demand.has(bundle): available[bundle] = content.prepare_dependency(bundle,_plan_priorities[bundle])
		content.commit_transfer_plan()
		_publish_rows(available)
		if settings.get("index_movement", false) and _grid_ids.is_empty() and _grid_build_ids.is_empty():
			_grid_build_ids = _plan_ids
			_grid_radius = settings.get("required_distance", 6.0)
		_plan_committed = true
		_compact = _plan_compact
		_planning = false

func _prepare(id: String, priority: float) -> void:
	_preparing += 1
	var before: Dictionary = content.snapshot()
	var reservation: float = _memory_cost.get(id,1048576.0)
	_reserved_bytes += reservation
	var started := Time.get_ticks_usec()
	var ok: bool = await content.prepare(id,cells[id],priority)
	_preparing -= 1
	_reserved_bytes -= reservation
	var after: Dictionary = content.snapshot()
	_memory_cost[id] = maxf(_memory_cost.get(id,0.0),float(after.gpu_texture_bytes+after.gpu_buffer_bytes-before.gpu_texture_bytes-before.gpu_buffer_bytes))
	# A bounded planning estimate avoids treating network transfer as future CPU
	# preparation cost. Transfer cost is separately measured by the content store.
	if ok: _prepare_seconds = lerpf(_prepare_seconds,clampf((Time.get_ticks_usec()-started)/1000000.0,0.01,0.5),0.2)
	else: _retry_at[id] = _clock + 2.0

func _prioritize_required_cells() -> bool:
	# Opt-in for single-view worlds. Never infer both eyes from a mono frustum.
	return settings.get("prioritize_required_cells",false) and _single_view()

func _single_view() -> bool:
	if get_viewport().use_xr: return false
	if not is_instance_valid(visibility_camera): return true
	return visibility_camera.is_inside_tree() and not visibility_camera.is_class("XRCamera3D") and not visibility_camera.get_viewport().use_xr

func _can_prepare(row: Dictionary, state: String, prioritize_required: bool) -> bool:
	if not row.needed or not row.transfer_ready or state not in ["absent","failed"]: return false
	# Reversing course may bypass eviction cooldown, never failure backoff.
	return (prioritize_required and row.required and state == "absent") or _clock >= _retry_at.get(row.id,0.0)

func _process(delta: float) -> void:
	if paused or cells.is_empty() or sources.is_empty(): return
	_clock += delta
	_sample_camera(delta)
	_tick -= delta
	var start := Time.get_ticks_usec()
	var frame_budget: float = settings.get("frame_budget_ms",2.0)
	# Resource preparation resumes before _process. Account for that work in
	# the same frame instead of adding activation on top of an upload spike.
	var prepared_ms: float = content.preparation_work_ms()
	var budget := maxf(0.0, frame_budget-prepared_ms)
	if budget <= 0.0:
		_peak_frame_work_ms = maxf(_peak_frame_work_ms,prepared_ms)
		if prepared_ms > frame_budget: _over_budget += 1
		return
	var graphics_ready := true
	var compiling: int = content.graphics_pending()
	_graphics_idle_frames = _graphics_idle_frames+1 if compiling <= 0 else 0
	if compiling >= 0:
		# Observe an idle frame after render commands from the previous unit
		# have run. An immediate zero can precede its deferred pipeline work.
		graphics_ready = _graphics_idle_frames >= 2
	# Reserve a small fraction of the existing planning slice once the
	# initial plan is complete. Even saturated frames then make progress.
	if not _grid_build_ids.is_empty() and settings.get("index_movement", false):
		_advance_index(start + int(budget * 100.0))
	if _tick <= 0.0 and not _planning:
		_tick = 0.15
		_begin_plan()
	if _planning: _advance_plan(start+int(budget*400.0))
	# Rebuild selected variants incrementally. Never keep old pruned instances
	# or create a second hierarchy while their deferred deletion is pending.
	if not _invalidated.is_empty():
		var id: String = _invalidated.keys()[0]
		_invalidated.erase(id)
		cell_retiring.emit(id,cells[id].area)
		content.release(id)
		_retired += 1
		_graphics_idle_frames = 0
		_update_view()
		_record_work(start,prepared_ms)
		return
	var snapshot: Dictionary = content.snapshot()
	_budget_pressure = snapshot.gpu_texture_bytes + snapshot.gpu_buffer_bytes > settings.get("gpu_budget_bytes",335544320) or snapshot.pack_bytes > settings.get("pack_budget_bytes",25165824)
	var live := 0
	var waiting_graphics := false
	var prioritize_required := _prioritize_required_cells()
	var limit: int = settings.get("max_prepared_cells",96)
	var retiring := false
	var waiting: Dictionary = {}
	var indexed := _use_lease_index()
	var occupied := _lease_rows() if indexed else _rows
	for row in occupied:
		var state: String = content.state(row.id)
		if state in ["prepared","ready","loading"]:
			live += 1
		elif prioritize_required:
			if state == "releasing":
				live += 1
				retiring = true
			elif not indexed and row.required and waiting.is_empty() and _can_prepare(row,state,true):
				waiting = row
	if indexed:
		for row in _rows:
			if row.required and _can_prepare(row,content.state(row.id),true):
				waiting = row
				break
	# Reserve the next free slot for actual demand. Only displace a unit
	# when the store is full and no other release is already in flight.
	var reclaim := not waiting.is_empty() and live >= limit and not retiring and _preparing < 2
	# When full, absent rows cannot prepare or activate. Spend this budget on
	# the same ordered live candidates, then give the old cells time to retire.
	var work := occupied if live >= limit else _rows
	for row in work:
		var state: String = content.state(row.id)
		if live < limit and _preparing < 2 and (row.required or waiting.is_empty()) and _can_prepare(row,state,prioritize_required):
			var fits: bool = snapshot.gpu_texture_bytes+snapshot.gpu_buffer_bytes+_reserved_bytes+float(_memory_cost.get(row.id,1048576.0)) <= float(settings.get("gpu_budget_bytes",335544320))
			if (not _budget_pressure and fits) or row.required:
				_prepare(row.id,row.priority)
				live += 1
		var elapsed_ms := (Time.get_ticks_usec()-start)/1000.0
		if elapsed_ms >= budget: break
		var may_activate: bool = activating or (_warming_view and row.required)
		if may_activate and row.activate and state == "prepared" and (row.required or (not _budget_pressure and not reclaim)):
			if not graphics_ready:
				waiting_graphics = true
				continue
			var before := Time.get_ticks_usec()
			var cell: Dictionary = cells[row.id]
			var parent: Node = areas[cell.area]
			if cell.parent != ".": parent = parent.get_node(cell.parent)
			content.activate(row.id,parent,true,accept_node)
			cell_activated.emit(row.id,cell.area)
			_activation_cost = lerpf(_activation_cost,(Time.get_ticks_usec()-before)/1000.0,0.2)
			_activated += 1
			_graphics_idle_frames = 0
			# One authored unit cannot be preempted. The builder caps its node
			# count; observed overruns remain visible in the benchmark.
			break
	if waiting_graphics: _graphics_wait_frames += 1
	# Release at most one small unit per frame. Required/nearby content is pinned
	# even under pressure; the caller can observe an unsatisfied memory budget.
	if (Time.get_ticks_usec()-start)/1000.0 < budget:
		# The incremental plan may predate a camera turn, pin or teleport.
		var frustum: Array
		var current_sources: Array
		var radius := 0.0
		for index in range(occupied.size()-1,-1,-1):
			var row: Dictionary = occupied[index]
			if content.state(row.id) not in ["prepared","ready"] or row.required: continue
			if row.activate and not (_budget_pressure or reclaim): continue
			if row.visible and content.state(row.id) == "ready": continue
			var old: bool = _clock-float(_last_needed[row.id]) >= float(settings.get("retention_seconds",8.0))
			if (reclaim or _budget_pressure or (old and not row.needed and row.distance > settings.get("retain_distance",30.0))):
				if prioritize_required:
					if (Time.get_ticks_usec()-start)/1000.0 >= budget: break
					if current_sources.is_empty():
						radius = _activation_distance(true)
						current_sources = sources.values()
						if is_instance_valid(visibility_camera): frustum = visibility_camera.get_frustum()
						if reclaim and not _required_now(cells[waiting.id],frustum,current_sources,radius): break
					if _required_now(cells[row.id],frustum,current_sources,radius): continue
				cell_retiring.emit(row.id,cells[row.id].area)
				content.release(row.id)
				_retry_at[row.id] = _clock + float(settings.get("retention_seconds",8.0))
				_retired += 1
				break
	_update_view()
	if not _grid_build_ids.is_empty() and settings.get("index_movement", false):
		_advance_index(start + int(budget * 800.0))
	_record_work(start,prepared_ms)
	if _clock >= _report_at:
		_report_at = _clock+2.0
		print("ENGINE_STREAM_WORLD ",JSON.stringify(metrics()))

func _record_work(start: int, preceding_preparation_ms: float) -> void:
	# Preparation started inside _process is already included in elapsed time.
	# Add only work that resumed before this scheduler turn.
	var work_ms: float = (Time.get_ticks_usec()-start)/1000.0 + preceding_preparation_ms
	_peak_frame_work_ms = maxf(_peak_frame_work_ms,work_ms)
	if work_ms > float(settings.get("frame_budget_ms",2.0)): _over_budget += 1

func metrics() -> Dictionary:
	return {"cells":cells.size(),"scheduled_cells":_rows.size(),"compact":_compact,"indexed_cells":_grid_ids.size(),
		"preparing":_preparing,"activated":_activated,"retired":_retired,
		"graphics_wait_frames":_graphics_wait_frames,
		"view":view_status(),"visible_missing":_visible_missing,"predicted_cells":_predicted_cells,
		"peak_frame_work_ms":_peak_frame_work_ms,"budget_overruns":_over_budget,"budget_pressure":_budget_pressure,
		"residency":content.snapshot()}

func release_all() -> void:
	paused = true
	while _preparing > 0: await get_tree().process_frame
	for id in cells:
		# Join releases already in flight without notifying their consumers twice.
		# Failed slots need cleanup but never supplied a prepared scene.
		var state: String = content.state(id)
		if state == "absent": continue
		if state in ["ready", "prepared"]:
			cell_retiring.emit(id,cells[id].area)
		await content.release(id)
	for root in areas.values(): root.queue_free()
	areas.clear()
