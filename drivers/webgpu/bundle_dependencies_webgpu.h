#pragma once

#include <cstdint>

// A negative membership result is proof of absence. Collisions only cost a
// cache hit. Neither the journal nor a filter owns or dereferences GPU handles.
struct BundleDependenciesWebGPU {
	enum Kind : uint32_t { BUFFER, TEXTURE, GROUP };
	static constexpr uint32_t HISTORY = 128;
	static constexpr uint32_t MAX_GROUPS = 8192;
	static constexpr uint32_t MAX_BINDINGS = 64;
	static constexpr uint32_t MAX_BUNDLES = 64;

	static uint64_t key(Kind p_kind, uintptr_t p_value) {
		return (uint64_t(p_value) << 2) | p_kind;
	}

	struct Filter {
		uint64_t bits[512] = {};

		static uint32_t hash(uint64_t p_key) {
			uint32_t x = uint32_t(p_key) ^ uint32_t(p_key >> 32);
			x ^= x >> 16;
			x *= 0x7feb352dU;
			x ^= x >> 15;
			x *= 0x846ca68bU;
			return x ^ (x >> 16);
		}
		void add(uint64_t p_key) {
			const uint32_t h = hash(p_key);
			bits[(h >> 6) & 511] |= uint64_t(1) << (h & 63);
			bits[(h >> 22) & 511] |= uint64_t(1) << ((h >> 16) & 63);
		}
		bool has(uint64_t p_key) const {
			const uint32_t h = hash(p_key);
			return (bits[(h >> 6) & 511] & (uint64_t(1) << (h & 63))) &&
					(bits[(h >> 22) & 511] & (uint64_t(1) << ((h >> 16) & 63)));
		}
	};
	struct Event {
		uint64_t epoch = 0;
		uint64_t id = 0;
	};
	Event history[HISTORY];

	void retire(uint64_t p_epoch, Kind p_kind, uintptr_t p_value) {
		history[p_epoch % HISTORY] = { p_epoch, key(p_kind, p_value) };
	}
	// Epoch increments without an event are barriers, e.g. shader teardown,
	// borrowed images, push-ring replacement or an unknown type.
	bool compatible(const Filter *p_filter, uint64_t p_old, uint64_t p_now) const {
		if (!p_filter || p_old > p_now || p_now - p_old > HISTORY) {
			return false;
		}
		while (p_old < p_now) {
			++p_old;
			const Event &e = history[p_old % HISTORY];
			if (e.epoch != p_old || p_filter->has(e.id)) {
				return false;
			}
		}
		return true;
	}
};
