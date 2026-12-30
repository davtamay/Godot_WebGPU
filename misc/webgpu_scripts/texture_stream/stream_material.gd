extends RefCounted

# One lease per material slot. Keep the authored fallback on non-WebGPU builds.
# The owner calls poll() on the main thread and close() on zone retirement.
const FORMATS := {
	"rgba8unorm": Image.FORMAT_RGBA8,
	"bc3-rgba-unorm": Image.FORMAT_DXT5,
	"bc7-rgba-unorm": Image.FORMAT_BPTC_RGBA,
	"etc2-rgb8unorm": Image.FORMAT_ETC2_RGB8,
	"eac-rg11unorm": Image.FORMAT_ETC2_RG11,
	"etc2-rgba8unorm": Image.FORMAT_ETC2_RGBA8,
	"astc-4x4-unorm": Image.FORMAT_ASTC_4x4,
}

var _ticket
var _target: WeakRef
var _slot: BaseMaterial3D.TextureParam
var _original: Texture2D
var _bound: Texture2D
var _aliases := []
var tail_bytes := 0
var level := -1
var received := 0

func start(engine, pin: Dictionary, material: BaseMaterial3D, slot: BaseMaterial3D.TextureParam, budget: int = 33554432, resident_tail: bool = false) -> bool:
	close()
	if not OS.has_feature("web") or not engine or not is_instance_valid(material):
		return false
	if slot < 0 or slot >= BaseMaterial3D.TEXTURE_MAX or budget < 1:
		return false
	var options := pin.duplicate()
	options["residentTail"] = resident_tail
	_ticket = engine.streamWebGPUMaterial(JSON.stringify(options), budget)
	if not _ticket:
		return false
	_target = weakref(material)
	_slot = slot
	_original = material.get_texture(slot)
	_bound = _original
	received = 0
	return true

## Bind one verified ARM texture to all three standard-material inputs.
## Require a shared authored placeholder. Never merge unrelated slots.
func start_arm(engine, pin: Dictionary, material: StandardMaterial3D, budget: int = 33554432, resident_tail: bool = false) -> bool:
	close()
	if not is_instance_valid(material) or not material.ao_texture or material.ao_texture != material.roughness_texture or material.ao_texture != material.metallic_texture:
		return false
	if not start(engine, pin, material, BaseMaterial3D.TEXTURE_AMBIENT_OCCLUSION, budget, resident_tail):
		return false
	_aliases = [BaseMaterial3D.TEXTURE_ROUGHNESS, BaseMaterial3D.TEXTURE_METALLIC]
	return true

func _owned() -> bool:
	var target = _target.get_ref() if _target else null
	if not target or target.get_texture(_slot) != _bound:
		return false
	for alias in _aliases:
		if target.get_texture(alias) != _bound:
			return false
	return true

static func image_for(format: String, width: int, height: int, data: PackedByteArray) -> Image:
	var kind := format.trim_suffix("-srgb")
	if format == "eac-rg11unorm-srgb" or not FORMATS.has(kind) or width < 1 or height < 1 or maxi(width, height) > 8192:
		return null
	if kind != "rgba8unorm" and (width % 4 != 0 or height % 4 != 0):
		return null
	var w := width
	var h := height
	var stride := 8 if kind == "etc2-rgb8unorm" else 16
	var size := 0
	while true:
		size += w * h * 4 if kind == "rgba8unorm" else ((w + 3) >> 2) * ((h + 3) >> 2) * stride
		if w <= 1 and h <= 1:
			break
		w = maxi(1, w >> 1)
		h = maxi(1, h >> 1)
	if size != data.size():
		return null
	return Image.create_from_data(width, height, maxi(width, height) > 1, FORMATS[kind], data)

func poll() -> String:
	if not _ticket:
		return "closed"
	if not _owned() or not _ticket.alive():
		close()
		return "closed"
	var status := str(_ticket.status)
	if status != "ready":
		return status
	var format := str(_ticket.format)
	if format == "eac-rg11unorm" and _slot != BaseMaterial3D.TEXTURE_NORMAL:
		close()
		return "failed"
	if format.ends_with("-srgb") and _slot not in [BaseMaterial3D.TEXTURE_ALBEDO, BaseMaterial3D.TEXTURE_EMISSION]:
		close()
		return "failed"
	var data := JavaScriptBridge.js_buffer_to_packed_byte_array(_ticket.data)
	var image := image_for(format, int(_ticket.width), int(_ticket.height), data)
	if not image or image.is_empty():
		close()
		return "failed"
	var next := ImageTexture.create_from_image(image)
	if not next or not next.get_rid().is_valid() or not _owned():
		close()
		return "failed"
	var previous := _bound
	_bound = next
	var target = _target.get_ref()
	for slot in [_slot] + _aliases:
		if not is_instance_valid(target) or target.get_texture(slot) != previous:
			close()
			return "failed"
		target.set_texture(slot, next)
	if not _owned() or not _ticket.accept():
		close()
		return "failed"
	level = int(_ticket.level)
	received = int(_ticket.received)
	tail_bytes = int(_ticket.tailBytes)
	return "bound"

func refine() -> bool:
	return level > 0 and _ticket != null and _owned() and _ticket.next()

## Explicit hidden/reserved usage only. Keep full detail on visible surfaces.
func evict() -> bool:
	return level >= 0 and _ticket != null and _owned() and _ticket.evict()

func close() -> void:
	if _ticket:
		_ticket.close()
		_ticket = null
	var target = _target.get_ref() if _target else null
	if target and _bound != _original:
		for slot in [_slot] + _aliases:
			if is_instance_valid(target) and target.get_texture(slot) == _bound:
				target.set_texture(slot, _original)
	_aliases.clear()
	tail_bytes = 0
	_target = null
	_bound = null
	_original = null
	level = -1

func _notification(what: int) -> void:
	if what == NOTIFICATION_PREDELETE and _ticket:
		# Self is already being freed. Avoid dispatching instance methods.
		_ticket.close()
		var target = _target.get_ref() if _target else null
		if target and _bound != _original:
			for slot in [_slot] + _aliases:
				if is_instance_valid(target) and target.get_texture(slot) == _bound:
					target.set_texture(slot, _original)
