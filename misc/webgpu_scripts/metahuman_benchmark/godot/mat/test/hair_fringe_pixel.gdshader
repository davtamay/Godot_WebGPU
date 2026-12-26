shader_type spatial;
render_mode cull_disabled, depth_draw_never, diffuse_burley, specular_schlick_ggx, shadows_disabled;

// The soft edges of the strands that hair_core.gdshader drew, blended over them. Leaves
// before lighting wherever there is nothing to add.
#include "res://mat/hair.gdshaderinc"

void fragment() {
	vec4 s = texture(strands, UV);
	float cover = coverage(UV, s.r);
	if (cover < 0.06 || cover >= solid) {
		discard;
	}
	ALPHA = cover;
	ALBEDO = color * (1.0 - variation * (1.0 - s.g));
	NORMAL = normalize(NORMAL * (FRONT_FACING ? 1.0 : -1.0));
	ROUGHNESS = gloss;
	SPECULAR = 0.18 * smoothstep(0.1, 0.45, dot(NORMAL, VIEW));
	ANISOTROPY = 0.7;
}
