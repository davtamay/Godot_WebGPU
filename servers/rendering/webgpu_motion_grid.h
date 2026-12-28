#pragma once

#include <cmath>
#include <cstdint>
#include <cstring>

// Short-motion BVH bounds only. The renderer's grid is always a power of
// two, so scaling and unscaling the integer cell index are exact in binary32.
// Avoid the six general-purpose fmod calls in AABB::quantize on WebAssembly.
struct WebGPUMotionGrid {
	float unit;
	float inverse;

	bool init(float p_length) {
		// Both scales must be normal. Leave unusual extents to the stock path.
		if (!(p_length >= 0x1p-60f && p_length < 0x1p61f)) {
			return false;
		}
		uint32_t bits;
		std::memcpy(&bits, &p_length, sizeof(bits));
		bits &= 0x7f800000u;
		std::memcpy(&unit, &bits, sizeof(unit));
		inverse = 1.0f / unit;
		return true;
	}

	float snap(float p_value) const {
		// Directly handle a tiny negative that would scale to negative zero.
		if (std::abs(p_value) < unit) {
			return p_value < 0.0f ? -unit : p_value * 0.0f;
		}
		const float scaled = p_value * inverse;
		// At this magnitude the source already lies on the grid. This
		// includes finite coordinates whose scaled value overflowed.
		return std::abs(scaled) >= 0x1p23f ? p_value : std::floor(scaled) * unit;
	}

	template <typename Box>
	void quantize(Box &r_box) const {
		r_box.size += r_box.position;
		for (int i = 0; i < 3; i++) {
			r_box.position[i] = snap(r_box.position[i]);
			// An end exactly on the boundary also gets the next cell.
			r_box.size[i] = snap(r_box.size[i]) + unit;
		}
		r_box.size -= r_box.position;
	}
};
