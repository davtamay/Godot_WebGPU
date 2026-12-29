@tool
extends EditorPlugin

const Exporter = preload("exporter.gd")
const MENU := "Build streaming world from plan…"
var exporter: EditorExportPlugin
var picker: EditorFileDialog
var worker := Thread.new()

func _enter_tree() -> void:
	var icons := EditorInterface.get_editor_theme()
	add_custom_type("WorldStream3D","Node3D",preload("world.gd"),icons.get_icon("WorldEnvironment","EditorIcons"))
	add_custom_type("WorldStreamGate3D","Marker3D",preload("gate.gd"),icons.get_icon("Marker3D","EditorIcons"))
	exporter = Exporter.new()
	add_export_plugin(exporter)
	picker = EditorFileDialog.new()
	picker.file_mode = EditorFileDialog.FILE_MODE_OPEN_FILE
	picker.access = EditorFileDialog.ACCESS_RESOURCES
	picker.title = "Build a new world from a trusted plan using Python and Godot"
	picker.add_filter("*.json","World build plan")
	picker.file_selected.connect(_start_build)
	EditorInterface.get_base_control().add_child(picker)
	add_tool_menu_item(MENU,_pick)
	set_process(false)

func _pick() -> void:
	if not worker.is_started(): picker.popup_centered_ratio(0.65)

func _start_build(path: String) -> void:
	if worker.is_started(): return
	var python := "python" if OS.get_name() == "Windows" else "python3"
	var args := PackedStringArray(["-I","-B",ProjectSettings.globalize_path("res://addons/world_stream/bake.py"),
		ProjectSettings.globalize_path("res://"),ProjectSettings.globalize_path(path),OS.get_executable_path()])
	var error := worker.start(_execute_world_builder.bind(python,args))
	if error != OK:
		push_error("Unable to start streaming world builder")
		return
	print("Building streaming world from ",path)
	set_process(true)

static func _execute_world_builder(python: String, args: PackedStringArray) -> Dictionary:
	var output := []
	var result := OS.execute(python,args,output,true)
	return {"status":result,"log":"".join(output)}

func _process(_delta: float) -> void:
	# The editor may schedule one idle tick after entering the tree.
	if not worker.is_started():
		set_process(false)
		return
	if worker.is_alive(): return
	set_process(false)
	var result: Dictionary = worker.wait_to_finish()
	if result.status != 0:
		push_error("World build failed. Check Python 3 and the plan. ",result.log)
		return
	print(result.log)
	EditorInterface.get_resource_filesystem().scan()

func _exit_tree() -> void:
	if worker.is_started(): worker.wait_to_finish()
	remove_tool_menu_item(MENU)
	picker.queue_free()
	remove_export_plugin(exporter)
	remove_custom_type("WorldStreamGate3D")
	remove_custom_type("WorldStream3D")
