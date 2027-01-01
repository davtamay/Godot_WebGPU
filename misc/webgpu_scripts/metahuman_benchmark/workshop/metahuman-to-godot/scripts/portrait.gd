extends SceneTree
var vp:SubViewport
func _initialize():
 run.call_deferred()

func light(direction:Vector3, power:float, tint:Color, shadows:=false):
 var l=DirectionalLight3D.new()
 vp.add_child(l)
 l.light_angular_distance=1.5
 l.light_color=tint
 l.light_energy=power
 l.shadow_enabled=shadows
 l.directional_shadow_max_distance=2.25
 l.directional_shadow_mode=DirectionalLight3D.SHADOW_ORTHOGONAL
 l.shadow_bias=.01
 l.shadow_normal_bias=.55
 l.look_at(-direction,Vector3.UP)

func run():
 var name=OS.get_cmdline_user_args()[0]
 if not name.is_valid_identifier():
  quit(1)
  return
 vp=SubViewport.new()
 vp.size=Vector2i(1800,2160)
 vp.own_world_3d=true
 vp.msaa_3d=Viewport.MSAA_4X
 vp.render_target_update_mode=SubViewport.UPDATE_ALWAYS
 root.add_child(vp)
 var model=load("res://actors/"+name+"/actor.tscn").instantiate()
 vp.add_child(model)
 var eye=Vector3.ZERO
 var crown=0.0
 var count=0
 for m in model.find_children("*","MeshInstance3D",true,false):
  if not m.visible: continue
  var box:AABB=m.global_transform*m.get_aabb()
  if m.name in ["EyeL","EyeR"]:
   eye+=box.get_center()
   count+=1
  crown=maxf(crown,box.end.y)
 if count!=2:
  push_error("Need EyeL and EyeR")
  quit(1)
  return
 eye*=.5
 var h=clampf((crown-eye.y)*2.9,.465,.6)
 var cam=Camera3D.new()
 var env=Environment.new()
 env.background_mode=Environment.BG_COLOR
 env.background_color=Color("697483")
 env.ambient_light_source=Environment.AMBIENT_SOURCE_COLOR
 env.ambient_light_color=Color("e1ebfa")
 env.ambient_light_energy=.21
 env.tonemap_mode=Environment.TONE_MAPPER_ACES
 cam.environment=env
 cam.fov=rad_to_deg(2*atan(h/3.4))
 vp.add_child(cam)
 cam.position=eye+Vector3(0,0,1.7)
 cam.look_at(eye-Vector3(0,.041,0))
 light(Vector3(-.55,.58,1),1.32,Color("fff2e5"),true)
 light(Vector3(.8,.12,.8),.44,Color("dfebff"))
 light(Vector3(.56,.6,-.74),.76,Color("fff3db"))
 for frame in 8: await RenderingServer.frame_post_draw
 var picture=vp.get_texture().get_image()
 picture.convert(Image.FORMAT_RGB8)
 picture.resize(900,1080,Image.INTERPOLATE_LANCZOS)
 print(eye," ",crown," ",h)
 quit(picture.save_png(ProjectSettings.globalize_path("res://../"+name+".png")))
