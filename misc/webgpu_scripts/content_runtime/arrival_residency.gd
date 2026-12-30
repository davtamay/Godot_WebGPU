extends RefCounted
## One owner for stationary, independently streamed decorative chunks.
## Transfer completed chunks on a portal crossing. No live camera, world,
## actor, IO handle or active job belongs here. All operations on scene thread.
var _key := ""
var _chunks: Dictionary = {}
var _bands: Dictionary = {}
var _resources: Dictionary = {}

func clear() -> void:
 for node in _chunks.values():
  if is_instance_valid(node) and node.get_parent()==null:
   node.free()
 _chunks.clear()
 _bands.clear()
 _resources.clear()
 _key=""

func _notification(what: int) -> void:
 if what == NOTIFICATION_PREDELETE:
  # RefCounted cannot dispatch another instance method during predelete.
  for node in _chunks.values():
   if is_instance_valid(node) and node.get_parent()==null:
    node.free()

func park(source:Node, identity:String, chunks:Dictionary, bands:Dictionary, resources:Dictionary, limit:int) -> void:
 clear()
 if not source or identity.is_empty() or limit<0:return
 _key=identity
 _resources=resources.duplicate()
 var count:=0
 for k in chunks:
  var node:Node=chunks[k]
  if not is_instance_valid(node) or node.get_parent()!=source or node.is_queued_for_deletion() or not bands.has(k):continue
  if node.get_child_count()>limit-count:continue
  count+=node.get_child_count()
  source.remove_child(node)
  _chunks[k]=node
  _bands[k]=bands[k]

func resume_into(target:Node, identity:String, chunks:Dictionary, bands:Dictionary, resources:Dictionary) -> Dictionary:
 var restored:Dictionary={}
 if not target or identity.is_empty() or _key!=identity or not chunks.is_empty() or not bands.is_empty():
  clear()
  return restored
 resources.merge(_resources,true)
 for k in _chunks:
  var node:Node=_chunks[k]
  if not is_instance_valid(node) or node.get_parent()!=null or node.is_queued_for_deletion():continue
  target.add_child(node)
  chunks[k]=node
  bands[k]=_bands[k]
  restored[k]=node.get_child_count()
 clear()
 return restored
