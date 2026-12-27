extends Node3D
## Creates an engine class whose name is nowhere in the project, which only
## playing this scene can find.

const PARTS: Array[String] = ["Remote", "Transform3D"]


func _ready() -> void:
	var kind := "".join(PARTS)
	var node: Node = ClassDB.instantiate(kind)
	add_child(node)
