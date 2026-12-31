# Use only for audited, fixed transform-only opaque or cutout MultiMeshes.
func register_static_prefix():
 if not prefix_selector or resident_requested or global_transform!=Transform3D.IDENTITY:return
 var rows=Marshalls.base64_to_raw("@@rows@@").to_float32_array()
 var selected=[]
 var offset:=0
 for spec in @@parts@@:
  var part=get_node_or_null(spec[0])
  if not part is MultiMeshInstance3D or not part.visible or part.transform!=Transform3D.IDENTITY:return
  if part.material_override or part.material_overlay or part.visibility_range_begin or part.visibility_range_end:return
  if part.cast_shadow!=spec[1] or part.extra_cull_margin!=0 or part.layers!=spec[3]:return
  var mm=part.multimesh
  if not mm or mm.instance_count!=spec[2] or mm.visible_instance_count!=-1 or mm.use_custom_data or mm.use_colors:return
  if mm.transform_format!=MultiMesh.TRANSFORM_3D or not mm.mesh:return
  var box=mm.get_aabb()
  if not box.is_finite() or not box.has_volume():return
  var draw=mm
  if spec[1]==1:
   var last=offset+12*mm.instance_count
   if last>rows.size():return
   draw=MultiMesh.new()
   draw.transform_format=MultiMesh.TRANSFORM_3D
   draw.mesh=mm.mesh
   draw.instance_count=mm.instance_count
   draw.custom_aabb=box
   draw.buffer=rows.slice(offset,last)
   offset=last
  selected.append([part,mm,draw,box])
 if offset!=rows.size() or not prefix_selector.host.appendStatic(selected.size()):return
 for item in selected:
  var part=item[0]
  var source=item[1]
  var draw=item[2]
  if source!=draw:
   var caster=MultiMeshInstance3D.new()
   caster.layers=part.layers
   caster.lod_bias=part.lod_bias
   caster.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_SHADOWS_ONLY
   caster.multimesh=source
   part.add_child(caster)
   part.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
   part.multimesh=draw
  else:
   draw.custom_aabb=item[3]
  prefix_selector.list.append(draw)
