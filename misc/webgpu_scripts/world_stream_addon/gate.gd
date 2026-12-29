@tool
extends Marker3D
## A portal, lift or path junction can request one remote cell before travel.
@export var target_cell := "":
	set(value):
		target_cell = value
		update_configuration_warnings()
## Optional exact pipeline group in the matching web export. Empty disables preparation.
@export var pipeline_group := ""
@export_range(0.5,500.0,0.5,"suffix:m") var approach_distance := 18.0
@export_range(0.0,10.0,0.1,"suffix:s") var safety_seconds := 1.0

func _validate_property(property: Dictionary) -> void:
	if not Engine.is_editor_hint() or property.name != "target_cell": return
	if not is_inside_tree() or not get_parent().has_method("inspect_plan"): return
	var result: Dictionary = get_parent().inspect_plan()
	if result.has("error"): return
	var ids: Array = result.data.cells.keys()
	ids.sort()
	# Keep free-text entry for very large worlds.
	if ids.size() <= 256:
		property.hint = PROPERTY_HINT_ENUM_SUGGESTION
		property.hint_string = ",".join(ids)

func _get_configuration_warnings() -> PackedStringArray:
	if get_parent() == null or not get_parent().has_method("stream_metrics"):
		return ["Place the gate directly under WorldStream3D."]
	if target_cell.is_empty(): return ["Select a destination cell ID from world.json."]
	var result: Dictionary = get_parent().inspect_plan()
	if not result.has("error") and not result.data.cells.has(target_cell):
		return ["Unknown destination cell " + target_cell]
	return []

func deadline(position_world: Vector3, velocity: Vector3, transfer: float) -> float:
	var gap := global_position - position_world
	var distance := gap.length()
	if distance > approach_distance: return INF
	if distance <= 1.0: return 0.0
	var closing_speed := velocity.dot(gap / distance)
	if closing_speed < 0.1: return INF
	var eta := distance / closing_speed
	return eta if eta <= transfer + safety_seconds else INF
