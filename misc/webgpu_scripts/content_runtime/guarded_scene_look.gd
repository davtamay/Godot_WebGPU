extends RefCounted
## An opt-in, reversible restaging of existing resources. Never installs lights or changes pipelines.
## Ratios are relative to the authored values. Use a separate instance per scene.
var _host: WorldEnvironment
var _old: Environment
var _local: Environment
var _lamp: OmniLight3D
var _old_energy: float
var _new_energy: float
var _sun: DirectionalLight3D
var _old_fade: float
var _new_fade: float

## An exposure difference in stops, limited by a premeasured highlight ratio.
## Inputs are linear luminances from the same metering space, never sRGB codes.
static func meter(key: float, target: float, high: float, limit: float, bound: float) -> float:
	for value in [key, target, high, limit, bound]:
		if not is_finite(value) or value <= 0.0:
			return 0.0
	if high < key or bound > 0.5:
		return 0.0
	return clampf(log(minf(target / key, limit / high)) / log(2.0), -bound, bound)

## Keep fade continuous and wide enough that the maximum opacity step is bounded.
## Godot Mobile smoothstep has maximum derivative 1.5 across its transition.
## Preserve a fully shaded near band. Return the original value if infeasible.
static func fade_start(distance: float, start: float, opacity: float, speed: float, seconds: float, max_step: float, near_m: float) -> float:
	for value in [distance, start, opacity, speed, seconds, max_step, near_m]:
		if not is_finite(value) or value < 0.0:
			return start
	if distance <= 0.0 or start >= 1.0 or opacity > 1.0 or max_step <= 0.0 or seconds > 0.25:
		return start
	var candidate := minf(start, 1.0 - 1.5 * opacity * speed * seconds / (distance * max_step))
	return candidate if candidate * distance >= near_m else start

static func _allowed(host: WorldEnvironment) -> bool:
	if not is_instance_valid(host) or not host.is_inside_tree() or not host.environment:
		return false
	var vp := host.get_viewport()
	return vp and not vp.use_xr and RenderingServer.get_current_rendering_method() in ["mobile", "forward_plus"]

func attach(host: WorldEnvironment, settings: Dictionary, fill: OmniLight3D = null, sun: DirectionalLight3D = null) -> bool:
	if _old or not _allowed(host) or settings.get("enabled") != true or typeof(settings.get("enabled")) != TYPE_BOOL:
		return false
	for k in settings:
		if k not in ["enabled", "ev", "fill_ratio", "actor_mask", "fade_start"]:
			return false
	for k in ["ev", "fill_ratio", "fade_start"]:
		if settings.has(k) and (typeof(settings[k]) not in [TYPE_FLOAT, TYPE_INT] or not is_finite(settings[k])):
			return false
	var ev := float(settings.get("ev", 0.0))
	var ratio := float(settings.get("fill_ratio", 1.0))
	var source := host.environment
	if absf(ev) > 0.5 or ratio < 1.0 or ratio > 1.25 or source.tonemap_exposure <= 0.0 or source.has_meta(&"_guarded_scene_look"):
		return false
	if ratio != 1.0:
		var mask: Variant = settings.get("actor_mask")
		if typeof(mask) != TYPE_INT or mask <= 0 or (mask & (mask - 1)) != 0:
			return false
		if not is_instance_valid(fill) or not fill.is_inside_tree() or fill.get_viewport() != host.get_viewport():
			return false
		if fill.light_cull_mask != mask or fill.shadow_enabled or fill.light_negative or fill.light_energy <= 0.0 or fill.has_meta(&"_guarded_scene_look"):
			return false
	if settings.has("fade_start"):
		if not is_instance_valid(sun) or not sun.is_inside_tree() or sun.get_viewport() != host.get_viewport():
			return false
		if not sun.shadow_enabled or sun.directional_shadow_mode != DirectionalLight3D.SHADOW_ORTHOGONAL or sun.has_meta(&"_guarded_scene_look"):
			return false
		if settings.fade_start < 0.1 or settings.fade_start > sun.directional_shadow_fade_start:
			return false
	if ev == 0.0 and ratio == 1.0 and not settings.has("fade_start"):
		return false
	_host = host
	_old = source
	_local = source.duplicate(false)
	_local.set_meta(&"_guarded_scene_look", true)
	_local.tonemap_exposure = _old.tonemap_exposure * pow(2.0, ev)
	host.environment = _local
	if ratio != 1.0:
		_lamp = fill
		_old_energy = fill.light_energy
		fill.light_energy *= ratio
		_new_energy = fill.light_energy
		fill.set_meta(&"_guarded_scene_look", get_instance_id())
	if settings.has("fade_start"):
		_sun = sun
		_old_fade = sun.directional_shadow_fade_start
		sun.directional_shadow_fade_start = settings.fade_start
		_new_fade = sun.directional_shadow_fade_start
		sun.set_meta(&"_guarded_scene_look", get_instance_id())
	return true

## Call before switching to XR, and before handing the scene back to the author.
func restore() -> void:
	if is_instance_valid(_host) and _host.environment == _local:
		_host.environment = _old
	if is_instance_valid(_lamp) and _lamp.get_meta(&"_guarded_scene_look", 0) == get_instance_id():
		if _lamp.light_energy == _new_energy:
			_lamp.light_energy = _old_energy
		_lamp.remove_meta(&"_guarded_scene_look")
	if is_instance_valid(_sun) and _sun.get_meta(&"_guarded_scene_look", 0) == get_instance_id():
		if _sun.directional_shadow_fade_start == _new_fade:
			_sun.directional_shadow_fade_start = _old_fade
		_sun.remove_meta(&"_guarded_scene_look")
	_host = null
	_old = null
	_local = null
	_lamp = null
	_sun = null
