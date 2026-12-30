extends RefCounted
## Immutable, opaque terrain. Only register transform-only non-shadowing groups
## that passed the signed offline coverage proof. Preserve original resources for
## all unsupported viewpoints, including XR. Build before presentation.
var pairs := []
var active := false
var hidden := 0

func register(part: MultiMeshInstance3D, rows: PackedFloat32Array, omitted: Array) -> bool:
 if omitted.is_empty() or part.cast_shadow != GeometryInstance3D.SHADOW_CASTING_SETTING_OFF:
  return false
 var src := part.multimesh
 if not src or not src.mesh or src.transform_format != MultiMesh.TRANSFORM_3D or src.use_custom_data or src.use_colors:
  return false
 if not part.visible or part.transform!=Transform3D.IDENTITY or src.visible_instance_count!=-1 or src.instance_count*12!=rows.size():
  return false
 var packed := PackedFloat32Array()
 var start := 0
 for slot in omitted:
  if not slot is int or slot<start or slot>=src.instance_count:
   return false
  if slot>start:
   packed.append_array(rows.slice(start*12,slot*12))
  start=slot+1
 if start<src.instance_count:
  packed.append_array(rows.slice(start*12))
 if packed.size()+omitted.size()*12!=rows.size():
  return false
 var dst: MultiMesh
 if not packed.is_empty():
  dst=MultiMesh.new()
  dst.transform_format=MultiMesh.TRANSFORM_3D
  dst.mesh=src.mesh
  dst.instance_count=packed.size()/12
  dst.buffer=packed
 pairs.append([part,src,dst])
 hidden+=omitted.size()
 return true

func choose(enabled: bool):
 if enabled==active:
  return
 for entry in pairs:
  if entry[2]:
   entry[0].multimesh=entry[2] if enabled else entry[1]
  else:
   entry[0].visible=not enabled
 active=enabled

## Certify an entire near-plane disk in the origin-aligned eye box. The box
## covers valid ray starts beyond the open low-Z edge as well.
func update(host: Node3D, eye_box: AABB):
 var vp:=host.get_viewport()
 var cam:=vp.get_camera_3d()
 if not cam or not cam.current or vp.use_xr or cam is XRCamera3D or host.global_transform!=Transform3D.IDENTITY:
  choose(false)
  return
 var size:=vp.get_visible_rect().size
 if cam.projection!=Camera3D.PROJECTION_PERSPECTIVE or cam.keep_aspect!=Camera3D.KEEP_HEIGHT or size.y<=0 or size.x/size.y>3.0 or cam.near>.04 or cam.fov>70.0:
  choose(false)
  return
 choose(eye_box.has_point(cam.get_camera_transform().origin))


## Optional live guard for applications with mutable material/visibility state.
## Mesh identity checks complement the offline digest and topology proof.
static func solid_floor(floor_node: MeshInstance3D, certified: Mesh, mask: int) -> bool:
 if not is_instance_valid(floor_node) or not certified or floor_node.mesh!=certified or not floor_node.is_visible_in_tree():
  return false
 if not (floor_node.layers&mask) or floor_node.global_transform!=Transform3D.IDENTITY or floor_node.transparency!=0.0:
  return false
 if floor_node.material_overlay or floor_node.material_override or floor_node.visibility_range_begin or floor_node.visibility_range_end:
  return false
 if certified.get_surface_count()==0:
  return false
 for i in certified.get_surface_count():
  var mat=floor_node.get_active_material(i)
  if not mat is StandardMaterial3D or mat.transparency!=BaseMaterial3D.TRANSPARENCY_DISABLED:
   return false
  if mat.no_depth_test or mat.depth_draw_mode==BaseMaterial3D.DEPTH_DRAW_DISABLED or mat.next_pass or mat.is_grow_enabled() or mat.cull_mode!=BaseMaterial3D.CULL_DISABLED:
   return false
 return true
