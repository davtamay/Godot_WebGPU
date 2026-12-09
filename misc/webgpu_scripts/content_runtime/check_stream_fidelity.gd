extends SceneTree
## Run against a generated world: --script FILE -- res://.../world.json PLAN.json
var compared := 0
var resource_pairs: Dictionary = {}
var failures: Array[String] = []

func clear_owners(node: Node) -> void:
	node.owner = null
	for child in node.get_children(): clear_owners(child)

func compare_value(a: Variant,b: Variant,path: String) -> void:
	if a is Resource and b is Resource:
		if a.get_class() != b.get_class(): failures.append(path+": resource type changed"); return
		if resource_pairs.has(a):
			if resource_pairs[a] != b: failures.append(path+": shared resource identity changed")
			return
		resource_pairs[a] = b
		if a is Script or a is Texture2D:
			if a.resource_path != b.resource_path: failures.append(path+": external asset changed")
			return
		compare_properties(a,b,path)
	elif a is Array and b is Array:
		if a.size() != b.size(): failures.append(path+": array size changed"); return
		for i in range(a.size()): compare_value(a[i],b[i],path+"/"+str(i))
	elif a is Dictionary and b is Dictionary:
		if a.size() != b.size(): failures.append(path+": dictionary size changed"); return
		for key in a:
			if not b.has(key): failures.append(path+": dictionary key missing"); continue
			compare_value(a[key],b[key],path+"/"+str(key))
	elif a != b:
		failures.append(path+": value changed")

func compare_properties(a: Object,b: Object,path: String) -> void:
	for property in a.get_property_list():
		var name_: String = property.name
		if not (property.usage & PROPERTY_USAGE_STORAGE) or name_ in ["owner","resource_path"]: continue
		compare_value(a.get(name_),b.get(name_),path+"/"+name_)

func compare_nodes(a: Node,b: Node,path: String) -> void:
	compared += 1
	if a.get_class() != b.get_class(): failures.append(path+": node type changed"); return
	if a.get_groups() != b.get_groups(): failures.append(path+": groups changed")
	compare_properties(a,b,path)
	if a.get_child_count() != b.get_child_count(): failures.append(path+": child count changed")
	for child in a.get_children():
		var other := b.get_node_or_null(NodePath(str(child.name)))
		if other == null: failures.append(path+"/"+str(child.name)+": missing"); continue
		compare_nodes(child,other,path+"/"+str(child.name))

func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	var world: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(args[0]))
	var plan: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(args[1]))
	for id in world.areas:
		var original: Node = load(plan.areas[id].scene).instantiate()
		var rebuilt: Node = load(world.areas[id].root).instantiate()
		for cell_id in world.areas[id].cells:
			var cell: Dictionary = world.cells[cell_id]
			var chunk: Node = load(cell.scene).instantiate()
			var parent: Node = rebuilt if cell.parent == "." else rebuilt.get_node(cell.parent)
			for node in chunk.get_children():
				clear_owners(node)
				chunk.remove_child(node)
				parent.add_child(node)
			chunk.free()
		compare_nodes(original,rebuilt,id)
		original.free()
		rebuilt.free()
	print("STREAM_FIDELITY ",JSON.stringify({"passed":failures.is_empty(),"nodes":compared,"resources":resource_pairs.size(),"failures":failures.slice(0,30)}))
	resource_pairs.clear()
	quit(0 if failures.is_empty() else 1)
