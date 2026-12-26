extends Node
## Turns him for a few seconds with one thing about his shadow changed, while the page keeps
## every frame and looks for shadows that blink. The page restarts for each change.

@onready var view: Node3D = get_parent()
@onready var body: Node3D = view.get_node("CoolGuy/Skeleton3D")


func _ready() -> void:
	set_process(false)
	if not OS.has_feature("web"):
		return
	var change := str(JavaScriptBridge.eval("window.coolguyShadowMode || ''", true))
	if change.is_empty():
		return
	match change:
		"lit per pixel":
			for part: String in ["Hair", "Eyebrows", "Lashes", "Mustache"]:
				(body.get_node(part) as MeshInstance3D).set_surface_override_material(0, load("res://mat/test/%s_pixel.tres" % part.to_lower()))
		"two shadows":
			(view.get_node("RimTeal") as Light3D).shadow_enabled = true
		"small map":
			get_viewport().positional_shadow_atlas_size = 2048
			get_viewport().set_positional_shadow_atlas_quadrant_subdiv(0, Viewport.SHADOW_ATLAS_QUADRANT_SUBDIV_4)
		"no hair shadow":
			(body.get_node("Hair") as MeshInstance3D).cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		"no shadow":
			(view.get_node("Key") as Light3D).shadow_enabled = false
	view.hold(0.35, 0.55)
	set_process(true)
	await get_tree().create_timer(3.0).timeout
	JavaScriptBridge.eval("window.coolguyShadowRecord(true)", true)
	await get_tree().create_timer(5.0).timeout
	JavaScriptBridge.eval("window.coolguyShadowRecord(false)", true)


func _process(_delta: float) -> void:
	view.hold(0.35 + 0.35 * sin(Time.get_ticks_msec() * 0.001), 0.55)
