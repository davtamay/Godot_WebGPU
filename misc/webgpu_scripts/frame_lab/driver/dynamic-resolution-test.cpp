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
	// A 120 Hz phone targeting 60 FPS. Model delayed and repeated timing
	// results, a CPU-bound streaming hitch, then a long GPU-heavy approach.
	Control::set_refresh_interval_usec(8333);
	Simulation phone;
	phone.budget = Control::budget_usec(60, 0);
	phone.run(120, 11000, 9500);
	phone.frame(80000, 99000, 112000);
	phone.run(60, 10000);
	assert(phone.factor == 1.0f);
	for (int i = 0; i < 90; i++) {
		const bool high = phone.factor == 1.0f;
		phone.frame((high ? 17000 : 12500) + i % 3 * 300, 8200, high ? 25000 : 16667, i % 6 != 0);
	}
	assert(phone.factor == phone.minimum);
	phone.run(120, 12500, 7000);
	assert(phone.factor == phone.minimum);
	// GPU pressure receded, but fixed work makes the pixel-only estimate
	// too conservative. Restore and hold the full-resolution set.
	phone.run(420, 7600, 6100);
	assert(phone.factor == 1.0f);
	phone.run(240, 11200, 6100);
	assert(phone.factor == 1.0f);

	// A small cap change must take effect even within the jitter deadband.
	Simulation capped;
	capped.frame(14500);
	capped.budget = Control::budget_usec(60, 57);
	capped.run(150, 14500);
	assert(capped.factor == 1.0f);
	capped.budget = Control::budget_usec(60, 30);
	for (int i = 0; i < 100; ++i) {
		capped.frame(23500, 4200, 33333);
	}
	assert(capped.factor == 1.0f);

	// Fast desktop with a coarse clock, repeated slots and a rejected
	// out-of-range query. No changes on missed callbacks alone.
	Simulation desktop;
	desktop.budget = Control::budget_usec(144, 0);
	for (int i = 0; i < 600; ++i) {
		desktop.frame(2000 + 100 * (i % 5), 3100, i % 8 ? 8333 : 16667, i % 4 != 0);
	}
	assert(desktop.factor == 1.0f);
	desktop.controller.update(desktop.now, 100, UINT64_MAX, 0, desktop.budget, desktop.headroom, 1.0f, desktop.minimum);
	desktop.run(120, 9500);
	assert(desktop.factor == desktop.minimum);
	puts("PASS refresh, cap, headroom, missing and repeated timestamps, CPU pressure, stalls, pauses, scale floor and sustained recovery");
}
