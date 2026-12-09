extends SceneTree

class FakeContent extends Node:
	var states: Dictionary = {}
	var nodes: Dictionary = {}
	var slow := 30.0
	var pending := 0
	var max_pending := 0
	var compiling := -1
	var unavailable: Dictionary = {}
	func graphics_pending() -> int: return compiling
	func prepare_dependency(id: String,_priority: float) -> bool: return not unavailable.has(id)
	func state(id: String) -> String: return states.get(id,"absent")
	func estimate_seconds(_ids: Array) -> float: return slow
	func prioritize(_ids: Array,_priority: float) -> void: pass
	func prepare(id: String,_spec: Dictionary,_priority: float) -> bool:
		states[id]="loading"
		pending+=1
		max_pending=maxi(max_pending,pending)
		await get_tree().process_frame
		pending-=1
		states[id]="prepared"
		return true
	func activate(id: String,parent: Node,_unwrap: bool,_accept: Callable) -> Node:
		var node := Node3D.new()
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
	await shared.release("second")
	check(shared.snapshot().packs==0 and shared.snapshot().leases==0,"last owner releases dependency bookkeeping")
	check(not ResourceLoader.has_cached("res://unit.tscn"),"prepared scene reference is released")
	a.queue_free()
	b.queue_free()
	print("STREAM_POLICY ",JSON.stringify({"passed":not failed,"peak_frame_work_ms":world.metrics().peak_frame_work_ms,"max_preparing":fake.max_pending}))
	world.queue_free()
	fake.queue_free()
	await process_frame
	quit(1 if failed else 0)
