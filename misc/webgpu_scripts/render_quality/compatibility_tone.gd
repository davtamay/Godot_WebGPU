extends RefCounted
## Optional renderer-scoped SDR calibration. Call once at scene attachment.
## Optional neutral monotone curve applies separately to each display channel.
## Empty profiles opt out. The caller owns the WorldEnvironment, not the resource.

const KNOTS := [0, 4, 8, 12, 16, 24, 32, 48, 64, 80, 96, 112, 128, 160, 192, 224, 255]

static func valid(profile: Dictionary) -> bool:
	if profile.is_empty():
		return false
	for key in profile:
		if key not in ["ev", "curve", "ambient_compensation"]:
			return false
	var ev: Variant = profile.get("ev", 0.0)
	if typeof(ev) not in [TYPE_FLOAT, TYPE_INT] or not is_finite(float(ev)) or absf(float(ev)) > 3.0:
		return false
	var amount: Variant = profile.get("ambient_compensation", 0.0)
	if typeof(amount) not in [TYPE_FLOAT, TYPE_INT] or not is_finite(float(amount)) or amount < 0.0 or amount > 1.0:
		return false
	if not profile.has("curve"):
		return true
	var values: Variant = profile.curve
	if not values is Array or values.size() != KNOTS.size():
		return false
	var previous := -1
	for value in values:
		if typeof(value) not in [TYPE_INT, TYPE_FLOAT]:
			return false
		if not is_finite(float(value)) or value < 0 or value > 255 or int(value) != value:
			return false
		if int(value) <= previous:
			return false
		previous = int(value)
	return values.front() == 0 and values.back() == 255


static func make_curve(values: Array) -> GradientTexture1D:
	var offsets := PackedFloat32Array()
	var colors := PackedColorArray()
	for i in KNOTS.size():
		var code := float(values[i]) / 255.0
		colors.append(Color(code, code, code, 1.0))
		offsets.append(float(KNOTS[i]) / 255.0)
	var gradient := Gradient.new()
	gradient.interpolation_mode = Gradient.GRADIENT_INTERPOLATE_LINEAR
	gradient.interpolation_color_space = Gradient.GRADIENT_COLOR_SPACE_SRGB
	gradient.offsets = offsets
	gradient.colors = colors
	var texture := GradientTexture1D.new()
	texture.width = 256
	texture.gradient = gradient
	return texture


static func apply(host: WorldEnvironment, profile: Dictionary) -> bool:
	if RenderingServer.get_current_rendering_method() != "gl_compatibility":
		return false
	if not host or not host.environment or not valid(profile):
		return false
	var original := host.environment
	if original.adjustment_enabled or original.adjustment_color_correction:
		return false
	if original.has_meta(&"_compatibility_tone_applied"):
		return false
	# Shallow clone keeps sky and existing resources shared. Never mutate
	# the authored environment, lightmaps, materials or lighting nodes.
	var local := original.duplicate() as Environment
	var ev := float(profile.get("ev", 0.0))
	local.tonemap_exposure = original.tonemap_exposure * pow(2.0, ev)
	# Avoid double brightening moving actors lit by a constant ambient fill
	# as exposure lifts baked architecture. Retain at least the original
	# exposure times ambient energy for all positive lifts.
	if ev > 0 and original.ambient_light_source == Environment.AMBIENT_SOURCE_COLOR:
		var amount := float(profile.get("ambient_compensation", 0.0))
		local.ambient_light_energy = original.ambient_light_energy * pow(2.0, -ev * amount)
	if profile.has("curve"):
		local.adjustment_brightness = 1.0
		local.adjustment_contrast = 1.0
		local.adjustment_saturation = 1.0
		local.adjustment_color_correction = make_curve(profile.curve)
		local.adjustment_enabled = true
	local.set_meta(&"_compatibility_tone_applied", true)
	host.environment = local
	return true
