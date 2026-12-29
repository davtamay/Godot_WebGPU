extends Node3D

const Plan = preload("res://addons/world_stream/plan.gd")
@onready var host := get_node("World")
@onready var observer := get_node("Player")
var activated := 0
var pipeline_samples: Array = []
var pipeline_demands: Array = []
var retiring := 0
var borrowed: Node
var failed := false

func check(value: bool, label: String) -> void:
	if not value:
		failed = true
		push_error(label)

func reach(id: String, state: String, frames: int = 140) -> bool:
	for frame in frames:
		if host.world.content.state(id) == state: return true
		await get_tree().process_frame
	return false

func _check_interior() -> void:
	var policy = preload("res://addons/world_stream/interior_light.gd").new()
	var room := WorldEnvironment.new()
	var original := Environment.new()
	var actor := Node3D.new()
	var mesh := MeshInstance3D.new()
	mesh.gi_mode = GeometryInstance3D.GI_MODE_DYNAMIC
	actor.add_child(mesh)
	check(not policy.enter(room, Color.WHITE, 0.5), "Missing environment")
	room.environment = original
	check(policy.enter(room, Color(0.91, 0.83, 0.73), 0.55), "Interior lighting")
	policy.include_actor(actor)
	policy.include_actor(mesh)
	check(room.environment != original and is_equal_approx(room.environment.ambient_light_energy, 0.55), "Local environment")
	check(mesh.gi_mode == GeometryInstance3D.GI_MODE_DISABLED, "Actor lighting")
	policy.release()
	check(room.environment == original and mesh.gi_mode == GeometryInstance3D.GI_MODE_DYNAMIC, "Restore on exit")
	policy.enter(room, Color.WHITE, 0.32)
	policy.include_actor(mesh)
	room.environment = Environment.new()
	actor.free()
	policy.release()
	check(room.environment != original, "Respect replacement and retired actor")
	room.free()

