extends RefCounted
## One shared admission budget per view family. Only optional texture promotions
## use it. Supply measured frame intervals and the current presentation target.
## Pass a negative GPU duration if timestamps aren't available.
var _last := -1
var _period := 0
var _stable := 0
var _used := false
var _enabled := false
var _available := 0
var _active: WeakRef
var _reserved := 0
var admitted := 0
var refused := 0

func observe(now_us: int, target_us: int, available_bytes: int, gpu_us: int = -1,
		suspended: bool = false, thermal_pressure: bool = false) -> void:
	var elapsed := now_us - _last
	var reset := _last < 0 or _period != target_us
	_last = now_us
	_period = target_us
	_used = false
	_available = maxi(0, available_bytes)
	_enabled = false
	if reset or suspended or thermal_pressure or now_us < 0 or elapsed <= 0 \
			or target_us < 1000 or target_us > 100000 or elapsed > target_us * 1.2 \
			or gpu_us > target_us * 0.85 or _available == 0:
		_stable = 0
		return
	# Half a second without a miss to enter. One miss immediately closes
	# the gate. Changing session cadence also clears the observation window.
	_stable = mini(500000, _stable + elapsed)
	_enabled = _stable >= 500000

func reserved_bytes() -> int:
	if _active and not _active.get_ref():
		_active = null
		_reserved = 0
	return _reserved

func request(binding, peak_bytes: int, needed: bool = true) -> bool:
	# A promotion may overlap the previous view, staging and driver copies.
	# The caller supplies the conservative additional peak for this asset.
	if not needed or not _enabled or _used or reserved_bytes() != 0 or peak_bytes <= 0 \
			or peak_bytes > _available or not is_instance_valid(binding) or not binding.refine():
		refused += 1
		return false
	_active = weakref(binding)
	_reserved = peak_bytes
	admitted += 1
	_used = true
	return true

func settle(binding, status: String) -> void:
	# Poll in-flight leases even during a hold so they can release their slot.
	if _active and _active.get_ref() == binding and status in ["bound", "failed", "closed"]:
		_active = null
		_reserved = 0
		_used = true
		_stable = 0
		_enabled = false
