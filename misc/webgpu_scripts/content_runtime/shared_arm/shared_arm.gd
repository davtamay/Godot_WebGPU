extends RefCounted
## Immutable StandardMaterial3D snapshots for assets with a shared ARM map.
## Call only at load time after all source material edits. Unsupported inputs
## return their original material unchanged. No shader or texture is synthesized.
const ALLOWED := [
 "resource_name","albedo_color","albedo_texture","ao_enabled","ao_light_affect","ao_texture",
 "ao_texture_channel","normal_enabled","normal_scale","normal_texture","metallic","metallic_specular",
 "metallic_texture","metallic_texture_channel","roughness","roughness_texture","roughness_texture_channel",
 "transparency","alpha_scissor_threshold","cull_mode","uv1_scale","uv1_offset","uv2_scale","uv2_offset",
]
static func eligible(m:Material)->bool:
 if not m is StandardMaterial3D or m.get_script()!=null or m.next_pass!=null:return false
 var s:=m as StandardMaterial3D
 if s.transparency not in [BaseMaterial3D.TRANSPARENCY_DISABLED,BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR]:return false
 if s.cull_mode!=BaseMaterial3D.CULL_DISABLED or not s.ao_enabled or not s.normal_enabled:return false
 if s.texture_filter!=BaseMaterial3D.TEXTURE_FILTER_LINEAR_WITH_MIPMAPS or not s.texture_repeat:return false
 if s.ao_on_uv2 or s.uv1_triplanar or s.uv2_triplanar:return false
 if not s.albedo_texture or not s.normal_texture or not s.ao_texture:return false
 if s.ao_texture!=s.metallic_texture or s.ao_texture!=s.roughness_texture:return false
 if s.ao_texture_channel!=0 or s.roughness_texture_channel!=1 or s.metallic_texture_channel!=2:return false
 var stock:=StandardMaterial3D.new()
 for p in s.get_property_list():
  if not (p.usage & PROPERTY_USAGE_STORAGE):continue
  var key:String=p.name
  if key in ALLOWED or key.begins_with("metadata/"):continue
  if s.get(key)!=stock.get(key):return false
 return true

static func convert(m:Material)->Material:
 if not eligible(m):return m
 var s:=m as StandardMaterial3D
 var clip:=s.transparency==BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR
 var sh:=load("res://shared_arm_cutout.gdshader" if clip else "res://shared_arm_opaque.gdshader") as Shader
 if not sh:return m
 var out:=ShaderMaterial.new()
 out.resource_name=s.resource_name
 out.shader=sh
 var params:={
  "albedo":s.albedo_color,"texture_albedo":s.albedo_texture,
  "albedo_texture_size":Vector2i(s.albedo_texture.get_width(),s.albedo_texture.get_height()),
  "point_size":s.point_size,"roughness":s.roughness,
  "texture_metallic":s.metallic_texture,"metallic_texture_channel":Vector4(0,0,1,0),
  "texture_roughness":s.roughness_texture,"specular":s.metallic_specular,"metallic":s.metallic,
  "texture_normal":s.normal_texture,"normal_scale":s.normal_scale,
  "texture_ambient_occlusion":s.ao_texture,"ao_texture_channel":Vector4(1,0,0,0),
  "ao_light_affect":s.ao_light_affect,
  "uv1_scale":s.uv1_scale,"uv1_offset":s.uv1_offset,"uv2_scale":s.uv2_scale,"uv2_offset":s.uv2_offset
 }
 if clip:params["alpha_scissor_threshold"]=s.alpha_scissor_threshold
 for key in params:out.set_shader_parameter(key,params[key])
 return out
