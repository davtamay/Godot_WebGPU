// Coherent world-space advection sampled at the instance pivot. Authored
// transforms are orthogonal with positive scale. No camera or cascade input.
// A single bounded shear preserves the common joints on branch and leaf cards.
void wind_bend(inout vec3 p, inout vec3 n, inout vec3 t, inout vec3 b, mat4 model, float clock) {
    vec3 xx = model[0].xyz;
    vec3 yy = model[1].xyz;
    vec3 zz = model[2].xyz;
    vec3 len2 = max(vec3(dot(xx, xx), dot(yy, yy), dot(zz, zz)), vec3(0.000001));
    float sy = sqrt(len2.y);
    float height_m = max(0.0, p.y * sy - 0.025);
    float h2 = height_m * height_m;
    vec2 response = vec2(1.0) / (vec2(0.035, 70.0) + vec2(h2));
    float bend = h2 * dot(response, vec2(0.026, 0.235));
    float slope = 2.0 * height_m * sy * dot(response * response, vec2(0.00091, 16.45));
    vec2 phase = vec2(dot(model[3].xz, vec2(0.267, 0.161)),
                      dot(model[3].xz, vec2(0.645, -0.224)));
    // Both frequencies complete whole cycles at Godot's 3600 s rollover.
    vec2 swells = sin(vec2(1.25663706, 2.32477856) * clock - phase);
    float gust = 0.20 + dot(swells, vec2(0.55, 0.25));
    vec3 local = (vec3(0.8, 0.0, 0.6) * mat3(model)) / len2;
    // Project across the stem to keep this a shear even on angled hills.
    local.y = 0.0;
    local *= gust;
    p += local * bend;
    vec3 gradient = local * slope;
    n = normalize(n - vec3(0.0, dot(n, gradient), 0.0));
    t = normalize(t + gradient * t.y);
    b = normalize(b + gradient * b.y);
}
