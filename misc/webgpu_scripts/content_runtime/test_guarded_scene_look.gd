extends SceneTree
## Copy this file and both helpers into the same directory in a debug project.
const Look = preload("guarded_scene_look.gd")
const Strip = preload("reflection_strip.gd")

func _initialize() -> void:
	call_deferred("_test")

func _test() -> void:
	quit(1)
	var atlas := Image.create(256, 64, false, Image.FORMAT_RGB8)
	for face in 4:
		atlas.fill_rect(Rect2i(face * 64, 0, 64, 64), Color(0.2 * face, 0.1 * face, 0.8))
	var bytes := atlas.get_data()
	assert(Strip.prepare(atlas, 1, 0.006) == null)
	assert(Strip.prepare(atlas, 0, 0.006, true) == null)
	assert(Strip.prepare(atlas, 1, NAN, true) == null)
	for step in [1, -1]:
		var baked: Image = Strip.prepare(atlas, step, 0.006, true)
		for f in 4:
			var edge := 64 * (f + 1) - 1
			var next := 64 * posmod(f + step, 4)
			assert(baked.get_pixel(edge, 12) == baked.get_pixel(next, 12))
			assert(baked.get_pixel(edge - 3, 12) == atlas.get_pixel(edge - 3, 12))
	assert(atlas.get_data() == bytes)
	atlas.generate_mipmaps()
	assert(Strip.prepare(atlas, 1, 0.006, true) == null)
	assert(Look.meter(0.1, 0.2, 1.0, 1.0, 0.5) == 0.0)
	assert(Look.meter(0.1, 0.2, 1.0, 2.0, 0.5) == 0.5)
	assert(Look.meter(0.1, 0.2, 1.0, 2.0, 0.51) == 0.0)
	assert(Look.fade_start(60, 0.32, 0.9, 3.34, 0.1, 0.01, 18) == 0.32)
	var fade := Look.fade_start(60, 0.32, 0.9, 3.34, 0.1, 0.01, 14)
	assert(is_equal_approx(fade, 0.2485))
	for i in 6001:
		var depth := i * 0.01
		var variation := 0.9 * (smoothstep(fade * 60, 60, depth + 0.334) - smoothstep(fade * 60, 60, depth))
		assert(variation <= 0.010001)
	var world := WorldEnvironment.new()
	var original := Environment.new()
	world.environment = original
	root.add_child(world)
	var actor := OmniLight3D.new()
	actor.light_cull_mask = 2
	root.add_child(actor)
	var look := Look.new()
	var settings := {"enabled": true, "fill_ratio": 1.15, "actor_mask": 2, "ev": 0.2}
	assert(not look.attach(world, {"enabled": true, "unknown": 1}))
	assert(not look.attach(world, {"enabled": true, "ev": NAN}))
	assert(not look.attach(world, {"enabled": true, "fill_ratio": 1.1, "actor_mask": 4}, actor))
	actor.shadow_enabled = true
	assert(not look.attach(world, settings, actor))
	actor.shadow_enabled = false
	if RenderingServer.get_current_rendering_method() in ["forward_plus", "mobile"]:
		assert(look.attach(world, settings, actor))
		assert(world.environment != original)
		assert(is_equal_approx(actor.light_energy, 1.15))
		assert(not Look.new().attach(world, settings, actor))
		look.restore()
		assert(world.environment == original and actor.light_energy == 1.0)
		assert(look.attach(world, settings, actor))
		var replacement := Environment.new()
		world.environment = replacement
		actor.light_energy = 0.73
		look.restore()
		assert(world.environment == replacement and is_equal_approx(actor.light_energy, 0.73))
	else:
		assert(not look.attach(world, settings, actor))
	print("Guarded look and reflection strip checks passed on ", RenderingServer.get_current_rendering_method())
	quit(0)
