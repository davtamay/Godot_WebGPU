extends Node3D

var tick := 0
var hold_until := 0
var force_refresh := false
var volume: LightmapGI
var actor: MeshInstance3D
var start_pos: Vector3
var probe: LightmapGIData

func _ready() -> void:
	Engine.max_fps = 60
	get_viewport().positional_shadow_atlas_size = 4096
	get_viewport().msaa_3d = Viewport.MSAA_4X
	for child in get_children():
		if child is SpotLight3D:
			child.shadow_caster_mask = 1
		if child is MeshInstance3D:
			child.gi_mode = GeometryInstance3D.GI_MODE_DYNAMIC
	actor = get_node("Caster35")
	actor.layers = 2
	start_pos = actor.position
	volume = LightmapGI.new()
	probe = LightmapGIData.new()
	var sh := PackedColorArray()
	for tint in [Color(1.3,.04,.05), Color(.06,.04,1.1), Color(.08,1.2,.06), Color(.4,.36,.02)]:
		sh.append(tint)
		for i in range(8):
			sh.append(Color(0,0,0,0))
	var points := PackedVector3Array([Vector3(-70,-35,-60), Vector3(200,-35,-60), Vector3(-70,200,-60), Vector3(-70,-35,200)])
	probe.set("probe_data", {"bounds": AABB(Vector3(-30,-10,-45),Vector3(60,40,60)), "interior": true,
		"points":points, "sh":sh, "tetrahedra":PackedInt32Array([0,1,2,3]),
		"bsp":PackedInt32Array([1065353216,0,0,0,-1,-1]),"baked_exposure":1.0})
	volume.light_data = probe
	add_child(volume)
	print("LIGHT703 INIT ", RenderingServer.get_current_rendering_method(), " ", probe.get("probe_data")["sh"].size())

func _process(_dt:float) -> void:
	if force_refresh and tick >= 300:
		for child in get_children():
			if child is SpotLight3D:
				child.shadow_caster_mask = 1
				child.shadow_caster_mask = 3
	if hold_until:
		if int(JavaScriptBridge.eval("window.release703||0", true)) < hold_until:
			return
		hold_until = 0
	tick += 1
	if tick >= 50 and tick <= 139:
		actor.position = start_pos + Vector3(.4 * sin(tick*.15),0,0)
	if tick == 95:
		actor.layers = 1
	if tick == 140:
		actor.position = start_pos
		actor.layers = 2
	if tick == 170:
		remove_child(volume)
	if tick == 200:
		add_child(volume)
	if tick == 241:
		actor.visibility_range_end = 36
		actor.visibility_range_end_margin = 18
		actor.visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_SELF
	if tick == 271:
		actor.visibility_range_fade_mode = GeometryInstance3D.VISIBILITY_RANGE_FADE_DISABLED
		actor.visibility_range_end = 0
	if tick == 300:
		force_refresh = bool(JavaScriptBridge.eval("!!window.force703", true))
		for child in get_children():
			if child is SpotLight3D:
				child.light_cull_mask = 1
				child.shadow_caster_mask = 3
	if tick >= 330 and tick < 380:
		actor.position = start_pos + Vector3(1.2*sin(tick*.25),0,0)
	if tick == 380:
		actor.visibility_range_end = 10
		actor.visibility_range_end_margin = 0
	if tick == 410:
		actor.visibility_range_end = 0
		actor.position = start_pos
	if tick in [48,91,134,166,197,239,268,299,324,360,400,435]:
		hold_until = tick
		print("LIGHT703 STEP ",tick," ",RenderingServer.get_rendering_info(RenderingServer.RENDERING_INFO_TOTAL_DRAW_CALLS_IN_FRAME))
