@tool
extends RefCounted

static func packed_path(path: String) -> String:
	return "res://_world_stream/" + path.sha256_text() + ".bin"

static func local_path(path: Variant, suffix: String) -> bool:
	return path is String and path.begins_with("res://") and path.ends_with(suffix) and not path.contains("\\") and path.simplify_path() == path and not path.contains("..")

static func read(path: String, authoring := false) -> Dictionary:
	if not local_path(path,".json"): return {"error":"Select a project-local world.json."}
	var file := packed_path(path)
	if authoring or not FileAccess.file_exists(file): file = path
	if not FileAccess.file_exists(file): return {"error":"Missing world manifest " + path}
	var bytes := FileAccess.get_file_as_bytes(file)
	var json := JSON.new()
	if json.parse(bytes.get_string_from_utf8()) != OK:
		return {"error":"Invalid JSON in %s at line %d" % [path,json.get_error_line()]}
	var error := validate(json.data,authoring)
	if not error.is_empty(): return {"error":error}
	return {"bytes":bytes,"data":json.data}

static func validate(data: Variant, check_files: bool) -> String:
	if not data is Dictionary or data.get("version") != 1: return "Expected a version 1 world."
	for key in ["areas","cells","settings"]:
		if not data.get(key) is Dictionary: return "Missing dictionary " + key
	if data.areas.is_empty() or data.cells.is_empty(): return "World has no areas or cells."
	var settings: Dictionary = data.settings
	if not settings.get("index_native_lods",false) is bool: return "Invalid index_native_lods setting."
	var mode: Variant = settings.get("admission_mode","off")
	if mode not in ["off","time","bytes","combined"]: return "Invalid admission_mode."
	if mode in ["bytes","combined"] and not settings.has("upload_budget_bytes"): return "Expected upload_budget_bytes."
	for key in ["upload_budget_bytes","max_wait_frames"]:
		if not settings.has(key): continue
		var limit := 600 if key == "max_wait_frames" else 4294967296
		if not _whole(settings[key],1,limit): return "Invalid setting " + key
	for key in ["activation_distance","required_distance","camera_margin_degrees","camera_lookahead_seconds",
			"safety_seconds","lookahead_seconds","retention_seconds","retain_distance","frame_budget_ms",
			"nominal_speed","gpu_budget_bytes","pack_budget_bytes","max_prepared_cells"]:
		if not settings.has(key): continue
		var number: Variant = settings[key]
		if typeof(number) not in [TYPE_INT,TYPE_FLOAT] or not is_finite(number) or number < 0:
			return "Invalid setting " + key
		if key in ["frame_budget_ms","nominal_speed","max_prepared_cells"] and number <= 0:
			return "Expected a positive value for " + key
		if key == "max_prepared_cells" and floorf(number) != number: return "Expected a whole cell count."
	var bundles: Dictionary = {}
	if data.has("content"):
		if not data.content is Dictionary or not data.content.get("bundles") is Dictionary:
			return "Missing content bundle table."
		bundles = data.content.bundles
	var assigned := {}
	for area in data.areas:
		var region: Variant = data.areas[area]
		if not region is Dictionary or not region.get("cells") is Array or not local_path(region.get("root"),".tscn"):
			return "Invalid area " + area
		if check_files and not ResourceLoader.exists(region.root): return "Missing area root " + area
		for id in region.cells:
			if not id is String or id.is_empty() or assigned.has(id) or not data.cells.has(id):
				return "Unknown or repeated cell in " + area
			assigned[id] = area
	for id in data.cells:
		var cell: Variant = data.cells[id]
		if not cell is Dictionary or not assigned.has(id) or assigned[id] != cell.get("area"):
			return "Invalid area membership for " + id
		if cell.has("upload_bytes") and not _whole(cell.upload_bytes,0,4294967296): return "Invalid upload_bytes for " + id
		if cell.has("native_lod_meshes"):
			if not cell.native_lod_meshes is Array: return "Invalid LOD index for " + id
			for path in cell.native_lod_meshes:
				if not path is String or not path.begins_with("res://"): return "Invalid mesh path for " + id
		if not local_path(cell.get("scene"),".tscn") or not cell.get("parent") is String:
			return "Invalid cell scene or parent for " + id
		if cell.parent.is_empty() or cell.parent.contains("..") or cell.parent.contains(":") or cell.parent.begins_with("/"):
			return "Unsafe parent for " + id
		if check_files and not ResourceLoader.exists(cell.scene): return "Missing cell scene " + id
		if not cell.get("bundle") is String or cell.bundle.is_empty() or not cell.get("dependencies") is Array: return "Missing bundle for " + id
		if data.has("content") and not bundles.has(cell.bundle): return "Unknown scene bundle for " + id
		for dep in cell.dependencies:
			if not dep is String or dep.is_empty(): return "Invalid dependency for " + id
			if data.has("content") and not bundles.has(dep): return "Unknown dependency for " + id
		if not cell.get("bounds") is Array or cell.bounds.size() != 2: return "Missing bounds for " + id
		for point in cell.bounds:
			if not point is Array or point.size() != 3: return "Expected two 3D points for " + id
			for value in point:
				if typeof(value) not in [TYPE_FLOAT,TYPE_INT] or not is_finite(value): return "Invalid coordinate for " + id
		for axis in 3:
			if cell.bounds[0][axis] > cell.bounds[1][axis]: return "Reversed bounds for " + id
	return ""

static func _whole(number: Variant, low: int, high: int) -> bool:
	return typeof(number) in [TYPE_INT,TYPE_FLOAT] and is_finite(number) and number >= low and number <= high and floorf(number) == number
