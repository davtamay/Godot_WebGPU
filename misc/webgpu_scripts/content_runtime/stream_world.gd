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
var visibility_camera: Camera3D
var content: Node
var _rows: Array = []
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

func configure(manifest: Dictionary, parent: Node) -> void:
	assert(manifest.get("version") == 1)
	config = manifest
	settings = config.settings
	cells = config.cells
	content = get_tree().root.get_node("StreamContent")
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
	var heading: Vector3 = sources.get(id, {}).get("heading", Vector3.FORWARD)
	if velocity.length() > 0.2: heading = velocity.normalized()
	sources[id] = {"position":position, "velocity":velocity, "heading":heading}

func remove_source(id: String) -> void:
	sources.erase(id)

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

func _visible(box: AABB) -> bool:
	if _frustum.is_empty(): return false
	var center := box.get_center()
	var half := box.size*0.5
	for plane in _frustum:
		if plane.distance_to(center) > plane.normal.abs().dot(half): return false
	return true

func blocking_cell(position: Vector3, movement: Vector3 = Vector3.ZERO) -> String:
	# Required volume is smaller than the activation volume. Moving away from
	# unavailable content remains possible; collision/gameplay stays authoritative.
	var radius: float = settings.get("required_distance", 6.0)
	for id in cells:
		if content.state(id) == "ready": continue
		var box: AABB = cells[id].box
		var distance := _distance(box, position)
		if distance >= radius: continue
		if movement.length_squared() > 0.001 and _distance(box, position + movement) > distance + 0.001: continue
		return id
	return ""

func progress_text(id: String) -> String:
	return content.progress_text(id, cells[id].bundles)

func _begin_plan() -> void:
	_planning = true
	_plan_ids = cells.keys()
	_plan_cursor = 0
	_plan_rows = []
	_plan_costs = {}
	_plan_priorities = {}
	_plan_demand = {}
	_frustum.clear()
	if is_instance_valid(visibility_camera): _frustum.append_array(visibility_camera.get_frustum())

func _advance_plan(deadline_usec: int) -> void:
	var activation_distance: float = settings.get("activation_distance",18.0)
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
		# Visibility is immediate demand, including when the camera looks away
		# from travel direction. Prepared distant content must not pop in only
		# when the player crosses the proximity activation radius.
		if visible: arrival = 0.0
		var needed := pinned or visible or arrival <= minf(preparation, settings.get("lookahead_seconds",60.0))
		if needed: _last_needed[id] = _clock
		var priority := 10000.0 - minf(arrival, 1000.0)*100.0 - distance
		if distance <= activation_distance: priority += 10000.0
		elif visible: priority += 5000.0
		_plan_rows.append({"id":id,"distance":distance,"needed":needed,"activate":pinned or visible or distance<=activation_distance,"visible":visible,"priority":priority})
		for bundle in cell.bundles:
			_plan_priorities[bundle] = maxf(_plan_priorities.get(bundle,-INF),priority)
			if needed: _plan_demand[bundle] = true
	if _plan_cursor == _plan_ids.size():
		var available: Dictionary = {}
		for bundle in _plan_priorities:
			if absf(float(_plan_priorities[bundle])-float(_last_priorities.get(bundle,-INF))) >= 1.0:
				content.prioritize([bundle], _plan_priorities[bundle])
				_last_priorities[bundle] = _plan_priorities[bundle]
			if _plan_demand.has(bundle): available[bundle] = content.prepare_dependency(bundle,_plan_priorities[bundle])
		for row in _plan_rows:
			row.transfer_ready = true
			for bundle in cells[row.id].bundles:
				if not available.get(bundle,false): row.transfer_ready = false
		_plan_rows.sort_custom(func(a: Dictionary,b: Dictionary) -> bool: return a.priority > b.priority)
		_rows = _plan_rows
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

func _process(delta: float) -> void:
	if paused or cells.is_empty() or sources.is_empty(): return
	_clock += delta
	_tick -= delta
	var start := Time.get_ticks_usec()
	var budget: float = settings.get("frame_budget_ms",2.0)
	var graphics_ready := true
	var compiling: int = content.graphics_pending()
	if compiling >= 0:
		_graphics_idle_frames = _graphics_idle_frames+1 if compiling == 0 else 0
		# Observe an idle frame after render commands from the previous unit
		# have run. An immediate zero can precede its deferred pipeline work.
		graphics_ready = _graphics_idle_frames >= 2
	if _tick <= 0.0 and not _planning:
		_tick = 0.15
		_begin_plan()
	if _planning: _advance_plan(start+int(budget*400.0))
	var snapshot: Dictionary = content.snapshot()
	_budget_pressure = snapshot.gpu_texture_bytes + snapshot.gpu_buffer_bytes > settings.get("gpu_budget_bytes",335544320) or snapshot.pack_bytes > settings.get("pack_budget_bytes",25165824)
	var live := 0
	var waiting_graphics := false
	for row in _rows:
		if content.state(row.id) in ["prepared","ready","loading"]: live += 1
	for row in _rows:
		var state: String = content.state(row.id)
		if row.needed and row.transfer_ready and state in ["absent","failed"] and _preparing < 2 and _clock >= _retry_at.get(row.id,0.0):
			var fits: bool = snapshot.gpu_texture_bytes+snapshot.gpu_buffer_bytes+_reserved_bytes+float(_memory_cost.get(row.id,1048576.0)) <= float(settings.get("gpu_budget_bytes",335544320))
			if live < settings.get("max_prepared_cells",96) and ((not _budget_pressure and fits) or row.activate):
				_prepare(row.id,row.priority)
				live += 1
		var elapsed_ms := (Time.get_ticks_usec()-start)/1000.0
		if elapsed_ms >= budget: break
		if activating and row.activate and state == "prepared":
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
		for index in range(_rows.size()-1,-1,-1):
			var row: Dictionary = _rows[index]
			if content.state(row.id) not in ["prepared","ready"] or row.activate: continue
			if row.visible and content.state(row.id) == "ready": continue
			var old: bool = _clock-float(_last_needed[row.id]) >= float(settings.get("retention_seconds",8.0))
			if (_budget_pressure or (old and not row.needed and row.distance > settings.get("retain_distance",30.0))):
				cell_retiring.emit(row.id,cells[row.id].area)
				content.release(row.id)
				_retry_at[row.id] = _clock + float(settings.get("retention_seconds",8.0))
				_retired += 1
				break
	var work_ms := (Time.get_ticks_usec()-start)/1000.0
	_peak_frame_work_ms = maxf(_peak_frame_work_ms,work_ms)
	if work_ms > budget: _over_budget += 1
	if _clock >= _report_at:
		_report_at = _clock+2.0
		print("ENGINE_STREAM_WORLD ",JSON.stringify(metrics()))

func metrics() -> Dictionary:
	return {"cells":cells.size(),"preparing":_preparing,"activated":_activated,"retired":_retired,
		"graphics_wait_frames":_graphics_wait_frames,
		"peak_frame_work_ms":_peak_frame_work_ms,"budget_overruns":_over_budget,"budget_pressure":_budget_pressure,
		"residency":content.snapshot()}

func release_all() -> void:
	paused = true
	while _preparing > 0: await get_tree().process_frame
	for id in cells:
		cell_retiring.emit(id,cells[id].area)
		await content.release(id)
	for root in areas.values(): root.queue_free()
	areas.clear()
