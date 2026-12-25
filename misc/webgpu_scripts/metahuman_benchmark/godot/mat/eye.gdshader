shader_type spatial;
render_mode cull_back;

// An eyeball in one draw: the iris lies behind the cornea and shifts as he turns, the
// upper lid shades the ball, and the cornea mirrors a soft studio light. The map shows the
// ball from the front, iris in the middle.
uniform sampler2D eye_map : source_color, filter_linear_mipmap_anisotropic, repeat_disable;
uniform float iris_radius = 0.137;
// Its size on the map.
uniform float map_iris_radius = 0.15;
uniform float pupil_radius = 0.042;
// How deep the iris lies, as a share of the map.
uniform float iris_depth = 0.035;
uniform vec3 iris_tint : source_color = vec3(0.86, 0.80, 0.80);
uniform vec3 white_tint : source_color = vec3(0.93, 0.89, 0.87);
uniform float lid_shade : hint_range(0.0, 1.0) = 0.7;
// Where the studio light stands, seen from his face, and how bright it mirrors.
uniform vec3 softbox_direction = vec3(0.53, 0.35, 0.77);
uniform float softbox_energy = 1.6;

void fragment() {
	vec3 n = normalize(NORMAL);
	vec3 t = normalize(TANGENT);
	vec3 b = normalize(BINORMAL);
	vec2 from_center = UV - 0.5;
	float r = length(from_center);

	// Refraction: look at the iris through the cornea.
	float inside = 1.0 - smoothstep(iris_radius * 0.8, iris_radius * 1.02, r);
	vec3 bent = refract(-VIEW, n, 1.0 / 1.376);
	vec2 shift = vec2(dot(bent, t), -dot(bent, b)) / max(-dot(bent, n), 0.3) * iris_depth * inside;
	vec2 iris_at = from_center + shift;
	float ri = length(iris_at);
	vec3 base = texture(eye_map, iris_at * map_iris_radius / iris_radius + 0.5).rgb;

	float iris = 1.0 - smoothstep(iris_radius * 0.90, iris_radius * 1.08, r);
	float ring = smoothstep(iris_radius * 0.82, iris_radius * 1.04, ri);
	float pupil = 1.0 - smoothstep(pupil_radius * 0.82, pupil_radius * 1.18, ri);
	// Light enters from above and gathers at the far side of the bowl.
	float bowl = 0.62 + 0.55 * clamp(0.5 + iris_at.y / iris_radius * 0.6, 0.0, 1.0);
	vec3 iris_color = base * iris_tint * bowl * (1.0 - 0.4 * ring);
	iris_color = mix(vec3(dot(iris_color, vec3(0.3, 0.55, 0.15))), iris_color, 0.72);
	iris_color = mix(iris_color, vec3(0.004), pupil);
	float around = smoothstep(iris_radius, 0.42, r);
	vec3 white = base * white_tint * (1.0 - 0.45 * around);
	vec3 surface = mix(white, iris_color, iris);

	// The upper lid and its lashes keep light off the top of the ball.
	float lid = smoothstep(0.02, -0.135, from_center.y) * lid_shade + 0.25 * smoothstep(0.10, 0.16, from_center.y);
	ALBEDO = surface * (1.0 - lid);
	ROUGHNESS = 0.07;
	SPECULAR = 0.5;

	// The cornea bulges: its normal leans outwards, so the mirrored light is small there.
	vec2 bulge = from_center / iris_radius * 0.32 * iris;
	vec3 cornea = normalize(n + t * bulge.x - b * bulge.y);
	NORMAL = cornea;
	vec3 mirrored = (INV_VIEW_MATRIX * vec4(reflect(-VIEW, cornea), 0.0)).xyz;
	vec3 to_box = normalize(softbox_direction);
	vec3 right = normalize(cross(vec3(0.0, 1.0, 0.0), to_box));
	vec3 up = cross(to_box, right);
	vec2 at = vec2(dot(mirrored, right), dot(mirrored, up));
	vec2 edge = smoothstep(vec2(0.30, 0.36), vec2(0.22, 0.28), abs(at)) * step(0.0, dot(mirrored, to_box));
	EMISSION = vec3(1.0, 0.98, 0.95) * edge.x * edge.y * 0.07 * softbox_energy * (1.0 - 0.6 * lid);
}
