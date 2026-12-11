extends Node3D

var pending_frames := 120
var phase := 0

func _ready() -> void:
	Engine.max_fps = 60
	get_viewport().positional_shadow_atlas_size = 4096
	get_viewport().msaa_3d = Viewport.MSAA_4X

func _process(_delta: float) -> void:
	# Dirty the atlas without changing light state or pixels, so each capture
	# exercises repeated regional clears, not only cached spotlight maps.
	for child in get_children():
		if child is SpotLight3D and child.shadow_enabled:
			child.shadow_enabled = true
	if pending_frames > 0:
		pending_frames -= 1
		if pending_frames == 0:
			print("SHADOW_FIXTURE_READY ", JSON.stringify({"phase": phase, "msaa": get_viewport().msaa_3d, "atlas": get_viewport().positional_shadow_atlas_size}))

func _unhandled_key_input(event: InputEvent) -> void:
	if not event is InputEventKey or not event.pressed or event.echo:
		return
	if event.keycode < KEY_1 or event.keycode > KEY_4:
		return
	phase = event.keycode - KEY_0
	match phase:
		1:
			$Camera.look_at_from_position(Vector3(-8, 9, 10), Vector3(0, 0, -10))
			$Spot3.position.x += 2.0
			$Caster17.position.y += 1.0
		2:
			get_viewport().positional_shadow_atlas_size = 2048
			get_viewport().msaa_3d = Viewport.MSAA_DISABLED
		3:
			get_viewport().positional_shadow_atlas_size = 4096
			get_viewport().msaa_3d = Viewport.MSAA_4X
			$Spot5.shadow_enabled = false
		4:
			$Spot5.shadow_enabled = true
			$Camera.look_at_from_position(Vector3(10, 13, 19), Vector3(0, 0, -12))
	pending_frames = 90
