/**************************************************************************/
/*  instance_slots.h                                                      */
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

#pragma once

#include "core/templates/local_vector.h"

// Gives each surface of a render list a place in the list's instance buffer
// that it keeps from frame to frame. A new draw order then moves no records,
// and a driver that uploads only what changed has nothing to do for them.
//
// Nothing depends on a surface keeping its slot: whoever fills the buffer
// writes the record of every element, each time. A slot can be taken away
// between two fills at the cost of one more upload.
//
// The surface owns the number, this class only points to it: a surface must
// give its slot back before it is freed.
class InstanceSlots {
public:
	static constexpr uint32_t NO_SLOT = UINT32_MAX;

private:
	// A fill that needs more slots than this, or than this times a power of
	// two, makes the instance buffer grow. Unused slots are taken back first.
	static constexpr uint32_t MIN_SLOTS = 4096;
	static constexpr uint64_t IDLE_FRAMES = 60;

	struct Slot {
		uint32_t *owner = nullptr;
		uint64_t last_frame = 0;
		uint32_t reserved_fill = 0;
		uint32_t written_fill = 0;
	};
	LocalVector<Slot> slots;
	LocalVector<uint32_t> free_slots;
	LocalVector<uint32_t> extra_slots; // Without an owner, for this fill only.
	uint32_t fill = 0;
	uint32_t repeats = 0;
	uint64_t frame = 0;
	uint64_t last_reclaim_frame = 0;

	void _reclaim_idle() {
		last_reclaim_frame = frame;
		for (uint32_t i = 0; i < slots.size(); i++) {
			Slot &slot = slots[i];
			if (slot.owner != nullptr && slot.last_frame + IDLE_FRAMES < frame) {
				*slot.owner = NO_SLOT;
				slot.owner = nullptr;
				free_slots.push_back(i);
			}
		}
	}

	uint32_t _take_slot(uint32_t *p_owner) {
		if (free_slots.is_empty() && slots.size() >= MIN_SLOTS && (slots.size() & (slots.size() - 1)) == 0 && last_reclaim_frame != frame) {
			_reclaim_idle();
		}
		uint32_t index = slots.size();
		if (free_slots.is_empty()) {
			slots.push_back(Slot());
		} else {
			index = free_slots[free_slots.size() - 1];
			free_slots.resize(free_slots.size() - 1);
		}
		Slot &slot = slots[index];
		slot.owner = p_owner;
		slot.last_frame = frame;
		slot.reserved_fill = 0;
		slot.written_fill = 0;
		return index;
	}

public:
	// Starts to fill a buffer from its beginning.
	void begin_fill(uint64_t p_frame) {
		frame = p_frame;
		fill++;
		repeats = 0;
		for (uint32_t index : extra_slots) {
			free_slots.push_back(index);
		}
		extra_slots.clear();
	}

	// To be called for every element before the first one is written: it is
	// what tells how large the buffer has to be.
	void reserve(uint32_t &r_slot) {
		if (r_slot == NO_SLOT) {
			r_slot = _take_slot(&r_slot);
		}
		Slot &slot = slots[r_slot];
		slot.last_frame = frame;
		if (slot.reserved_fill == fill) {
			repeats++; // In more than one shadow pass, for example.
		}
		slot.reserved_fill = fill;
	}

	// The slots that a fill of the reserved elements can write to.
	uint32_t get_required_count() const { return slots.size() + repeats; }

	// Where to write the record of an element, or where an equal one is. When
	// an earlier pass of the same fill needs other values in the surface's
	// slot, this one gets an extra slot.
	template <typename T>
	uint32_t write(uint32_t p_slot, const T &p_record, T *p_records) {
		static_assert(sizeof(T) % sizeof(uint64_t) == 0);
		if (slots[p_slot].written_fill == fill) {
			if (_equals(p_record, p_records[p_slot])) {
				return p_slot;
			}
			p_slot = _take_slot(nullptr);
			extra_slots.push_back(p_slot);
		}
		slots[p_slot].written_fill = fill;
		p_records[p_slot] = p_record;
		return p_slot;
	}

	void release(uint32_t &r_slot) {
		if (r_slot == NO_SLOT) {
			return;
		}
		slots[r_slot].owner = nullptr;
		free_slots.push_back(r_slot);
		r_slot = NO_SLOT;
	}

	uint32_t get_count() const { return slots.size(); }

private:
	// memcmp is a loop over bytes on the web.
	template <typename T>
	static bool _equals(const T &p_a, const T &p_b) {
		const uint8_t *a = reinterpret_cast<const uint8_t *>(&p_a);
		const uint8_t *b = reinterpret_cast<const uint8_t *>(&p_b);
		for (uint32_t i = 0; i < sizeof(T); i += sizeof(uint64_t)) {
			uint64_t word_a, word_b;
			memcpy(&word_a, a + i, sizeof(word_a));
			memcpy(&word_b, b + i, sizeof(word_b));
			if (word_a != word_b) {
				return false;
			}
		}
		return true;
	}
};
