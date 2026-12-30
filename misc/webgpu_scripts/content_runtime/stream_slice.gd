extends RefCounted
## Cooperative budget shared by construction and retirement on a scene thread.
## Call begin() once per frame, then take() before each independent unit.
## One unit can exceed the time target. Yield only between complete operations.
var remaining := 0
var deadline := 0
var completed := 0
var peak := 0
var mesh_busy := false
## The store serializes its own threaded scene requests when pacing is enabled.
var resource_busy := false
var _frame := -1
var _units := 1
var _target_usec := 1000
var mode := "off"
var byte_limit := 0
var max_wait := 8
var demand := {}
var _debt := 0
var _charged := 0
var _estimates := {}
var _counts := {"byte_holds":0, "time_holds":0, "oversized":0, "early":0, "aged":0,
	"estimated_bytes":0, "peak_estimated_bytes":0, "cancellations":0, "deadline_misses":0,
	"max_queue_frames":0, "resource_starts":0, "unknown_costs":0}

func configure(units: int, target_usec: int, settings: Dictionary = {}) -> void:
	_units = maxi(1, units)
	_target_usec = maxi(1, target_usec)
	mode = settings.get("admission_mode", "off")
	if mode in ["bytes","combined"]: byte_limit = int(settings.upload_budget_bytes)
	max_wait = int(settings.get("max_wait_frames", 8))

func metrics() -> Dictionary:
	var result := _counts.duplicate()
	result.merge({"mode":mode,"byte_limit":byte_limit,"byte_debt":maxi(0,_debt-byte_limit),
		"frame_estimated_bytes":_charged,"forecast_usec":_estimates.duplicate()})
	return result

func observe(stage: String, usec: int) -> void:
	if mode == "off": return
	_estimates[stage] = roundi(lerpf(float(_estimates.get(stage,usec)),float(usec),0.25))

func cancelled() -> void:
	_counts.cancellations += 1

## Build the next demand table separately. A cancelled incremental plan must
## never revoke the previous plan's in-flight leases. Share completion state
## across the swap so a late activation cannot emit a duplicate miss.
func schedule(next: Dictionary, id: String, required: bool, due: int, now: int, frame: int, prep_seconds: float, prepared: bool = false) -> float:
	var previous: Dictionary = demand.get(id,{})
	var life: Dictionary = previous.get("life",{})
	if life.is_empty() or life.finished != prepared:
		life = {"frame":frame,"missed":false,"finished":prepared}
	next[id] = {"required":required,"due":due,"life":life}
	var age := maxi(0,frame-int(life.frame))
	var slack := clampf((due-now)/1000000.0-prep_seconds,-3600.0,3600.0)
	# Required cells retain precedence. Within each class, promote the oldest
	# overdue job ahead of fresh competition, otherwise minimize remaining slack.
	var rank := 100000.0 if required else 10000.0
	if age >= max_wait and not life.finished: return rank+4000.0+minf(age,80000.0)
	return rank-slack

func check_deadline(id: String, now: int, finished: bool = false) -> void:
	if not demand.has(id): return
	var job: Dictionary = demand[id]
	if job.life.finished: return
	if now > job.due and not job.life.missed:
		job.life.missed = true
		_counts.deadline_misses += 1
		print("ENGINE_STREAM_MISS ", JSON.stringify({"id":id,"now_usec":now,"due_usec":job.due,
			"late_usec":now-job.due,"required":job.required,"wait_frames":maxi(0,_frame-job.life.frame)}))
	if finished: job.life.finished = true

func open_frame(frame: int, now: int) -> void:
	if _frame == frame: return
	if byte_limit > 0:
		# One fresh allowance per elapsed frame. Idle time cannot accumulate
		# credit beyond the current frame. Carry indivisible excess forward.
		_debt = maxi(0,_debt - byte_limit*mini(maxi(1,frame-_frame),max_wait+1))
	_charged = 0
	_frame = frame
	begin(_units,_target_usec,now)

## Process-frame callbacks run before the scheduler. Never reset the shared
## slice twice in a frame when a transfer and an activation both resume.
func take_turn(id: String = "", stage: String = "", cost: int = 0) -> bool:
	if mesh_busy or resource_busy: return false
	var frame := Engine.get_process_frames()
	var now := Time.get_ticks_usec()
	open_frame(frame, now)
	return admit(id,stage,cost,now)

func admit(id: String, stage: String, cost: int, now: int) -> bool:
	if mesh_busy or resource_busy or remaining == 0: return false
	if mode == "off" or stage.is_empty(): return take(now)
	if not demand.has(id): return false
	var job: Dictionary = demand[id]
	var age := maxi(0,_frame-int(job.life.frame))
	if not job.life.finished: _counts.max_queue_frames = maxi(_counts.max_queue_frames,age)
	var aged := age >= max_wait
	var urgent: bool = job.required and job.due <= now
	var first := completed == 0
	var rescue := first and (aged or urgent)
	var forecast := int(_estimates.get(stage,0))
	if mode != "bytes" and now+forecast > deadline and not rescue:
		_counts.time_holds += 1
		return false
	# Unknown authored cost spends one full allowance. An oversized subtree
	# can run alone. Waiting work can borrow one admission, never a second
	# unit, and only when there is no mesh or resource contention.
	var charge := maxi(0,cost) if stage == "resource" else 0
	if byte_limit > 0 and stage == "resource":
		if cost < 0: charge = byte_limit
		if _debt+charge > byte_limit and not (first and (_debt == 0 or rescue)):
			_counts.byte_holds += 1
			return false
	if not take(now): return false
	if stage == "resource":
		_counts.resource_starts += 1
		if cost < 0: _counts.unknown_costs += 1
		if aged: _counts.aged += 1
		elif urgent: _counts.early += 1
		if byte_limit > 0:
			if charge > byte_limit: _counts.oversized += 1
			_debt = mini(byte_limit*(max_wait+1),_debt+charge)
		_charged += charge
		_counts.estimated_bytes += charge
		_counts.peak_estimated_bytes = maxi(_counts.peak_estimated_bytes,_charged)
	return true

func begin(max_units: int, target_usec: int, now: int = Time.get_ticks_usec()) -> void:
	remaining = maxi(0, max_units)
	completed = 0
	deadline = now + maxi(0, target_usec)

func take(now: int = Time.get_ticks_usec()) -> bool:
	if remaining == 0 or (completed > 0 and now >= deadline):
		return false
	remaining -= 1
	completed += 1
	peak = maxi(peak, completed)
	return true
