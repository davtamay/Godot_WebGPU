extends Node3D

# The WebGL fallback's scene for webgl-fallback-smoke.mjs: what is drawn once
# and kept (cached shadows, a probe and a viewport that update once), several
# light passes, transparency, instancing, an object that appears during play
# and a shader the driver rejects. Everything depends on the frame number
# only, so two runs must give the same images.

var n := 0
var once: SubViewport


func mat(c: Color, f := {}) -> StandardMaterial3D:
	var m := StandardMaterial3D.new()
	m.albedo_color = c
	for k in f:
		m.set(k, f[k])
	return m


func mesh(m: Mesh, p: Vector3, ma: Material, parent: Node = self) -> MeshInstance3D:
	var i := MeshInstance3D.new()
	i.mesh = m
	i.material_override = ma
	i.position = p
	parent.add_child(i)
	return i


func _ready() -> void:
	var cam := Camera3D.new()
	cam.position = Vector3(0, 3.2, 7)
	cam.rotation_degrees = Vector3(-20, 0, 0)
	add_child(cam)
	var env := Environment.new()
	env.background_mode = Environment.BG_SKY
	env.sky = Sky.new()
	env.sky.sky_material = ProceduralSkyMaterial.new()
	env.fog_enabled = true
	env.fog_density = 0.01
	var we := WorldEnvironment.new()
	we.environment = env
	add_child(we)
	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-50, 40, 0)
	sun.shadow_enabled = true
	add_child(sun)
	var omni := OmniLight3D.new()
	omni.position = Vector3(-2, 2.5, 1)
	omni.light_color = Color(1, 0.4, 0.2)
	omni.light_energy = 4
	omni.shadow_enabled = true
	add_child(omni)
	var spot := SpotLight3D.new()
	spot.position = Vector3(3, 4, 1)
	spot.rotation_degrees = Vector3(-80, 0, 0)
	spot.light_color = Color(0.3, 0.5, 1)
	spot.light_energy = 8
	spot.spot_range = 8
	spot.shadow_enabled = true
	add_child(spot)
	var plane := PlaneMesh.new()
	plane.size = Vector2(16, 16)
	mesh(plane, Vector3.ZERO, mat(Color(0.7, 0.7, 0.7)))
	mesh(BoxMesh.new(), Vector3(-2.5, 0.5, 0), mat(Color(0.8, 0.2, 0.2)))
	mesh(SphereMesh.new(), Vector3(0, 0.8, 0), mat(Color.WHITE, {"metallic": 1.0, "roughness": 0.05}))
	mesh(TorusMesh.new(), Vector3(2.8, 0.6, 0), mat(Color(0.2, 0.7, 0.3), {"rim_enabled": true, "clearcoat_enabled": true}))
	mesh(BoxMesh.new(), Vector3(1.4, 0.6, 1.6), mat(Color(0.2, 0.5, 1, 0.5), {"transparency": 1}))
	mesh(BoxMesh.new(), Vector3(-1.2, 0.6, 1.8), mat(Color(1, 1, 0.3, 0.6), {"transparency": 4}))
	mesh(QuadMesh.new(), Vector3(0, 2.2, -1), mat(Color(1, 0.5, 0), {"transparency": 1, "blend_mode": 1, "shading_mode": 0, "cull_mode": 2}))
	var mm := MultiMesh.new()
	mm.transform_format = MultiMesh.TRANSFORM_3D
	mm.use_colors = true
	mm.mesh = PrismMesh.new()
	mm.instance_count = 12
	for i in 12:
		mm.set_instance_transform(i, Transform3D(Basis().scaled(Vector3.ONE * 0.5), Vector3(i - 5.5, 0.25, -3)))
		mm.set_instance_color(i, Color.from_hsv(i / 12.0, 0.8, 1))
	var mi := MultiMeshInstance3D.new()
	mi.multimesh = mm
	mi.material_override = mat(Color.WHITE, {"vertex_color_use_as_albedo": true})
	add_child(mi)
	_add_repeated_draws()
	var probe := ReflectionProbe.new()
	probe.size = Vector3(10, 6, 10)
	probe.position.y = 1.5
	probe.update_mode = ReflectionProbe.UPDATE_ONCE
	add_child(probe)
	once = SubViewport.new()
	once.size = Vector2i(200, 150)
	once.own_world_3d = true
	once.render_target_update_mode = SubViewport.UPDATE_ONCE
	add_child(once)
	var c2 := Camera3D.new()
	c2.position.z = 2
	once.add_child(c2)
	var l2 := DirectionalLight3D.new()
	l2.rotation_degrees.x = -30
	once.add_child(l2)
	mesh(BoxMesh.new(), Vector3.ZERO, mat(Color(1, 0, 1), {"emission_enabled": true, "emission": Color(0.1, 0.2, 0)}), once).rotation_degrees = Vector3(20, 30, 0)
	var tr := TextureRect.new()
	tr.texture = once.get_texture()
	add_child(tr)


