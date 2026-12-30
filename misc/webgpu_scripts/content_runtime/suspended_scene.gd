extends RefCounted
## One parked scene and its references. Main thread only. The caller quiesces
## external producers first and restores the camera and focus after take().
var _root: Node
var _context: Dictionary = {}

func available() -> bool:
 return is_instance_valid(_root) and not _root.is_queued_for_deletion() and _root.get_parent() == null

func park(parent: Node, scene: Node, context: Dictionary) -> bool:
 if is_instance_valid(_root) or not is_instance_valid(parent) or not is_instance_valid(scene):
  return false
 if scene.get_parent() != parent or scene.is_queued_for_deletion():
  return false
 parent.remove_child(scene)
 if scene.get_parent() != null:
  return false
 _root = scene
 _context = context.duplicate()
 return true

func take() -> Dictionary:
 if not available():
  return {}
 var snapshot = {"scene": _root, "context": _context}
 _root = null
 _context = {}
 return snapshot

func clear() -> void:
 if available():
  _root.free()
 _root = null
 _context.clear()
