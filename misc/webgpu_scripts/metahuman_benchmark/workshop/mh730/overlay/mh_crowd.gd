extends RefCounted
## Optional forest benchmark. Reuse scene animation, clothing and gameplay input.
## Attach only validated face variants and park them with the exterior.
const Rig=preload("res://ensemble_rig.gd")
const Shape=preload("res://character_shape.gd")
const Costume=preload("res://outfits730/outfit.gd")
const NAMES:=["Nessa","Hale","Aster","Galen","Iris","Ellis","Maris","Fenn"]
const IRIS := [Color("8db580"),Color("b17d43"),Color("885023"),Color("a1b7c2"),Color("603818"),Color("845029"),Color("799684"),Color("b1874e")]
const TONES:=[Color("783826"),Color("391d12"),Color("211712"),Color("a49589"),Color("271f24"),Color("241712"),Color("a2774a"),Color("653928")]
const PIGMENT:=[Vector3(1.22,1.15,1.09),Vector3(.86,.74,.65),Vector3(.39,.25,.21),Vector3(1.01,.97,.92),Vector3(1.18,1.10,1.02),Vector3(.48,.34,.25),Vector3(1.24,1.19,1.15),Vector3(.84,.66,.53)]
var people := []
var profiles := []
var materials := {}
var clocks := []
var phases := []
var paths := []
var moving := 0
var step_clock := 0.0
var count := 0
var abi = null
var next_signal := 0.0

func setup(root:Node3D, window, explicit_count:int = -1) -> void:
 people.clear()
 profiles.clear()
 clocks.clear()
 phases.clear()
 paths.clear()
 materials.clear()
 abi = window
 step_clock = 0.0
 next_signal = 0.0
 count = explicit_count
 if explicit_count < 0:
  count = int(JavaScriptBridge.eval("Number(new URL(location.href).searchParams.get('crowd')) || 0", true)) if window else 0
 if count not in [0,1,2,4,8]:count = 0
 for i in count:
  var rig = Rig.new(root,false,i+7)
  var kind:int = i
  var name:String = NAMES[kind]
  if kind < NAMES.size():
   var profile:PackedScene = load("res://faces/"+name+".scn") as PackedScene
   if profile == null:
    fail("Missing character "+name)
    return
   var source:Node3D = profile.instantiate() as Node3D
   var sk:Skeleton3D = source.get_node("CoolGuy/Skeleton3D") as Skeleton3D
   if sk.get_bone_count()!=80 or rig.sk.get_bone_count()!=80:
    source.free()
    fail("Character bone count mismatch")
    return
   for bone in 80:
    if sk.get_bone_name(bone)!=rig.sk.get_bone_name(bone):
     source.free()
     fail("Character bone order mismatch")
     return
   for slot in ["Skin","Teeth","EyeL","EyeR","EyeShell","Lashes","Cartilage","Hair","Eyebrows","Mustache"]:
    var part:MeshInstance3D = sk.get_node_or_null(slot)
    var item:MeshInstance3D = rig.sk.get_node_or_null(slot)
    if not part and not item and slot!="Skin":continue
    if not part or not item or part.mesh.get_surface_count()!=item.mesh.get_surface_count():
     source.free()
     fail("Invalid donor surface "+slot)
     return
    var mat = item.get_surface_override_material(0)
    item.mesh = part.mesh
    if mat:item.set_surface_override_material(0,mat)
   source.free()
  for slot in ["EyeL","EyeR","Hair","Eyebrows","Mustache","Body","Skin","Cartilage"]:
   var piece:MeshInstance3D = rig.sk.get_node_or_null(slot)
   if not piece:continue
   if slot=="Mustache" and kind in [0,2,4,5,6,7]:piece.visible=false
   var key:String=slot+str(kind)
   if not materials.has(key):
    var m=piece.get_active_material(0)
    if not m:continue
    m=m.duplicate()
    if m is ShaderMaterial and slot in ["Hair","Eyebrows","Mustache"]:
     m.set_shader_parameter("color",TONES[kind])
    if m is ShaderMaterial and slot in ["Skin","Body","Cartilage"]:
     m.set_shader_parameter("cast_pigment",PIGMENT[kind])
     if slot=="Skin":m.set_shader_parameter("crown_weight",1.0)
    if m is ShaderMaterial and slot in ["EyeL","EyeR"]:
     m.set_shader_parameter("iris_tint",IRIS[kind])
    materials[key]=m
   piece.set_surface_override_material(0,materials[key])
  if not Costume.apply(rig.sk,kind):
   fail("Costume failed "+name)
   return
  if not load("res://hair/attach.gd").apply(rig.sk,name):
   fail("Groom failed "+name)
   return
  Shape.fit(rig,kind)
  people.append(rig)
  profiles.append(name)
  paths.append(Vector2((-1.0 if i%2==0 else 1.0)*(0.77+0.14*sin(i*2.5)),103.1-i*1.95))
  phases.append(i*0.57)
  rig.phase=phases[-1]
  clocks.append(null)
 publish()

func fail(text:String) -> void:
 if abi:abi.vixFault(text)
 push_error(text)

func publish() -> void:
 if abi:abi.mhStress=JSON.stringify({"actors":people.size(),"profiles":profiles,"bones":80*people.size(),"phase":step_clock,"moving":moving})

# Keep this adapter identical to the authored path elevation in shared/game.js.
# Use it for both pelvis and each foot, including the offset sole contacts.
class PathFloor:
 func height(v:Vector2) -> float:
  var z:=v.y
  if z<=10.0:return 0.0
  return minf(1.0,(z-10.0)/14.0)*(.44*(1.0+sin(z*.132))+.25*(1.0+cos(.217*v.x+.073*z))+.14*sin(.37*v.x-.15*z))

var terrain=PathFloor.new()

func update(dt:float) -> void:
 if people.is_empty():return
 step_clock+=clampf(dt,0.0,0.1)
 moving=0
 for i in people.size():
  var r=people[i]
  r.sk.reset_bone_poses()
  # Opposite lanes, small elliptical loops. Grounded feet use the gameplay IK.
  var rate:float=0.48+0.013*(i%3)
  var clock:float=step_clock*rate+phases[i]
  var base:Vector2=paths[i]
  var side:float=-1.0 if base.x<0 else 1.0
  var pos:Vector2=base+Vector2(side*0.24*sin(clock),1.52*sin(clock+0.4))
  var vel:Vector2=Vector2(side*0.24*cos(clock),1.52*cos(clock+0.4))*rate
  var spin:float=atan2(vel.x,vel.y)
  if clocks[i]==null:clocks[i]=spin
  var heading:float=rotate_toward(float(clocks[i]),spin,maxf(dt,0.0)*3.7)
  clocks[i]=heading
  var y:float=terrain.height(pos)
  r.pose(Vector3(pos.x,y,pos.y),heading,vel,dt,step_clock+i*.13,0.0,0.0,terrain)
  if vel.length()>0.1:moving+=1
 if step_clock>=next_signal:
  publish()
  next_signal=step_clock+0.5
