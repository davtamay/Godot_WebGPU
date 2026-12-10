extends BoxMesh
static var build_frames: Array[int] = []

func _create_mesh_array() -> Array:
	build_frames.append(Engine.get_process_frames())
	# Deliberately exceed the shared 1 ms budget with one indivisible resource.
	OS.delay_usec(1200)
	var arrays: Array = []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_VERTEX] = PackedVector3Array([Vector3.ZERO, Vector3.RIGHT, Vector3.UP])
	return arrays
