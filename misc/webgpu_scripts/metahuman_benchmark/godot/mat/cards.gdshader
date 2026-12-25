shader_type spatial;
render_mode cull_disabled, depth_draw_opaque, diffuse_burley, specular_schlick_ggx;

// Hair cards. The map holds red = strand coverage, green = per-strand seed, blue = depth.
uniform sampler2D strands : filter_linear_mipmap_anisotropic, repeat_disable;
uniform vec3 color : source_color = vec3(0.8);
uniform float variation = 0.35;
uniform float density = 1.6;
uniform float cutoff = 0.33;
uniform float gloss : hint_range(0.0, 1.0) = 0.42;
uniform float backlight = 0.25;
uniform float map_size = 4096.0;

void fragment() {
	vec4 s = texture(strands, UV);
	// Thin strands fade out in the smaller mips; push coverage back up as they shrink.
	vec2 dx = dFdx(UV) * map_size;
	vec2 dy = dFdy(UV) * map_size;
	float mip = max(0.0, 0.5 * log2(max(dot(dx, dx), dot(dy, dy))));
	ALPHA = clamp(s.r * density * (1.0 + mip * 0.55), 0.0, 1.0);
	ALPHA_SCISSOR_THRESHOLD = cutoff;
	ALPHA_ANTIALIASING_EDGE = 0.25;
	ALPHA_TEXTURE_COORDINATE = UV * map_size;
	float shade = 1.0 - variation * (1.0 - s.g);
	ALBEDO = color * shade;
	NORMAL = normalize(NORMAL * (FRONT_FACING ? 1.0 : -1.0));
	ROUGHNESS = gloss;
	SPECULAR = 0.18;
	ANISOTROPY = 0.7;
	BACKLIGHT = color * backlight;
}
