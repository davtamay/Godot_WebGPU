@tool
extends EditorPlugin


class Twice extends EditorExportPlugin:
	func _get_name() -> String:
		return "Twice"

	func _export_begin(_features: PackedStringArray, _debug: bool, _path: String, _flags: int) -> void:
		add_file("res://main.gd.remap", "[remap]\n\npath=\"res://main.gdc\"\n".to_utf8_buffer(), false)


var _exporter := Twice.new()


func _enter_tree() -> void:
	add_export_plugin(_exporter)


func _exit_tree() -> void:
	remove_export_plugin(_exporter)
