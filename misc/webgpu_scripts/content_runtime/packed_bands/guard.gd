extends RefCounted
## Qualify exact shader source and resource identity before remapping VERTEX_ID.
static func eligible(material:Material, reviewed:Dictionary) -> bool:
 if not material or material.get_script()!=null or material.next_pass!=null:return false
 if material is StandardMaterial3D:return true
 if not material is ShaderMaterial:return false
 var shader:Shader=material.shader
 if not shader or not reviewed.has(shader.resource_path):return false
 return shader.code.sha256_text()==reviewed[shader.resource_path]
