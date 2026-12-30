extends SceneTree
## Offline bridge for a trusted, static, unskinned ArrayMesh in an exported PCK.
## Dump the actual packed indices and decoded vertex attributes. Apply a generated
## replacement index level without repacking vertices or altering the original LOD.

func _initialize() -> void:
	call_deferred("run")

func gather(source: ArrayMesh, surface: int) -> Dictionary:
	var arrays := source.surface_get_arrays(surface)
	var verts := []
	var p: PackedVector3Array = arrays[Mesh.ARRAY_VERTEX]
	var n: PackedVector3Array = arrays[Mesh.ARRAY_NORMAL]
	var uv: PackedVector2Array = arrays[Mesh.ARRAY_TEX_UV]
	if n.size()!=p.size() or uv.size()!=p.size():return {}
	for i in p.size():
		verts.append([p[i].x,p[i].y,p[i].z,uv[i].x,uv[i].y,n[i].x,n[i].y,n[i].z])
	return {"vertices":verts,"indices":arrays[Mesh.ARRAY_INDEX],"surface":surface}

func run() -> void:
	var a := OS.get_cmdline_user_args()
	if a.size()<5:
		push_error("Use dump|apply resource_path surface output [policy] pack...")
		quit(1)
		return
	var apply := a[0]=="apply"
	if (apply and a.size()<6) or not a[2].is_valid_int():
		quit(1)
		return
	for i in range(5 if apply else 4,a.size()):
		if not ProjectSettings.load_resource_pack(a[i],false):
			push_error("Cannot mount "+a[i])
			quit(1)
			return
	var source := load(a[1]) as ArrayMesh
	var id := a[2].to_int()
	if source==null or source.resource_local_to_scene or source.get_script()!=null or not source.get_meta_list().is_empty() or id<0 or id>=source.get_surface_count() or source.get_blend_shape_count()!=0 or source.shadow_mesh!=null or FileAccess.file_exists(a[3]):
		push_error("Invalid input or existing output")
		quit(1)
		return
	var surfaces := source._get_surfaces()
	var s: Dictionary = surfaces[id]
	if s.has("lods") or s.has("skin_data") or s.primitive!=Mesh.PRIMITIVE_TRIANGLES or s.vertex_count>=65536 or s.index_data.size()!=2*s.index_count:
		push_error("Need plain indexed u16 surface without existing levels")
		quit(1)
		return
	var info := gather(source,id)
	if info.is_empty():
		quit(1)
		return
	var raw := JSON.stringify(info,"",true,true)
	if a[0]=="dump":
		var f := FileAccess.open(a[3],FileAccess.WRITE)
		if f==null:
			quit(1)
			return
		f.store_string(raw)
		f.close()
		quit()
		return
	if not apply or a.size()<6:
		quit(1)
		return
	var plan: Dictionary=JSON.parse_string(FileAccess.get_file_as_string(a[4]))
	if plan.get("source","")!=raw.sha256_text() or plan.get("threshold",0)<=0 or plan.indices.size()>=s.index_count or plan.indices.is_empty() or plan.indices.size()%3!=0:
		push_error("Stale or invalid plan")
		quit(1)
		return
	var bytes := PackedByteArray()
	bytes.resize(plan.indices.size()*2)
	for i in plan.indices.size():
		var index=int(plan.indices[i])
		if index<0 or index>=s.vertex_count or index!=plan.indices[i]:
			quit(1)
			return
		bytes.encode_u16(i*2,index)
	s.lods=[float(plan.threshold),bytes]
	var target := ArrayMesh.new()
	target._set_surfaces(surfaces)
	target.custom_aabb=source.custom_aabb
	target.resource_name=source.resource_name
	target.resource_scene_unique_id=source.resource_scene_unique_id if not source.resource_scene_unique_id.is_empty() else "ArrayMesh_"+raw.sha256_text().left(8)
	if ResourceSaver.save(target,a[3],ResourceSaver.FLAG_COMPRESS)!=OK:
		quit(1)
		return
	var check := ResourceLoader.load(a[3],"ArrayMesh",ResourceLoader.CACHE_MODE_IGNORE) as ArrayMesh
	if check==null or check.get_surface_count()!=source.get_surface_count() or check.get_aabb()!=source.get_aabb():
		push_error("Invalid saved resource")
		quit(1)
		return
	var actual := check._get_surfaces()
	for i in actual.size():
		var row: Dictionary=actual[i]
		if i==id:
			if row.lods.size()!=2 or row.lods[1]!=bytes or not is_equal_approx(row.lods[0],plan.threshold):
				push_error("Level mismatch")
				quit(1)
				return
			row.erase("lods")
		var original: Dictionary=source._get_surfaces()[i]
		if original.has("material") and row.get("material")!=original.material:
			if not original.material is StandardMaterial3D or not row.get("material") is StandardMaterial3D:
				quit(1)
				return
			for property in original.material.get_property_list():
				if property.usage & PROPERTY_USAGE_STORAGE and row.material.get(property.name)!=original.material.get(property.name):
					push_error("Material changed "+property.name)
					quit(1)
					return
			row.material=original.material
		if row!=original:
			push_error("Source attributes, indices, material or surface changed")
			quit(1)
			return
	print("LOD verified ",s.index_count/3," -> ",plan.indices.size()/3)
	quit()
