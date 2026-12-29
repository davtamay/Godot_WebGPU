extends SceneTree

# A sparse world must agree with the full movement scan, including first-hit order.
const Scheduler = preload("res://stream_world.gd")
const Content = preload("res://stream_content.gd")

var failed := false
func check(ok: bool, message: String) -> void:
	if not ok:
		failed = true
		push_error(message)

func _initialize() -> void:
	run.call_deferred()

func make_cell(x: float, z: float, width: float, bundle: String) -> Dictionary:
	return {"area":"zone","parent":".","bundle":bundle,"dependencies":["common"],"scene":"res://unit.tscn",
		"bounds":[[x-width,-2.0,z-width],[x+width,2.0,z+width]]}

func run() -> void:
	var world := Scheduler.new()
	var store := Content.new()
	root.add_child(store)
	root.add_child(world)
	var cells := {}
	var policy := {"activation_distance":8.0, "required_distance":6.0, "nominal_speed":1.0,
		"frame_budget_ms":2.0,"retention_seconds":0.0,"retain_distance":1.0,
		"index_movement":true,"compact_plans":true,"prioritize_required_cells":true}
	cells["first"] = make_cell(-32,0,2,"first")
	cells["large"] = make_cell(0,0,8000,"large")
	cells.large.bounds[0][1] = 36.0
	cells.large.bounds[1][1] = 38.0
	cells["second"] = make_cell(-32,0,1,"second")
	for i in 1024:
		var id := str(i)
		cells[id] = make_cell((i%32)*32.0-512,(i>>5)*32.0+80,i%5,id)
	world.configure({"version":1,"settings":policy,"cells":cells,
		"areas":{"zone":{"root":"res://root.tscn","cells":cells.keys()}}},root,store)
	world.set_process(false)
	world.source("player",Vector3(-32,0,0),Vector3.FORWARD)
	check(world.blocking_cell(Vector3(-32,0,0))=="first","movement before index publication")
	world._begin_plan()
	world._advance_plan(0)
	check(world.blocking_cell(Vector3(-32,0,0))=="first","partial index must never admit a player")
	world._advance_plan(Time.get_ticks_usec()+2000000)
	check(world._rows.size()==2,"dormant cells must leave the frame loop")
	world._advance_index(0)
	check(world.metrics().indexed_cells==0 and world.blocking_cell(Vector3(-32,0,0))=="first","defer index until spare budget")
	world._advance_index(Time.get_ticks_usec()+2000000)
	check(world.metrics().get("indexed_cells",0)==cells.size(),"the complete index was published")
	check(world.blocking_cell(Vector3(-32,0,0))=="first","overlap respects authored order")
	check(world.blocking_cell(Vector3(0,37,0))=="large","oversized bounds retain their vertical interval")
	check(world.blocking_cell(Vector3(0,0,0))=="","vertical exclusion")
	check(world.blocking_cell(Vector3(-40,0,0))=="","exact radius is outside")
	check(world.blocking_cell(Vector3(-39.99,0,0),Vector3.LEFT)=="","allow escape from missing volume")
	check(world.blocking_cell(Vector3(-39.99,0,0),Vector3.RIGHT)=="first","deny approach")
	check(await store.prepare("first",cells.first),"prepare first cell")
	store.activate("first",world.area("zone"),true)
	check(world.blocking_cell(Vector3(-32,0,0))=="second","ready first cell does not conceal missing neighbor")
	world._invalidated["first"] = true
	check(world.blocking_cell(Vector3(-32,0,0))=="first","stale scene no longer admits movement")
	world._invalidated.clear()
	var rng := RandomNumberGenerator.new()
	rng.seed = 606
	for i in 512:
		var position := Vector3(rng.randf_range(-620,620),rng.randf_range(-5,5),rng.randf_range(-8,1180))
		var step := Vector3(rng.randf_range(-3,3),0,rng.randf_range(-3,3))
		policy.index_movement = false
		var reference := world.blocking_cell(position,step)
		policy.index_movement = true
		check(world.blocking_cell(position,step)==reference,"full scan and index disagree at query "+str(i))
	policy.required_distance = 100.0
	check(world.blocking_cell(Vector3(-32,0,-92))=="large","changed radius must use the full scan")
	policy.required_distance = 6.0
	# A previously demanded row can acquire a lease from the old plan during planning.
	world.source("player",Vector3(3000,0,-3000),Vector3.FORWARD)
	world._begin_plan()
	world._advance_plan(Time.get_ticks_usec()+2000000)
	check(world._rows.size()<=2,"old plan retains only live or recently demanded work")
	check(world._rows.any(func(row): return row.id=="second" and not row.needed),"pending handoff keeps a possible late lease")
	check(await store.prepare("second",cells.second),"a late lease exists after scanning")
	check(store.state("second")=="prepared","second cell started in the old plan")
	world._begin_plan()
	world._advance_plan(Time.get_ticks_usec()+2000000)
	check(world._rows.size()==2,"both kinds of leases must survive plan publication")
	check(world._rows.any(func(row): return row.id=="first"),"retained scene must stay eligible for eviction")
	for i in 8:
		world._process(0.01)
		await process_frame
	check(store.state("first")=="absent" and store.state("second")=="absent","abandoned leases were retired")
	world.prepare_view("sparse")
	world._begin_plan()
	world._advance_plan(Time.get_ticks_usec()+2000000)
	world._graphics_idle_frames = 2
	world._update_view()
	check(world.view_status().ready,"empty demand in a complete plan may settle")
	world.source("player",Vector3(0,0,80),Vector3.ZERO)
	world._update_view()
	check(not world.view_status().ready,"new camera or player demand revokes readiness before replan")
	world.prefetch_cell("100")
	world._begin_plan()
	world._advance_plan(Time.get_ticks_usec()+2000000)
	check(world._rows.any(func(row): return row.id=="100" and not row.required),"keep remote gate hints")
	check(world._last_priorities.has("100") and world._last_priorities.has("common"),"gate requests include shared dependencies")
	check(world._last_priorities.common >= world._last_priorities["100"],"shared assets inherit the highest priority")
	var former: float = world._last_priorities["100"]
	world.prefetch_cell("")
	world._begin_plan()
	world._advance_plan(Time.get_ticks_usec()+2000000)
	check(world._last_priorities["100"] < former,"withdrawn hints demote previously requested transfers")
	if ClassDB.can_instantiate("XRCamera3D"):
		var camera := ClassDB.instantiate("XRCamera3D") as Camera3D
		root.add_child(camera)
		world.visibility_camera = camera
		world._begin_plan()
		world._advance_plan(Time.get_ticks_usec()+2000000)
		check(not world.metrics().compact and world._rows.size()==cells.size(),"XR camera keeps the full plan")
		world.visibility_camera = null
		camera.free()
	world.pinned_areas["zone"] = true
	world._begin_plan()
	world._advance_plan(Time.get_ticks_usec()+2000000)
	check(world._rows.size()==cells.size(),"full pinned world stays scheduled")
	await world.release_all()
	check(store.snapshot().leases==0,"no outstanding leases after shutdown")
	world.free()
	store.free()
	print("SPARSE_TEST passed=",not failed)
	quit(1 if failed else 0)
