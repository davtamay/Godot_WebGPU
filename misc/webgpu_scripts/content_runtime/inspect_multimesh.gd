extends SceneTree
## Offline only. Collect static 3D MultiMesh instances from a trusted packed scene.
## Use the resulting snapshot to estimate potential geometry savings before GPU work.

func _initialize() -> void:
	call_deferred("inspect")

func box_data(box: AABB) -> Array:
	var c := box.get_center()
	var h := box.size * 0.5
	return [c.x,c.y,c.z,h.x,h.y,h.z]

func inspect() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() < 3:
		push_error("Pass output JSON, scene path and one or more trusted pack paths.")
		quit(1)
		return
	for i in range(2,args.size()):
		if not ProjectSettings.load_resource_pack(args[i],false):
			push_error("Cannot mount input")
			quit(1)
			return
	var scene := load(args[1]) as PackedScene
	if scene == null:
		quit(1)
		return
	var world := scene.instantiate()
	root.add_child(world)
	var transforms: Dictionary = JSON.parse_string(FileAccess.get_file_as_string("res://transforms.json"))
	var groups := []
	var skipped := []
	for node: MultiMeshInstance3D in world.find_children("*","MultiMeshInstance3D",true,false):
		var mm := node.multimesh
		if mm == null or mm.mesh == null or mm.transform_format != MultiMesh.TRANSFORM_3D or not node.is_visible_in_tree():
			skipped.append(String(node.name))
			continue
		var count := mm.visible_instance_count if mm.visible_instance_count >= 0 else mm.instance_count
		if count == 0: continue
		var mesh := mm.mesh
		var triangles := []
		var indexed := []
		for i in mesh.get_surface_count():
			var arrays := mesh.surface_get_arrays(i)
			if not mesh is ArrayMesh or mesh.surface_get_primitive_type(i) != Mesh.PRIMITIVE_TRIANGLES:
				triangles.clear()
				break
			var idx = arrays[Mesh.ARRAY_INDEX]
			var has_index: bool = idx != null and idx.size() > 0
			var size: int = idx.size() if has_index else arrays[Mesh.ARRAY_VERTEX].size()
			triangles.append(int(size/3))
			indexed.append(has_index)
		if triangles.is_empty():
			skipped.append(String(node.name))
			continue
		var id: String = mm.resource_path.get_slice("::",1)
		if not transforms.has(id) or transforms[id].size()!=mm.instance_count*12:
			push_error("Unresolved instance key "+mm.resource_path+" / "+mm.resource_scene_unique_id)
			quit(1)
			return
		var data: Array = transforms[id]
		var bounds := []
		var total := AABB()
		for i in count:
			var j:=i*12
			var basis := Basis(Vector3(data[j],data[j+4],data[j+8]),Vector3(data[j+1],data[j+5],data[j+9]),Vector3(data[j+2],data[j+6],data[j+10]))
			var transform := node.global_transform * Transform3D(basis, Vector3(data[j+3],data[j+7],data[j+11]))
			var box: AABB = transform * mesh.get_aabb()
			if not box.is_finite() or box.size.length_squared() == 0:
				push_error("Invalid instance bounds")
				quit(1)
				return
			total = box if i==0 else total.merge(box)
			bounds.append(box_data(box))
		var reported: AABB = node.global_transform * (node.custom_aabb if node.custom_aabb!=AABB() else mm.custom_aabb)
		var use_reported := reported.size.length_squared()>0 and reported.grow(.01).encloses(total)
		groups.append({"id":id, "children":node.get_child_count(), "identity":node.global_transform==Transform3D.IDENTITY,
			"node_box":node.custom_aabb!=AABB(), "dynamic":node.get_script()!=null or mm.visible_instance_count!=-1,
			"overrides":node.material_override!=null or node.material_overlay!=null or node.extra_cull_margin!=0 or node.ignore_occlusion_culling or node.visibility_parent!=NodePath(""),
			"layers":node.layers,"bias":node.lod_bias,"gi":node.gi_mode,
			"mesh":mesh.resource_path, "lod":mesh._get_surfaces().any(func(x):return x.has("lods")),
			"name":String(world.get_path_to(node)), "parent":box_data(reported if use_reported else total),
			"reported":use_reported,"shadow":node.cast_shadow,"colors":mm.use_colors,"custom":mm.use_custom_data,
			"range":node.visibility_range_begin!=0.0 or node.visibility_range_end!=0.0,
			"triangles":triangles,"indexed":indexed,"rows":bounds})
	var output := FileAccess.open(args[0],FileAccess.WRITE)
	output.store_string(JSON.stringify({"groups":groups,"skipped":skipped},"",true,true))
	output.close()
	world.free()
	print("MULTIMESH_AUDIT ",groups.size()," groups, ",skipped.size()," skipped")
	quit()