func _ready() -> void:
	_check_interior()
	if not is_instance_valid(host.world):
		push_error("World did not start")
		get_tree().quit(1)
		return
	var baked := FileAccess.file_exists(Plan.packed_path(host.manifest))
	check(baked == ("packed" in OS.get_cmdline_user_args()),"Unexpected manifest source")
	check(not baked or not FileAccess.file_exists(host.manifest),"Loose manifest leaked into export")
	var doc: Dictionary = host.inspect_plan().data
	var invalid := doc.duplicate(true)
	invalid.cells["door_000"].bounds[0][0] = 1010.0
	check(not Plan.validate(invalid,false).is_empty(),"Reversed bounds")
	invalid = doc.duplicate(true)
	invalid.areas["door"].cells.append("forest_000")
	check(not Plan.validate(invalid,false).is_empty(),"Duplicate membership")
	check(not Plan.local_path("res://../unsafe.tscn",".tscn"),"Unsafe resource")
	invalid = doc.duplicate(true)
	invalid.settings.max_prepared_cells = 0
	check(not Plan.validate(invalid,false).is_empty(),"Zero slot capacity")
	invalid = doc.duplicate(true)
	invalid.cells["door_000"].dependencies.append("missing")
	check(not Plan.validate(invalid,false).is_empty(),"Unknown dependency")
	var gate := host.get_node("Gate")
	check(gate.pipeline_group.is_empty(),"Pipeline preparation defaults off")
	gate.pipeline_group = "export-group"
	host.pipeline_sample.connect(func(group,distance,valid,epoch):
		pipeline_samples.append([group,distance,valid,epoch])
	)
	host.pipeline_demand.connect(func(group): pipeline_demands.append(group))
	check(is_inf(gate.deadline(Vector3.ZERO,Vector3.BACK,30.0)),"Reject moving away")
	check(is_inf(gate.deadline(Vector3.ZERO,Vector3.FORWARD,0.0)),"Reject early demand")
	check(is_finite(gate.deadline(Vector3.ZERO,Vector3.FORWARD,4.0)),"Anticipate a slow transfer")
	host.world.cell_activated.connect(func(id, _area):
		if id == "door_000": activated += 1
	)
	host.world.cell_retiring.connect(func(id, _area):
		if id == "door_000": retiring += 1
	)
	check(await reach("forest_000","ready"),"Initial cell must become ready")
	check(host.stream_metrics().compact and host.stream_metrics().indexed_cells == 2,"Sparse controls survived export")
	check(host.world.blocking_cell(Vector3(100,0,0)) == "door_000","Missing distant destination blocks movement")
	check(host.world.content.state("door_000")=="absent","Remote door should not load on startup")
	host.world.paused = true
	observer.position = Vector3(0,0,-3.5)
	for i in 3: await get_tree().process_frame
	check(host.world.paused and host.world.content.state("door_000")=="absent","Host preserves external pause")
	host.world.paused = false
	check(await reach("door_000","prepared"),"Gate must prepare the off-axis destination")
	check(host.world.cell_roots("door_000").is_empty() and activated==0,"Gate may not reveal remote content")
	for i in 100:
		if not pipeline_samples.is_empty(): break
		await get_tree().process_frame
	check(not pipeline_samples.is_empty(),"Sample after store preparation")
	if not pipeline_samples.is_empty():
		check(pipeline_samples[0].slice(0,3) == ["export-group",0.5,true],"Verified demand sample")
	check(pipeline_demands.is_empty(),"No pipeline publication before demand")
	host.world.paused = true
	await get_tree().process_frame
	await get_tree().process_frame
	check(host.stream_metrics().pipeline_group.is_empty(),"Pause withdraws pipeline work")
	host.world.paused = false
	for i in 100:
		if not host.stream_metrics().pipeline_group.is_empty(): break
		await get_tree().process_frame
	check(host.stream_metrics().pipeline_group == "export-group","Restore a newly sampled plan")
	# Synthetic activation tests the same callback without changing scene lifetime.
	host._pipeline_activation("other","other")
	check(pipeline_demands.is_empty(),"Unrelated activation is ignored")
	host._pipeline_activation("door_000","door")
	check(pipeline_demands == ["export-group"],"Only the corresponding group may publish")
	gate.pipeline_group = ""
	observer.position = Vector3(100,0,0)
	check(await reach("door_000","ready"),"Teleport destination ready")
	var roots: Array = host.world.cell_roots("door_000")
	check(roots.size()==2 and activated==1,"Expose both leased nodes once")
	if roots.size() == 2:
		borrowed = roots[0]
		roots.clear()
		check(host.world.cell_roots("door_000").size()==2,"Borrower cannot change ownership")
	observer.position = Vector3.ZERO
	check(await reach("door_000","absent"),"Leaving must release the cell")
	check(not is_instance_valid(borrowed) and retiring==1,"Retirement frees the previous identity")
	observer.position = Vector3(100,0,0)
	check(await reach("door_000","ready"),"Reused ID must reload")
	check(activated==2,"Second activation must be fresh")
	var store: Node = host.world.content
	await host.stop()
	check(store.snapshot().leases==0 and store.snapshot().packs==0,"No leases after shutdown")
	check(host.stream_metrics().is_empty(),"Clean shutdown")
	var history: Array = host.stream_history()
	check(history.size() == 12 and history[0].seq > 0,"History wrapped at its limit")
	var previous: Dictionary = {}
	var phases: Array = []
	for event in history:
		if not previous.is_empty():
			check(event.seq == previous.seq + 1 and event.time_us >= previous.time_us,"History order")
		previous = event
		if event.cell == "door_000": phases.append(event.phase)
	check(phases.has("prepared") and phases.has("ready") and phases.has("released"),"Cell lifecycle recorded")
	check(history.back().leases == 0 and history.back().pack_bytes == 0,"Trace includes shutdown")
	history[0].seq = -1
	check(host.stream_history()[0].seq >= 0,"No caller mutation of history")
	print("WORLD_STREAM_TRACE ",JSON.stringify(host.stream_history()))
	print("WORLD_STREAM_TEST baked=",baked," activations=",activated," ok=",not failed)
	get_tree().quit(1 if failed else 0)
