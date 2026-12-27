extends Node3D
## Warns, and lets cubes fall in random places all over the picture, which look
## the same in two runs only at the same time and with the same random numbers.

const DROPS := 60

var _drops: Array[MeshInstance3D] = []


func _ready() -> void:
	push_warning("A game may warn and still be shipped")
	randomize()
	for i in DROPS:
		var drop := MeshInstance3D.new()
		drop.mesh = ($Cube as MeshInstance3D).mesh
		drop.scale = Vector3.ONE * 0.12
		drop.position = Vector3(randf_range(-3.0, 3.0), randf_range(-2.0, 2.0), randf_range(-1.5, 0.5))
		add_child(drop)
		_drops.append(drop)


func _process(delta: float) -> void:
	for drop in _drops:
		# In every frame, so the number of frames has to be the same too.
		drop.position.x += randf_range(-0.02, 0.02)
		drop.position.y = wrapf(drop.position.y - delta * 2.0, -2.0, 2.0)


func _unhandled_key_input(event: InputEvent) -> void:
	if event.is_action_pressed("ui_accept"):
		get_tree().change_scene_to_file("res://level.tscn")
