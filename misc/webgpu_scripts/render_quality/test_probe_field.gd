extends SceneTree
## Headless checks. Keep the scripts together in a throwaway project.

const ProbeField = preload("baked_probe_field.gd")
const CameraLock = preload("reference_camera.gd")

var checks := 0
var failed := 0


func check(ok: bool, description: String) -> void:
	checks += 1
	if not ok:
		failed += 1
		push_error(description)


func _initialize() -> void:
	call_deferred("_run")


func _run() -> void:
	var field = ProbeField.new()
	var points := PackedVector3Array([Vector3.ZERO, Vector3.RIGHT, Vector3.UP, Vector3.BACK])
	var sh := PackedColorArray()
	for i in 4:
		for k in 9:
			sh.append(Color(i+1, i+1, i+1) * (k+1))
	var nodes := PackedFloat32Array([1.0, 0.0, 0.0, 0.5]).to_byte_array().to_int32_array()
	nodes.append_array(PackedInt32Array([-2147483648, -1]))
	var capture := {"points": points, "bounds": AABB(Vector3.ZERO, Vector3.ONE),
			"sh": sh, "tetrahedra": PackedInt32Array([0, 1, 2, 3]), "bsp": nodes}
	check(field.load_capture(capture), "Known tetrahedron")
	var p := Vector3(0.25, 0.25, 0.25)
	var hit: Dictionary = field.inspect(p)
	check(hit["weights"].is_equal_approx(Vector4.ONE * 0.25), "Barycentric coordinates")
	check(is_equal_approx(hit.dc, 2.5), "DC luminance")
	check(is_equal_approx(hit.sh[8].r, 22.5), "All nine SH coefficients")
	check(field.inspect(Vector3(0.9, 0, 0)).is_empty(), "Empty leaf")
	check(field.inspect(Vector3(0.4, 0.9, 0)).is_empty(), "Outside tetrahedron")
	check(field.inspect(Vector3.LEFT).is_empty(), "Outside bake")
	check(field.qualify(PackedVector3Array([p]), 2.1, 3.0), "Safe route")
	check(not field.qualify(PackedVector3Array([p, Vector3.ZERO]), 2.1, 3.0), "Dark point")
	check(not field.qualify(PackedVector3Array(), 0.1, 4.0), "Empty route")
	capture.bsp[5] = 0
	field.load_capture(capture)
	check(field.inspect(p).is_empty(), "BSP cycle")
	capture.bsp[5] = -1
	capture.tetrahedra[1] = 5
	field.load_capture(capture)
	check(field.inspect(p).is_empty(), "Out of range point")
	capture.tetrahedra[1] = 0
	field.load_capture(capture)
	check(field.inspect(p).is_empty(), "Degenerate tetrahedron")
	check(not field.load_capture({}) and field.inspect(p).is_empty(), "Reject stale data")
	var viewport := SubViewport.new()
	viewport.size = Vector2i(1600, 900)
	root.add_child(viewport)
	var cam := Camera3D.new()
	viewport.add_child(cam)
	cam.make_current()
	var route := [1, 2, -3, 1, 2, -4, 60]
	check(CameraLock.apply(cam, route, viewport.size), "Locked camera")
	var receipt := CameraLock.receipt(cam)
	check(is_equal_approx(receipt.vertical_fov, 60.0), "Vertical lens")
	check(absf(receipt.horizontal_fov - 91.49284) < 0.001, "Horizontal lens")
	check(not CameraLock.apply(cam, route, Vector2i(1200, 800)), "Wrong viewport")
	check(not CameraLock.apply(cam, [1,2,3,1,3,3,45], viewport.size), "Singular view")
	check(not CameraLock.apply(cam, [1,2,3,1,3,4,NAN], viewport.size), "NaN lens")
	print("checks ", checks, " failed ", failed)
	quit(1 if failed else 0)
