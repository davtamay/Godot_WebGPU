extends Node
## Single-owner scene leases. Released nodes/resources must not escape the lease.
## Mounted path metadata remains; temporary pack bytes are removed on release.

signal changed(id: String, state: String)
var _slots: Dictionary = {}
var _store: JavaScriptObject

func _ready() -> void:
	if OS.has_feature("web") and JavaScriptBridge.eval("typeof window.GodotContentStore !== 'undefined'", true):
		_store = JavaScriptBridge.get_interface("GodotContentStore")

func state(id: String) -> String:
	return _slots.get(id, {}).get("state", "absent")

func scene(id: String) -> Node:
	return _slots.get(id, {}).get("node")

func progress(id: String) -> Dictionary:
	return _slots.get(id, {}).get("progress", {})

func progress_text(id: String) -> String:
	var data := progress(id)
	if state(id) == "failed": return "Area download interrupted. Retrying; the current area stays playable."
	if data.get("phase", "") == "downloading":
		return "Downloading next area: %d%%  /  %.1f of %.1f MB" % [100.0*data.get("loaded",0)/maxf(1,data.get("total",1)),data.get("loaded",0)/1000000.0,data.get("total",0)/1000000.0]
	if data.get("phase", "") == "verifying": return "Checking downloaded area..."
	if data.get("phase", "") == "loading": return "Preparing next area: %d%%" % (100.0*data.get("fraction",0))
	return "Connecting to next area... The current area stays playable."

func snapshot() -> Dictionary:
	var pack_bytes := 0
	var resident: Array[String] = []
	for id in _slots:
		pack_bytes += int(_slots[id].get("bytes", 0))
		if state(id) == "ready": resident.append(id)
	return {"resident":resident,"pack_bytes":pack_bytes,
		"resources":Performance.get_monitor(Performance.OBJECT_RESOURCE_COUNT),
		"nodes":Performance.get_monitor(Performance.OBJECT_NODE_COUNT),
		"static_bytes":Performance.get_monitor(Performance.MEMORY_STATIC) if OS.is_debug_build() else null,
		"gpu_texture_bytes":Performance.get_monitor(Performance.RENDER_TEXTURE_MEM_USED),
		"gpu_buffer_bytes":Performance.get_monitor(Performance.RENDER_BUFFER_MEM_USED)}

func _event(id: String, value: String, extra: Dictionary = {}) -> void:
	var data := snapshot()
	data.merge(extra, true)
	data["id"] = id
	data["event"] = value
	print("ENGINE_RESIDENCY ", JSON.stringify(data))
	changed.emit(id, value)

func acquire(id: String, resource: String, parent: Node) -> Node:
	# Each ID owns exactly one instance. A second owner is an API error.
	while state(id) in ["loading", "releasing"]:
		await get_tree().process_frame
	if state(id) == "ready":
		if scene(id).get_parent() != parent:
			push_error("Content lease already has another owner: " + id)
			return null
		return scene(id)
	var slot := {"state":"loading", "path":"", "bytes":0, "node":null}
	_slots[id] = slot
	var started := Time.get_ticks_usec()
	_event(id, "loading")
	if _store != null:
		var token: int = _store.request(id)
		var result: Dictionary
		while true:
			result = JSON.parse_string(_store.status(token))
			slot.progress = result
			if result.state != "pending": break
			await get_tree().process_frame
		_store.forget(token)
		if result.state != "ready":
			return _fail(id, result.get("error", "Content request failed"))
		slot.path = result.path
		slot.bytes = result.bytes
		if result.scene != resource or not ProjectSettings.load_resource_pack(slot.path, true):
			return _fail(id, "Content mount or entry mismatch")
	# Native builds and the pipeline-recording export use the same scenes locally.
	var error := ResourceLoader.load_threaded_request(resource, "PackedScene", true)
	if error != OK: return _fail(id, "Resource request failed: %d" % error)
	var load_progress: Array = []
	while ResourceLoader.load_threaded_get_status(resource, load_progress) == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
		slot.progress = {"phase":"loading", "fraction":load_progress[0] if not load_progress.is_empty() else 0.0}
		await get_tree().process_frame
	if ResourceLoader.load_threaded_get_status(resource) != ResourceLoader.THREAD_LOAD_LOADED:
		return _fail(id, "Resource load failed")
	var packed := ResourceLoader.load_threaded_get(resource) as PackedScene
	if packed == null: return _fail(id, "Content is not a scene")
	var instance := packed.instantiate()
	packed = null
	if not is_instance_valid(parent):
		instance.free()
		return _fail(id, "Content owner no longer exists")
	parent.add_child(instance)
	slot.node = instance
	slot.state = "ready"
	_event(id, "ready", {"milliseconds":(Time.get_ticks_usec()-started)/1000.0})
	return instance

func _fail(id: String, reason: String) -> Node:
	var slot: Dictionary = _slots[id]
	if not slot.path.is_empty(): DirAccess.remove_absolute(slot.path)
	slot.state = "failed"
	slot.bytes = 0
	_event(id, "failed", {"reason":reason})
	return null

func release(id: String) -> void:
	while state(id) == "loading": await get_tree().process_frame
	if state(id) != "ready": return
	var slot: Dictionary = _slots[id]
	slot.state = "releasing"
	slot.node.queue_free()
	slot.node = null
	# Node deletion and renderer command submission finish on subsequent frames.
	await get_tree().process_frame
	await get_tree().process_frame
	if not slot.path.is_empty():
		var error := DirAccess.remove_absolute(slot.path)
		if error != OK:
			slot.state = "release_failed"
			_event(id, "release_failed", {"reason":"Temporary pack removal failed: %d" % error})
			return
	_slots.erase(id)
	_event(id, "released")
