extends Node
## Optional WorldStream3D child for cell-scoped renderer consumers.
## Visibility registration belongs to the WebGPU surface lifecycle. This node
## never substitutes a mesh, holds borrowed roots, or issues duplicate draws.
## Keep only a ticket across awaits. Borrow again synchronously on completion.

var _world: Node
var _tickets: Dictionary = {}

func attach_world(world: Node) -> void:
	detach_world()
	if not is_instance_valid(world) or not world.has_method("cell_roots"):
		return
	if not world.has_signal("cell_activated") or not world.has_signal("cell_retiring"):
		return
	_world = world
	_world.connect("cell_activated", _activated)
	_world.connect("cell_retiring", _retiring)
	_world.tree_exiting.connect(detach_world)

func detach_world() -> void:
	_tickets.clear()
	if is_instance_valid(_world):
		if _world.is_connected("cell_activated", _activated):
			_world.disconnect("cell_activated", _activated)
		if _world.is_connected("cell_retiring", _retiring):
			_world.disconnect("cell_retiring", _retiring)
		if _world.tree_exiting.is_connected(detach_world):
			_world.tree_exiting.disconnect(detach_world)
	_world = null

func _exit_tree() -> void:
	detach_world()

func _activated(id: String, _area: String) -> void:
	_tickets[id] = RefCounted.new()

func _retiring(id: String, _area: String) -> void:
	_tickets.erase(id)

func ticket(id: String) -> RefCounted:
	if not is_instance_valid(_world) or _world.is_queued_for_deletion():
		return null
	return _tickets.get(id)

func borrow_roots(id: String, expected: RefCounted) -> Array:
	if expected == null or ticket(id) != expected:
		return []
	var roots: Array = _world.call("cell_roots", id)
	if ticket(id) != expected:
		return []
	for node in roots:
		if not is_instance_valid(node) or not node is Node or node.is_queued_for_deletion():
			return []
	return roots
