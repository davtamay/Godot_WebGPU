extends Node
## Single-owner scene leases. Released nodes/resources must not escape the lease.
## Mounted path metadata remains; temporary pack bytes are removed on release.

signal changed(id: String, state: String)
var _slots: Dictionary = {}
var _packs: Dictionary = {}
var _store: JavaScriptObject
var preparation_budget_ms := 1.0
var _preparation_frame := -1
var _preparation_usec := 0
var scene_slice: RefCounted
var _generation := 1
var _closing := false
var _owned_mounts := 0
var _copied_mounts := 0

func cancel_pending() -> void:
	if _closing: return
	_closing = true
	_generation += 1
	# Shared transport may still populate the disk cache. It no longer owns
	# permission to install a file for this consumer, even after a late reply.
	for pack in _packs.values(): _forget_pending(pack)

func _forget_pending(pack: Dictionary) -> void:
	if not pack.has("token"): return
	var status: Dictionary = JSON.parse_string(_store.status(pack.token))
	_store.forget(pack.token)
	pack.erase("token")
	if status.state == "ready": DirAccess.remove_absolute(status.path)

func _wanted(id: String) -> bool:
	return not _closing and (scene_slice == null or scene_slice.mode == "off" or scene_slice.demand.has(id))

func _cancel(id: String) -> bool:
	var slot: Dictionary = _slots[id]
	_discard_standby(slot)
	for bundle in slot.packs: _drop_pack(bundle)
	_slots.erase(id)
	if scene_slice != null: scene_slice.cancelled()
	_event(id,"cancelled")
	return false

func _discard_standby(slot: Dictionary) -> void:
	if is_instance_valid(slot.standby): slot.standby.free()
	slot.standby = null

func _exit_tree() -> void:
	cancel_pending()
	for slot in _slots.values(): _discard_standby(slot)

func _scene_turn(id: String, stage: String, cost: int = 0) -> bool:
	while _wanted(id) and scene_slice != null and not scene_slice.take_turn(id,stage,cost):
		if scene_slice.mode != "off": scene_slice.check_deadline(id,Time.get_ticks_usec())
		await get_tree().process_frame
	return _wanted(id)

func preparation_work_ms() -> float:
	if _preparation_frame != Engine.get_process_frames():
		_preparation_frame = Engine.get_process_frames()
		_preparation_usec = 0
	return _preparation_usec / 1000.0

func _preparation_turn(id: String) -> void:
	# All concurrent leases share this budget; resuming two loads must not
	# silently double the upload allowance. A single resource is indivisible.
	while _wanted(id) and (preparation_work_ms() >= maxf(0.1, preparation_budget_ms) or (scene_slice != null and scene_slice.mesh_busy)):
		await get_tree().process_frame

func _prepare_resources(packed: PackedScene, id: String) -> Dictionary:
	var states: Array[SceneState] = [packed.get_state()]
	var visited: Dictionary = {}
	var warmed: Dictionary = {}
	var result := {"mesh_count":0,"mesh_prepare_ms":0.0,"mesh_peak_ms":0.0,"mesh_peak_type":"",
		"material_count":0,"material_prepare_ms":0.0,"material_peak_ms":0.0,"material_peak_type":""}
	while not states.is_empty():
		var scene_state: SceneState = states.pop_back()
		if visited.has(scene_state): continue
		visited[scene_state] = true
		var base := scene_state.get_base_scene_state()
		if base != null: states.append(base)
		for node_index in scene_state.get_node_count():
			var nested := scene_state.get_node_instance(node_index)
			if nested != null: states.append(nested.get_state())
			for property_index in scene_state.get_node_property_count(node_index):
				await _preparation_turn(id)
				if not _wanted(id): return result
				var started := Time.get_ticks_usec()
				var value: Variant = scene_state.get_node_property_value(node_index, property_index)
				var mesh: Mesh = value if value is Mesh else (value.mesh if value is MultiMesh else null)
				if mesh != null and not warmed.has(mesh):
					# PrimitiveMesh defers tessellation/upload until get_rid(). Do
					# this while preparing, before scene instantiation and visibility.
					mesh.get_rid()
					warmed[mesh] = true
					var elapsed := (Time.get_ticks_usec()-started)/1000.0
					result.mesh_count += 1
					result.mesh_prepare_ms += elapsed
					if elapsed > result.mesh_peak_ms:
						result.mesh_peak_ms = elapsed
						result.mesh_peak_type = mesh.get_class()
				if value is Material and not warmed.has(value):
					# Surface and particle materials can defer shader setup until
					# first use. Charge that work here, before scene activation.
					value.get_rid()
					warmed[value] = true
					var elapsed := (Time.get_ticks_usec()-started)/1000.0
					result.material_count += 1
					result.material_prepare_ms += elapsed
					if elapsed > result.material_peak_ms:
						result.material_peak_ms = elapsed
						result.material_peak_type = value.get_class()
				_preparation_usec += Time.get_ticks_usec()-started
	return result

