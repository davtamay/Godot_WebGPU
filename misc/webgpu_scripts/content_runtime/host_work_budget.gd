extends RefCounted
## One per main-thread streaming host. The caller owns all nodes and tasks.
## Start before any updates. Stop at complete update groups and node boundaries.
## Keys must be stable strings. Cancel before reusing a key, reset on exit.
var blend_share := 0.65
var blend_limit := 0 # Soft ceiling for member writes. Zero is timer-only.
var remaining := 0
var deadline := 0
var peak := 0
var _blend_end := 0
var _frame := 0
var _pending := {}
var _writes := 0
var _nodes := 0
var _open := false
var _stats := {"frames":0,"overruns":0,"blend_peak":0,"blend_written":0,"blend_late":0,
    "max_lag":0,"cancelled":0,"growth":0,"retired":0,"queued_peak":0,"oversized":0,
    "transition_borrows":0,"age_borrows":0}

func begin(max_nodes: int, target_usec: int, now: int = Time.get_ticks_usec()) -> void:
    assert(not _open)
    _open = true
    _frame += 1
    remaining = maxi(0,max_nodes)
    deadline = now + maxi(0,target_usec)
    _blend_end = now + int(maxi(0,target_usec)*clampf(blend_share,0.0,1.0))
    _writes = 0
    _nodes = 0

## Repeated demand coalesces without resetting age. Dictionaries preserve
## insertion order. Resolve against the latest view when the group runs.
func request_update(key: String) -> void:
    if not _pending.has(key): _pending[key] = _frame

func queue() -> Array:
    return _pending.keys()

func cancel(key: String) -> void:
    if _pending.erase(key): _stats.cancelled += 1

func reset() -> void:
    _stats.cancelled += _pending.size()
    _pending.clear()
    remaining = 0
    _open = false

func _complete(key: String) -> void:
    var lag := _frame-int(_pending[key])
    if lag > 0:
        _stats.blend_late += 1
        _stats.max_lag = maxi(_stats.max_lag,lag)
    _pending.erase(key)

## Resolve unchanged groups even if their previous target went stale.
func unchanged(key: String) -> void:
    if _pending.has(key): _complete(key)

## One atomic group may cross the member limit. Time always stops new
## work at the host deadline. Never show a partially updated group.
func take_group(key: String, members: int, transition: bool = false, now: int = Time.get_ticks_usec()) -> bool:
    if not _open or members <= 0 or not _pending.has(key) or now >= deadline: return false
    if _writes > 0 and now >= _blend_end: return false
    if _writes > 0 and blend_limit > 0 and _writes+members > blend_limit:
        # Never let a numerical ceiling alone postpone appearing/disappearing
        # groups. Admit ageing refinements when their pause reaches three turns.
        if transition: _stats.transition_borrows += 1
        elif _frame-int(_pending[key]) >= 3: _stats.age_borrows += 1
        else: return false
    if blend_limit > 0 and members > blend_limit: _stats.oversized += 1
    _complete(key)
    _writes += members
    return true

func can_dispatch(now: int = Time.get_ticks_usec()) -> bool:
    return _open and remaining > 0 and now < deadline

## A queued removal may still need to be hidden and acknowledged even if
## all node edits were spent. Growth and destruction still require take().
func can_poll(now: int = Time.get_ticks_usec()) -> bool:
    return _open and now < deadline

func take(retiring: bool = false, now: int = Time.get_ticks_usec()) -> bool:
    if not can_dispatch(now): return false
    remaining -= 1
    _nodes += 1
    peak = maxi(peak,_nodes)
    if retiring: _stats.retired += 1
    else: _stats.growth += 1
    return true

func finish(now: int = Time.get_ticks_usec()) -> void:
    if not _open: return
    _open = false
    _stats.frames += 1
    _stats.blend_written += _writes
    _stats.blend_peak = maxi(_stats.blend_peak,_writes)
    _stats.queued_peak = maxi(_stats.queued_peak,_pending.size())
    if now > deadline: _stats.overruns += 1

func metrics() -> Dictionary:
    var data := _stats.duplicate()
    data.merge({"node_peak":peak,"queued":_pending.size(),"frame":_frame})
    return data
