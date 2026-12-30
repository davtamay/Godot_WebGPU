extends RefCounted
## Export-time admission only. Opt into each surface and explicit set of dead
## texture inputs after auditing every replacement shader and scene consumer.
## Work on a fresh mesh so Godot's resource cache keeps the original materials.
static func strip(mesh: ArrayMesh, removed: Dictionary) -> ArrayMesh:
	if not mesh or removed.is_empty() or mesh.get_blend_shape_count() or mesh.shadow_mesh or mesh.get_script():
		return null
	var surfaces := mesh._get_surfaces()
	for index in removed:
		if not index is int or index < 0 or index >= surfaces.size():
			return null
		var material := mesh.surface_get_material(index) as StandardMaterial3D
		if not material or material.next_pass or material.get_script():
			return null
		if not removed[index] is Array or removed[index].is_empty():
			return null
		var copied := material.duplicate() as StandardMaterial3D
		if not copied:
			return null
		copied.resource_scene_unique_id = "StandardMaterial3D_strip" + str(index)
		for slot in removed[index]:
			if not slot is int or slot < 0 or slot >= BaseMaterial3D.TEXTURE_MAX or not copied.get_texture(slot):
				return null
			copied.set_texture(slot, null)
		surfaces[index]["material"] = copied
	var result := mesh.duplicate() as ArrayMesh
	if not result:
		return null
	result.clear_surfaces()
	result._set_surfaces(surfaces)
	return result if matches(mesh, result, removed) else null

static func matches(src: ArrayMesh, candidate: ArrayMesh, removed: Dictionary) -> bool:
	if not candidate or src.get_surface_count() != candidate.get_surface_count() or src.custom_aabb != candidate.custom_aabb:
		return false
	var a := src._get_surfaces()
	var b := candidate._get_surfaces()
	for i in a.size():
		var ma := src.surface_get_material(i) as StandardMaterial3D
		var mb := candidate.surface_get_material(i) as StandardMaterial3D
		a[i].erase("material")
		b[i].erase("material")
		if a[i] != b[i] or not ma or not mb or ma.next_pass or mb.next_pass:
			return false
		for slot in BaseMaterial3D.TEXTURE_MAX:
			if slot in removed.get(i, []):
				if mb.get_texture(slot) or not ma.get_texture(slot):
					return false
			elif ma.get_texture(slot) != mb.get_texture(slot):
				return false
		if not removed.has(i):
			for prop in ma.get_property_list():
				if prop.usage & PROPERTY_USAGE_STORAGE and prop.name != "resource_scene_unique_id" and ma.get(prop.name) != mb.get(prop.name):
					return false
	return true