func _ready() -> void:
	if OS.has_feature("web") and JavaScriptBridge.eval("typeof window.GodotContentStore !== 'undefined'", true):
		_store = JavaScriptBridge.get_interface("GodotContentStore")

func state(id: String) -> String:
	return _slots.get(id, {}).get("state", "absent")

func scene(id: String) -> Node:
	return _slots.get(id, {}).get("node")

func scene_roots(id: String) -> Array:
	# Borrowed only while this lease is ready. Never expose the backing array.
	if state(id) != "ready": return []
	return _slots[id].roots.duplicate()

func is_prepared(id: String) -> bool:
	return state(id) in ["prepared", "ready"]

func graphics_pending() -> int:
	# -1 means this renderer does not expose the WebGPU compilation signal.
	if not OS.has_feature("web"): return -1
	return int(JavaScriptBridge.eval("typeof window.__godotWebGPUCompilesPending === 'number' ? window.__godotWebGPUCompilesPending : -1", true))

func estimate_seconds(bundle_ids: Array) -> float:
	if _store == null: return 0.1
	var seconds := 0.0
	for id in bundle_ids:
		if not _packs.has(id): seconds += float(_store.estimate(id))
	return seconds

func prioritize(bundle_ids: Array, priority: float) -> void:
	if _store == null: return
	for id in bundle_ids: _store.prioritize(id, priority)

func local_plan_only() -> bool:
	return _store == null

func begin_transfer_plan() -> void:
	if _store != null: _store.beginPlan()

func commit_transfer_plan() -> void:
	if _store != null: _store.commitPlan()

func prepare_dependency(id: String, priority: float) -> bool:
	if _store == null or (_packs.has(id) and _packs[id].state == "ready"): return true
	return bool(_store.ensure(id, priority))

func progress(id: String) -> Dictionary:
	return _slots.get(id, {}).get("progress", {})

func progress_text(id: String, bundle_ids: Array = []) -> String:
	var data := progress(id)
	# Transfer-only demand has no scene lease yet. Keep its progress visible
	# when the movement guard reaches it before resource preparation starts.
	if data.is_empty() and _store != null:
		for bundle in bundle_ids:
			var dependency: Dictionary = JSON.parse_string(_store.progress(bundle))
			if dependency.get("phase", "idle") not in ["idle", "ready"]:
				data = dependency
				break
	if state(id) == "failed" or data.get("phase", "") == "failed": return "Area download interrupted. Retrying; the current area stays playable."
	if data.get("phase", "") == "downloading":
		return "Downloading next area: %d%%  /  %.1f of %.1f MB" % [100.0*data.get("loaded",0)/maxf(1,data.get("total",1)),data.get("loaded",0)/1000000.0,data.get("total",0)/1000000.0]
	if data.get("phase", "") == "verifying": return "Checking downloaded area..."
	if data.get("phase", "") == "loading": return "Preparing next area: %d%%" % (100.0*data.get("fraction",0))
	return "Connecting to next area... The current area stays playable."

# Snapshot keys only. Borrow neither the mutable slot table nor any scene resources.
func lease_ids() -> Array:
	return _slots.keys()

