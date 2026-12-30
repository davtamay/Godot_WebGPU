@tool
extends Node3D
## Attach at the world origin. The manifest uses world-space bounds.
signal startup_failed(reason: String)
signal started(scheduler: Node)
signal stopped
## Signals also allow non-web instrumentation without a rendering device.
signal pipeline_sample(group: String, distance_m: float, prepared: bool, epoch: int)
signal pipeline_demand(group: String)
const Plan = preload("plan.gd")
const Gate = preload("gate.gd")
const Scheduler = preload("stream_world.gd")
const Store = preload("stream_content.gd")
const Slice = preload("stream_slice.gd")
const Detail = preload("adaptive_detail.gd")
@export_file("*.json") var manifest := "":
	set(value):
		manifest = value
		update_configuration_warnings()
		if Engine.is_editor_hint() and is_inside_tree():
			for child in get_children():
				if child is Gate:
					child.notify_property_list_changed()
					child.update_configuration_warnings()
@export var observer: Node3D
@export var camera: Camera3D
## Select native LODs on verified static cells under sustained frame pressure.
@export var automatic_detail := false
## Zero follows display or immersive cadence, with calibration on flat Web.
@export_range(0,240,1,"suffix:Hz") var detail_target_hz := 0
@export var prioritize_required_cells := false
## Index static bounds incrementally. Current scene readiness is always checked live.
@export var index_movement := false
## Keep demand and leases in the per-frame loop while still planning all cells.
@export var compact_plans := false
## On dense single-view plans, scan live leases at capacity to leave time for retirement.
## Requires Prioritize Required Cells. The full plan still governs admission and visibility.
@export var index_leases := false
## Budget dense local single-view rank publication. Requires indexed leases and compact plans.
@export var incremental_publication := false
@export var enable_gates := true
## Opt in only for independent cells safe to instantiate outside the active tree.
## Zero keeps the original synchronous policy unless the manifest requests
## admission control. In that case the default is one unit per frame.
@export_range(0, 8, 1) var scene_units_per_frame := 0
@export var gpu_bridge: Node
## Opt-in event history. Set before starting the world. Zero disables collection.
@export_range(0,4096,1) var trace_capacity := 0
var _trace: Array[Dictionary] = []
var _limit := 0
var _seq := 0

func _record_change(id: String, phase: String) -> void:
	if _limit == 0: return
	var data: Dictionary = _store.snapshot()
	var entry := {"seq":_seq,"time_us":Time.get_ticks_usec(),"cell":id,"phase":phase,
		"leases":data.leases,"pack_bytes":data.pack_bytes,"gpu_buffer_bytes":data.gpu_buffer_bytes,
		"gpu_texture_bytes":data.gpu_texture_bytes}
	if _trace.size() < _limit: _trace.append(entry)
	else: _trace[_seq % _limit] = entry
	_seq += 1

func stream_history() -> Array[Dictionary]:
	var events: Array[Dictionary] = []
	for i in range(_seq - _trace.size(),_seq):
		events.append(_trace[i % _limit].duplicate())
	return events
var world: Node
var _store: Node
var _last := Vector3.ZERO
var _tracking := false
var _gate_tick := 0.0
var _stopping := false
var _attached := false
var _hint := ""
var _pipeline_id := ""
var _pipeline_group := ""
var _epoch := 0
var _mesh_busy := false
var _detail: Detail

func _track_detail(id: String, _area: String) -> void:
	if _detail == null: return
	var paths: Variant = null
	if world.settings.get("index_native_lods",false):
		paths = world.cells[id].get("native_lod_meshes",[])
	_detail.track(id,world.cell_roots(id),paths)

func _retire_detail(id: String, _area: String) -> void:
	if _detail != null: _detail.untrack(id)

func _reset_detail() -> void:
	if _detail == null: return
	_detail.clear()
	_detail = null
	if is_instance_valid(world): world.stereo_frusta = []

func _notification(what: int) -> void:
	# A paused SceneTree stops _process before it can restore bias.
	if what == NOTIFICATION_PAUSED or what == NOTIFICATION_APPLICATION_PAUSED:
		_reset_detail()

