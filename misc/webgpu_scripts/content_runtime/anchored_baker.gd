extends RefCounted
## Build-time only. Call add() for each authored placement in local space.
## Check every return value. Optionally supply source meshes for index LODs.
var cell_size := 8.0
var _groups := {}
var _indices := {}
var count := 0

func add(id: int, tf: Transform3D) -> bool:
 if id < 0 or not tf.is_finite() or not is_finite(cell_size) or cell_size <= 0:
  return false
 var v := tf.origin
 var tile := Vector3i(id, floori(v.x / cell_size), floori(v.z / cell_size))
 if not _groups.has(tile):
  _groups[tile] = PackedFloat32Array()
 for j in 3:
  _groups[tile].append_array([tf.basis.x[j], tf.basis.y[j], tf.basis.z[j], v[j]])
 count += 1
 return true

func make_lods(id: int, mesh: ArrayMesh) -> bool:
 if id < 0 or not mesh or mesh.get_blend_shape_count() or mesh.shadow_mesh:
  return false
 var surfaces := []
 for i in mesh.get_surface_count():
  var vertices := mesh.surface_get_array_len(i)
  if not mesh.surface_get_array_index_len(i) or mesh.surface_get_primitive_type(i) != Mesh.PRIMITIVE_TRIANGLES:
   return false
  var im := ImporterMesh.new()
  im.add_surface(Mesh.PRIMITIVE_TRIANGLES, mesh.surface_get_arrays(i))
  im.generate_lods(60, 25, [])
  var levels := []
  var stride := 2 if vertices <= 65536 else 4
  for level in im.get_surface_lod_count(0):
   var idx := im.get_surface_lod_indices(0, level)
   var b := PackedByteArray()
   b.resize(idx.size() * stride)
   for j in idx.size():
    if idx[j] < 0 or idx[j] >= vertices:
     return false
    if stride == 2:
     b.encode_u16(j * 2, idx[j])
    else:
     b.encode_u32(j * 4, idx[j])
   levels.append(b)
  surfaces.append(levels)
 _indices[id] = surfaces
 return true

func encode() -> PackedByteArray:
 return var_to_bytes([_groups, _indices, count])
