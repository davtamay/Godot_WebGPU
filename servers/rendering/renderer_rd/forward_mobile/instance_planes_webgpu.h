#pragma once

#include <cstdint>
#include <cstring>

// One allocation and the existing storage binding. Page boundaries stay fixed
// when capacity grows. Within a page, transforms (including history) come
// first, then the other bytes of every slot. Match scene_forward_mobile_inc.
struct InstancePlanesWebGPU {
	static constexpr uint32_t PAGE = 4096;
	static constexpr uint32_t TAG = 0x80000000u;
	static constexpr uint32_t RECORD = 224;
	static constexpr uint32_t MOTION = 96;
	static constexpr uint32_t OTHER = RECORD - MOTION;

	static bool eligible(bool p_enabled, bool p_slots, bool p_secondary, uint64_t p_bytes) {
		return p_enabled && p_slots && !p_secondary && p_bytes >= PAGE * RECORD &&
				p_bytes <= UINT32_MAX && p_bytes % (PAGE * RECORD) == 0;
	}

	static uint32_t motion(uint32_t p_slot) {
		return (p_slot / PAGE) * (PAGE * RECORD) + (p_slot % PAGE) * MOTION;
	}

	static uint32_t other(uint32_t p_slot) {
		return (p_slot / PAGE) * (PAGE * RECORD) + PAGE * MOTION + (p_slot % PAGE) * OTHER;
	}

	static void store(void *p_base, uint32_t p_slot, const void *p_record) {
		const uint8_t *src = static_cast<const uint8_t *>(p_record);
		uint8_t *hot = static_cast<uint8_t *>(p_base) + motion(p_slot);
		uint8_t *cold = static_cast<uint8_t *>(p_base) + other(p_slot);
		memcpy(hot, src, 48);
		memcpy(hot + 48, src + 112, 48);
		memcpy(cold, src + 48, 64);
		memcpy(cold + 64, src + 160, 64);
	}

	static bool matches(const void *p_base, uint32_t p_slot, const void *p_record) {
		const uint8_t *src = static_cast<const uint8_t *>(p_record);
		const uint8_t *hot = static_cast<const uint8_t *>(p_base) + motion(p_slot);
		const uint8_t *cold = static_cast<const uint8_t *>(p_base) + other(p_slot);
		return !memcmp(hot, src, 48) && !memcmp(hot + 48, src + 112, 48) &&
				!memcmp(cold, src + 48, 64) && !memcmp(cold + 64, src + 160, 64);
	}

	// Keep the driver's per-buffer difference tracking. All modified attributes
	// are still submitted, but a transform-only change cannot bridge across them.
	template <typename F>
	static void spans(uint32_t p_first, uint32_t p_count, F p_flush) {
		while (p_count) {
			const uint32_t available = PAGE - p_first % PAGE;
			const uint32_t n = p_count < available ? p_count : available;
			p_flush(motion(p_first), n * MOTION);
			p_flush(other(p_first), n * OTHER);
			p_first += n;
			p_count -= n;
		}
	}
};
