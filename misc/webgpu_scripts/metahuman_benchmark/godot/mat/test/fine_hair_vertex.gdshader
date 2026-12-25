shader_type spatial;
render_mode cull_disabled, depth_draw_never, diffuse_burley, specular_schlick_ggx, vertex_lighting;

// Fine hair (brows, lashes, moustache), blended so single hairs stay soft. The map holds red = strand coverage, green = per-strand seed, blue = depth.
uniform sampler2D strands : filter_linear_mipmap_anisotropic, repeat_disable;
uniform vec3 color : source_color = vec3(0.8);
uniform float variation = 0.35;
uniform float density = 1.6;
uniform float gloss : hint_range(0.0, 1.0) = 0.42;
uniform float backlight = 0.25;
uniform float map_size = 2048.0;

void fragment() {
	vec4 s = texture(strands, UV);
	// Thin strands fade out in the smaller mips; push coverage back up as they shrink.
	vec2 dx = dFdx(UV) * map_size;
	vec2 dy = dFdy(UV) * map_size;
	float mip = max(0.0, 0.5 * log2(max(dot(dx, dx), dot(dy, dy))));
	ALPHA = clamp(s.r * density * (1.0 + mip * 0.25), 0.0, 1.0);
	// Most of a card is empty. Leave before lighting it.
	if (ALPHA < 0.04) {
		discard;
	}
	float shade = 1.0 - variation * (1.0 - s.g);
	ALBEDO = color * shade;
	NORMAL = normalize(NORMAL * (FRONT_FACING ? 1.0 : -1.0));
	ROUGHNESS = gloss;
	SPECULAR = 0.15;
	ANISOTROPY = 0.7;
	BACKLIGHT = color * backlight;
}
