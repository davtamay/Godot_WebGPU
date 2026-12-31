extends RefCounted
## Attach precalculated direct index regions after verifying exact source streams.
## The caller must select surfaces with no VERTEX_ID, skin or morph semantics.
static func pack(s:Dictionary, record:Array) -> Dictionary:
 if s.get("format")!=34896613399 or s.get("primitive")!=Mesh.PRIMITIVE_TRIANGLES:return {}
 if s.has("skin_data") or s.has("blend_shape_data") or s.has("bone_aabbs"):return {}
 var n:int=s.get("vertex_count",0)
 if n!=record[0] or not s.get("lods") is Array or s.lods.size()!=record[2]*2:return {}
 var count:int=record[1]
 if count<=0 or count%32 or count+n>=65536:return {}
 var hash=HashingContext.new()
 if hash.start(HashingContext.HASH_SHA256)!=OK:return {}
 if hash.update(s.vertex_data)!=OK or hash.update(s.attribute_data)!=OK:return {}
 var lods:Array=s.lods.duplicate()
 var length:int=16*count
 for i in record[2]:
  var src=lods[2*i+1]
  if hash.update(src)!=OK:return {}
  if i>=record[3]:length+=src.size()
 if hash.finish().hex_encode()!=record[4]:return {}
 var block=Marshalls.base64_to_raw(record[5]).decompress(length,FileAccess.COMPRESSION_DEFLATE)
 if block.size()!=length:return {}
 var out=s.duplicate()
 var vertices=s.vertex_data.slice(0,8*n)
 vertices.append_array(block.slice(0,8*count))
 vertices.append_array(s.vertex_data.slice(8*n))
 vertices.append_array(block.slice(8*count,12*count))
 var attributes=s.attribute_data.duplicate()
 attributes.append_array(block.slice(12*count,16*count))
 var pos=16*count
 for i in range(record[3],record[2]):
  var k=2*i+1
  var end=pos+lods[k].size()
  lods[k]=block.slice(pos,end)
  pos=end
 out.vertex_data=vertices
 out.attribute_data=attributes
 out.vertex_count=n+count
 out.lods=lods
 return out
