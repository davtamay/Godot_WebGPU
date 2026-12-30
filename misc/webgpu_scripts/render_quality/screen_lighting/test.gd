extends SceneTree
func _initialize():
 call_deferred("run")
var scene:Node3D
func box(center:Vector3,size:Vector3,color:Color,rough:float):
 var node:=MeshInstance3D.new()
 node.mesh=BoxMesh.new()
 node.mesh.size=size
 var mat:=StandardMaterial3D.new()
 mat.albedo_color=color
 mat.roughness=rough
 node.material_override=mat
 scene.add_child(node)
 node.position=center
 return node

func capture(tag:String):
 for i in 3:await RenderingServer.frame_post_draw
 var image=root.get_texture().get_image()
 print("capture ",tag," ",image.get_size())
 image.save_png(ProjectSettings.globalize_path("res://logs/"+tag+".png"))

func run():
 DirAccess.make_dir_recursive_absolute(ProjectSettings.globalize_path("res://logs"))
 var effect=preload("res://addon/ScreenLighting.gd").new()
 effect.scene_revision=1
 if RenderingServer.get_current_rendering_method()!="forward_plus":
  var supported=effect.activate()
  print("Unsupported test ",supported," ",effect.status)
  quit(1 if supported else 0)
  return
 scene=Node3D.new()
 root.add_child(scene)
 var cam:=Camera3D.new()
 scene.add_child(cam)
 cam.position=Vector3(0,1.25,3)
 cam.look_at(Vector3(0,.6,0))
 var env:=Environment.new()
 env.background_mode=Environment.BG_COLOR
 env.background_color=Color.BLACK
 env.ambient_light_source=Environment.AMBIENT_SOURCE_COLOR
 env.ambient_light_color=Color(0.45,0.45,0.5)
 env.ambient_light_energy=.85
 cam.environment=env
 var sun:=DirectionalLight3D.new()
 scene.add_child(sun)
 sun.rotation_degrees=Vector3(-45,-32,12)
 box(Vector3(0,-.10,0),Vector3(10,.2,10),Color(.32,.34,.36),.08)
 box(Vector3(0,1.35,-2.15),Vector3(8,2.8,.2),Color(.73,.69,.6),.85)
 box(Vector3(-.7,.75,-.3),Vector3(.65,1.5,.65),Color(.85,.08,.02),.61)
 var mover=box(Vector3(.76,.45,-.8),Vector3(.6,.9,.75),Color(.05,.28,.81),.57)
 var comp:=Compositor.new()
 comp.compositor_effects=[effect]
 cam.compositor=comp
 await capture("base")
 if not effect.activate():print(effect.status);quit(1);return
 await capture("lit")
 print("STATUS ",effect.status," ",effect.accepted," ",effect.eligible_history)
 if effect.accepted>0:
  effect.diagnostics=true
  await capture("diag")
  for i in 8:
   cam.position.x+=.012
   mover.position.x-=.023
   await RenderingServer.frame_post_draw
  root.get_texture().get_image().save_png(ProjectSettings.globalize_path("res://logs/motion.png"))
  print("MOVE ",effect.status," ",effect.accepted," ",effect.eligible_history)
  effect.scene_revision+=1
  cam.position.x+=.65
  await RenderingServer.frame_post_draw
  root.get_texture().get_image().save_png(ProjectSettings.globalize_path("res://logs/cut.png"))
  print("CUT ",effect.status," ",effect.accepted," ",effect.eligible_history)
  effect.budget_bytes=0
  await RenderingServer.frame_post_draw
  print("BUDGET ",effect.status)
 effect.release()
 cam.compositor=null
 for i in 3:await RenderingServer.frame_post_draw
 quit(0 if effect.accepted>0 and effect.eligible_history>0 else 1)
