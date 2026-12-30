extends RefCounted
## A single optional preparation for already verified, mounted static resources.
## All methods run on the main thread. Advance once per frame. Never mutates the active scene.

var _target := ""
var _rows: Array = []
var _held := []
var _pending := ""
var _cursor := 0
var _generation := 0
var _request_generation := 0
var _scene: PackedScene
var _return_scene: PackedScene
var _return_path := ""
var _fail := false
var _last_start := -1
var _debt := 0
var _starts := 0
var _stale := 0

func cancel() -> void:
	_generation += 1
	_target = ""
	_rows.clear()
	_held.clear()
	_scene = null
	_cursor = 0
	_fail = false
	_debt = 0

func prepare(path: String, jobs: Array) -> bool:
	if path.is_empty() or jobs.is_empty() or jobs.size() > 4096: return false
	var seen := {}
	for row in jobs:
		if not row is Array or row.size() != 2: return false
		if not row[0] is String or not row[1] is int or row[1] < 1 or row[1] > 1073741824: return false
		var resource: String = row[0]
		if not resource.begins_with("res://") or resource.simplify_path() != resource or resource.begins_with("res://../") or resource.contains("::") or seen.has(resource): return false
		seen[resource] = true
	if jobs.back()[0] != path: return false
	if _target == path: return not _fail
	cancel()
	_target = path
	_rows = jobs.duplicate(true)
	return true

func _collect(block: bool) -> bool:
	if _pending.is_empty(): return true
	var status := ResourceLoader.load_threaded_get_status(_pending)
	if not block and status == ResourceLoader.THREAD_LOAD_IN_PROGRESS: return false
	var item := ResourceLoader.load_threaded_get(_pending)
	_pending = ""
	if _request_generation != _generation:
		_stale += 1
	elif item == null:
		_fail = true
	else:
		_held.append(item)
		_cursor += 1
		if _cursor == _rows.size():
			_scene = item as PackedScene
			_fail = _scene == null
	return true

func advance(budget_bytes: int, busy: bool = false) -> void:
	if not _collect(false) or busy or budget_bytes <= 0 or _target.is_empty() or _fail or _scene != null: return
	var frame := Engine.get_process_frames()
	if frame == _last_start: return
	_last_start = frame
	if _debt > 0:
		_debt = maxi(0,_debt-budget_bytes)
		return
	var row: Array = _rows[_cursor]
	if ResourceLoader.load_threaded_request(row[0]) != OK:
		_fail = true
		return
	_pending = row[0]
	_request_generation = _generation
	_starts += 1
	_debt = maxi(0,int(row[1])-budget_bytes)

func remember(path: String, scene: PackedScene) -> void:
	# One explicit return lease. The caller decides whether its memory cost is acceptable.
	if scene == null or path != scene.resource_path:
		_return_path = ""
		_return_scene = null
	else:
		_return_path = path
		_return_scene = scene

func demand(path: String) -> PackedScene:
	if path == _return_path and _return_scene != null: return _return_scene
	if path == _target: _collect(true)
	var result: PackedScene = _scene if path == _target else null
	if result == null: result = load(path) as PackedScene
	if path == _target: cancel()
	return result

func metrics() -> Dictionary:
	return {"path":_target,"completed":_cursor,"total":_rows.size(),"started":_starts,
		"stale":_stale,"ready":_scene!=null,"failed":_fail,"active":_pending,"debt":_debt}

func close() -> void:
	cancel()
	_collect(true)
	remember("",null)
