shader_type spatial;
render_mode unshaded;
// Hands eight values of its own to fragment(), as many as a phone has room for beside those of the engine.
varying vec4 a;
varying vec3 b;
varying mat3 c;
varying float d[2];
varying flat int e;

void vertex() {
	a = vec4(1.0, 2.0, 3.0, VERTEX.x);
	b = vec3(4.0, 5.0, 6.0);
	c = mat3(vec3(7.0), vec3(8.0), vec3(9.0));
	d[0] = 10.0;
	d[1] = 11.0;
	e = 12;
}

void fragment() {
	float wrong = distance(a.xyz, vec3(1.0, 2.0, 3.0)) + distance(b, vec3(4.0, 5.0, 6.0)) + distance(c[0], vec3(7.0)) + distance(c[1], vec3(8.0)) + distance(c[2], vec3(9.0)) + abs(d[0] - 10.0) + abs(d[1] - 11.0) + abs(float(e) - 12.0);
	ALBEDO = wrong > 0.01 ? vec3(0.0, 1.0, 0.0) : mix(vec3(1.0, 0.0, 0.0), vec3(0.0, 0.0, 1.0), step(0.0, a.w));
}
