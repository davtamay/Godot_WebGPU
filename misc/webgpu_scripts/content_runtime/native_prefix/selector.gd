extends RefCounted
class CountSelector:
 var host
 var list: Array=[]
 var active:=false
 var disabled:=false
 var eye
 var last: Transform3D
 var projection: Projection
 func _init(provider):
  host=provider
 func register(mm: MultiMesh, rows: PackedFloat32Array) -> PackedFloat32Array:
  if disabled or rows.size()<48 or rows.size()>6144 or mm.instance_count*12!=rows.size():return rows
  if mm.use_colors or mm.use_custom_data or mm.transform_format!=MultiMesh.TRANSFORM_3D or mm.visible_instance_count!=-1:return rows
  var box=mm.mesh.get_aabb()
  var c=box.get_center()
  var r=box.size*.5
  var bytes=host.prepare(Marshalls.raw_to_base64(rows.to_byte_array()),c.x,c.y,c.z,r.x,r.y,r.z)
  if bytes==null:
   disabled=true
   return rows
  var output=JavaScriptBridge.js_buffer_to_packed_byte_array(bytes).to_float32_array()
  if output.size()!=rows.size():
   disabled=true
   return rows
  list.append(mm)
  return output
 func direct():
  if not active:return
  for mm in list:
   if mm.visible_instance_count!=-1:mm.visible_instance_count=-1
  host.reset()
  active=false
 func update(camera: Camera3D):
  if disabled or list.is_empty() or not camera or not camera.current or camera is XRCamera3D or camera.get_viewport().use_xr:
   direct()
   return
  var clippers=camera.get_frustum()
  if clippers.size()!=6:
   direct()
   return
  var data=PackedFloat32Array()
  for plane in clippers:
   if not plane.is_finite():
    direct()
    return
   data.append_array([plane.normal.x,plane.normal.y,plane.normal.z,plane.d])
  var result=host.run(JSON.stringify(data),list.size())
  if result==null or (result is String and result.is_empty()):
   direct()
   return
  if not apply_counts(result):
   disabled=true
   direct()
   return
  active=true
  eye=camera
  last=eye.get_camera_transform()
  projection=eye.get_camera_projection()
 func apply_counts(raw) -> bool:
  # The provider emits canonical, ascending slot/count pairs. Validate the
  # entire record before the first renderer update. Never truncate fractions.
  if not raw is String or raw.length()>2+list.size()*26:return false
  if raw=="[]":return true
  var parser=JSON.new()
  if parser.parse(raw)!=OK:return false
  var changes=parser.data
  if not changes is Array or changes.size()%2 or changes.size()>list.size()*2:return false
  var canonical=[]
  var previous=-1
  for k in range(0,changes.size(),2):
   var slot=changes[k]
   var count=changes[k+1]
   if not (slot is float or slot is int) or not (count is float or count is int):return false
   if not is_finite(slot) or not is_finite(count):return false
   if slot<=previous or slot>=list.size() or slot<0 or slot!=floor(slot):return false
   if count!=-1 and (count<1 or count>=list[int(slot)].instance_count or count!=floor(count)):return false
   previous=int(slot)
   canonical.append(previous)
   canonical.append(int(count))
  if JSON.stringify(canonical)!=raw:return false
  for k in range(0,canonical.size(),2):
   list[canonical[k]].visible_instance_count=canonical[k+1]
  return true
 func check(root:Node3D):
  if not active:return
  var vp=root.get_viewport()
  var camera=vp.get_camera_3d()
  var late=not camera or camera!=eye or vp.use_xr or camera.get_camera_transform()!=last or camera.get_camera_projection()!=projection or root.global_transform!=Transform3D.IDENTITY
  if late:direct()
  host.guard(late)
