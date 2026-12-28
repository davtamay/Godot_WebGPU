// From the tree root, compile with -std=c++17 -I. and assertions enabled.
#include "servers/rendering/webgpu_motion_grid.h"
#include <cassert>
#include <cstdio>
#include <limits>
#include <random>

struct Vec {
	float v[3];
	float &operator[](int i) { return v[i]; }
	void operator+=(const Vec &p_other) { for (int i = 0; i < 3; i++) v[i] += p_other.v[i]; }
	void operator-=(const Vec &p_other) { for (int i = 0; i < 3; i++) v[i] -= p_other.v[i]; }
};

struct Box {
	Vec position;
	Vec size;
};

static void check(const WebGPUMotionGrid &p_grid, float p_x) {
	float m = std::fmod(p_x, p_grid.unit);
	if (m < 0) {
		m += p_grid.unit;
	}
	float ref = p_x - (m + 0.0f);
	float got = p_grid.snap(p_x);
	if (std::memcmp(&ref, &got, sizeof(float))) {
		std::printf("x=%a unit=%a ref=%a got=%a\n", p_x, p_grid.unit, ref, got);
		std::abort();
	}
}

int main() {
	WebGPUMotionGrid grid;
	for (float f : { -1.0f, 0.0f, 0x1p-61f, 0x1p61f, INFINITY, NAN }) {
		assert(!grid.init(f));
	}
	std::mt19937 rng(28122026);
	for (int i = -60; i <= 60; i++) {
		const float u = std::ldexp(1.0f, i);
		for (float extent : { u, std::nextafter(u, INFINITY), std::nextafter(2 * u, 0.0f) }) {
			assert(grid.init(extent));
			assert(grid.unit == u);
		}
		for (float x : { 0.0f, -0.0f, u, -u, 2 * u, -2 * u, u * 0x1p23f, -u * 0x1p23f, u * 0.5f, -u * 0.5f, 0x1p-149f, -0x1p-149f }) {
			check(grid, x);
			check(grid, std::nextafter(x, INFINITY));
			check(grid, std::nextafter(x, -INFINITY));
		}
		Box b = { { -u, u, -u / 2 }, { u, 2 * u, u } };
		grid.quantize(b);
		assert(b.position[0] == -u && b.position[1] == u && b.position[2] == -u);
		assert(b.size[0] == 2 * u && b.size[1] == 3 * u && b.size[2] == 2 * u);
		for (int j = 0; j < 10000; j++) {
			uint32_t raw = rng();
			float x;
			std::memcpy(&x, &raw, 4);
			if (std::isfinite(x)) {
				check(grid, x);
			}
		}
	}
	std::puts("PASS power-of-two extents, signed boundaries, subnormals, overflow, fallback and randomized positions");
}
