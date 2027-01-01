// Head UV layout only. Use on skin before multiplying by cast_pigment.
// Isolate the crown and keep the two unrelated UV islands in the corners intact.
vec3 scalp_tint(vec3 base, vec2 uv) {
	float edge = abs(uv.x - 0.5) - min(0.450, 0.369 + 0.40 * uv.y);
	float crown = 1.0 - smoothstep(0.192, 0.218, uv.y);
	crown *= 1.0 - smoothstep(-0.008, 0.0, edge);
	// Restore only the excess neutral component in linear light. The color
	// direction is calibrated against the adjacent forehead on this atlas.
	float excess = max(0.0, base.b - 0.25 * base.r);
	return max(base + crown * excess * vec3(0.27, -0.68, -0.93), vec3(0.0));
}
