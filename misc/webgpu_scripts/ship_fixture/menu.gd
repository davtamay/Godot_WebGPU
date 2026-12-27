extends Node3D


func _ready() -> void:
	push_warning("A game may warn and still be shipped")


func _unhandled_key_input(event: InputEvent) -> void:
	if event.is_action_pressed("ui_accept"):
		get_tree().change_scene_to_file("res://level.tscn")
