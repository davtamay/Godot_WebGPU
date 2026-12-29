extends SceneTree
# Two opposed camera views over disjoint cells. The movement guard must wait for
# the new entry even if the old plan still owns every slot. This tests scheduling
# with local scene leases. It never infers image quality or browser performance.
# No arguments runs the invariant checks. Profiling accepts cells per side,
# capacity, ticks per leg and on/off. A negative admission is a censored result.

const Scheduler = preload("res://stream_world.gd")
const Content = preload("res://stream_content.gd")
func _initialize() -> void:
	run.call_deferred()

func cell(id: String, x: float, z: float) -> Dictionary:
	return {"area":"z","bundle":id,"dependencies":["common"],"scene":"res://unit.tscn","parent":".","bounds":[[x-0.45,-0.5,z-0.45],[x+0.45,0.5,z+0.45]]}

func run() -> void:
	var args := OS.get_cmdline_user_args()
	var count := int(args[0]) if args else 64
	var cap := int(args[1]) if args else 4
	var duration := int(args[2]) if args else 60
	var w := Scheduler.new()
	var store := Content.new()
	var cam := Camera3D.new()
	root.add_child(store)
	root.add_child(w)
	root.add_child(cam)
	cam.far=320.0
	cam.fov=78.0
	cam.make_current()
	await process_frame
	w.visibility_camera=cam
	var cells := {}
	for side in 2:
		var sign_z := float(side*2-1)
		for i in count:
			var id := "s%d_%d"%[side,i]
			var x := (i%24)-11.5
			var z := side*1000.0+sign_z*(32+(i/24))
			cells[id]=cell(id,x,z)
		cells["entry%d"%side]=cell("entry%d"%side,0.0,side*1000.0)
	var policy := {"required_distance":6.0,"frame_budget_ms":2.0,"activation_distance":7.0,"safety_seconds":0.1,"prioritize_required_cells":true,"index_movement":true,"compact_plans":true,"max_prepared_cells":cap,"retention_seconds":8.0}
	var regression := args.is_empty()
	# Invariant tests allow extra time for slow CI. Profiling keeps the 2 ms budget.
	if regression: policy.frame_budget_ms=20.0
	if regression or (args.size()>3 and args[3]=="on"):
		policy.index_leases=true
	w.configure({"version":1,"settings":policy,"areas":{"z":{"root":"res://root.tscn","cells":cells.keys()}},"cells":cells},root,store)
	w.set_process(false)
	w.activating=true
	var mismatches := 0
	var peak := 0
	var swaps := 0
	var verified := 0
	for step in [0,1,0]:
		var pos := Vector3(0,0,1000*step)
		cam.global_position=pos
		cam.rotation.y=PI*step
		var t := -1
		var frames := []
		var commits := 0
		var before := w._retired
		var prev := w._rows
		var ready_frames := 0
		for i in duration:
			w.source("player",pos,Vector3.ZERO)
			var tick := Time.get_ticks_usec()
			w._process(1.0/60.0)
			frames.append(Time.get_ticks_usec()-tick)
			if not is_same(prev,w._rows):
				commits+=1
				prev=w._rows
			var allowed := w.entry_ready()
			if allowed != (store.state("entry%d"%step)=="ready"): mismatches+=1
			if regression and w._use_lease_index():
				var expected: Array = w._rows.filter(func(row): return store.state(row.id) != "absent")
				if w._lease_rows()!=expected: mismatches+=1
				# Compare counters against the original walk, including visibility before results settle.
				var missing: int = w._rows.filter(func(r): return r.visible and store.state(r.id)!="ready").size()
				var predicted: int = w._rows.filter(func(r): return r.predicted).size()
				if missing!=w._visible_missing or predicted!=w._predicted_cells: mismatches+=1
				verified+=1
			if allowed:
				if t<0: t=i+1
				ready_frames+=1
			peak=maxi(peak,store.snapshot().leases)
			await process_frame
		if regression and (t<1 or store.snapshot().leases!=cap or (swaps>0 and w._retired-before!=cap)): mismatches+=1
		swaps+=1
		frames.sort()
		print("DENSE ",JSON.stringify({"cells":cells.size(),"step":step ,
			"admitted":t,"ready_ticks":ready_frames,"retired":w._retired-before,"leases":store.snapshot().leases,
			"commits":commits,"rows":w._rows.size(),"required":w._rows.filter(func(v):return v.required).size(),
			"p50":frames[duration/2],"p95":frames[ceili(duration*0.95)-1],"p99":frames[ceili(duration*0.99)-1],"max":frames.back(),"over":frames.filter(func(v):return v>2000).size()}))
	if regression:
		if verified == 0: mismatches+=1
		var order: Array = w._lease_rows()
		policy.index_leases=false
		if w._use_lease_index(): mismatches+=1
		policy.index_leases=true
		if order!=w._lease_rows(): mismatches+=1
		policy.prioritize_required_cells=false
		if w._use_lease_index(): mismatches+=1
		policy.prioritize_required_cells=true
		if ClassDB.can_instantiate("XRCamera3D"):
			var eye := ClassDB.instantiate("XRCamera3D") as Camera3D
			root.add_child(eye)
			w.visibility_camera=eye
			if w._use_lease_index(): mismatches+=1
			w.visibility_camera=cam
			eye.free()
		w.prepare_view("changed")
		if w._use_lease_index() or w.view_status().ready: mismatches+=1
	await w.release_all()
	print("DENSE_END ",JSON.stringify({"mismatches":mismatches,"peak":peak,"final":store.snapshot().leases,"verified":verified}))
	quit(0 if store.snapshot().leases==0 and mismatches==0 and peak<=cap else 1)
