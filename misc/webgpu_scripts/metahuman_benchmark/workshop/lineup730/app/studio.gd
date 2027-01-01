extends SceneTree
var vp:SubViewport
var lineup
var camera:Camera3D
const WIDTH := 430
const HEIGHT := 1100
const METRES := 2.64

func _initialize():
 run.call_deferred()

func sunlight(direction:Vector3, energy:float, tint:Color, shadows:bool=false):
 var light=DirectionalLight3D.new()
 vp.add_child(light)
 light.light_color=tint
 light.light_energy=energy
 light.light_angular_distance=2.4
 light.shadow_enabled=shadows
 light.directional_shadow_mode=DirectionalLight3D.SHADOW_ORTHOGONAL
 light.directional_shadow_max_distance=18.0
 light.shadow_bias=.019
 light.shadow_normal_bias=.42
 light.look_at(-direction,Vector3.UP)

func studio():
 var mesh=MeshInstance3D.new()
 var floor_mesh=PlaneMesh.new()
 floor_mesh.size=Vector2(24,20)
 floor_mesh.subdivide_depth=160
 mesh.mesh=floor_mesh
 var material=ShaderMaterial.new()
 var shader=Shader.new()
 shader.code="""shader_type spatial;
render_mode cull_disabled;
varying vec3 surface;
void vertex() {
 float angle=clamp((-VERTEX.z-0.75)/2.0,0.0,1.570796327);
 float extra=max(-VERTEX.z-0.75-3.14159265,0.0);
 if (VERTEX.z < -0.75){
  VERTEX.y = (1.0-cos(angle))*2.0+extra;
  VERTEX.z = -0.75-sin(angle)*2.0;
  NORMAL=vec3(0.0,cos(angle),sin(angle));
 }
 surface=VERTEX;
}
void fragment() {
 vec3 lower=vec3(0.086,0.114,0.130);
 vec3 upper=vec3(0.018,0.032,0.045);
 vec3 color=mix(lower,upper,smoothstep(0.0,2.7,surface.y));
 color*=1.0-0.43*smoothstep(0.3,3.0,surface.z);
 color*=1.0-0.19*smoothstep(1.0,5.0,abs(surface.x));
 ALBEDO=color;
 ROUGHNESS=0.98;
 SPECULAR=0.08;
}
"""
 material.shader=shader
 mesh.material_override=material
 mesh.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
 vp.add_child(mesh)
 var env=Environment.new()
 env.background_mode=Environment.BG_COLOR
 env.background_color=Color("213443")
 env.ambient_light_source=Environment.AMBIENT_SOURCE_COLOR
 env.ambient_light_color=Color("e1ebfa")
 env.ambient_light_energy=.29
 env.tonemap_mode=Environment.TONE_MAPPER_ACES
 camera=Camera3D.new()
 camera.environment=env
 camera.projection=Camera3D.PROJECTION_ORTHOGONAL
 camera.keep_aspect=Camera3D.KEEP_HEIGHT
 camera.size=METRES
 vp.add_child(camera)
 camera.position=Vector3(0,1.61,7.0)
 camera.look_at(Vector3(0,.985,0))
 sunlight(Vector3(-.50,.81,1.0),1.38,Color("fff3e4"),true)
 sunlight(Vector3(.74,.25,.86),.46,Color("d8e7ff"))
 sunlight(Vector3(.28,.78,-.68),.89,Color("ffebcd"))

func label_at(index:int, text:String):
 var label=Label.new()
 label.position=Vector2(index*WIDTH,HEIGHT-96)
 label.size=Vector2(WIDTH,64)
 label.horizontal_alignment=HORIZONTAL_ALIGNMENT_CENTER
 label.vertical_alignment=VERTICAL_ALIGNMENT_CENTER
 label.add_theme_color_override("font_color",Color("eff1ed"))
 label.add_theme_font_size_override("font_size",32)
 label.text=text
 vp.add_child(label)

func geometry_inventory(body:Node3D) -> Dictionary:
 var inventory:Dictionary={}
 for shape in body.find_children("*","MeshInstance3D",true,false):
  if not shape.is_visible_in_tree() or not shape.mesh or not (shape.mesh is ArrayMesh):continue
  var fingerprint=HashingContext.new()
  fingerprint.start(HashingContext.HASH_SHA256)
  for k in shape.mesh.get_surface_count():
   var vertices:PackedVector3Array=shape.mesh.surface_get_arrays(k)[Mesh.ARRAY_VERTEX]
   fingerprint.update(vertices.to_byte_array())
  var dims:Vector3=shape.mesh.get_aabb().size
  inventory[String(body.get_path_to(shape))]={"vertices":fingerprint.finish().hex_encode(),"asset_size":[dims.x,dims.y,dims.z]}
 return inventory

func run():
 var args=OS.get_cmdline_user_args()
 if args.size()!=4 or not ProjectSettings.load_resource_pack(args[0],true):
  push_error("Unable to mount archive")
  quit(1)
  return
 if args[1]!="-" and not ProjectSettings.load_resource_pack(args[1],true):
  push_error("Unable to mount actor overrides")
  quit(1)
  return
 var count=int(args[2])
 vp=SubViewport.new()
 vp.size=Vector2i(WIDTH*count,HEIGHT)
 vp.msaa_3d=Viewport.MSAA_4X
 vp.own_world_3d=true
 vp.render_target_update_mode=SubViewport.UPDATE_ALWAYS
 root.add_child(vp)
 studio()
 var stage=Node3D.new()
 vp.add_child(stage)
 var implementation=load("res://mh_crowd.gd")
 if not implementation or not implementation.can_instantiate():
  push_error("Unable to load requested cast")
  quit(2)
  return
 lineup=implementation.new()
 lineup.setup(stage,null,count)
 if lineup.people.size()!=count:
  push_error("Missing cast members")
  quit(2)
  return
 lineup.update(.016)
 for i in count:
  var member=lineup.people[i]
  var body:Node3D=member.body
  var actor=String(lineup.profiles[i])
  var center=(i-(count-1)*.5)*(METRES*WIDTH/HEIGHT)
  body.position=Vector3(center,0,0)
  body.rotation=Vector3.ZERO
  label_at(i,actor)
 # Position only after pose and skin matrices have been uploaded.
 for frame in 2:await RenderingServer.frame_post_draw
 for i in count:
  var member=lineup.people[i]
  var body:Node3D=member.body
  var actor=String(lineup.profiles[i])
  var skin:MeshInstance3D=member.sk.get_node("Body")
  var posed=skin.bake_mesh_from_current_skeleton_pose()
  var foot:float=(skin.global_transform*posed.get_aabb()).position.y
  if absf(foot)>.16:
   push_error("Actor "+actor+" has a displaced ground contact "+str(foot))
   quit(3)
   return
  body.position.y-=foot
  var head:Vector3=member.sk.global_transform*member.sk.get_bone_global_pose(member.sk.find_bone("head")).origin
  print("ACTOR ",JSON.stringify({"index":i,"profile":actor,"scale":[body.scale.x,body.scale.y,body.scale.z],"head_y":head.y,"x":body.position.x,"floor_adjustment":body.position.y,"meshes":geometry_inventory(body)}))
 for frame in 10:await RenderingServer.frame_post_draw
 var shot=vp.get_texture().get_image()
 shot.convert(Image.FORMAT_RGB8)
 var code=shot.save_png(args[3])
 if code==OK:print("LINEUP_OK ",args[3])
 quit(code)
