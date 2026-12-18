# Invoked by test-shader.py in a temporary project with a hardware rendering device.
extends SceneTree
var rd: RenderingDevice
var samp: RID


func make_set(shader: RID, index: int, entries: Array) -> RID:
	var arr: Array[RDUniform] = []
	for i in entries.size():
		var u = RDUniform.new()
		u.binding = i
		if index == 0:
			u.uniform_type = RenderingDevice.UNIFORM_TYPE_SAMPLER_WITH_TEXTURE
			u.add_id(samp)
		else:
			u.uniform_type = RenderingDevice.UNIFORM_TYPE_IMAGE
		u.add_id(entries[i])
		arr.append(u)
	return rd.uniform_set_create(arr, shader, index)


func new_tex(w: int, h: int, data: PackedByteArray) -> RID:
	var desc = RDTextureFormat.new()
	desc.width = w
	desc.height = h
	if data.size():
		desc.texture_type = RenderingDevice.TEXTURE_TYPE_2D
		desc.format = RenderingDevice.DATA_FORMAT_R32_SFLOAT
		desc.usage_bits = RenderingDevice.TEXTURE_USAGE_SAMPLING_BIT
		return rd.texture_create(desc, RDTextureView.new(), [data])
	desc.texture_type = RenderingDevice.TEXTURE_TYPE_2D_ARRAY
	desc.array_layers = 4
	desc.format = RenderingDevice.DATA_FORMAT_R16_SFLOAT
	desc.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT | RenderingDevice.TEXTURE_USAGE_CAN_COPY_FROM_BIT | RenderingDevice.TEXTURE_USAGE_CAN_COPY_TO_BIT
	return rd.texture_create(desc, RDTextureView.new())


func check(shader: RID, pipeline: RID, c: Dictionary, driver: String):
	var w = int(c.w)
	var h = int(c.h)
	var x = (w + 1) >> 1
	var y = (h + 1) >> 1
	if c.mode == 3:
		x = x >> 1
		y = y >> 1
	var src = new_tex(w, h, FileAccess.get_file_as_bytes("res://in%d.bin" % int(c.input)))
	var outs = []
	for level in (5 if c.mode == 6 else 4):
		var texture = new_tex(x >> level, y >> level, PackedByteArray())
		outs.append(texture)
		rd.texture_clear(texture, Color(0.25, 0, 0), 0, 1, 0, 4)
	var sets = [make_set(shader, 0, [src]), make_set(shader, 1, [outs[0]]), make_set(shader, 2, outs.slice(1))]
	var p = PackedFloat32Array([1.0 / w, 1.0 / h, 5.0 if c.ortho else 1.125, 1.0, 0, 1.0, 0, 0]).to_byte_array()
	p.encode_u32(16, int(c.ortho))
	var cl = rd.compute_list_begin()
	rd.compute_list_bind_compute_pipeline(cl, pipeline)
	for i in 3:
		rd.compute_list_bind_uniform_set(cl, sets[i], i)
	rd.compute_list_set_push_constant(cl, p, p.size())
	rd.compute_list_dispatch(cl, (x + 7) >> 3, (y + 7) >> 3, 1)
	rd.compute_list_end()
	rd.submit()
	rd.sync()
	var result = FileAccess.open("res://%s-%s.bin" % [driver, c.tag], FileAccess.WRITE)
	for t in outs:
		for layer in 4:
			result.store_buffer(rd.texture_get_data(t, layer))
	result.close()
	for t in sets + outs + [src]:
		rd.free_rid(t)


func _initialize():
	var shader_file = OS.get_cmdline_user_args()[0]
	var driver = RenderingServer.get_current_rendering_driver_name()
	rd = RenderingServer.create_local_rendering_device()
	if not rd:
		printerr("Missing local device")
		quit(1)
		return
	print("PROBE ", driver, " ", rd.get_device_name())
	var state = RDSamplerState.new()
	state.mag_filter = RenderingDevice.SAMPLER_FILTER_LINEAR
	state.min_filter = RenderingDevice.SAMPLER_FILTER_LINEAR
	state.repeat_u = RenderingDevice.SAMPLER_REPEAT_MODE_CLAMP_TO_EDGE
	state.repeat_v = RenderingDevice.SAMPLER_REPEAT_MODE_CLAMP_TO_EDGE
	samp = rd.sampler_create(state)
	var cases = JSON.parse_string(FileAccess.get_file_as_string("res://cases.json"))
	var source = FileAccess.get_file_as_string(shader_file)
	for mode in [2, 3, 6]:
		var s = RDShaderSource.new()
		var defs = "#define GENERATE_MIPS\n"
		if mode == 3:
			defs += "#define USE_HALF_SIZE\n"
		if mode == 6:
			defs += "#define GENERATE_FULL_MIPS\n"
		s.source_compute = source.replace("#[compute]", "").replace("#VERSION_DEFINES", defs)
		var spirv = rd.shader_compile_spirv_from_source(s, false)
		if spirv.compile_error_compute:
			printerr(spirv.compile_error_compute)
			quit(1)
			return
		var shader = rd.shader_create_from_spirv(spirv)
		var pipeline = rd.compute_pipeline_create(shader)
		for c in cases:
			if int(c.mode) == mode:
				check(shader, pipeline, c, driver)
		rd.free_rid(pipeline)
		rd.free_rid(shader)
		print("PASS ", driver, " ", mode)
	rd.free_rid(samp)
	rd.free()
	quit(0)
