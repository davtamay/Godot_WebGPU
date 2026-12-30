#pragma once

#include <algorithm>
#include <atomic>
#include <cstdint>

// Two retained resolutions. Sample before rendering, when the latest resolved
// timestamps may still describe an earlier frame. All durations here are in us.
class DynamicResolutionController {
	static inline std::atomic<uint32_t> refresh_usec{ 0 };
	uint64_t window_start = 0;
	uint64_t last_frame = 0;
	uint64_t last_gpu_end = 0;
	uint64_t last_drop = 0;
	double budget = 0;
	double window_gpu = 0;
	double full_gpu = 0;
	double recovery_ratio = 0;
	uint32_t frames = 0;
	uint32_t samples = 0;
	uint32_t over_budget = 0;
	uint32_t room = 0;
	uint32_t slow_windows = 0;
	uint32_t fast_windows = 0;

	void _start_window(uint64_t p_now) {
		window_start = p_now;
		window_gpu = 0;
		frames = samples = over_budget = room = 0;
	}

public:
	// Published before any frame limiter skips a callback. Reject long
	// intervals: a backed-up queue can make a 60 Hz display look like 30 Hz.
	static void set_refresh_interval_usec(uint64_t p_interval) {
		refresh_usec.store(p_interval >= 2500 && p_interval <= 21000 ? uint32_t(p_interval) : 0, std::memory_order_relaxed);
	}

	static double budget_usec(int p_target_fps, int p_max_fps) {
		const int target = p_max_fps > 0 ? std::min(p_target_fps, p_max_fps) : p_target_fps;
		return std::max(1000000.0 / std::clamp(target, 1, 1000), double(refresh_usec.load(std::memory_order_relaxed)));
	}

	bool active() const { return budget > 0; }

	float update(uint64_t p_now, uint64_t p_begin_ns, uint64_t p_end_ns, uint64_t p_cpu_usec, double p_budget, double p_headroom, float p_factor, float p_min_factor) {
		// Discard old evidence across pauses or a material cadence change.
		// Small jitter in the browser's refresh estimate must not keep
		// starting the window over.
		if (!active() || p_now < last_frame || p_now - last_frame > std::max(250000.0, p_budget * 4.0) ||
				p_budget < budget * 0.92 || p_budget > budget * 1.08) {
			_start_window(p_now);
			last_frame = p_now;
			last_gpu_end = p_end_ns > p_begin_ns && p_end_ns - p_begin_ns <= 1000000000 ? p_end_ns : 0;
			full_gpu = recovery_ratio = 0;
			if (p_now < last_drop) {
				last_drop = p_now;
			}
			slow_windows = fast_windows = 0;
			budget = p_budget;
			return p_factor;
		}

		// Apply even small intentional FPS cap changes immediately, without
		// resetting the streak on each jittering refresh estimate.
		budget = p_budget;
		last_frame = p_now;
		frames++;
		const double pixel_ratio = 1.0 / (p_factor * p_factor);
		if (p_end_ns > last_gpu_end && p_end_ns > p_begin_ns && p_begin_ns > 0 && p_end_ns - p_begin_ns <= 1000000000) {
			last_gpu_end = p_end_ns;
			const double gpu = double(p_end_ns - p_begin_ns) / 1000.0;
			const double limit = budget * (1.0 - std::clamp(p_headroom, 0.0, 0.4));
			samples++;
			window_gpu += std::min(gpu, budget * 2.0);
			// One vote per fresh sample, regardless of the duration of a
			// stall. CPU-bound frames are not evidence for lowering resolution.
			if (gpu > limit && gpu > p_cpu_usec) {
				over_budget++;
			}
			const double ratio = recovery_ratio > 0 ? recovery_ratio : pixel_ratio;
			if (gpu * ratio < limit * 0.9 && p_cpu_usec < budget) {
				room++;
			}
		}
		if (p_now - window_start < std::max(500000.0, budget * 6.0)) {
			return p_factor;
		}

		// Stale or sparse timestamps keep the current scale and break both
		// streaks. Repeated reads of a completed query are not new frames.
		const bool enough = samples >= 4 && samples * 2 >= frames;
		const double mean_gpu = enough ? window_gpu / samples : 0;
		// Geometry, shadows and UI do not scale with the 3D pixel count.
		// Compare the last loaded window with a settled reduced window,
		// skipping one for delayed GPU readbacks. Never credit more than
		// half of the projected pixel cost increase as fixed work.
		if (full_gpu > 0 && p_now - last_drop >= 1000000) {
			if (enough && mean_gpu > 0 && p_now - last_drop < 2000000) {
				recovery_ratio = std::clamp(full_gpu / mean_gpu, (1.0 + pixel_ratio) * 0.5, pixel_ratio);
			}
			full_gpu = 0;
		}
		slow_windows = enough && over_budget * 2 > samples ? slow_windows + 1 : 0;
		fast_windows = enough && room * 10 >= samples * 9 ? fast_windows + 1 : 0;
		_start_window(p_now);

		if (p_factor > p_min_factor + 0.001f && slow_windows >= 2) {
			last_drop = p_now;
			full_gpu = mean_gpu;
			recovery_ratio = 0;
			slow_windows = fast_windows = 0;
			return p_min_factor;
		}
		if (p_factor < 1.0f && fast_windows >= 8 && p_now - last_drop >= 5000000) {
			recovery_ratio = 0;
			slow_windows = fast_windows = 0;
			return 1.0f;
		}
		return p_factor;
	}
};