func _update_detail() -> void:
	if not automatic_detail:
		_reset_detail()
		return
	if _detail == null:
		_detail = Detail.new()
		for key in _store.lease_ids():
			if _store.state(key) == "ready": _track_detail(key,"")
	if not is_instance_valid(world.visibility_camera): world.visibility_camera = get_viewport().get_camera_3d()
	_detail.update(world.visibility_camera,detail_target_hz)
	world.stereo_frusta = _detail.stereo_planes()

## Hold new mount, resource, standby and scene work during another mesh import.
## In-flight transfers and resource jobs may finish. Always clear after the import.
func set_mesh_busy(busy: bool) -> void:
	_mesh_busy = busy
	if is_instance_valid(world) and world.scene_slice != null:
		world.scene_slice.mesh_busy = busy

## An approach hint is never permission to reveal a cell. Require active
## residency and settled graphics for this world's current lifetime.
func cell_ready(id: String) -> bool:
	return not _stopping and is_instance_valid(world) and world.cell_ready(id)

func _browser_window(method: String) -> Variant:
	if not OS.has_feature("web") or not Engine.has_singleton("JavaScriptBridge"): return null
	var bridge: Object = Engine.get_singleton("JavaScriptBridge")
	if bridge.call("get_interface",method) == null: return null
	return bridge.call("get_interface","window")

func _offer_pipeline(id: String, group: String, distance_m: float) -> void:
	if group.is_empty() and _pipeline_group.is_empty(): return
	if id != _pipeline_id or group != _pipeline_group: _epoch += 1
	if _limit > 0 and (id != _pipeline_id or group != _pipeline_group):
		if not _pipeline_id.is_empty(): _record_change(_pipeline_id,"hint_end")
		if not id.is_empty(): _record_change(id,"hint_offered")
	_pipeline_id = id
	_pipeline_group = group
	var prepared := not group.is_empty()
	pipeline_sample.emit(group,distance_m,prepared,_epoch)
	var page: Variant = _browser_window("__godotWebGPUApproach")
	if page != null: page.__godotWebGPUApproach(group,distance_m,prepared,_epoch)

func _withdraw_pipeline() -> void:
	_offer_pipeline("","",0.0)

func _pipeline_activation(id: String, _area: String) -> void:
	if _pipeline_id != id or _pipeline_group.is_empty(): return
	if enable_gates and not _stopping and not world.paused and _can_hint():
		if _limit > 0: _record_change(id,"group_requested")
		pipeline_demand.emit(_pipeline_group)
		var page: Variant = _browser_window("__godotWebGPUPrepareGroup")
		if page != null: page.__godotWebGPUPrepareGroup(_pipeline_group)
	_withdraw_pipeline()

func _can_hint() -> bool:
	if get_viewport().use_xr: return false
	return not (is_instance_valid(camera) and camera.is_inside_tree() and (camera.is_class("XRCamera3D") or camera.get_viewport().use_xr))

func inspect_plan() -> Dictionary:
	return Plan.read(manifest,Engine.is_editor_hint())

func _get_configuration_warnings() -> PackedStringArray:
	var warnings := PackedStringArray()
	if not is_instance_valid(observer): warnings.append("Assign a player or camera as Observer.")
	if is_inside_tree() and not global_transform.is_equal_approx(Transform3D.IDENTITY):
		warnings.append("Place the streaming root at the world origin with identity rotation and scale.")
	var result := inspect_plan()
	if result.has("error"): warnings.append(result.error)
	return warnings

func _fail(message: String) -> void:
	push_error(message)
	startup_failed.emit(message)
	set_process(false)

