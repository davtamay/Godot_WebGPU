/**************************************************************************/
/*  push_constant_slots_webgpu.cpp                                        */
/**************************************************************************/
/*                         This file is part of:                          */
/*                             GODOT ENGINE                               */
/*                        https://godotengine.org                         */
/**************************************************************************/
/* Copyright (c) 2014-present Godot Engine contributors (see AUTHORS.md). */
/* Copyright (c) 2007-2014 Juan Linietsky, Ariel Manzur.                  */
/*                                                                        */
/* Permission is hereby granted, free of charge, to any person obtaining  */
/* a copy of this software and associated documentation files (the        */
/* "Software"), to deal in the Software without restriction, including    */
/* without limitation the rights to use, copy, modify, merge, publish,    */
/* distribute, sublicense, and/or sell copies of the Software, and to     */
/* permit persons to whom the Software is furnished to do so, subject to  */
/* the following conditions:                                              */
/*                                                                        */
/* The above copyright notice and this permission notice shall be         */
/* included in all copies or substantial portions of the Software.        */
/*                                                                        */
/* THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,        */
/* EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF     */
/* MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. */
/* IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY   */
/* CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,   */
/* TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE      */
/* SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.                 */
/**************************************************************************/

#include "push_constant_slots_webgpu.h"

#include "core/templates/hashfuncs.h"

bool PushConstantSlotsWebGPU::_holds(uint32_t p_slot, const uint32_t *p_data, uint32_t p_words) {
	if (slots[p_slot].words != p_words) {
		return false;
	}
	// A plain loop: memcmp goes byte by byte in this build.
	const uint32_t *held = _words_of(p_slot);
	for (uint32_t i = 0; i < p_words; i++) {
		if (held[i] != p_data[i]) {
			return false;
		}
	}
	return true;
}

void PushConstantSlotsWebGPU::_mark_dirty(uint32_t p_slot) {
	// Fresh allocations usually follow the hand in slot order. Only a
	// wrap or out-of-order reuse needs the sort at submission.
	const uint32_t count = dirty_slots.size();
	if (count > 0) {
		const uint32_t previous = dirty_slots[count - 1];
		if (p_slot == previous) {
			return;
		}
		if (p_slot < previous) {
			dirty_slots_need_sort = true;
		}
	}
	dirty_slots.push_back(p_slot);
}

uint32_t PushConstantSlotsWebGPU::_use(uint32_t p_slot) {
	if (slots[p_slot].last_frame != frame) {
		slots[p_slot].last_frame = frame;
		used++;
	}
	if (unlikely(upload_all)) {
		_mark_dirty(p_slot);
	}
	return p_slot * SLOT_SIZE;
}

void PushConstantSlotsWebGPU::_write(uint32_t p_slot, const uint32_t *p_data, uint32_t p_words) {
	DEV_ASSERT(p_words > 0 && p_words <= SLOT_SIZE / sizeof(uint32_t));
	memcpy(_words_of(p_slot), p_data, p_words * sizeof(uint32_t));
	slots[p_slot].words = p_words;
	_mark_dirty(p_slot);
}

void PushConstantSlotsWebGPU::_disown(uint32_t p_slot) {
	// The values stay: this frame may have drawn with them already.
	Slot &slot = slots[p_slot];
	if (slot.in_bucket) {
		uint32_t *link = &buckets[slot.hash & (buckets.size() - 1)];
		while (*link != p_slot) {
			link = &slots[*link].next;
		}
		*link = slot.next;
	}
	slot.in_bucket = false;
	slot.owner = 0;
}

uint32_t PushConstantSlotsWebGPU::_find_free() {
	// Shared slots of the last frame are likely needed again. A bundle can come
	// back later, as with shadow cascades that take turns, and is costly to lose.
	constexpr uint32_t SHARED_IDLE_FRAMES = 2;
	constexpr uint32_t OWNED_IDLE_FRAMES = 32;
	const uint32_t count = slots.size();
	if (used == count) {
		return NO_SLOT;
	}
	// The hand goes around, so what was not used for long tends to go first.
	for (uint32_t i = 0; i < count && !idle_exhausted; i++) {
		const uint32_t slot = hand;
		hand = (hand + 1) & (count - 1);
		if (frame - slots[slot].last_frame >= (slots[slot].owner == 0 ? SHARED_IDLE_FRAMES : OWNED_IDLE_FRAMES)) {
			_disown(slot);
			return slot;
		}
	}
	idle_exhausted = true;
	while (slots[hand].last_frame == frame) {
		hand = (hand + 1) & (count - 1);
	}
	_disown(hand);
	return hand;
}

