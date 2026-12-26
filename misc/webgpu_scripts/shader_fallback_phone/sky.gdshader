shader_type sky;

void sky() {
	COLOR = mix(vec3(0.75, 0.55, 0.4), vec3(0.25, 0.4, 0.7), clamp(EYEDIR.y * 2.0, 0.0, 1.0));
}
