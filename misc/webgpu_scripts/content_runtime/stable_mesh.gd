extends RefCounted
## Keep disconnected foliage and imported branches on their original index
## buffer. Run once per shared, static ArrayMesh before publishing the field.
## Never modify an imported resource in place or change a live camera's LOD.
static func fixed(source: ArrayMesh) -> ArrayMesh:
 if not source or source.get_surface_count() == 0 or source.get_blend_shape_count() or source.shadow_mesh or source.get_script():
  return null
 var surfaces := source._get_surfaces()
 var changed := false
 for surface in surfaces:
  if surface.has("lods"):
   surface.erase("lods")
   changed = true
 if not changed:
  return source
 var result := source.duplicate() as ArrayMesh
 if not result:
  return null
 result.clear_surfaces()
 result._set_surfaces(surfaces)
 if result.get_surface_count() != source.get_surface_count() or result.custom_aabb != source.custom_aabb:
  return null
 for i in surfaces.size():
  result.surface_set_material(i, source.surface_get_material(i))
  result.surface_set_name(i, source.surface_get_name(i))
 var actual := result._get_surfaces()
 for i in surfaces.size():
  if actual[i].has("lods") or actual[i] != surfaces[i]:
   return null
 return result

## Empty edge tables suppress the baker's optional LODs. Strip imported ones
## separately. Failure leaves the current field untouched.
static func prepare(field: RefCounted, page: PackedByteArray, meshes: Dictionary) -> bool:
 if not field or not field.has_method("prepare"):
  return false
 var pinned := {}
 var unique := {}
 for id in meshes:
  var mesh = meshes[id]
  if not mesh is ArrayMesh:
   return false
  if not unique.has(mesh):
   var original := fixed(mesh)
   if not original:
    return false
   unique[mesh] = original
  pinned[id] = unique[mesh]
 return field.prepare(page, pinned, {})
