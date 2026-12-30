extends RefCounted
## A single immutable field. Direct meshes stay alive as the fallback.
## Call after transforms have uploaded, then update after all camera motion.
## Only register reviewed materials that do not use INSTANCE_ID or displace
## vertices beyond the supplied bounds. No secondary views, GI or shadow passes.
var groups := []
var bridge
var _active := false
var _mesh_counts := {}
var _initial := true

func _init(host_bridge):
 bridge = host_bridge

func indices(mesh: ArrayMesh) -> Array:
 if _mesh_counts.has(mesh):
  return _mesh_counts[mesh]
 var ids := []
 if mesh.get_surface_count() not in [1,2] or mesh.get_blend_shape_count():
  return []
 var surfaces := mesh._get_surfaces()
 for i in mesh.get_surface_count():
  var n := mesh.surface_get_array_index_len(i)
  # Native indirect only knows the base count, never override an LOD draw.
  if n<=0 or n%3 or mesh.surface_get_primitive_type(i)!=Mesh.PRIMITIVE_TRIANGLES or surfaces[i].get("lods",[]).size():
   return []
  ids.append(n)
 _mesh_counts[mesh] = ids
 return ids

func eligible(part: MultiMeshInstance3D, reviewed: bool) -> bool:
 if not reviewed or not is_instance_valid(part) or not part.multimesh or not part.multimesh.mesh is ArrayMesh:
  return false
 var mm := part.multimesh
 if mm.instance_count < 2 or mm.instance_count > 2048 or mm.visible_instance_count != -1:
  return false
 if part.cast_shadow != GeometryInstance3D.SHADOW_CASTING_SETTING_OFF or part.transform != Transform3D.IDENTITY:
  return false
 if part.material_override or part.material_overlay or part.visibility_range_begin or part.visibility_range_end:
  return false
 return mm.transform_format==MultiMesh.TRANSFORM_3D and not mm.use_colors and not mm.use_custom_data and not indices(mm.mesh).is_empty()

func add(part: MultiMeshInstance3D, reviewed: bool) -> bool:
 if not bridge or not bridge.ready() or not eligible(part,reviewed) or part.global_transform!=Transform3D.IDENTITY:
  return false
 var rd := RenderingServer.get_rendering_device()
 if not rd:
  return false
 var src := part.multimesh
 var box := src.mesh.get_aabb()
 var world := src.get_aabb()
 if not box.is_finite() or not box.has_surface() or not world.is_finite() or not world.has_surface():
  return false
 var dst := MultiMesh.new()
 dst.transform_format = MultiMesh.TRANSFORM_3D
 dst.mesh = src.mesh
 dst.instance_count = src.instance_count
 RenderingServer.multimesh_allocate_data(dst.get_rid(),src.instance_count,RenderingServer.MULTIMESH_TRANSFORM_3D,false,false,true)
 dst.custom_aabb = world
 var inp := RenderingServer.multimesh_get_buffer_rd_rid(src.get_rid())
 var out := RenderingServer.multimesh_get_buffer_rd_rid(dst.get_rid())
 var arg := RenderingServer.multimesh_get_command_buffer_rd_rid(dst.get_rid())
 if not inp.is_valid() or not out.is_valid() or not arg.is_valid():
  return false
 var a := rd.get_driver_resource(RenderingDevice.DRIVER_RESOURCE_BUFFER,inp,0)
 var b := rd.get_driver_resource(RenderingDevice.DRIVER_RESOURCE_BUFFER,out,0)
 var c := rd.get_driver_resource(RenderingDevice.DRIVER_RESOURCE_BUFFER,arg,0)
 var ids := indices(src.mesh)
 var wc := world.get_center()
 var we := world.size*0.5
 var center := box.get_center()
 var extent := box.size*0.5
 if not bridge.add(a,b,c,src.instance_count,ids[0],ids[1] if ids.size()>1 else 0,center.x,center.y,center.z,extent.x,extent.y,extent.z,wc.x,wc.y,wc.z,we.x,we.y,we.z):
  return false
 groups.append([part,src,dst])
 return true

func direct():
 if not _active:
  return
 for g in groups:
  if is_instance_valid(g[0]) and g[0].multimesh==g[2]:
   g[0].multimesh=g[1]
 _active=false

func update(cam: Camera3D) -> bool:
 if not is_instance_valid(cam) or not cam.is_inside_tree() or cam is XRCamera3D or cam.get_viewport().use_xr or not cam.current:
  direct()
  return false
 return submit([cam.get_frustum()],false)

func submit(eyes: Array, stereo: bool) -> bool:
 if not bridge or groups.is_empty() or bridge.failed() or eyes.size()!=(2 if stereo else 1):
  direct()
  return false
 if _initial:
  # One ordinary render after allocation lets the driver's zero-fill finish.
  _initial = false
  return false
 var data := PackedFloat32Array()
 for planes in eyes:
  if not planes is Array or planes.size()!=6:
   direct()
   return false
  for plane in planes:
   if not plane is Plane or not plane.is_finite():
    direct()
    return false
   data.append_array([plane.normal.x,plane.normal.y,plane.normal.z,plane.d])
 if not bridge.run(JSON.stringify(data)):
  direct()
  return false
 if not _active:
  for g in groups:
   g[0].multimesh=g[2]
  _active=true
 return true

func close():
 direct()
 if bridge:
  bridge.close()
 bridge=null
 groups.clear()
 _mesh_counts.clear()
