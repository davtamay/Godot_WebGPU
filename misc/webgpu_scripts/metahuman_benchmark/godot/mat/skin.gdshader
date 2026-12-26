shader_type spatial;
render_mode cull_back;

// Skin that scatters light while it is being lit, so the frame needs no blur pass
// and no extra full-size images. Red light travels furthest under skin: where the
// surface curves within that distance it wraps past the edge of the light. Vertex
// colour red holds the curvature in 1/m, divided by 200. Green holds which skin the
// coloured light behind him reaches: a baked shadow, for a light that casts none.
// Blue holds how open the skin is. Little direct light gets deep into an ear, whatever
// the shadow maps say, so what they still flip there hardly shows.
//
// Phone GPUs pass at most 16 values between shader stages and Godot needs 15 here, so
// this shader passes none of its own: both reach light() through BACKLIGHT, which a
// custom light() is free to use.
uniform sampler2D albedo_map : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D roughness_map : hint_roughness_r, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D normal_map : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform float roughness_scale = 0.92;
uniform float normal_scale = 0.9;
uniform float specular_level = 0.42;
// How far each colour travels under the skin, in millimetres.
uniform vec3 scatter_mm = vec3(7.0, 2.6, 1.3);
// How much of the pores each colour shows in full light. Where light only skims the skin
// they would turn into ridges, so there the scattered light evens them out.
uniform vec3 pore_contrast = vec3(0.55, 0.7, 0.8);

uniform float graze_start = -0.05;
uniform float graze_end = 0.35;

// Set in fragment(), so it costs no value between the stages.
varying vec3 smooth_normal;

// The jaw nearly touches the neck, and where the light only skims them their skin is closer
// to itself than one step of the shadow map: it would shadow itself in thin strips. In the
// shadow map both lie this far under the skin. Vertex colour alpha is 0 there.
uniform float shadow_inset = 0.006;

void vertex() {
	if (IN_SHADOW_PASS) {
		VERTEX -= NORMAL * (1.0 - COLOR.a) * shadow_inset;
	}
}

void fragment() {
	smooth_normal = normalize(NORMAL);
	BACKLIGHT = COLOR.rgb;
	ALBEDO = texture(albedo_map, UV).rgb;
	ROUGHNESS = texture(roughness_map, UV).r * roughness_scale;
	SPECULAR = specular_level;
	NORMAL_MAP = texture(normal_map, UV).rgb;
	NORMAL_MAP_DEPTH = normal_scale;
}

void light() {
	float facing = dot(NORMAL, LIGHT);
	vec3 wrap = min(BACKLIGHT.r * 0.2 * scatter_mm, vec3(0.6));
	vec3 spread = 1.0 + wrap;
	float skims = dot(smooth_normal, LIGHT);
	vec3 pores = pore_contrast * mix(0.12, 1.0, smoothstep(0.05, 0.6, skims));
	vec3 lit = max(mix(vec3(skims), vec3(facing), pores) + wrap, vec3(0.0)) / (spread * spread);
	// The light behind him is the only one this blue.
	float reaching = ATTENUATION * (LIGHT_COLOR.r < 0.5 * LIGHT_COLOR.b ? BACKLIGHT.g : 1.0) * mix(0.12, 1.0, BACKLIGHT.b);
	// Where the light in front barely grazes the skin its shadow map cannot tell skin from
	// what stands before it, and draws stripes. Let that light run out there instead.
	if (LIGHT_COLOR.r >= LIGHT_COLOR.b && LIGHT_COLOR.b > 0.8 * LIGHT_COLOR.r) {
		reaching *= smoothstep(graze_start, graze_end, skims);
	}
	DIFFUSE_LIGHT += lit * reaching * LIGHT_COLOR / PI;

	float n_l = max(facing, 0.0);
	if (n_l > 0.0) {
		vec3 h = normalize(LIGHT + VIEW);
		float n_h = clamp(dot(NORMAL, h), 0.0, 1.0);
		float n_v = max(dot(NORMAL, VIEW), 0.0001);
		float l_h = clamp(dot(LIGHT, h), 0.0, 1.0);
		float a = max(ROUGHNESS * ROUGHNESS, 0.002);
		float a2 = a * a;
		float d = (n_h * a2 - n_h) * n_h + 1.0;
		float distribution = a2 / (PI * d * d);
		float visibility = 0.5 / mix(2.0 * n_l * n_v, n_l + n_v, a);
		float f0 = 0.16 * specular_level * specular_level;
		float fresnel = f0 + (1.0 - f0) * pow(1.0 - l_h, 5.0);
		SPECULAR_LIGHT += distribution * visibility * fresnel * n_l * reaching * LIGHT_COLOR * SPECULAR_AMOUNT;
	}
}
