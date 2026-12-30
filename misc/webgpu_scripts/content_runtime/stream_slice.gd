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

func configure(units: int, target_usec: int) -> void:
	_units = maxi(1, units)
	_target_usec = maxi(1, target_usec)

## Process-frame callbacks run before the scheduler. Never reset the shared
## slice twice in a frame when a transfer and an activation both resume.
func take_turn() -> bool:
	if mesh_busy or resource_busy: return false
	var frame := Engine.get_process_frames()
	if _frame != frame:
		_frame = frame
		begin(_units, _target_usec)
	return take()

func begin(max_units: int, target_usec: int) -> void:
	remaining = maxi(0, max_units)
	completed = 0
	deadline = Time.get_ticks_usec() + maxi(0, target_usec)

func take() -> bool:
	if remaining == 0 or (completed > 0 and Time.get_ticks_usec() >= deadline):
		return false
	remaining -= 1
	completed += 1
	peak = maxi(peak, completed)
	return true
