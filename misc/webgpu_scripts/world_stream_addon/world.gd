@tool
extends Node3D
## Attach at the world origin. The manifest uses world-space bounds.
signal startup_failed(reason: String)
signal started(scheduler: Node)
signal stopped
const Plan = preload("plan.gd")
const Gate = preload("gate.gd")
const Scheduler = preload("stream_world.gd")
const Store = preload("stream_content.gd")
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
@export var prioritize_required_cells := false
## Index static bounds incrementally. Current scene readiness is always checked live.
@export var index_movement := false
## Keep demand and leases in the per-frame loop while still planning all cells.
@export var compact_plans := false
## On dense single-view plans, scan live leases at capacity to leave time for retirement.
## Requires Prioritize Required Cells. The full plan still governs admission and visibility.
@export var index_leases := false
@export var enable_gates := true
@export var gpu_bridge: Node
var world: Node
var _store: Node
var _last := Vector3.ZERO
var _tracking := false
var _gate_tick := 0.0
var _stopping := false
var _attached := false
var _hint := ""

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
	_store = Store.new()
	add_child(_store)
	world = Scheduler.new()
	add_child(world)
	world.configure(data,self,_store)
	world.visibility_camera = camera
	_last = observer.global_position
	_tracking = true
	world.source("observer",_last,Vector3.ZERO)
	world.activating = true
	if is_instance_valid(gpu_bridge) and gpu_bridge.has_method("attach_world") and gpu_bridge.has_method("detach_world"):
		gpu_bridge.attach_world(world)
		_attached = true
	set_process(true)
	started.emit(world)

func _process(delta: float) -> void:
	if Engine.is_editor_hint() or not is_instance_valid(world) or _stopping: return
	if not is_instance_valid(observer) or not observer.is_inside_tree():
		if _tracking:
			_tracking = false
			_hint = ""
			world.remove_source("observer")
			world.prefetch_cell("")
		return
	if world.paused: return
	var here := observer.global_position
	var speed := (here-_last)/maxf(0.00001,delta)
	# A teleport is not evidence of sustained high travel speed.
	if not _tracking or here.distance_to(_last) > maxf(1.0,world.settings.get("activation_distance",18.0)):
		speed = Vector3.ZERO
	_last = here
	_tracking = true
	world.visibility_camera = camera if is_instance_valid(camera) and camera.is_inside_tree() else null
	world.source("observer",here,speed)
	_gate_tick -= delta
	if _gate_tick > 0.0: return
	_gate_tick = 0.1
	var chosen := ""
	var soonest := INF
	if enable_gates and not get_viewport().use_xr and not (is_instance_valid(world.visibility_camera) and (camera.is_class("XRCamera3D") or camera.get_viewport().use_xr)):
		for node in get_children():
			if not node is Gate or not world.cells.has(node.target_cell): continue
			if node.global_position.distance_squared_to(here) > node.approach_distance * node.approach_distance: continue
			var cell: Dictionary = world.cells[node.target_cell]
			var eta: float = node.deadline(here,speed,_store.estimate_seconds(cell.bundles))
			if eta < soonest:
				soonest = eta
				chosen = node.target_cell
	_hint = chosen
	world.prefetch_cell(chosen)

func stream_metrics() -> Dictionary:
	if not is_instance_valid(world): return {}
	var result: Dictionary = world.metrics()
	result["gate_target"] = _hint
	return result

func _detach() -> void:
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
	await world.release_all()
	world.queue_free()
	_store.queue_free()
	world = null
	_store = null
	_stopping = false
	stopped.emit()

func _exit_tree() -> void:
	_detach()
