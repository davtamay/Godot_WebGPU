shader_type spatial;
render_mode cull_disabled, specular_disabled, diffuse_lambert;

#include "foliage_handoff.gdshaderinc"

uniform sampler2D needles : source_color, filter_linear_mipmap, repeat_disable;

uniform float blend_weight : hint_range(0.0, 1.0) = 1.0;

void fragment() {
    vec4 branch = texture(needles, UV);
    ALBEDO = branch.rgb;
    float coverage = foliage_handoff_alpha(UV, vec2(textureSize(needles, 0)), branch.a, 0.32,
            vec2(1.0, 0.50066), vec2(32.0, 64.0));
    // Preserve authored shadow and cutout while bounding the silhouette change.
    ALPHA = IN_SHADOW_PASS ? branch.a : mix(branch.a, coverage, blend_weight);
    ALPHA_SCISSOR_THRESHOLD = 0.32;
    ROUGHNESS = 1.0;
    EMISSION = branch.rgb * 0.15;
}

void light() {
    float nl = clamp(dot(NORMAL, LIGHT), -1.0, 1.0);
    float diffuse = max(nl, 0.0) + 0.28 * max(-nl, 0.0);
    DIFFUSE_LIGHT += LIGHT_COLOR * ATTENUATION * (diffuse * 0.318309886);
}
