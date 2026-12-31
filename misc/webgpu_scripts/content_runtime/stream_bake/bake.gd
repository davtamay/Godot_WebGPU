extends SceneTree
# Bake the same arrays as the runtime into native serialized ArrayMesh data.
# Every saved resource is read back in a separate cache slot before acceptance.
func from_wat(path:String) -> ArrayMesh:
 var f:=FileAccess.open(path,FileAccess.READ)
 if f==null or f.get_32()!=0x57415431:return null
 var count:=f.get_32()
 var num:=f.get_32()
 if count<3 or num<3 or num%3 or f.get_length()!=12+count*56+num*4:return null
 var arrays:=[]
 arrays.resize(Mesh.ARRAY_MAX)
 arrays[Mesh.ARRAY_VERTEX]=f.get_buffer(12*count).to_vector3_array()
 arrays[Mesh.ARRAY_NORMAL]=f.get_buffer(12*count).to_vector3_array()
 var colors:=PackedByteArray()
 colors.resize(8)
 colors.encode_u32(0,TYPE_PACKED_COLOR_ARRAY)
 colors.encode_u32(4,count)
 colors.append_array(f.get_buffer(16*count))
 arrays[Mesh.ARRAY_COLOR]=bytes_to_var(colors)
 arrays[Mesh.ARRAY_TEX_UV]=f.get_buffer(8*count).to_vector2_array()
 arrays[Mesh.ARRAY_TEX_UV2]=f.get_buffer(8*count).to_vector2_array()
 arrays[Mesh.ARRAY_INDEX]=f.get_buffer(4*num).to_int32_array()
 f.close()
 for v in arrays[Mesh.ARRAY_VERTEX]:
  if not v.is_finite():return null
 for i in arrays[Mesh.ARRAY_INDEX]:
  if i<0 or i>=count:return null
 var geo:=ArrayMesh.new()
 geo.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,arrays)
 if geo.get_surface_count()!=1:return null
 return geo

func bake_mesh(src:ArrayMesh,path:String,compress:bool)->bool:
 src.resource_scene_unique_id="Mesh01"
 if ResourceSaver.save(src,path,ResourceSaver.FLAG_COMPRESS if compress else 0)!=OK:return false
 var loaded:=ResourceLoader.load(path,"ArrayMesh",ResourceLoader.CACHE_MODE_IGNORE) as ArrayMesh
 if not loaded or loaded.get_surface_count()!=src.get_surface_count():return false
 if loaded.get_aabb()!=src.get_aabb():return false
 var raw=src.get("_surfaces")
 var cooked=loaded.get("_surfaces")
 if not raw is Array or raw.size()!=src.get_surface_count() or raw!=cooked:return false
 for i in src.get_surface_count():
  if loaded.surface_get_arrays(i)!=src.surface_get_arrays(i):return false
  if loaded.surface_get_format(i)!=src.surface_get_format(i):return false
  if loaded.surface_get_primitive_type(i)!=src.surface_get_primitive_type(i):return false
  print("VERIFIED ",path," vertices=",src.surface_get_array_len(i)," indices=",src.surface_get_array_index_len(i)," keys=",raw[i].keys())
 return true

func _initialize():
 var args:=OS.get_cmdline_user_args()
 if args.size()<3:
  quit(1)
  return
 for i in range(2,args.size()):
  var src:=from_wat(args[0].path_join(args[i]+".bin"))
  if src==null or not bake_mesh(src,args[1].path_join(args[i]+".res"),false) or not bake_mesh(src,args[1].path_join(args[i]+".compressed.res"),true):
   push_error("Cannot pack or validate "+args[i])
   quit(1)
   return
 print("ALL_MESHES_VERIFIED")
 quit()
