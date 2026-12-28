extends Node3D

const COUNTS := {
	"empty": 0, "identical": 10000, "unique": 10000, "moving": 10000,
	"churn": 100, "golf": 1, "cockpit": 1, "forest": 1000, "lights": 32, "particles": 10000,
}
var scene: String
var camera: Node3D
var movers: Array[MeshInstance3D] = []
var churn_material: StandardMaterial3D
var ball: MeshInstance3D
var rng := RandomNumberGenerator.new()
var targets: Array[Vector3] = []


func material(color: Color) -> StandardMaterial3D:
	var mat := StandardMaterial3D.new()
	mat.albedo_color = color
	mat.roughness = 0.7
	return mat


func spawn(mesh: Mesh, pos: Vector3, mat: Material = null) -> MeshInstance3D:
	var item := MeshInstance3D.new()
	item.mesh = mesh
	item.position = pos
	if mat:
		item.material_override = mat
	add_child(item)
	return item


func box(size: Vector3, pos: Vector3, color: Color) -> MeshInstance3D:
	var mesh := BoxMesh.new()
	mesh.size = size
	return spawn(mesh, pos, material(color))


func build(preset: String, count: int, seed_value: int, view: Node3D) -> void:
	camera = view
	scene = preset
	rng.seed = seed_value
	if scene == "empty":
		return
	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-48,-23,0)
	sun.light_energy = 1.7
	add_child(sun)
	match scene:
		"identical", "unique", "moving", "churn":
			var mesh := BoxMesh.new()
			var side := ceili(sqrt(count))
			var pitch := 4.6 / side
			mesh.size = Vector3.ONE * pitch * 0.8
			mesh.material = material(Color("429dd3"))
			for i in count:
				var offset := Vector3(i % side, floori(float(i) / side), 0)
				var pos := Vector3(-2.3, -2.3, -4.5) + (offset + Vector3(0.5, 0.5, 0)) * pitch
				var item := spawn(mesh, pos)
				if scene == "unique":
					item.material_override = material(Color.from_hsv(float(i)/count, 0.65, 1))
				elif scene == "moving":
					movers.append(item)
					targets.append(pos)
				elif scene == "churn" and i == 0:
					churn_material = material(Color.WHITE)
					item.material_override = churn_material
		"cockpit":
			box(Vector3(2, 0.65, 0.12), Vector3(0,-0.25,-1.15), Color("222831"))
			for i in 3:
				var x := (i - 1) * 0.61
				box(Vector3(0.54,0.37,0.03),Vector3(x,-0.23,-1.07),Color("07101a"))
				var label := Label3D.new()
				label.text = ["IAS\n132 KT","ALT\n3500 FT","HDG\n273°"][i]
				label.font_size = 72
				label.pixel_size = 0.0015
				label.position = Vector3(x,-0.23,-1.04)
				label.modulate = Color("96f5d2")
				add_child(label)
			for i in 14:
				box(Vector3(0.035,0.05,0.035),Vector3((i-6.5)*0.13,-0.49,-1.04),Color("e3ecf3"))
		"golf":
			box(Vector3(4,0.15,14),Vector3(0,-1.075,-6.5),Color("268453"))
			for x in [-2,2]:
				box(Vector3(0.15,0.4,14),Vector3(x,-0.85,-6.5),Color("dfbf99"))
			box(Vector3(0.035,1.25,0.035),Vector3(0,-0.375,-12),Color.WHITE)
			box(Vector3(0.55,0.31,0.015),Vector3(0.27,0.12,-12),Color.RED)
			var sphere := SphereMesh.new()
			sphere.radius = 0.08
			sphere.height = 0.16
			ball = spawn(sphere,Vector3(0,-0.92,-2), material(Color.WHITE))
		"forest":
			var canopy := CylinderMesh.new()
			canopy.radial_segments = 8
			canopy.top_radius = 0
			canopy.bottom_radius = 0.75
			canopy.height = 3
			canopy.material = material(Color("307c44"))
			var trunk := BoxMesh.new()
			trunk.size = Vector3(0.18,1.2,0.18)
			trunk.material = material(Color("a77344"))
			for i in count:
				var pos := Vector3(rng.randf_range(-24,24), -1.0, rng.randf_range(-55,-3))
				spawn(trunk, pos)
				spawn(canopy, pos + Vector3.UP * 1.9)
		"lights":
			box(Vector3(10,0.1,12),Vector3(0,-1,-5),Color.WHITE)
			for i in count:
				var light := OmniLight3D.new()
				light.position = Vector3(rng.randf_range(-4,4), -0.4, rng.randf_range(-10,-2))
				light.light_color = Color.from_hsv(rng.randf(),0.75,1)
				light.omni_range = 2.5
				add_child(light)
		"particles":
			# A deterministic instanced particle field with shader animation driven by frame number.
			var particles := MultiMeshInstance3D.new()
			var batch := MultiMesh.new()
			batch.transform_format = MultiMesh.TRANSFORM_3D
			batch.instance_count = count
			var quad := QuadMesh.new()
			quad.size = Vector2(0.04,0.04)
			var shader := Shader.new()
			shader.code = """
shader_type spatial;
render_mode unshaded, cull_disabled;
uniform float phase;
void vertex() {
	VERTEX.y += sin(phase + float(INSTANCE_ID)) * 0.4;
}
void fragment() {
	ALBEDO = vec3(0.25, 0.8, 1.0);
	ALPHA = 0.45;
}
"""
			var shader_material := ShaderMaterial.new()
			shader_material.shader = shader
			quad.material = shader_material
			batch.mesh = quad
			for i in count:
				var p := Vector3(rng.randf_range(-3,3),rng.randf_range(-2,2),rng.randf_range(-6,-2))
				batch.set_instance_transform(i,Transform3D(Basis.IDENTITY,p))
			particles.name = "Particles"
			particles.multimesh = batch
			add_child(particles)


func step(frame: int) -> void:
	var phase := frame * TAU / 360.0
	match scene:
		"moving":
			for i in movers.size():
				movers[i].position = targets[i] + Vector3.BACK * sin(phase + i * 0.03) * 0.23
		"churn":
			var image := Image.create(128,128,false,Image.FORMAT_RGBA8)
			image.fill(Color.from_hsv(fposmod(phase,1.0),0.9,1.0))
			churn_material.albedo_texture = ImageTexture.create_from_image(image)
		"golf":
			ball.position.z = -2.0 - 4.95 * (1.0 - cos(phase))
			if camera is XROrigin3D:
				return
			camera.position = Vector3(0.75*sin(phase),0.2,ball.position.z+2.3)
			camera.look_at(ball.position)
		"cockpit":
			if camera is XROrigin3D:
				return
			camera.position = Vector3(0.06*sin(phase), 0.025*sin(phase*2), 0)
			camera.rotation.y = 0.08*sin(phase)
		"particles":
			$Particles.multimesh.mesh.material.set_shader_parameter("phase",phase)
