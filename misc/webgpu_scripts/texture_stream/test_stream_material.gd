extends SceneTree

const Binding = preload("stream_material.gd")
func _initialize() -> void:
	var cases := {"rgba8unorm":349524, "bc3-rgba-unorm":87408, "bc7-rgba-unorm":87408, "etc2-rgb8unorm":43704, "eac-rg11unorm":87408, "etc2-rgba8unorm":87408, "astc-4x4-unorm":87408}
	for fmt in cases:
		var data := PackedByteArray()
		data.resize(cases[fmt])
		var image := Binding.image_for(fmt, 256, 256, data)
		assert(image and image.get_mipmap_count() == 8 and image.get_data_size() == data.size())
		assert(image.get_format() == Binding.FORMATS[fmt])
		assert((Binding.image_for(fmt + "-srgb", 256, 256, data) != null) == (fmt != "eac-rg11unorm"))
		assert(Binding.image_for(fmt, 256, 256, data.slice(1)) == null)
		assert(Binding.image_for(fmt, 0, 256, data) == null)
		assert(Binding.image_for("unknown", 256, 256, data) == null)
	var material := StandardMaterial3D.new()
	var slot := BaseMaterial3D.TEXTURE_ALBEDO
	var original := GradientTexture1D.new()
	var preview := ImageTexture.new()
	var replacement := GradientTexture1D.new()
	var binding = Binding.new()
	material.albedo_texture = original
	assert(not binding.start(null, {}, material, slot))
	assert(material.albedo_texture == original)
	for replace in [false,true]:
		material.albedo_texture = preview
		binding._target = weakref(material)
		binding._slot = slot
		binding._original = original
		binding._bound = preview
		assert(binding._owned())
		if replace:
			material.albedo_texture = replacement
		binding.close()
		binding.close()
		assert(material.albedo_texture == (replacement if replace else original))
	material.ao_texture = preview
	material.metallic_texture = preview
	material.roughness_texture = preview
	binding._target = weakref(material)
	binding._slot = BaseMaterial3D.TEXTURE_AMBIENT_OCCLUSION
	binding._aliases = [BaseMaterial3D.TEXTURE_ROUGHNESS, BaseMaterial3D.TEXTURE_METALLIC]
	binding._original = original
	binding._bound = preview
	assert(binding._owned())
	material.roughness_texture = replacement
	assert(not binding._owned())
	binding.close()
	assert(material.ao_texture == original and material.metallic_texture == original and material.roughness_texture == replacement)
	print("PASS 7 Image chains, malformed inputs, native fallback, ARM replacement and restore")
	quit()
