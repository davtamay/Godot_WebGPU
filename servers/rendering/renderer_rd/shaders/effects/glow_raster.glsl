/* clang-format off */
#[vertex]

#version 450

#VERSION_DEFINES

/* clang-format on */

void main() {
	vec2 vertex_base;
	if (gl_VertexIndex == 0) {
		vertex_base = vec2(-1.0, -1.0);
	} else if (gl_VertexIndex == 1) {
		vertex_base = vec2(-1.0, 3.0);
	} else {
		vertex_base = vec2(3.0, -1.0);
	}
	gl_Position = vec4(vertex_base, 0.0, 1.0);
}

/* clang-format off */
#[fragment]

#version 450

#VERSION_DEFINES

/* clang-format on */

// The glow mode of copy.glsl as two render passes, with the same taps, weights
// and edge handling. Keep both in sync.

#define FLAG_GLOW_FIRST_PASS (1 << 0)

layout(push_constant, std430) uniform Params {
	ivec2 size;
	uint flags;
	float glow_strength;

	float glow_bloom;
	float glow_hdr_threshold;
	float glow_hdr_scale;
	float glow_exposure;

	float glow_luminance_cap;
	float pad[3];
}
params;

layout(set = 0, binding = 0) uniform sampler2D source_color;

layout(location = 0) out vec4 frag_color;

const float kernel[5] = float[](0.2024, 0.1790, 0.1240, 0.0672, 0.0285);

// The compute shader fetches quads of 2x2 destination texels and clamps their
// first texel, so past an edge the last two texels alternate.
vec2 sample_position(ivec2 p_texel) {
	ivec2 odd = p_texel & ivec2(1);
	return clamp(vec2(p_texel - odd) + 0.5, vec2(0.5), vec2(params.size) - 1.5) + vec2(odd);
}

vec3 firefly_weights() {
	// Tonemap initial samples to reduce weight of fireflies: https://graphicrants.blogspot.com/2013/12/tone-mapping.html
	return vec3(0.299, 0.587, 0.114) / max(params.glow_luminance_cap, 6.0);
}

#ifdef MODE_HORIZONTAL
vec4 fetch(ivec2 p_texel) {
	vec4 color = textureLod(source_color, sample_position(p_texel) / vec2(params.size), 0.0);
	if (bool(params.flags & FLAG_GLOW_FIRST_PASS)) {
		color /= 1.0 + dot(color.rgb, firefly_weights());
	}
	return color;
}
#define AXIS ivec2(1, 0)
#else
vec4 fetch(ivec2 p_texel) {
	return texelFetch(source_color, ivec2(sample_position(p_texel)), 0);
}
#define AXIS ivec2(0, 1)
#endif

void main() {
	ivec2 pos = ivec2(gl_FragCoord.xy);

	vec4 color = fetch(pos) * kernel[0];
	color += (fetch(pos + AXIS) + fetch(pos - AXIS)) * kernel[1];
	color += (fetch(pos + AXIS * 2) + fetch(pos - AXIS * 2)) * kernel[2];
	color += (fetch(pos + AXIS * 3) + fetch(pos - AXIS * 3)) * kernel[3];
	color += (fetch(pos + AXIS * 4) + fetch(pos - AXIS * 4)) * kernel[4];

#ifdef MODE_VERTICAL
	if (bool(params.flags & FLAG_GLOW_FIRST_PASS)) {
		// Undo tonemap to restore range.
		color /= 1.0 - dot(color.rgb, firefly_weights());
	}

	color *= params.glow_strength;

	if (bool(params.flags & FLAG_GLOW_FIRST_PASS)) {
		color *= params.glow_exposure;

		float max_value = max(color.r, max(color.g, color.b));
		float feedback = max(smoothstep(params.glow_hdr_threshold, params.glow_hdr_threshold + params.glow_hdr_scale, max_value), params.glow_bloom);

		color = min(color * feedback, vec4(params.glow_luminance_cap));
	}
#endif

	frag_color = color;
}
