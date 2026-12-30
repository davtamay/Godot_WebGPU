extends RefCounted
## Cooperative budget shared by construction and retirement on a scene thread.
## Call begin() once per frame, then take() before each independent unit.
## One unit can exceed the time target. Yield only between complete operations.
var remaining := 0
var deadline := 0
var completed := 0
var peak := 0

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
