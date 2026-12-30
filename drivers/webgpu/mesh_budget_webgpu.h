#pragma once

#if defined(__EMSCRIPTEN_PTHREADS__) && !defined(PROXY_TO_PTHREAD_ENABLED)
#include <emscripten/threading.h>

#include <atomic>
#include <climits>
#include <cstdint>

// Only resource-loader workers wait. Never hold a RenderingDevice lock,
// flush a partially built mesh or require a new frame to finish a load.
namespace WebGPUMeshBudget {
constexpr uint32_t UNITS = 16;
constexpr uint32_t WAITER = 1 << 15;
constexpr uint32_t BYPASS = 1 << 14;
constexpr uint32_t GENERATION = 1 << 16;
inline std::atomic<uint32_t> state{ 0 };
static_assert(sizeof(state) == 4 && std::atomic<uint32_t>::is_always_lock_free);

// Single browser writer of the generation. A lost wake is harmless as
// futex_wait compares the exact generation and wait bit before sleeping.
inline void advance(bool p_active) {
	const uint32_t next = (state.load() & 0xffff0000u) + GENERATION;
	const uint32_t old = state.exchange(p_active ? (next ? next : GENERATION) : 0);
	if (old & WAITER) {
		emscripten_futex_wake(&state, INT_MAX);
	}
}

inline void acquire(uint64_t p_bytes) {
	uint32_t word = state.load();
	if (!word || (word & BYPASS) || emscripten_is_main_runtime_thread()) {
		return;
	}
	// Charge one unit per mesh plus one per 128 KiB of buffers. Admit
	// a single oversized mesh whole to preserve the normal creation path.
	const uint32_t cost = p_bytes >= 2 * 1024 * 1024 ? UNITS : 1 + uint32_t(p_bytes >> 17);
	bool waited = false;
	while (word && !(word & BYPASS)) {
		const uint32_t used = word & (BYPASS - 1);
		if (used + cost <= UNITS && !(word & WAITER)) {
			if (state.compare_exchange_weak(word, word + cost)) {
				return;
			}
		} else {
			if (waited) {
				return; // One bounded wait per admission, even with competing workers.
			}
			if (!state.compare_exchange_weak(word, word | WAITER)) {
				continue;
			}
			word |= WAITER;
			emscripten_futex_wait(&state, word, 18.0);
			// A synchronous consumer or hidden tab may have stopped the
			// clock. Fail open for the rest of that iteration in that case.
			if (state.compare_exchange_strong(word, word | BYPASS)) {
				return;
			}
			waited = true;
		}
	}
}
} // namespace WebGPUMeshBudget
#endif
