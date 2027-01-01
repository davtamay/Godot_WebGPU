extends SceneTree
## Bake only changed surfaces. Runtime reuses the carrier skin, animation and body.
const SLOTS = ["Skin","Teeth","EyeL","EyeR","EyeShell","Lashes","Cartilage","Hair","Eyebrows","Mustache"]

func _initialize():
 call_deferred("export_all")

func fail(reason:String):
 push_error(reason)
 quit(1)

func export_all():
 var args=OS.get_cmdline_user_args()
 var out=args[0].replace("\\","/")
 var base=load("res://actor.tscn").instantiate()
 var rig=base.get_node("CoolGuy/Skeleton3D") as Skeleton3D
 if rig.get_bone_count()!=80:return fail("Expected carrier rig")
 for i in range(1,args.size()):
  var token=args[i]
  if not token.is_valid_identifier():return fail("Bad actor name")
  var path=out+"/"+token+".scn"
  if FileAccess.file_exists(path):return fail("Refuse to overwrite an export")
  var packed=load("res://actors/"+token+"/actor.tscn") as PackedScene
  if not packed:return fail("Missing actor "+token)
  var model=packed.instantiate()
  var source=model.get_node("CoolGuy/Skeleton3D") as Skeleton3D
  var root=Node3D.new()
  root.name="Variant"
  var anchor=Node3D.new()
  anchor.name="CoolGuy"
  root.add_child(anchor)
  anchor.owner=root
  var skeleton=Skeleton3D.new()
  skeleton.name="Skeleton3D"
  anchor.add_child(skeleton)
  skeleton.owner=root
  if source.get_bone_count()!=rig.get_bone_count():return fail("Changed joint count")
  for b in 80:
   if source.get_bone_name(b)!=rig.get_bone_name(b) or source.get_bone_parent(b)!=rig.get_bone_parent(b) or not source.get_bone_rest(b).is_equal_approx(rig.get_bone_rest(b)):
    return fail("Changed skeleton")
   skeleton.add_bone(source.get_bone_name(b))
  for slot in SLOTS:
   var from=source.get_node(slot) as MeshInstance3D
   var carrier=rig.get_node(slot) as MeshInstance3D
   if not from or not carrier or from.mesh.get_surface_count()!=1:return fail("Unexpected surface "+slot)
   if from.skin.get_bind_count()!=carrier.skin.get_bind_count():return fail("Bind count")
   for b in from.skin.get_bind_count():
    if from.skin.get_bind_name(b)!=carrier.skin.get_bind_name(b) or not from.skin.get_bind_pose(b).is_equal_approx(carrier.skin.get_bind_pose(b)):
     return fail("Changed bind")
   var part=MeshInstance3D.new()
   part.name=slot
   part.mesh=from.mesh.duplicate()
   part.mesh.surface_set_material(0,null)
   skeleton.add_child(part)
   part.owner=root
  var result=PackedScene.new()
  if result.pack(root)!=OK or ResourceSaver.save(result,path,ResourceSaver.FLAG_BUNDLE_RESOURCES|ResourceSaver.FLAG_COMPRESS)!=OK:return fail("Save failed")
  if ResourceLoader.get_dependencies(path).size()!=0:return fail("Unexpected external mesh dependency")
  print("HEAD_OK ",token," ",FileAccess.get_file_as_bytes(path).size())
  root.free()
  model.free()
 base.free()
 quit(0)
