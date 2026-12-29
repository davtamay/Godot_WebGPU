extends SceneTree

class FakeContent extends Node:
	var states: Dictionary = {}
	var nodes: Dictionary = {}
	var slow := 30.0
	var pending := 0
	var max_pending := 0
	var compiling := -1
	var preparation_ms := 0.0
	var immediate_preparation_ms := 0.0
	var unavailable: Dictionary = {}
	var reject_once := ""
	var transfer_plan_pending := false
	var commits := 0
	func begin_transfer_plan() -> void: transfer_plan_pending = true
	func commit_transfer_plan() -> void:
		transfer_plan_pending = false
		commits += 1
	func graphics_pending() -> int: return compiling
	func preparation_work_ms() -> float: return preparation_ms
	func prepare_dependency(id: String,_priority: float) -> bool: return not unavailable.has(id)
	func state(id: String) -> String: return states.get(id,"absent")
	func estimate_seconds(_ids: Array) -> float: return slow
	func prioritize(_ids: Array,_priority: float) -> void: pass
	func prepare(id: String,_spec: Dictionary,_priority: float) -> bool:
		if id == reject_once:
			reject_once = ""
			states[id]="failed"
			return false
		states[id]="loading"
		if immediate_preparation_ms > 0.0:
			OS.delay_usec(int(immediate_preparation_ms*1000.0))
			preparation_ms += immediate_preparation_ms
			states[id]="prepared"
			return true
		pending+=1
		max_pending=maxi(max_pending,pending)
		await get_tree().process_frame
		pending-=1
		states[id]="prepared"
		return true
	func activate(id: String,parent: Node,_unwrap: bool,_accept: Callable) -> Node:
		var node := Node3D.new()
		if _accept.is_valid(): _accept.call(node)
		parent.add_child(node)
		nodes[id]=node
		states[id]="ready"
		return node
	func release(id: String) -> void:
		states[id]="releasing"
		if nodes.has(id): nodes[id].queue_free(); nodes.erase(id)
		await get_tree().process_frame
		await get_tree().process_frame
		states.erase(id)
	func snapshot() -> Dictionary:
		return {"resident":states.keys(),"leases":states.size(),"packs":states.size(),"pack_bytes":states.size()*1000,"gpu_texture_bytes":states.size()*1048576,"gpu_buffer_bytes":0}

var failed := false
func check(value: bool,message: String) -> void:
	if not value: failed=true; push_error("STREAM_POLICY "+message)

func _initialize() -> void: call_deferred("run")

