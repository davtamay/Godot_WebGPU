extends RefCounted
## One explicitly approved, script-free static scene. Main-thread owner only.
## A worker creates detached nodes, never accesses the active tree or host.
## Poll before demand. Empty / stale / failed slots leave native loading intact.

class Task extends RefCounted:
	var scene: PackedScene
	var result: Node
	func build() -> void:
		result = scene.instantiate()

var _job: Task
var _ticket := -1
var _epoch := -1
var _slot: Node
var _invalid := false
var _failed := false
var starts := 0
var drops := 0
var uses := 0

func poll(block: bool = false) -> bool:
	if _ticket < 0: return true
	if not block and not WorkerThreadPool.is_task_completed(_ticket): return false
	var status := WorkerThreadPool.wait_for_task_completion(_ticket)
	_ticket = -1
	_slot = _job.result
	if _invalid or status != OK or _slot == null:
		_failed = true
		if _slot: _slot.free()
		_slot = null
		_job = null
	return true

func cancel() -> void:
	if not _invalid and _job: drops += 1
	_invalid = true
	if not poll(): return
	if _slot: _slot.free()
	_slot = null
	_job = null

func prepare(epoch: int, source: PackedScene, reviewed: bool) -> bool:
	if not reviewed or source == null or epoch < 0:
		cancel()
		return false
	if _job and (_epoch != epoch or _job.scene != source or _invalid):
		cancel()
	if not poll(): return false
	if _job: return matches(epoch, source)
	if _failed and not _invalid and epoch == _epoch: return false
	_invalid = false
	_failed = false
	_epoch = epoch
	_job = Task.new()
	_job.scene = source
	_ticket = WorkerThreadPool.add_task(_job.build, false, "Detached static environment")
	if _ticket < 0:
		_failed = true
		_job = null
	else: starts += 1
	return false

func matches(epoch: int, source: PackedScene) -> bool:
	return _slot != null and _epoch == epoch and not _invalid and _job != null and _job.scene == source

func take(epoch: int, source: PackedScene) -> Node:
	if not poll() or not matches(epoch, source): return null
	var result := _slot
	_slot = null
	_job = null
	uses += 1
	return result

func close() -> void:
	cancel()
	poll(true)
