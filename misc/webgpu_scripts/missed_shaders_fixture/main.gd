# Four coloured squares, left to right, one per way a shader can reach the
# renderer without the export having seen it. missed-shaders-smoke.mjs checks
# the colour in the middle of each.
extends Node3D

# Put together at run time: the exporter bakes what resources use, and nothing
# here is a resource.
const SPATIAL := "shader_type spatial;\nrender_mode unshaded;\nvoid fragment() { ALBEDO = vec3(%s); }\n"
const CANVAS := "shader_type canvas_item;\nvoid fragment() { COLOR = vec4(1.0, 1.0, 0.0, 1.0); }\n"


func _ready() -> void:
	var camera := Camera3D.new()
	camera.projection = Camera3D.PROJECTION_ORTHOGONAL
	camera.size = 3.6
	camera.position = Vector3(0, 0, 5)
	add_child(camera)

	# A built-in material with a set of features no scene uses.
	var standard := StandardMaterial3D.new()
	standard.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	standard.cull_mode = BaseMaterial3D.CULL_DISABLED
	standard.grow = true
	standard.albedo_color = Color(1, 0, 0)
	_add_square(-2.4, standard)

	_add_square(-0.8, _shader_material(SPATIAL % "0.0, 1.0, 0.0"))

	# New code for a shader that is in use compiles later, when it is drawn.
	var changed := _shader_material(SPATIAL % "0.0, 1.0, 0.0")
	_add_square(0.8, changed)
	await get_tree().process_frame
	await get_tree().process_frame
	changed.shader.code = SPATIAL % "0.0, 0.0, 1.0"

	var rect := ColorRect.new()
	rect.material = _shader_material(CANVAS)
	rect.position = Vector2(510, 130)
	rect.size = Vector2(100, 100)
	add_child(rect)
	print("FIXTURE READY")


func _shader_material(code: String) -> ShaderMaterial:
	var material := ShaderMaterial.new()
	material.shader = Shader.new()
	material.shader.code = code
	return material


func _add_square(x: float, material: Material) -> void:
	var square := MeshInstance3D.new()
	square.mesh = QuadMesh.new()
	square.material_override = material
	square.position.x = x
	add_child(square)