func run() -> void:
	Engine.max_fps=60
	var fake := FakeContent.new()
	fake.name="StreamContent"
	root.add_child(fake)
	var world := load("res://stream_world.gd").new() as Node
	root.add_child(world)
	var cells: Dictionary = {}
	for item in [["ahead",-30.0],["behind",25.0],["distant",-130.0],["late",-60.0]]:
		cells[item[0]]={"area":"zone","bundle":item[0],"dependencies":[],"scene":"res://root.tscn","parent":".","bounds":[[-1,-1,item[1]],[1,1,item[1]+5]]}
	world.configure({"version":1,"settings":{"activation_distance":5.0,"retain_distance":10.0,"retention_seconds":0.6,"safety_seconds":0.1,"nominal_speed":5.0,"frame_budget_ms":2.0,"max_prepared_cells":4},"areas":{"zone":{"root":"res://root.tscn","cells":cells.keys()}},"cells":cells},root)
	world.source("player",Vector3.ZERO,Vector3(0,0,-5))
	fake.unavailable={"ahead":true,"late":true}
	await create_timer(0.4).timeout
	check(not fake.transfer_plan_pending,"initial transfer priorities must be committed")
	check(fake.state("ahead")=="absent" and fake.state("distant")=="prepared","unavailable nearby dependencies must not block preparation of available content")
	fake.unavailable.erase("ahead")
	await create_timer(0.5).timeout
	check(fake.state("ahead")=="prepared" and fake.state("distant")=="prepared","slow transport should prepare ahead before activation range")
	check(fake.state("behind")=="absent","direction must prioritize ahead")
	check(fake.nodes.is_empty(),"preparation must not activate scenes")
	check(fake.max_pending<=2,"bounded concurrent preparation")
	world.activating=true
	fake.compiling=2
	fake.unavailable.erase("late")
	world.source("player",Vector3(0,0,-25),Vector3(0,0,-5))
	await create_timer(0.3).timeout
	check(fake.state("ahead")=="prepared" and fake.nodes.is_empty(),"outstanding graphics compilation must defer activation")
	check(fake.state("late")=="prepared","shader compilation must not block preparation of other units")
	fake.compiling=0
	fake.preparation_ms=3.0
	await create_timer(0.1).timeout
	check(fake.state("ahead")=="prepared","upload preparation must consume the activation frame budget")
	fake.preparation_ms=0.0
	await create_timer(0.4).timeout
	check(fake.state("ahead")=="ready","nearby prepared unit activates")
	check(world.metrics().graphics_wait_frames>0,"graphics activation waits are measured")
	fake.compiling=-1
	var retired: int = world.metrics().retired
	world.source("player",Vector3(0,0,-45),Vector3(0,0,-5))
	await create_timer(0.2).timeout
	world.source("player",Vector3(0,0,-25),Vector3(0,0,5))
	await create_timer(0.2).timeout
	check(fake.state("ahead")=="ready" and world.metrics().retired==retired,"retention prevents boundary thrashing")
	world.settings.gpu_budget_bytes=1048576
	await create_timer(0.5).timeout
	check(fake.state("ahead")=="ready","memory pressure cannot evict required content")
	check(fake.state("distant")=="absent","memory pressure retires distant prepared content")
	world.settings.gpu_budget_bytes=335544320
	world.source("player",Vector3(0,0,25),Vector3(0,0,5))
	await create_timer(1.0).timeout
	check(fake.state("behind")=="ready" and fake.state("ahead")=="absent","reversal reprioritizes and distant units retire")
	var camera := Camera3D.new()
	world.area("zone").add_child(camera)
	camera.position=Vector3(0,0,25)
	camera.far=200
	camera.make_current()
	world.visibility_camera=camera
	fake.slow=0.0
	await create_timer(1.0).timeout
	check(fake.state("ahead")=="ready" and fake.state("distant")=="ready","visible units activate beyond proximity range, opposite travel direction")
	world.settings.gpu_budget_bytes=1048576
	await create_timer(0.4).timeout
	check(fake.state("distant")=="ready","memory pressure must retain visible distant content")
	camera.rotation.y=PI
	await create_timer(1.0).timeout
	check(fake.state("distant")=="absent","turning away permits distant content to retire")
	await world.release_all()
	check(fake.states.is_empty(),"shutdown releases all leases")
	var shared := root.get_node("SharedContent")
	await check_load_retry(shared)
	var spec := {"bundle":"fixture_scenes","dependencies":["fixture_assets"],"scene":"res://unit.tscn"}
	check(await shared.prepare("first",spec),"first real scene prepares")
	check(await shared.prepare("second",spec),"second real scene shares dependencies")
	var a := Node3D.new()
	var b := Node3D.new()
	root.add_child(a)
	root.add_child(b)
	shared.activate("first",a,true)
	shared.activate("second",b,true)
	check(a.has_node("Box") and b.has_node("Box"),"unwrapped units preserve authored paths")
	await shared.release("first")
	check(shared.snapshot().packs==2 and b.has_node("Box"),"releasing one owner retains shared dependencies")
	var shutdown := load("res://stream_world.gd").new() as Node
	root.add_child(shutdown)
	shutdown.content = shared
	shutdown.cells = {"second":{"area":"zone"},"absent":{"area":"zone"},"third":{"area":"zone"}}
	var notices: Array[String] = []
	shutdown.cell_retiring.connect(func(id: String, _area: String): notices.append(id))
	check(await shared.prepare("third",spec),"prepare a live lease for shutdown")
	shared.activate("third",a,true)
	shared.release("second")
	check(shared.state("second")=="releasing","release remains in flight for shutdown")
	await shutdown.release_all()
	await shutdown.release_all()
	check(notices == ["third"],"shutdown must retire only live leases once, including on repeated shutdown")
	shutdown.queue_free()
	check(shared.snapshot().packs==0 and shared.snapshot().leases==0,"last owner releases dependency bookkeeping")
	check(not ResourceLoader.has_cached("res://unit.tscn"),"prepared scene reference is released")
	var mesh_script := load("res://lazy_mesh.gd")
	var lazy_spec := {"bundle":"lazy","scene":"res://lazy_unit.tscn"}
	shared.prepare("warm_a",lazy_spec)
	shared.prepare("warm_b",lazy_spec)
	while shared.state("warm_a")=="loading" or shared.state("warm_b")=="loading": await process_frame
	check(shared.state("warm_a")=="prepared" and shared.state("warm_b")=="prepared","concurrent mesh preparation completes")
	check(mesh_script.build_frames.size()==6,"shared meshes tessellate once before activation")
	var frames: Dictionary = {}
	for frame in mesh_script.build_frames: frames[frame]=true
	check(frames.size()==6,"concurrent leases share one preparation budget per frame")
	shared.activate("warm_a",a,true)
	shared.activate("warm_b",b,true)
	check(mesh_script.build_frames.size()==6,"activation must not regenerate prepared meshes")
	await shared.release("warm_a")
	await shared.release("warm_b")
	check(shared.snapshot().leases==0 and shared.snapshot().packs==0,"prepared mesh leases release completely")
	await check_view_and_turns(fake)
	await check_immediate_preparation(fake)
	await check_required_capacity(fake)
	a.queue_free()
	b.queue_free()
	print("STREAM_POLICY ",JSON.stringify({"passed":not failed,"peak_frame_work_ms":world.metrics().peak_frame_work_ms,"max_preparing":fake.max_pending}))
	world.queue_free()
	fake.queue_free()
	await process_frame
	quit(1 if failed else 0)