# Many draws of few shaders that differ in what is sent with each draw: bounds
# and UV range of compressed meshes, light layers, instance uniforms.
func _add_repeated_draws() -> void:
	var s := Shader.new()
	s.code = "shader_type spatial; instance uniform vec4 tint : source_color = vec4(1.0); void fragment() { ALBEDO = tint.rgb * vec3(fract(UV * 4.0), 0.5); }"
	var tinted := ShaderMaterial.new()
	tinted.shader = s
	var plain := mat(Color(0.5, 0.5, 0.5), {"uv1_scale": Vector3(2, 2, 2)})
	var shapes: Array[Mesh] = []
	for compressed in [true, false]:
		for size in [0.3, 0.5]:
			var box := BoxMesh.new()
			box.size = Vector3(size, size * 1.6, size)
			var arrays := box.get_mesh_arrays()
			var uvs: PackedVector2Array = arrays[Mesh.ARRAY_TEX_UV]
			for i in uvs.size():
				uvs[i] = uvs[i] * size * 5.0
			arrays[Mesh.ARRAY_TEX_UV] = uvs
			var m := ArrayMesh.new()
			m.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, arrays, [], {}, Mesh.ARRAY_FLAG_COMPRESS_ATTRIBUTES if compressed else 0)
			shapes.push_back(m)
	var red := OmniLight3D.new()
	red.position = Vector3(0, 1.5, 4)
	red.light_color = Color(1, 0, 0)
	red.light_energy = 3
	red.light_cull_mask = 2
	add_child(red)
	for i in 24:
		var use_tint := i % 3 != 0
		var o := mesh(shapes[(i * 5) % 4], Vector3((i % 12) * 0.45 - 2.5, 0.4 + (i / 12) * 0.9, 4), tinted if use_tint else plain)
		o.layers = 1 + i % 3
		if use_tint:
			o.set_instance_shader_parameter("tint", Color.from_hsv(i / 24.0, 0.9, 1))


func _process(_d: float) -> void:
	n += 1
	if n == 40: # Appears during play, with a shader of its own, next to lights that stand still.
		var s := Shader.new()
		s.code = "shader_type spatial; void vertex() { VERTEX += NORMAL * 0.1 * sin(VERTEX.y * 20.0); } void fragment() { ALBEDO = vec3(UV, 0.5); ROUGHNESS = 0.3; }"
		var sm := ShaderMaterial.new()
		sm.shader = s
		mesh(CapsuleMesh.new(), Vector3(-0.9, 1, -1.4), sm)
	if n == 60: # Passes Godot's own checks, fails in the driver.
		var s := Shader.new()
		s.code = "shader_type spatial; uniform float a[4000]; uniform float b[4000]; void fragment() { ALBEDO = vec3(a[int(UV.x * 3999.0)] + b[int(UV.y * 3999.0)]); }"
		var sm := ShaderMaterial.new()
		sm.shader = s
		mesh(BoxMesh.new(), Vector3(3.5, 0.5, 2.5), sm)
	if n in [1, 2, 3, 10, 39, 40, 41, 42, 59, 60, 61, 90]:
		var f := n
		await RenderingServer.frame_post_draw
		var img := get_viewport().get_texture().get_image()
		print("SHOT %d %s" % [f, Marshalls.raw_to_base64(img.save_png_to_buffer())])
	if n == 95:
		print("SHOT end")
