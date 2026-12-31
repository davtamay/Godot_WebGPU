extends RefCounted
## Opt in only immutable 3D, unskinned, compressed position/normal/UV surfaces.
## Preserve all material inputs. A shader using VERTEX_ID must stay direct.
## One nonnegative start padding per band. Negative entries leave it untouched.
static func pack(s: Dictionary, padding: Array) -> Dictionary:
 if s.get("format")!=34896613399 or s.get("primitive")!=Mesh.PRIMITIVE_TRIANGLES:return {}
 if s.has("skin_data") or s.has("blend_shape_data") or s.has("bone_aabbs"):return {}
 var n:int=s.get("vertex_count",0)
 if n<3 or n>=65536 or not s.get("vertex_data") is PackedByteArray or not s.get("attribute_data") is PackedByteArray:return {}
 if s.vertex_data.size()!=12*n or s.attribute_data.size()!=4*n or not s.get("lods") is Array or s.lods.size()!=2*padding.size():return {}
 var lods:Array=s.lods.duplicate()
 var copies=PackedInt32Array()
 var mapping=PackedInt32Array()
 mapping.resize(n)
 for level in padding.size():
  var pre=padding[level]
  if not pre is int or pre< -1 or pre>31:return {}
  if pre<0:continue
  var offset=level*2+1
  if not lods[offset] is PackedByteArray:return {}
  var indices:PackedByteArray=lods[offset].duplicate()
  if indices.is_empty() or indices.size()%6:return {}
  mapping.fill(-1)
  for i in pre:copies.append(0)
  for i in range(0,indices.size(),2):
   var old=indices.decode_u16(i)
   if old>=n:return {}
   var next=mapping[old]
   if next<0:
    next=n+copies.size()
    if next>=65536:return {}
    mapping[old]=next
    copies.append(old)
   indices.encode_u16(i,next)
  lods[offset]=indices
  while copies.size()%32:copies.append(0)
 var total=n+copies.size()
 if total==n or total>=65536:return {}
 # Move the unchanged normal block as a unit. 32-row padding preserves its
 # original offset modulo 128. Never decode half/unorm values or re-quantize.
 var old_stream:PackedInt32Array=s.vertex_data.to_int32_array()
 var old_uv:PackedInt32Array=s.attribute_data.to_int32_array()
 var stream=old_stream.slice(0,2*n)
 stream.resize(2*total)
 stream.append_array(old_stream.slice(2*n))
 stream.resize(3*total)
 var uv=old_uv.duplicate()
 uv.resize(total)
 for i in copies.size():
  var source=copies[i]
  var dest=n+i
  stream[dest*2]=old_stream[source*2]
  stream[dest*2+1]=old_stream[source*2+1]
  stream[total*2+dest]=old_stream[n*2+source]
  uv[dest]=old_uv[source]
 var result=s.duplicate()
 result.vertex_count=total
 result.vertex_data=stream.to_byte_array()
 result.attribute_data=uv.to_byte_array()
 result.lods=lods
 return result