func check_required_capacity(fake: Node) -> void:
	var world := load("res://stream_world.gd").new() as Node
	root.add_child(world)
	var cells := {}
	for item in [["start",-30.0],["goal",-70.0]]:
		cells[item[0]] = {"area":"zone","bundle":item[0],"dependencies":[],"scene":"res://root.tscn","parent":".","bounds":[[-1,-1,item[1]-1],[1,1,item[1]+1]]}
	var policy := {"activation_distance":5.0,"retention_seconds":8.0,"frame_budget_ms":5.0,"max_prepared_cells":1}
	world.configure({"version":1,"settings":policy,"areas":{"zone":{"root":"res://root.tscn","cells":cells.keys()}},"cells":cells},root)
	world.set_process(false)
	world.activating = true
	fake.slow = 30.0
	fake.compiling = -1
	world.source("player",Vector3.ZERO,Vector3.FORWARD)
	for step in range(3):
		world._process(0.16)
		await process_frame
	check(fake.state("start")=="prepared","prefetch fills the single slot")
	world.source("player",Vector3(0,0,-70),Vector3.BACK)
	for step in range(60):
		world._process(0.16)
		await process_frame
	check(fake.state("goal")=="absent" and fake.state("start")=="prepared","legacy admission remains unchanged")
	policy.prioritize_required_cells = true
	fake.unavailable["goal"] = true
	world._process(0.16)
	check(fake.state("start")=="prepared","a blocked download cannot displace a resident")
	fake.unavailable.clear()
	# Inside the 6 m gameplay radius but outside the configured 5 m activation radius.
	world.source("observer",Vector3(0,0,-23.5),Vector3.ZERO)
	world._process(0.16)
	check(fake.state("start")=="ready","another source keeps its occupied cell")
	world.remove_source("observer")
	policy.prioritize_required_cells = false
	world.source("player",Vector3(0,0,-64.5),Vector3.BACK)
	world._process(0.16)
	policy.prioritize_required_cells = true
	# The next ticks reuse a plan completed before these changes.
	world.pinned_areas["zone"] = true
	world._process(0.01)
	check(fake.state("start")=="ready","a new pin protects a resident even between plans")
	world.pinned_areas.clear()
	var camera := Camera3D.new()
	world.area("zone").add_child(camera)
	world.visibility_camera = camera
	world._process(0.01)
	check(fake.state("start")=="ready","a new view protects visible content between plans")
	world.visibility_camera = null
	var before_move: int = fake.commits
	world.source("player",Vector3(0,0,-62),Vector3.BACK)
	world._process(0.01)
	check(fake.commits==before_move,"walking preserves the ordinary planning cadence")
	check(fake.state("start")=="ready","stale demand cannot evict content")
	world.source("player",Vector3(0,0,-64.5),Vector3.BACK)
	if ClassDB.can_instantiate("XRCamera3D"):
		var xr_camera := ClassDB.instantiate("XRCamera3D") as Camera3D
		world.area("zone").add_child(xr_camera)
		xr_camera.rotation.y = PI
		world.visibility_camera = xr_camera
		world._process(0.01)
		check(fake.state("start")=="ready","a single XR camera cannot authorize speculative eviction")
		world.visibility_camera = null
	world._process(0.16)
	check(fake.state("start")=="releasing","an available destination displaces speculation")
	world._process(0.01)
	check(fake.state("goal")=="absent","a retiring lease still consumes its slot")
	for dest in ["goal","start"]:
		if dest=="start":
			var before_jump: int = fake.commits
			world.source("player",Vector3.ZERO,Vector3.FORWARD)
			world.source("player",Vector3(0,0,-30),Vector3.FORWARD)
			check(fake.commits==before_jump,"teleport does not run planning inside the source callback")
			world._process(0.001)
			check(fake.commits==before_jump+1 and fake.state("goal")=="releasing","coalesce teleports before the next scheduled tick")
		for step in range(8):
			await process_frame
			world._process(0.16)
			check(fake.states.size()<=1,"no overlapping leases during handoff")
			if fake.state(dest)=="ready": break
		check(fake.state(dest)=="ready","required "+dest+" must enter within the retention window")
	fake.reject_once = "goal"
	world.source("player",Vector3(0,0,-70),Vector3.BACK)
	for step in range(8):
		world._process(0.16)
		await process_frame
		if fake.state("goal")=="failed": break
	for step in range(10):
		world._process(0.16)
		await process_frame
	check(fake.state("goal")=="failed","a failed required preparation still backs off")
	for step in range(8):
		world._process(0.16)
		await process_frame
	check(fake.state("goal")=="ready","required preparation retries after the failure cooldown")
	await world.release_all()
	check(fake.states.is_empty(),"capacity handoff drains all leases")
	world.queue_free()

