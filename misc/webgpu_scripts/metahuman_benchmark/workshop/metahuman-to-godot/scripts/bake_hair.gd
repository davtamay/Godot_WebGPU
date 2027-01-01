extends SceneTree

func _initialize() -> void:
	for file in DirAccess.get_files_at("res://streams"):
		if not file.ends_with(".dat"):
			continue
		var f := FileAccess.open("res://streams/" + file, FileAccess.READ)
		var n := f.get_32()
		var count := f.get_32()
		var pos := f.get_buffer(n*12).to_float32_array()
		var norm := f.get_buffer(n*12).to_float32_array()
		var tangent := f.get_buffer(n*16).to_float32_array()
		var uv := f.get_buffer(n*8).to_float32_array()
		var idx := f.get_buffer(count*4).to_int32_array()
		var vx := PackedVector3Array()
		var vn := PackedVector3Array()
		var tex := PackedVector2Array()
		vx.resize(n)
		vn.resize(n)
		tex.resize(n)
		for i in n:
			vx[i] = Vector3(pos[3*i],pos[3*i+1],pos[3*i+2])
			vn[i] = Vector3(norm[3*i],norm[3*i+1],norm[3*i+2])
			tex[i] = Vector2(uv[2*i],uv[2*i+1])
		var a := []
		a.resize(Mesh.ARRAY_MAX)
		a[Mesh.ARRAY_VERTEX] = vx
		a[Mesh.ARRAY_NORMAL] = vn
		a[Mesh.ARRAY_TANGENT] = tangent
		a[Mesh.ARRAY_TEX_UV] = tex
		a[Mesh.ARRAY_INDEX] = idx
		var mesh := ArrayMesh.new()
		mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, a)
		var err := ResourceSaver.save(mesh,"res://hair/" + file.get_basename()+".res",ResourceSaver.FLAG_COMPRESS)
		if err != OK or mesh.get_surface_count()!=1:
			quit(1)
			return
		print(file, " ", n, " ", count/3)
	quit(0)
