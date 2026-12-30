extends SceneTree
## Compute conservative world bounds from the real resource geometry, once at build time.
var measured := 0
var index_lods := false
var known_lods := {}
var cell_lods := {}

func index_mesh(mesh: ArrayMesh) -> void:
	var path := mesh.resource_path
	if not path.begins_with("res://"): return
	if not known_lods.has(path):
		known_lods[path] = false
		# This is an offline headless scan. Discard the temporary surface
		# arrays before proceeding to the next distinct mesh.
		for surface in mesh._get_surfaces():
			if not surface.get("lods",[]).is_empty():
				known_lods[path] = true
				break
	if known_lods[path]: cell_lods[path] = true

func collect(node: Node, transform: Transform3D, boxes: Array[AABB]) -> void:
	if node is Node3D: transform = transform * node.transform
	var box := AABB()
	var present := false
	if node is MeshInstance3D and node.mesh != null:
		if index_lods and node.mesh is ArrayMesh: index_mesh(node.mesh)
		box = node.mesh.get_aabb()
		present = true
	elif node is CollisionShape3D and node.shape != null:
		box = node.shape.get_debug_mesh().get_aabb()
		present = true
	elif node is GPUParticles3D:
		box = node.visibility_aabb
		present = true
	elif node is OmniLight3D or node is SpotLight3D:
		var radius: float = node.omni_range if node is OmniLight3D else node.spot_range
		box = AABB(-Vector3.ONE*radius,Vector3.ONE*radius*2)
		present = true
	elif node is Label3D:
		# Text geometry may not yet be generated outside the scene tree.
		box = AABB(Vector3(-3,-2,-1),Vector3(6,4,2))
		present = true
	if present: boxes.append(transform*box)
	for child in node.get_children(): collect(child,transform,boxes)

func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	var manifest_path: String = args[0]
	var world: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(manifest_path))
	index_lods = world.settings.get("index_native_lods",false)
	var plan: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(args[1]))
	for id in world.areas:
		var anchor: Node3D = load(world.areas[id].root).instantiate()
		for cell_id in world.areas[id].cells:
			var cell: Dictionary = world.cells[cell_id]
			if index_lods:
				cell_lods.clear()
				cell.native_lod_meshes = []
			if cell.parent in plan.areas[id].get("containers",[]): continue # Explicit movement envelope.
			var unit: Node = load(cell.scene).instantiate()
			var boxes: Array[AABB] = []
			collect(unit,anchor.transform,boxes)
			if index_lods: cell.native_lod_meshes = cell_lods.keys()
			if not boxes.is_empty():
				var combined: AABB = boxes[0]
				for box in boxes: combined = combined.merge(box)
				combined = combined.grow(1.5) # Skin/idle-animation and bounds tolerance.
				cell.bounds = [[combined.position.x,combined.position.y,combined.position.z],[combined.end.x,combined.end.y,combined.end.z]]
				measured += 1
			unit.free()
		anchor.free()
	world["bounds_source"]="authored geometry, lights, physics and declared dynamic envelopes"
	var file := FileAccess.open(manifest_path,FileAccess.WRITE)
	file.store_string(JSON.stringify(world,"  ")+"\n")
	file.close()
	print("STREAM_BOUNDS ",JSON.stringify({"measured":measured,"cells":world.cells.size()}))
	quit()
