extends SceneTree
const Indirect = preload("anchored_indirect.gd")
func make_mesh(lod: bool) -> ArrayMesh:
 var a = []
 a.resize(Mesh.ARRAY_MAX)
 a[Mesh.ARRAY_VERTEX] = PackedVector3Array([Vector3.ZERO, Vector3.RIGHT, Vector3.UP, Vector3.ONE])
 a[Mesh.ARRAY_INDEX] = PackedInt32Array([0,1,2,0,2,3])
 var mesh := ArrayMesh.new()
 var levels := {0.2:PackedInt32Array([0,1,2])} if lod else {}
 mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,a,[],levels)
 return mesh

func _initialize():
 var f = Indirect.new(null)
 var part := MultiMeshInstance3D.new()
 var original := MultiMesh.new()
 original.transform_format = MultiMesh.TRANSFORM_3D
 original.mesh = make_mesh(false)
 original.instance_count = 8
 part.multimesh = original
 assert(not f.eligible(part,true))
 part.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
 assert(f.eligible(part,true))
 assert(not f.eligible(part,false))
 original.mesh = make_mesh(true)
 assert(not f.eligible(part,true))
 original.mesh = make_mesh(false)
 original.visible_instance_count=5
 assert(not f.eligible(part,true))
 original.visible_instance_count=-1
 part.position=Vector3.RIGHT
 assert(not f.eligible(part,true))
 part.position=Vector3.ZERO
 assert(f.eligible(part,true))
 assert(not f.add(part,true))
 var fake=MultiMesh.new()
 f.groups.append([part,original,fake])
 part.multimesh=fake
 f._active=true
 assert(not f.submit([],true))
 assert(part.multimesh==original)
 assert(not f.update(null))
 f.close()
 part.free()
 print("PASS indirect eligibility, missing provider, native LOD rejection, direct fallback")
 quit()
