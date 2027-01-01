extends RefCounted
# One skinned actor. Idle supplies finger and spine motion. Two-bone targets are
# in the root's local space (+Z forward), independent of the view camera.
const Shape=preload("res://character_shape.gd")
var build:Array=[]
var body: Node3D
var sk: Skeleton3D
var anim: AnimationPlayer
var feet := []
var shade:=[]
var phase := 0.0
var stride := 0.0
var player := false
var offset := 0.0
var joints := {}
var pelvis: int
var take:=Vector3.ZERO

func _init(parent: Node3D,local: bool,index: int):
 player = local
 offset = index * 2.63
 body = preload("res://actor.tscn").instantiate()
 parent.add_child(body)
 sk = body.get_node("CoolGuy/Skeleton3D")
 anim = body.get_node("CoolGuy/AnimationPlayer")
 anim.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
 anim.play(anim.get_animation_list()[0])
 anim.advance(0)
 for i in sk.get_bone_count():
  joints[String(sk.get_bone_name(i))] = i
 pelvis = joints.pelvis
 for s in ["_l","_r"]:
  feet.append([joints["thigh"+s],joints["calf"+s],joints["foot"+s],joints["upperarm"+s],joints["lowerarm"+s],joints["hand"+s]])
  var patch:=MeshInstance3D.new()
  var plane:=PlaneMesh.new()
  plane.size=Vector2(.43,.58)
  patch.mesh=plane
  patch.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
  patch.material_override=preload("res://sole.tres")
  body.add_child(patch)
  shade.append(patch)
 if not player:
  for m in sk.get_children():
   if m is MeshInstance3D:m.layers|=2
 if player:
  for m in sk.get_children():
   if m is MeshInstance3D and m.name not in [&"Body",&"Shirt",&"Shorts"]:
    m.visible = false

func aim(i:int,from:Vector3,to:Vector3):
 var b := sk.get_bone_global_pose(i)
 b.basis = Basis(Quaternion(from.normalized(),to.normalized())) * b.basis
 sk.set_bone_global_pose(i,b)

func solve(a:int,b:int,c:int,target:Vector3,hint:Vector3,restore:bool):
 var p := sk.get_bone_global_pose(a).origin
 var q := sk.get_bone_global_pose(b).origin
 var end := sk.get_bone_global_pose(c)
 var u := p.distance_to(q)
 var v := q.distance_to(end.origin)
 var axis := (target-p).normalized()
 var d := clampf(target.distance_to(p),absf(u-v)+0.002,u+v-0.0001)
 var t := (u*u-v*v+d*d)/(2*d)
 var mid := p + axis*t + hint.slide(axis).normalized()*sqrt(maxf(0,u*u-t*t))
 aim(a,q-p,mid-p)
 aim(b,sk.get_bone_global_pose(c).origin-mid,p+axis*d-mid)
 if restore:
  end.origin = sk.get_bone_global_pose(c).origin
  sk.set_bone_global_pose(c,end)

func pose(at:Vector3,facing:float,vel:Vector2,dt:float,clock:float,reach:float,stun:float,terrain):
 body.position = at
 body.rotation.y = facing
 var speed := vel.length()/body.scale.y
 stride = move_toward(stride,minf(speed/1.4,1.0),dt*7)
 var half_step := lerpf(0.215,0.342,clampf(speed/3.1,0,1))
 phase = fposmod(phase+speed*dt*PI/(half_step*2.0),TAU)
 anim.seek(fmod(clock+offset,16),true)
 if not build.is_empty():Shape.pose(self,build)
 var pelvis_pos := sk.get_bone_pose_position(pelvis)
 pelvis_pos.y -= 0.018 + stride*(0.035+0.016*cos(phase*2)) + 0.12*stun
 pelvis_pos.x += 0.018*sin(phase)*stride
 sk.set_bone_pose_position(pelvis,pelvis_pos)
 if stun>0.01:
  var bone:int = joints.spine_03
  aim(bone,Vector3.UP,Vector3(0,1,0.36*stun))
 var direction := body.basis.inverse()*Vector3(vel.x,0,vel.y).normalized()*body.scale.y
 for j in 2:
  var pair:Array = feet[j]
  var side := 1.0 if j==0 else -1.0
  var ph := fposmod(phase+PI*j,TAU)
  var swing := maxf(0,-sin(ph))
  var along := (1.0-ph*2.0/PI) if ph<=PI else -cos(ph-PI)
  var leg := Vector3((0.108+stun*.06)*side,0,-.054)+direction*along*half_step*stride
  var contact := body.transform*leg
  # Asymmetric ankle heights calibrated from the weighted sole against the scan.
  leg.y = (0.0858 if j==0 else 0.0887) + clampf((terrain.height(Vector2(contact.x,contact.z))-at.y)/body.scale.y,-.12,.13)+swing*stride*.124
  solve(pair[0],pair[1],pair[2],leg,Vector3(.12*side,0,1),true)
  var sole:Vector3=sk.get_bone_global_pose(pair[2]).origin
  var ground:float=(terrain.height(Vector2(contact.x,contact.z))-at.y)/body.scale.y
  shade[j].position=Vector3(sole.x,ground+.026,sole.z+.051)
  shade[j].scale=Vector3.ONE*clampf(1.15-(sole.y-ground-.09)*6.0,.55,1.12)
  shade[j].visible=absf(ground)<.061
  var palm := Vector3(side*(.302 if build.is_empty() else float(build[11])),1.00,.05)
  if player:
   palm = Vector3(side*.281,1.153+.016*sin(clock*2.0+side)-.044*side,.292-.037*side)
  palm.z -= .118*along*stride
  palm.y += .048*stride*absf(along)
  if j==1:
   var goal:=Vector3(-.115,1.338,.485)
   if player and take!=Vector3.ZERO:
    goal=Vector3(clampf(take.x-.078,-.35,.04),maxf(1.104,take.y+.035),clampf(take.z-.092,.27,.512))
   palm = palm.lerp(goal,reach)
  else:
   palm = palm.lerp(Vector3(.23,1.26,.36),reach*.5)
  palm = palm.lerp(Vector3(.245*side,1.36,.359),stun)
  solve(pair[3],pair[4],pair[5],palm,Vector3(.6*side,-.82,-.52),false)