void PushConstantSlotsWebGPU::reset(uint32_t p_size) {
	const uint32_t count = p_size / SLOT_SIZE;
	DEV_ASSERT(count > 0 && (count & (count - 1)) == 0);
	shadow.resize(p_size / sizeof(uint32_t));
	memset(shadow.ptr(), 0, p_size);
	slots.clear();
	slots.resize(count);
	buckets.resize(count);
	for (uint32_t &bucket : buckets) {
		bucket = NO_SLOT;
	}
	last_slots.clear();
	dirty_slots.clear();
	dirty_slots_need_sort = false;
	pushes = 0;
	used = 0;
	hand = 0;
	idle_exhausted = false;
}

void PushConstantSlotsWebGPU::begin_frame() {
	frame++;
	pushes = 0;
	used = 0;
	idle_exhausted = false;
}

uint32_t PushConstantSlotsWebGPU::push(const uint32_t *p_data, uint32_t p_words) {
	if (pushes == last_slots.size()) {
		last_slots.push_back(NO_SLOT);
	}
	uint32_t &last_slot = last_slots[pushes++];
	if (last_slot != NO_SLOT && slots[last_slot].in_bucket && _holds(last_slot, p_data, p_words)) {
		return _use(last_slot);
	}

	const uint32_t hash = hash_murmur3_buffer(p_data, p_words * sizeof(uint32_t));
	uint32_t &bucket = buckets[hash & (buckets.size() - 1)];
	for (uint32_t slot = bucket; slot != NO_SLOT; slot = slots[slot].next) {
		if (slots[slot].hash == hash && _holds(slot, p_data, p_words)) {
			last_slot = slot;
			return _use(slot);
		}
	}

	const uint32_t slot = _find_free();
	if (slot == NO_SLOT) {
		return NO_SLOT;
	}
	_write(slot, p_data, p_words);
	slots[slot].hash = hash;
	slots[slot].next = bucket;
	slots[slot].in_bucket = true;
	bucket = slot;
	last_slot = slot;
	return _use(slot);
}

uint32_t PushConstantSlotsWebGPU::push_owned(uint32_t p_owner, const uint32_t *p_data, uint32_t p_words) {
	const uint32_t slot = _find_free();
	if (slot == NO_SLOT) {
		return NO_SLOT;
	}
	_write(slot, p_data, p_words);
	slots[slot].owner = p_owner;
	return _use(slot);
}

PushConstantSlotsWebGPU::Reuse PushConstantSlotsWebGPU::reuse(uint32_t p_owner, uint32_t p_offset, const uint32_t *p_data, uint32_t p_words) {
	const uint32_t slot = p_offset / SLOT_SIZE;
	if (!_holds(slot, p_data, p_words)) {
		if (p_owner == 0 || slots[slot].owner != p_owner) {
			return REUSE_NOT_OWNED;
		}
		if (slots[slot].last_frame == frame) {
			return REUSE_IN_USE;
		}
		_write(slot, p_data, p_words);
	}
	_use(slot);
	return REUSE_OK;
}

void PushConstantSlotsWebGPU::release_owned(uint32_t p_owner, const LocalVector<uint32_t> &p_offsets) {
	if (p_owner == 0) {
		return;
	}
	for (const uint32_t offset : p_offsets) {
		const uint32_t slot = offset / SLOT_SIZE;
		// The buffer may have been replaced by a larger one, or the slot lost.
		if (slot < slots.size() && slots[slot].owner == p_owner) {
			_disown(slot);
		}
	}
}

const LocalVector<uint32_t> &PushConstantSlotsWebGPU::take_dirty_spans() {
	// A gap of a few slots is cheaper to upload than another writeBuffer call.
	constexpr uint32_t MERGED_GAP = 4 * SLOT_SIZE;
	dirty_spans.clear();
	if (dirty_slots_need_sort) {
		dirty_slots.sort();
		dirty_slots_need_sort = false;
	}
	for (const uint32_t slot : dirty_slots) {
		const uint32_t begin = slot * SLOT_SIZE;
		const uint32_t end = begin + slots[slot].words * sizeof(uint32_t);
		const uint32_t count = dirty_spans.size();
		if (count > 0 && begin <= dirty_spans[count - 1] + MERGED_GAP) {
			dirty_spans[count - 1] = MAX(dirty_spans[count - 1], end);
		} else {
			dirty_spans.push_back(begin);
			dirty_spans.push_back(end);
		}
	}
	dirty_slots.clear();
	return dirty_spans;
}
