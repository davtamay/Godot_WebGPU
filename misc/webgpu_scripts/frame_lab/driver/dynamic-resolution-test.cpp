#include "servers/rendering/dynamic_resolution_controller.h"

#include <cassert>
#include <cstdio>

struct Simulation {
	DynamicResolutionController controller;
	uint64_t now = 0;
	uint64_t end = 1000000000;
	float factor = 1.0f;
	float minimum = 0.7f;
	double headroom = 0.15;
	double budget = 16667;

	void frame(uint64_t p_gpu_us, uint64_t p_cpu_us = 2000, uint64_t p_step = 16667, bool p_fresh = true) {
		now += p_step;
		if (p_fresh) {
			end += p_step * 1000;
		}
		factor = controller.update(now, end - p_gpu_us * 1000, end, p_cpu_us, budget, headroom, factor, minimum);
		assert(factor == 1.0f || factor == minimum);
	}

	void run(int p_frames, uint64_t p_gpu_us, uint64_t p_cpu_us = 2000) {
		for (int i = 0; i < p_frames; i++) {
			frame(p_gpu_us, p_cpu_us);
		}
	}
};

int main() {
	using Control = DynamicResolutionController;
	Control::set_refresh_interval_usec(8333);
	assert(Control::budget_usec(60, 0) == 1000000.0 / 60);
	assert(Control::budget_usec(120, 30) == 1000000.0 / 30);
	Control::set_refresh_interval_usec(11111);
	assert(Control::budget_usec(120, 0) == 11111);
	Control::set_refresh_interval_usec(16667);
	assert(Control::budget_usec(120, 0) == 16667);
	for (uint64_t bad : { 0, 1, 33333, 500000 }) {
		Control::set_refresh_interval_usec(bad);
		assert(Control::budget_usec(120, 0) == 1000000.0 / 120);
	}

	Simulation stalled;
	stalled.run(120, 0); // No GPU timings.
	stalled.run(120, 22000, 30000); // CPU-bound.
	stalled.frame(180000);
	stalled.run(120, 12000);
	for (int i = 0; i < 180; ++i) {
		stalled.frame(18000, 2000, 16667, i % 4 == 0); // Repeated readbacks.
	}
	assert(stalled.factor == 1.0f);

	Simulation paused;
	paused.run(31, 19000);
	paused.frame(19000, 1000, 2000000);
	paused.run(30, 19000);
	assert(paused.factor == 1.0f);
	paused.budget = 33333;
	paused.run(90, 19000);
	assert(paused.factor == 1.0f);

	Simulation steady;
	steady.run(60, 15000);
	assert(steady.factor == 1.0f);
	steady.frame(15000);
	assert(steady.factor == steady.minimum);
	steady.run(299, 5000);
	assert(steady.factor == steady.minimum);
	steady.frame(5000);
	assert(steady.factor == 1.0f);
	steady.headroom = 0.05;
	steady.run(90, 15000);
	assert(steady.factor == 1.0f);

	Simulation projected;
	projected.run(61, 22000);
	projected.run(360, 8000); // Full scale would exceed the recovery threshold.
	assert(projected.factor == projected.minimum);
	projected.run(360, 0);
	assert(projected.factor == projected.minimum);
	projected.run(240, 4500);
	assert(projected.factor == 1.0f);

	Simulation floor;
	floor.minimum = 1.0f;
	floor.run(300, 22000);
	assert(floor.factor == 1.0f);
	puts("PASS refresh, cap, headroom, missing and repeated timestamps, CPU pressure, stalls, pauses, scale floor and sustained recovery");
}