func check_immediate_preparation(fake: Node) -> void:
	var world := load("res://stream_world.gd").new() as Node
	root.add_child(world)
	world.set_process(false)
	var cell := {"area":"zone","bundle":"cached","dependencies":[],"scene":"res://root.tscn","parent":".","bounds":[[-1,-1,-1],[1,1,1]]}
	world.configure({"version":1,"settings":{"frame_budget_ms":2.0},"areas":{"zone":{"root":"res://root.tscn","cells":["cached"]}},"cells":{"cached":cell}},root)
	world.source("observer",Vector3.ZERO,Vector3.ZERO)
	fake.immediate_preparation_ms=6.0
	fake.preparation_ms=0.0
	var started := Time.get_ticks_usec()
	world._process(0.1)
	var elapsed := (Time.get_ticks_usec()-started)/1000.0
	check(fake.state("cached")=="prepared","cached load prepares during the scheduler turn")
	check(world.metrics().peak_frame_work_ms <= elapsed+1.0,"synchronous preparation must not be counted twice")
	fake.immediate_preparation_ms=0.0
	fake.preparation_ms=0.0
	await world.release_all()
	world.queue_free()

func check_load_retry(shared: Node) -> void:
	# test-stream-world.py runs this fixture in a disposable project.
	var path := "res://retry.tscn"
	if FileAccess.file_exists(path):
		check(false, "retry fixture requires an unused path")
		return
	var spec := {"bundle":"retry", "dependencies":["common"], "scene":path}
	var diagnostics := Engine.print_error_messages
	# Only silence the expected missing-file diagnostics in this test project.
	Engine.print_error_messages = false
	var first: bool = await shared.prepare("retry", spec)
	Engine.print_error_messages = diagnostics
	check(not first and shared.state("retry") == "failed", "missing scene fails closed")
	check(ResourceLoader.load_threaded_get_status(path) == ResourceLoader.THREAD_LOAD_INVALID_RESOURCE, "failed request is collected before retry")
	await shared.release("retry")

	# A second consumer must keep its own reference to a shared failed request.
	Engine.print_error_messages = false
	var requested := ResourceLoader.load_threaded_request(path, "PackedScene", false)
	var prepared: bool = await shared.prepare("retry", spec)
	Engine.print_error_messages = diagnostics
	check(requested == OK and not prepared and shared.state("retry") == "failed", "missing scene fails for both owners")
	check(ResourceLoader.load_threaded_get_status(path) == ResourceLoader.THREAD_LOAD_FAILED, "independent consumer can still collect its failure")
	check(ResourceLoader.load_threaded_get(path) == null, "no partial resource returned")
	check(ResourceLoader.load_threaded_get_status(path) == ResourceLoader.THREAD_LOAD_INVALID_RESOURCE, "both consumers collected exactly once")
	await shared.release("retry")
	check(shared.snapshot().packs == 0 and shared.snapshot().leases == 0, "failure releases the scene and dependencies")

	# Reuse the same path without restarting Godot or flushing its caches.
	var saved := DirAccess.copy_absolute("res://unit.tscn", path)
	check(saved == OK, "restore the missing scene")
	if saved != OK:
		return
	check(await shared.prepare("retry", spec), "retry loads the restored scene")
	var restored: Node = shared.activate("retry", root)
	check(restored != null and restored.has_node("Box"), "retry activates the complete scene")
	await shared.release("retry")
	check(shared.snapshot().packs == 0 and shared.snapshot().leases == 0, "retry balances all leases")
	check(not ResourceLoader.has_cached(path), "retry releases the packed scene")
	check(DirAccess.remove_absolute(path) == OK, "clean up the retry fixture")

