@tool
extends EditorExportPlugin

const Plan = preload("plan.gd")
const OPTION := "world_stream/manifest"

func _get_name() -> String:
	return "GodotWorldStream"

func _get_export_options(_platform: EditorExportPlatform) -> Array[Dictionary]:
	return [{"option":{"name":OPTION,"type":TYPE_STRING,"hint":PROPERTY_HINT_FILE,"hint_string":"*.json"},"default_value":""}]

func _get_export_option_warning(_platform: EditorExportPlatform, option: String) -> String:
	if option != OPTION: return ""
	var path := str(get_option(OPTION))
	if path.is_empty(): return ""
	return Plan.read(path,true).get("error","")

func _export_begin(_features: PackedStringArray, _debug: bool, _path: String, _flags: int) -> void:
	var path := str(get_option(OPTION))
	if path.is_empty(): return
	var result := Plan.read(path,true)
	if result.has("error"):
		get_export_platform().add_message(EditorExportPlatform.EXPORT_MESSAGE_ERROR,"World streaming",result.error)
		return
	add_file(Plan.packed_path(path),result.bytes,false)
	print("WORLD_STREAM_EXPORT ",path," cells=",result.data.cells.size()," bytes=",result.bytes.size())
