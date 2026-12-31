extends RefCounted
## Four equal square horizontal faces, no wrap padding. Match the clamped
## edge samples in linear light, keeping authored face interiors untouched.
## +Z,+X,-Z,-X with u increasing to the left in world space uses step -1.
## Bake in the editor. No per-frame allocations or readback.
static func prepare(src: Image, face_step: int, inset: float, enabled: bool = false) -> Image:
	if not enabled or not src or src.is_empty() or src.is_compressed() or src.has_mipmaps():
		return null
	var side := src.get_height()
	if src.get_format() != Image.FORMAT_RGB8 or side < 64 or side > 2048 or (side & (side - 1)) != 0:
		return null
	if src.get_width() != side * 4 or absi(face_step) != 1 or not is_finite(inset) or inset < 0.0 or inset > 0.02:
		return null
	var dst := src.duplicate() as Image
	var inner := ceili(float(side) * inset + 0.5)
	var ramp := maxi(inner, 2)
	for face in 4:
		var a := (face + 1) * side - 1
		var b := posmod(face + face_step, 4) * side
		for y in side:
			var ca := src.get_pixel(a - inner + 1, y).srgb_to_linear()
			var cb := src.get_pixel(b + inner - 1, y).srgb_to_linear()
			var seam := ca.lerp(cb, 0.5)
			for n in inner + ramp:
				var w := 1.0 - smoothstep(float(inner - 1), float(inner + ramp), float(n))
				var left := src.get_pixel(a - n, y).srgb_to_linear()
				var right := src.get_pixel(b + n, y).srgb_to_linear()
				dst.set_pixel(a - n, y, left.lerp(seam, w).linear_to_srgb())
				dst.set_pixel(b + n, y, right.lerp(seam, w).linear_to_srgb())
	return dst
