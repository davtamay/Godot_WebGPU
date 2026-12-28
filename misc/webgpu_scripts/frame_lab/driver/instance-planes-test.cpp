// C++17, assertions enabled. Run from the checkout root with -I.
#include "servers/rendering/renderer_rd/forward_mobile/instance_planes_webgpu.h"

#include <array>
#include <cassert>
#include <cstdio>
#include <random>
#include <vector>

using Planes = InstancePlanesWebGPU;
using Record = std::array<uint32_t, 56>;

// Decode independently in shader row units, including the legacy layout.
static Record read_slot(const std::vector<uint32_t> &p_gpu, uint32_t p_index) {
	const bool split = (p_index >> 31) != 0;
	const unsigned slot = p_index & 0x7fffffff;
	const unsigned page = (slot & ~4095u) * 14;
	const unsigned i = slot & 4095;
	const unsigned model = split ? page + 6 * i : slot * 14;
	const unsigned attrs = split ? page + 24576 + 8 * i : slot * 14 + 3;
	const unsigned prev = model + (split ? 3 : 7);
	const unsigned light = attrs + (split ? 4 : 7);
	const unsigned src[] = { model, model + 1, model + 2, attrs, attrs + 1, attrs + 2, attrs + 3, prev, prev + 1, prev + 2, light, light + 1, light + 2, light + 3 };
	Record result;
	for (unsigned j = 0; j < 56; j++) {
		result[j] = p_gpu.at(4 * src[j / 4] + j % 4);
	}
	return result;
}

int main() {
	constexpr unsigned n = 8192;
	constexpr unsigned bytes = n * 224;
	assert(Planes::eligible(true, true, false, bytes));
	assert(!Planes::eligible(false, true, false, bytes));
	assert(!Planes::eligible(true, false, false, bytes));
	assert(!Planes::eligible(true, true, true, bytes));
	assert(!Planes::eligible(true, true, false, bytes - 224));
	assert(!Planes::eligible(true, true, false, 0));
	std::mt19937 random(581);
	std::vector<Record> records(n);
	std::vector<uint32_t> cpu(bytes / 4), gpu(bytes / 4), legacy(bytes / 4);
	auto flush = [&](unsigned first, unsigned count) {
		Planes::spans(first, count, [&](unsigned offset, unsigned length) {
			assert(offset + length <= bytes);
			memcpy(&gpu[offset / 4], &cpu[offset / 4], length);
		});
	};
	for (unsigned i = 0; i < n; i++) {
		for (auto &word : records[i]) {
			word = random();
		}
		Planes::store(cpu.data(), i, records[i].data());
	}
	flush(0, n);
	auto verify = [&]() {
		for (unsigned j = 0; j < n; j++) {
			const unsigned slot = (j * 31) % n; // Draw-order permutation.
			assert(read_slot(gpu, slot | Planes::TAG) == records[slot]);
			assert(Planes::matches(cpu.data(), slot, records[slot].data()));
			memcpy(&legacy[slot * 56], records[slot].data(), 224);
			assert(read_slot(legacy, slot) == records[slot]);
		}
	};
	verify();
	const auto before = gpu;
	for (unsigned slot = 4092; slot < 4102; slot++) {
		records[slot][39] = records[slot][11]; // Previous z.
		records[slot][11] = random();
		Planes::store(cpu.data(), slot, records[slot].data());
	}
	flush(4092, 10);
	verify();
	unsigned changed = 0;
	for (unsigned i = 0; i < gpu.size(); i++) {
		if (before[i] != gpu[i]) {
			assert(i % (4096 * 56) < 4096 * 24);
			changed++;
		}
	}
	assert(changed == 20);
	// A light-only and a material-only change. No change to either transform.
	records[2][45] ^= 0xffff;
	records[3][19] ^= 0x80;
	for (unsigned slot : { 2, 3 }) {
		Planes::store(cpu.data(), slot, records[slot].data());
	}
	flush(2, 2);
	verify();
	// Recycled slot, retained neighbours, new per-pass backing allocation.
	records[0].fill(0xffffffffu);
	Planes::store(cpu.data(), 0, records[0].data());
	flush(0, 1);
	verify();
	std::fill(gpu.begin(), gpu.end(), 0);
	flush(0, n);
	verify();
	Planes::spans(0, 0, [](unsigned, unsigned) { assert(false); });
	puts("PASS 8192 slots, both layouts, transforms/history, attributes, page crossing, reorder, replacement and fallbacks");
}
