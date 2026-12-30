extends SceneTree
const Selection=preload("terrain_selection.gd")
func _initialize():
 call_deferred("run")
func run():
 var terrain=Selection.new()
 var part:=MultiMeshInstance3D.new()
 var source:=MultiMesh.new()
 source.transform_format=MultiMesh.TRANSFORM_3D
 source.mesh=BoxMesh.new()
 source.instance_count=3
 var rows:=PackedFloat32Array()
 for i in 3:rows.append_array([1.,0.,0.,i*1.,0.,1.,0.,0.,0.,0.,1.,0.])
 source.buffer=rows
 part.multimesh=source
 assert(not terrain.register(part,rows,[1]))
 part.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
 assert(not terrain.register(part,rows,[1,1]))
 assert(not terrain.register(part,rows,[2,1]))
 assert(not terrain.register(part,rows,[3]))
 assert(terrain.register(part,rows,[1]))
 var hidden:=MultiMeshInstance3D.new()
 hidden.multimesh=source
 hidden.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
 assert(terrain.register(hidden,rows,[0,1,2]))
 for i in 5:
  terrain.choose(true)
  assert(part.visible and part.multimesh.mesh==source.mesh and part.multimesh.instance_count==2)
  assert(not hidden.visible)
  terrain.choose(false)
  assert(part.multimesh==source and hidden.visible and hidden.multimesh==source)
 var floor_node:=MeshInstance3D.new()
 var solid:=BoxMesh.new()
 var mat:=StandardMaterial3D.new()
 mat.cull_mode=BaseMaterial3D.CULL_DISABLED
 solid.material=mat
 floor_node.mesh=solid
 root.add_child(floor_node)
 assert(Selection.solid_floor(floor_node,solid,1))
 mat.transparency=BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
 assert(not Selection.solid_floor(floor_node,solid,1))
 mat.transparency=BaseMaterial3D.TRANSPARENCY_DISABLED
 mat.depth_draw_mode=BaseMaterial3D.DEPTH_DRAW_DISABLED
 assert(not Selection.solid_floor(floor_node,solid,1))
 mat.depth_draw_mode=BaseMaterial3D.DEPTH_DRAW_OPAQUE_ONLY
 assert(not Selection.solid_floor(floor_node,solid,2))
 floor_node.hide()
 assert(not Selection.solid_floor(floor_node,solid,1))
 floor_node.free()
 print("PASS eligibility, all-hidden groups and exact restoration")
 hidden.free();part.free()
 quit()
