extends SceneTree

const Slot = preload("arrival_residency.gd")

func _initialize():
 call_deferred("exercise")

func exercise():
 var slot=Slot.new()
 var first:=Node3D.new()
 var second:=Node3D.new()
 root.add_child(first)
 root.add_child(second)
 var mesh:=BoxMesh.new()
 var a:=Node3D.new()
 var b:=Node3D.new()
 first.add_child(a)
 first.add_child(b)
 var item:=MeshInstance3D.new()
 item.mesh=mesh
 a.add_child(item)
 var other:=Node3D.new()
 b.add_child(other)
 slot.park(first,"oak",{"a":a,"b":b},{"a":{"level":1},"b":{"level":2}},{5:mesh},1)
 assert(not a.is_inside_tree() and b.is_inside_tree())
 first.free()
 assert(not is_instance_valid(b))
 var chunks:Dictionary={}
 var bands:Dictionary={}
 var resources:Dictionary={}
 var moved=slot.resume_into(second,"oak",chunks,bands,resources)
 assert(moved=={"a":1} and a.is_inside_tree())
 assert(a.get_child(0)==item and item.mesh==resources[5] and bands["a"].level==1)
 assert(slot.resume_into(second,"oak",{}, {}, {}).is_empty())
 slot.park(second,"oak",chunks,bands,resources,1)
 var rejected=slot.resume_into(second,"pine",{}, {}, {})
 assert(rejected.is_empty() and not is_instance_valid(a))
 var last:=Node3D.new()
 second.add_child(last)
 slot.park(second,"oak",{"last":last},{"last":{}},{},1)
 slot=null
 assert(not is_instance_valid(last))
 second.free()
 print("PASS retention cap, original resource and instance identity, single use, stale scope and teardown")
 quit()
