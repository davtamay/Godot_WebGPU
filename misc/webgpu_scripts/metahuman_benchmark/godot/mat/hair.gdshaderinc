// What both hair passes share. The map holds red = strand coverage, green = per-strand
// seed, blue = depth.
uniform sampler2D strands : filter_linear_mipmap_anisotropic, repeat_disable;
uniform vec3 color : source_color = vec3(0.8);
uniform float variation = 0.35;
uniform float density = 1.6;
// Strands at least this dense are drawn solid and hide what is behind them.
uniform float solid : hint_range(0.0, 1.0) = 0.6;
uniform float gloss : hint_range(0.0, 1.0) = 0.42;
uniform float map_size = 2048.0;

float coverage(vec2 uv, float strand) {
	// Thin strands fade out in the smaller mips; push coverage back up as they shrink.
	vec2 dx = dFdx(uv) * map_size;
	vec2 dy = dFdy(uv) * map_size;
	float mip = max(0.0, 0.5 * log2(max(dot(dx, dx), dot(dy, dy))));
	return clamp(strand * density * (1.0 + mip * 0.55), 0.0, 1.0);
}