func snapshot() -> Dictionary:
	var pack_bytes := 0
	var resident: Array[String] = []
	for id in _packs: pack_bytes += int(_packs[id].get("bytes", 0))
	for id in _slots:
		if state(id) == "ready": resident.append(id)
	return {"resident":resident,"leases":_slots.size(),"packs":_packs.size(),"pack_bytes":pack_bytes,
		"owned_mounts":_owned_mounts,"copied_mounts":_copied_mounts,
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

func _retain_pack(id: String, slot: Dictionary, priority: float, consumer: String) -> bool:
	while _wanted(consumer) and _packs.has(id) and _packs[id].state == "loading": await get_tree().process_frame
	if not _wanted(consumer): return false
	if _packs.has(id):
		_packs[id].refs += 1
		return true
	var pack := {"state":"loading", "refs":1, "path":"", "bytes":0, "scenes":[]}
	_packs[id] = pack
	if _store != null:
		var generation := _generation
		var token: int = _store.request(id, priority, generation)
		pack.token = token
		var result: Dictionary
		while true:
			if generation != _generation or not _wanted(consumer):
				_forget_pending(pack)
				_packs.erase(id)
				return false
			result = JSON.parse_string(_store.status(token))
			slot.progress = result
			if result.state != "pending": break
			await get_tree().process_frame
		if result.state == "verified" or (result.state == "ready" and scene_slice != null and scene_slice.mode != "off"):
			if not await _scene_turn(consumer,"mount") or generation != _generation:
				_forget_pending(pack)
				_packs.erase(id)
				return false
		# From here to load_resource_pack there must be no yield. On
		# failure the next request starts from a freshly verified buffer.
		var mount_start := Time.get_ticks_usec()
		if result.state == "verified":
			result = JSON.parse_string(_store.mount(token, generation))
		pack.erase("token")
		_store.forget(token)
		if result.state != "ready":
			_packs.erase(id)
			return false
		pack.path = result.path
		pack.bytes = result.bytes
		pack.scenes = result.get("scenes", [])
		if not result.get("scene", "").is_empty(): pack.scenes.append(result.scene)
		if not ProjectSettings.load_resource_pack(pack.path, true):
			DirAccess.remove_absolute(pack.path)
			_packs.erase(id)
			return false
		if result.get("owned", false): _owned_mounts += 1
		else: _copied_mounts += 1
		if scene_slice != null and scene_slice.mode != "off":
			var elapsed := Time.get_ticks_usec()-mount_start
			scene_slice.observe("mount",elapsed)
			preparation_work_ms()
			_preparation_usec += elapsed
	pack.state = "ready"
	return true

func _drop_pack(id: String) -> void:
	if not _packs.has(id): return
	var pack: Dictionary = _packs[id]
	pack.refs -= 1
	if pack.refs > 0: return
	if not pack.path.is_empty():
		var error := DirAccess.remove_absolute(pack.path)
		if error != OK:
			push_error("Temporary content pack removal failed: " + id)
			return
	_packs.erase(id)

func prepare(id: String, spec: Dictionary, priority: float = 0.0) -> bool:
	while state(id) in ["loading", "releasing"]:
		await get_tree().process_frame
	if _closing: return false
	if is_prepared(id): return true
	var slot := {"state":"loading", "node":null, "roots":[], "packed":null, "standby":null, "packs":[], "owner":null, "progress":{}}
	_slots[id] = slot
	var started := Time.get_ticks_usec()
	_event(id, "loading")
	var bundle_ids: Array = [spec.bundle]
	for dependency in spec.get("dependencies", []):
		if dependency not in bundle_ids: bundle_ids.append(dependency)
	for bundle in bundle_ids:
		if not await _retain_pack(bundle, slot, priority, id):
			if not _wanted(id): return _cancel(id)
			_fail(id, "Content transfer or mount failed: " + bundle)
			return false
		slot.packs.append(bundle)
	var resource: String = spec.scene
	var mounted := Time.get_ticks_usec()
	if _store != null and resource not in _packs[spec.bundle].scenes:
		_fail(id, "Scene does not belong to its pinned bundle")
		return false
	# Native builds and the pipeline-recording export use the same scenes locally.
	# The scheduler already overlaps bounded units. Nested fan-out for every
	# small shared-resource graph adds work and complicates dependency lifetime.
	if not await _scene_turn(id,"resource",int(spec.get("upload_bytes",-1))): return _cancel(id)
	var requested := Time.get_ticks_usec()
	var error := ResourceLoader.load_threaded_request(resource, "PackedScene", false)
	if scene_slice != null and scene_slice.mode != "off":
		var elapsed := Time.get_ticks_usec()-requested
		scene_slice.observe("resource",elapsed)
		preparation_work_ms()
		_preparation_usec += elapsed
	if error != OK:
		_fail(id, "Resource request failed: %d" % error)
		return false
	if scene_slice != null: scene_slice.resource_busy = true
	var load_progress: Array = []
	var status := ResourceLoader.load_threaded_get_status(resource, load_progress)
	while status == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
		slot.progress = {"phase":"loading", "fraction":load_progress[0] if not load_progress.is_empty() else 0.0}
		await get_tree().process_frame
		status = ResourceLoader.load_threaded_get_status(resource, load_progress)
	if scene_slice != null: scene_slice.resource_busy = false
	if status != ResourceLoader.THREAD_LOAD_LOADED:
		# A failed request still owns one reference to the path's load token.
		# Collect only our result before _fail can signal a same-path retry.
		if status == ResourceLoader.THREAD_LOAD_FAILED:
			ResourceLoader.load_threaded_get(resource)
		_fail(id, "Resource load failed")
		return false
	var packed := ResourceLoader.load_threaded_get(resource) as PackedScene
	# Even on a reversal collect the completed token exactly once before
	# releasing the packs which supplied the threaded job.
	if not _wanted(id): return _cancel(id)
	if packed == null:
		_fail(id, "Content is not a scene")
		return false
	var loaded := Time.get_ticks_usec()
	var preparation := await _prepare_resources(packed,id)
	if not _wanted(id): return _cancel(id)
	if scene_slice != null:
		if not await _scene_turn(id,"standby"): return _cancel(id)
		var before := Time.get_ticks_usec()
		slot.standby = packed.instantiate()
		var elapsed := Time.get_ticks_usec() - before
		scene_slice.observe("standby",elapsed)
		preparation_work_ms()
		_preparation_usec += elapsed
		preparation.standby_ms = elapsed / 1000.0
		if _closing or not is_instance_valid(slot.standby):
			_fail(id, "Standby unavailable")
			return false
	else:
		slot.packed = packed
	slot.state = "prepared"
	if scene_slice != null: scene_slice.check_deadline(id,Time.get_ticks_usec(),true)
	preparation.merge({"milliseconds":(Time.get_ticks_usec()-started)/1000.0,
		"transfer_mount_ms":(mounted-started)/1000.0,"resource_load_ms":(loaded-mounted)/1000.0,
		"preparation_wall_ms":(Time.get_ticks_usec()-loaded)/1000.0})
	_event(id, "prepared", preparation)
	return true

func _clear_owners(node: Node) -> void:
	node.owner = null
	for child in node.get_children(): _clear_owners(child)

func activate(id: String, parent: Node, unwrap: bool = false, accept: Callable = Callable()) -> Node:
	if state(id) == "ready":
		if _slots[id].owner != parent:
			push_error("Content lease has another owner: " + id)
			return null
		return scene(id)
	if state(id) != "prepared": return null
	var slot: Dictionary = _slots[id]
	if not is_instance_valid(parent):
		return _fail(id, "Content owner no longer exists")
	var started := Time.get_ticks_usec()
	var instance: Node = slot.standby if slot.standby != null else slot.packed.instantiate()
	slot.standby = null
	if not is_instance_valid(instance): return _fail(id, "Could not instantiate scene")
	var instantiated := Time.get_ticks_usec()
	var root_costs: Array = []
	slot.packed = null
	slot.owner = parent
	if unwrap:
		for child in instance.get_children():
			var root_started := Time.get_ticks_usec()
			_clear_owners(child)
			instance.remove_child(child)
			if accept.is_valid() and not accept.call(child):
				child.free()
				continue
			parent.add_child(child)
			slot.roots.append(child)
			root_costs.append({"name":str(child.name),"type":child.get_class(),"ms":(Time.get_ticks_usec()-root_started)/1000.0})
		instance.free()
		slot.node = slot.roots[0] if not slot.roots.is_empty() else null
	else:
		parent.add_child(instance)
		slot.roots = [instance]
		slot.node = instance
	slot.state = "ready"
	_event(id, "ready", {"activation_ms":(Time.get_ticks_usec()-started)/1000.0,
		"instantiate_ms":(instantiated-started)/1000.0,"attach_ms":(Time.get_ticks_usec()-instantiated)/1000.0,"roots":root_costs})
	return slot.node

func acquire(id: String, resource: String, parent: Node) -> Node:
	if not await prepare(id, {"bundle":id, "scene":resource}, 100000): return null
	return activate(id, parent)

func _fail(id: String, reason: String) -> Node:
	var slot: Dictionary = _slots[id]
	_discard_standby(slot)
	slot.packed = null
	for bundle in slot.packs: _drop_pack(bundle)
	slot.packs.clear()
	slot.state = "failed"
	_event(id, "failed", {"reason":reason})
	return null

func release(id: String) -> void:
	while state(id) == "loading": await get_tree().process_frame
	if state(id) == "releasing":
		# Join only this lease, even if the ID is reused on release.
		var retiring: Dictionary = _slots[id]
		while is_same(_slots.get(id), retiring):
			await get_tree().process_frame
		return
	if state(id) not in ["ready", "prepared", "failed"]: return
	var slot: Dictionary = _slots[id]
	slot.state = "releasing"
	for node in slot.roots:
		if is_instance_valid(node): node.queue_free()
	slot.roots.clear()
	slot.node = null
	slot.packed = null
	_discard_standby(slot)
	# Node deletion and renderer command submission finish on subsequent frames.
	await get_tree().process_frame
	await get_tree().process_frame
	for bundle in slot.packs: _drop_pack(bundle)
	_slots.erase(id)
	_event(id, "released")