func check_view_and_turns(fake: Node) -> void:
	root.size = Vector2i(800,800)
	var world := load("res://stream_world.gd").new() as Node
	root.add_child(world)
	var cells: Dictionary = {}
	for item in [["front",0.0,-30.0],["fringe",-23.0,-30.0],["turn",-50.0,-30.0],["behind",0.0,60.0],["far",0.0,-180.0]]:
		cells[item[0]]={"area":"zone","bundle":item[0],"dependencies":[],"scene":"res://root.tscn","parent":".","bounds":[[item[1]-0.5,-0.5,item[2]-0.5],[item[1]+0.5,0.5,item[2]+0.5]]}
	world.configure({"version":1,"settings":{"activation_distance":2.0,"retain_distance":10.0,"retention_seconds":0.3,"safety_seconds":0.0,"nominal_speed":1.0,"frame_budget_ms":2.0,"max_prepared_cells":8},"areas":{"zone":{"root":"res://root.tscn","cells":cells.keys()}},"cells":cells},root)
	world.source("observer",Vector3.ZERO,Vector3.ZERO)
	var camera := Camera3D.new()
	world.area("zone").add_child(camera)
	camera.fov=60
	camera.far=100
	camera.make_current()
	world.visibility_camera=camera
	var selection := ["low"]
	world.accept_node=func(node: Node) -> bool: node.set_meta("variant",selection[0]); return true
	fake.slow=0.0
	fake.compiling=1
	world.prepare_view("low")
	await create_timer(0.3).timeout
	check(not world.view_status().ready and fake.state("front")=="prepared","opening view must wait for graphics and activation")
	check(world.entry_ready(),"distant view preparation must not prevent entry into available gameplay space")
	world.source("observer",Vector3(0,0,-30),Vector3.ZERO)
	check(not world.entry_ready(),"entry must wait for missing content in its required volume")
	fake.compiling=0
	await create_timer(0.5).timeout
	check(world.view_status().ready and fake.state("front")=="ready","opening view activates without starting the workload")
	check(world.entry_ready(),"entry becomes ready when its required content activates")
	world.source("observer",Vector3.ZERO,Vector3.ZERO)
	check(fake.state("fringe")=="prepared" and not camera.is_position_in_frustum(Vector3(-23,0,-30)),"off-screen speculation prepares without gating opening readiness")
	check(fake.state("turn")=="absent" and fake.state("far")=="absent" and fake.state("behind")=="absent","opening readiness does not demand the entire world")
	var generation: int = world.view_status().generation
	world.prepare_view("low")
	check(world.view_status().generation==generation,"same selection must not restart preparation")
	selection[0]="high"
	world.prepare_view("high")
	check(not world.view_status().ready,"variant change invalidates readiness immediately")
	await process_frame
	selection[0]="latest"
	world.prepare_view("latest")
	await create_timer(0.6).timeout
	check(world.view_status().ready and fake.nodes.front.get_meta("variant")=="latest","rapid selection changes rebuild instances with the latest filter")
	world.activating=true
	await create_timer(0.15).timeout
	check(fake.state("fringe")=="ready" and not camera.is_position_in_frustum(Vector3(-23,0,-30)),"stationary camera fringe activates before visibility during play")
	var anticipated := false
	for step in range(25):
		camera.rotation.y=deg_to_rad((step+1)*0.7)
		await process_frame
		if fake.state("turn")=="ready" and not camera.is_position_in_frustum(Vector3(-50,0,-30)): anticipated=true
	check(anticipated,"angular prediction activates future view content before it enters the frustum")
	world.settings.gpu_budget_bytes=1048576
	await create_timer(0.6).timeout
	check(fake.state("front")=="ready" and fake.state("turn")=="absent","memory pressure retains visible content but may release speculation")
	await world.release_all()
	check(fake.states.is_empty(),"warmed-view shutdown drains all leases")
	world.queue_free()
