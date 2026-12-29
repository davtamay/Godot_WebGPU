extends RefCounted
## Apply only to explicit moving actors in a baked interior. The room instance
## receives its own Environment. Authoring resources remain shared and unchanged.
## Keep this object while the room is active and call release() on departure.

var _room: WeakRef
var _original: Environment
var _local: Environment
var _actors: Dictionary = {}

func enter(room: WorldEnvironment, color: Color, energy: float) -> bool:
	if not is_instance_valid(room) or room.environment == null or not is_finite(energy) or energy < 0.0:
		return false
	release()
	_room = weakref(room)
	_original = room.environment
	_local = _original.duplicate() as Environment
	_local.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	_local.ambient_light_sky_contribution = 0.0
	_local.ambient_light_color = color
	_local.ambient_light_energy = energy
	room.environment = _local
	return true

func include_actor(root: Node3D) -> void:
	if not is_instance_valid(root) or _local == null:
		return
	var meshes: Array[Node] = root.find_children("*", "MeshInstance3D", true, false)
	if root is MeshInstance3D:
		meshes.append(root)
	for node in meshes:
		var mesh := node as MeshInstance3D
		var id := mesh.get_instance_id()
		if not _actors.has(id):
			_actors[id] = [weakref(mesh), mesh.gi_mode]
			mesh.gi_mode = GeometryInstance3D.GI_MODE_DISABLED

func release() -> void:
	for record: Array in _actors.values():
		var mesh := record[0].get_ref() as MeshInstance3D
		if mesh and mesh.gi_mode == GeometryInstance3D.GI_MODE_DISABLED:
			mesh.gi_mode = record[1]
	_actors.clear()
	var room := _room.get_ref() as WorldEnvironment if _room else null
	if room and room.environment == _local:
		room.environment = _original
	_room = null
	_original = null
	_local = null
