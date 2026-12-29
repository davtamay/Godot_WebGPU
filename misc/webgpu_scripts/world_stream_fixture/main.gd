extends Node3D

const Plan = preload("res://addons/world_stream/plan.gd")
@onready var host := get_node("World")
@onready var observer := get_node("Player")
var activated := 0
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

func _ready() -> void:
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
	print("WORLD_STREAM_TEST baked=",baked," activations=",activated," ok=",not failed)
	get_tree().quit(1 if failed else 0)
