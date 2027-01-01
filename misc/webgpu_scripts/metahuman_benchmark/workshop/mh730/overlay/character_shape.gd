extends RefCounted
## World-space stature, contour weights and pose proportions for one compatible rig.
## Clone each skin once. Face, underlayers and cloth use the same bind-space field.
##                 width height depth | hip mid chest waist_depth limb | head | leg_delta shoulder hand_gap lean
const DESIGN = [
 [ .744, .825, .774,   1.28,.91,.98,1.00,.91,   .883,   -.018,-.013,.306,.018 ], # Nessa
 [1.220,1.065,1.237,   1.00,1.03,1.11,1.08,1.11,1.067,   .004, .026,.337,.027 ], # Hale
 [ .856, .977, .837,   1.19,.88,.99,.97,.98,    .936,    .042,-.004,.310,.006 ], # Aster
 [ .928, .902,1.015,   1.03,1.15,.96,1.22,.90,  .985,   -.030,-.019,.306,.174 ], # Galen
 [ .764, .865, .813,   1.20,.92,.96,.99,.90,    .907,    .008,-.013,.299,.002 ], # Iris
 [ .962,1.042, .968,   1.00,.88,1.04,.94,1.02,  .997,    .043, .010,.315,.059 ], # Ellis
 [1.048, .862,1.145,   1.24,1.23,1.05,1.33,1.06,.955,   -.037, .005,.341,.027 ], # Maris
 [ .923, .932, .918,   1.05,.99,1.01,.96,.99,   .975,   -.004, .001,.309,.087 ], # Fenn
]

static func shaped_skin(src:Skin, spec:Array) -> Skin:
 var out:=src.duplicate() as Skin
 var hips:float=spec[3]
 var waist:float=spec[4]
 var chest:float=spec[5]
 var belly:float=spec[6]
 var arm:float=spec[7]
 for j in src.get_bind_count():
  var part:=String(src.get_bind_name(j))
  var bind:=src.get_bind_pose(j)
  var center:=bind.affine_inverse().origin
  var shape:=Vector3.ONE
  var offset:=Vector3.ZERO
  match part:
   "pelvis":shape=Vector3(hips,1,lerpf(1,hips,.58))
   "spine_01":shape=Vector3(lerpf(hips,waist,.4),1,lerpf(hips,belly,.48))
   "spine_02","spine_03":
    shape=Vector3(waist,1,belly)
    offset.z=maxf(belly-1,0)*.055
   "spine_04":shape=Vector3(lerpf(waist,chest,.58),1,lerpf(belly,chest,.6))
   "spine_05":shape=Vector3(chest,1,chest)
   "clavicle_l","clavicle_r":shape=Vector3(lerpf(1,chest,.5),1,chest)
   "upperarm_l","upperarm_r","lowerarm_l","lowerarm_r":shape=Vector3(arm,1,arm)
   "thigh_l","thigh_r":shape=Vector3(lerpf(arm,hips,.47),1,arm)
   "calf_l","calf_r":shape=Vector3(arm,1,arm)
   _:continue
  out.set_bind_pose(j,bind*Transform3D(Basis.from_scale(shape),center-center*shape+offset))
 return out

static func fit(rig, index:int):
 var spec:Array=DESIGN[index]
 rig.body.scale=Vector3(spec[0],spec[1],spec[2])
 rig.build=spec
 var skins:Dictionary={}
 for part in rig.sk.get_children():
  if not (part is MeshInstance3D and part.skin):continue
  var original:Skin=part.skin
  if not skins.has(original):skins[original]=shaped_skin(original,spec)
  part.skin=skins[original]
  part.extra_cull_margin=maxf(.3,part.extra_cull_margin)

## Called after the animation sample and before contact IK. Absolute lengths
## always come from the carrier rest pose, never from the previous frame.
static func pose(r, spec:Array):
 var sk:Skeleton3D=r.sk
 var rise:float=spec[9]
 var p:=sk.get_bone_pose_position(r.pelvis)
 p.y+=rise
 sk.set_bone_pose_position(r.pelvis,p)
 for pair in r.feet:
  for k in [pair[1],pair[2]]:
   sk.set_bone_pose_position(k,sk.get_bone_rest(k).origin*(1+rise/.93))
  var upper:int=pair[3]
  var original:=sk.get_bone_rest(upper).origin
  sk.set_bone_pose_position(upper,original.normalized()*(original.length()+float(spec[10])))
 for k in [r.joints.spine_03,r.joints.spine_04,r.joints.spine_05,r.joints.neck_01]:
  sk.set_bone_pose_position(k,sk.get_bone_rest(k).origin*(1.0-rise/.51))
 r.aim(r.joints.spine_03,Vector3.UP,Vector3(0,1,spec[12]))
 # Neutralize body proportions at the skull pivot, including any attached groom.
 var h:=sk.get_bone_global_pose(r.joints.head)
 h.basis=Basis.from_scale(Vector3.ONE*float(spec[8])/r.body.scale)*h.basis
 sk.set_bone_global_pose(r.joints.head,h)
