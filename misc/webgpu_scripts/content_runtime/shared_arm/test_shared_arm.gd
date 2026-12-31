extends SceneTree
## Run in a scratch project with the helper and both shaders in res://.
const ARM=preload("res://shared_arm.gd")

func texture(value:Color)->Texture2D:
 var image:=Image.create(4,4,false,Image.FORMAT_RGBA8)
 image.fill(value)
 image.generate_mipmaps()
 return ImageTexture.create_from_image(image)

func _initialize():
 var source:=StandardMaterial3D.new()
 var arm:=texture(Color(0.2,0.45,0.65,1))
 source.albedo_texture=texture(Color(0.72,0.51,0.41,0.6))
 source.albedo_color=Color(0.75,0.65,0.5,0.9)
 source.normal_enabled=true
 source.normal_texture=texture(Color(0.5,0.5,1,1))
 source.normal_scale=0.68
 source.roughness=0.67
 source.metallic=0.8
 source.metallic_specular=0.56
 source.ao_enabled=true
 source.ao_light_affect=0.72
 source.ao_texture=arm
 source.roughness_texture=arm
 source.metallic_texture=arm
 source.roughness_texture_channel=BaseMaterial3D.TEXTURE_CHANNEL_GREEN
 source.metallic_texture_channel=BaseMaterial3D.TEXTURE_CHANNEL_BLUE
 source.cull_mode=BaseMaterial3D.CULL_DISABLED
 source.uv1_scale=Vector3(2,1.5,1)
 source.uv1_offset=Vector3(0.25,0.35,0)
 for mode in [BaseMaterial3D.TRANSPARENCY_DISABLED,BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR]:
  source.transparency=mode
  source.alpha_scissor_threshold=0.372
  var candidate:=ARM.convert(source) as ShaderMaterial
  assert(candidate!=null)
  var shader_name:="shared_arm_opaque.gdshader" if mode==0 else "shared_arm_cutout.gdshader"
  assert(candidate.shader.resource_path=="res://"+shader_name)
  assert(candidate.shader.code.count("texture(")==3)
  assert(candidate.shader.code.count("texture(texture_metallic,")==1)
  assert(candidate.get_shader_parameter("albedo")==source.albedo_color)
  assert(candidate.get_shader_parameter("texture_albedo")==source.albedo_texture)
  assert(candidate.get_shader_parameter("texture_normal")==source.normal_texture)
  for k in ["metallic","roughness","ambient_occlusion"]:
   assert(candidate.get_shader_parameter("texture_"+k)==arm)
  for k in ["roughness","metallic","normal_scale","ao_light_affect","uv1_scale","uv1_offset"]:
   assert(candidate.get_shader_parameter(k)==source.get(k))
  assert(candidate.get_shader_parameter("specular")==source.metallic_specular)
  if mode!=0:assert(candidate.get_shader_parameter("alpha_scissor_threshold")==source.alpha_scissor_threshold)
  assert(ARM.convert(candidate)==candidate)
  for pair in [["ao_on_uv2",true],["roughness_texture_channel",2],["ao_texture",source.albedo_texture],
   ["normal_enabled",false],["emission_enabled",true],["cull_mode",1],["transparency",1],
   ["uv1_triplanar",true],["texture_filter",0],["texture_repeat",false],["next_pass",StandardMaterial3D.new()],
   ["metallic_texture",texture(Color(0.2,0.45,0.65,1))]]:
   var other=source.duplicate()
   other.set(pair[0],pair[1])
   assert(ARM.convert(other)==other,pair[0])
 print("PASS opaque, cutout, parameter snapshots and 24 rejection cases")
 quit()
