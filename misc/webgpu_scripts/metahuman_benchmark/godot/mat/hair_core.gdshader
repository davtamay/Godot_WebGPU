shader_type spatial;
render_mode cull_disabled, depth_draw_opaque, diffuse_burley, specular_schlick_ggx;

// The solid middle of the strands. No ALPHA_ANTIALIASING here: it would move the hair to
// the transparent pass, where every hidden layer of cards is lit. This way the depth
// prepass sorts it and each pixel is lit once. The soft edges are hair_fringe.gdshader,
// the material's next pass.
#include "hair.gdshaderinc"

void fragment() {
	vec4 s = texture(strands, UV);
	ALPHA = coverage(UV, s.r);
	ALPHA_SCISSOR_THRESHOLD = solid;
	ALBEDO = color * (1.0 - variation * (1.0 - s.g));
	NORMAL = normalize(NORMAL * (FRONT_FACING ? 1.0 : -1.0));
	ROUGHNESS = gloss;
	SPECULAR = 0.18 * smoothstep(0.1, 0.45, dot(NORMAL, VIEW));
	ANISOTROPY = 0.7;
}