func _ready() -> void:
	set_process(false)
	if Engine.is_editor_hint(): return
	if not is_instance_valid(observer) or not observer.is_inside_tree():
		_fail("WorldStream3D requires an observer in this scene.")
		return
	if not global_transform.is_equal_approx(Transform3D.IDENTITY):
		_fail("WorldStream3D needs identity transform for world-space bounds.")
		return
	var result := inspect_plan()
	if result.has("error"):
		_fail(result.error)
		return
	var data: Dictionary = result.data
	for area in data.areas.values():
		if not ResourceLoader.exists(area.root):
			_fail("Missing boot scene " + area.root)
			return
	data.settings.prioritize_required_cells = prioritize_required_cells
	data.settings.index_movement = index_movement
	data.settings.compact_plans = compact_plans
	data.settings.index_leases = index_leases
	data.settings.incremental_publication = incremental_publication
	_store = Store.new()
	add_child(_store)
	_limit = clampi(trace_capacity,0,4096)
	if _limit > 0: _store.changed.connect(_record_change)
	world = Scheduler.new()
	add_child(world)
	if scene_units_per_frame > 0 or data.settings.get("admission_mode","off") != "off":
		var slice := Slice.new()
		slice.configure(scene_units_per_frame, int(float(data.settings.get("frame_budget_ms", 2.0)) * 1000.0),data.settings)
		slice.mesh_busy = _mesh_busy
		world.scene_slice = slice
		_store.scene_slice = slice
	world.configure(data,self,_store)
	world.visibility_camera = camera
	_last = observer.global_position
	_tracking = true
	world.source("observer",_last,Vector3.ZERO)
	world.cell_activated.connect(_pipeline_activation)
	world.cell_activated.connect(_track_detail)
	world.cell_retiring.connect(_retire_detail)
	world.activating = true
	if is_instance_valid(gpu_bridge) and gpu_bridge.has_method("attach_world") and gpu_bridge.has_method("detach_world"):
		gpu_bridge.attach_world(world)
		_attached = true
	set_process(true)
	started.emit(world)

func _process(delta: float) -> void:
	if Engine.is_editor_hint() or not is_instance_valid(world) or _stopping: return
	if not is_instance_valid(observer) or not observer.is_inside_tree():
		_reset_detail()
		if _tracking:
			_withdraw_pipeline()
			_tracking = false
			_hint = ""
			world.remove_source("observer")
			world.prefetch_cell("")
		return
	if world.paused:
		_reset_detail()
		_withdraw_pipeline()
		return
	var here := observer.global_position
	var speed := (here-_last)/maxf(0.00001,delta)
	# A teleport is not evidence of sustained high travel speed.
	if not _tracking or here.distance_to(_last) > maxf(1.0,world.settings.get("activation_distance",18.0)):
		_withdraw_pipeline()
		speed = Vector3.ZERO
	_last = here
	_tracking = true
	world.visibility_camera = camera if is_instance_valid(camera) and camera.is_inside_tree() else null
	_update_detail()
	world.source("observer",here,speed)
	_gate_tick -= delta
	if _gate_tick > 0.0: return
	_gate_tick = 0.1
	var chosen := ""
	var soonest := INF
	var closest := INF
	var group := ""
	var cell_id := ""
	if enable_gates and _can_hint():
		for node in get_children():
			if not node is Gate or not world.cells.has(node.target_cell): continue
			if node.global_position.distance_squared_to(here) > node.approach_distance * node.approach_distance: continue
			# Keep content priority independent. The browser estimates arrival using
			# wall time and can discard work even while the scene stays prepared.
			if not node.pipeline_group.is_empty() and _store.state(node.target_cell) == "prepared":
				var distance: float = node.global_position.distance_to(here)
				if distance < closest:
					group = node.pipeline_group
					cell_id = node.target_cell
					closest = distance
			var cell: Dictionary = world.cells[node.target_cell]
			var eta: float = node.deadline(here,speed,_store.estimate_seconds(cell.bundles))
			if eta < soonest:
				soonest = eta
				chosen = node.target_cell
	if _limit > 0 and chosen != _hint and not chosen.is_empty(): _record_change(chosen,"prefetch")
	_hint = chosen
	world.prefetch_cell(chosen,soonest)
	_offer_pipeline(cell_id,group,closest if cell_id != "" else 0.0)

func stream_metrics() -> Dictionary:
	if not is_instance_valid(world): return {}
	var result: Dictionary = world.metrics()
	result["gate_target"] = _hint
	result["pipeline_group"] = _pipeline_group
	if _detail != null: result.detail = _detail.metrics()
	return result

func _detach() -> void:
	_reset_detail()
	_withdraw_pipeline()
	if _attached and is_instance_valid(gpu_bridge): gpu_bridge.detach_world()
	_attached = false

func stop() -> void:
	if _stopping:
		await stopped
		return
	if not is_instance_valid(world): return
	_stopping = true
	set_process(false)
	_detach()
	_store.cancel_pending()
	await world.release_all()
	world.queue_free()
	_store.queue_free()
	world = null
	_store = null
	_stopping = false
	stopped.emit()

func _exit_tree() -> void:
	_detach()
