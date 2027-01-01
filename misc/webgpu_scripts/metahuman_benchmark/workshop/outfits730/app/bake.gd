extends SceneTree
func _initialize():
 var weave=Image.create(64,64,false,Image.FORMAT_RGB8)
 var rng=RandomNumberGenerator.new()
 rng.seed=107
 for y in 64:
  for x in 64:
   var yarn=.946+rng.randf_range(-.042,.042)
   if (x+y)%4==0: yarn-=.066
   if (x+y)%11==0:yarn-=.027
   weave.set_pixel(x,y,Color(yarn,yarn,yarn))
 weave.generate_mipmaps()
 var tex=ImageTexture.create_from_image(weave)
 for i in 8:
  var f=FileAccess.open("res://mesh%d.bin"%i,FileAccess.READ)
  var n=f.get_32()
  var k=f.get_32()
  var a=[]
  a.resize(Mesh.ARRAY_MAX)
  a[Mesh.ARRAY_VERTEX]=f.get_buffer(n*12).to_vector3_array()
  a[Mesh.ARRAY_NORMAL]=f.get_buffer(n*12).to_vector3_array()
  var colors=PackedColorArray()
  var uv=PackedVector2Array()
  for v in a[Mesh.ARRAY_VERTEX]:
   colors.append(Color(f.get_float(),f.get_float(),f.get_float(),1.0))
   uv.append(Vector2(v.x+.62*v.z,v.y+.26*v.z)*4.0)
  a[Mesh.ARRAY_COLOR]=colors
  a[Mesh.ARRAY_TEX_UV]=uv
  a[Mesh.ARRAY_BONES]=f.get_buffer(n*16).to_int32_array()
  a[Mesh.ARRAY_WEIGHTS]=f.get_buffer(n*16).to_float32_array()
  a[Mesh.ARRAY_INDEX]=f.get_buffer(k*4).to_int32_array()
  assert(f.get_position()==f.get_length())
  var mesh=ArrayMesh.new()
  mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,a)
  var mat=StandardMaterial3D.new()
  mat.vertex_color_use_as_albedo=true
  mat.vertex_color_is_srgb=true
  mat.cull_mode=BaseMaterial3D.CULL_DISABLED
  mat.roughness=.81
  mat.albedo_texture=tex
  mesh.surface_set_material(0,mat)
  var err=ResourceSaver.save(mesh,"res://outfits730/look%d.res"%i,ResourceSaver.FLAG_COMPRESS)
  if err!=OK:
   quit(1)
   return
 quit(0)
