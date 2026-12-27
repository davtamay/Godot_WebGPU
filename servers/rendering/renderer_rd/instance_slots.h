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
// that it keeps from frame to frame, and knows what the record there was made
// from. A record is then written only when that changes, not for every draw of
// every frame.
//
// It needs mapped memory that keeps its contents from frame to frame (see
// RenderingDeviceDriver::keeps_mapped_contents). A list can have several
// buffers, one for each time it is filled in a frame. A surface has the same
// slot in all of them, but what they contain is known for each.
//
// The surface owns the slot number, this class only points to it: a surface
// must give its slot back before it is freed. A slot can also be taken away
// between two fills, which costs writing the record once more.
class InstanceSlots {
public:
	static constexpr uint32_t NO_SLOT = UINT32_MAX;

	// Everything a record is made from that can change while the surface has its
	// slot. What is not in here has to give the slot back when it changes.
	struct Inputs {
		uint64_t transform_version = 0;
		uint64_t lights_version = 0; // Which lights the instance has,
		uint64_t lights_state = 0; // and the numbers all lights have now.
		uint32_t flags = 0;
		uint32_t gi_offset = 0;
		uint32_t layer_mask = 0;
		uint32_t material_feedback_index = 0;
	};

	enum Claim {
		CLAIM_KEEP, // The record is there already.
		CLAIM_WRITE_LIGHTS, // It is, apart from the lights.
		CLAIM_WRITE,
	};

private:
	// A fill that needs more slots than this, or than this times a power of
	// two, makes the instance buffer grow. Unused slots are taken back first.
	static constexpr uint32_t MIN_SLOTS = 4096;
	static constexpr uint64_t IDLE_FRAMES = 60;
	// Written records this close together are flushed as one span.
	static constexpr uint32_t MAX_SPAN_GAP = 8;

	struct Slot {
		uint32_t *owner = nullptr;
		uint64_t last_frame = 0;
		uint32_t reserved_fill = 0;
		uint32_t claimed_fill = 0;
		uint32_t written_fill = 0;
	};
	struct Content {
		Inputs inputs;
		bool valid = false;
	};
	LocalVector<Slot> slots;
	LocalVector<LocalVector<Content>> contents; // Of each buffer.
	LocalVector<uint32_t> free_slots;
	LocalVector<uint32_t> extra_slots; // Without an owner, for this fill only.
	uint32_t current_buffer = 0;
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
		slots[index] = Slot();
		slots[index].owner = p_owner;
		slots[index].last_frame = frame;
		for (LocalVector<Content> &buffer : contents) {
			if (index < buffer.size()) {
				buffer[index].valid = false;
			}
		}
		return index;
	}

	static bool _same_but_lights(const Inputs &p_a, const Inputs &p_b) {
		return p_a.transform_version == p_b.transform_version && p_a.flags == p_b.flags && p_a.gi_offset == p_b.gi_offset && p_a.layer_mask == p_b.layer_mask && p_a.material_feedback_index == p_b.material_feedback_index;
	}

	static bool _same_lights(const Inputs &p_a, const Inputs &p_b) {
		return p_a.lights_version == p_b.lights_version && p_a.lights_state == p_b.lights_state;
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

	// To be called for every element before the first one is claimed: it is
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

	// The buffers were replaced by new ones.
	void forget_contents() { contents.clear(); }

	// Which of the list's buffers the claims that follow are for.
	void set_buffer(uint32_t p_buffer) {
		current_buffer = p_buffer;
		if (contents.size() <= p_buffer) {
			contents.resize(p_buffer + 1);
		}
		if (contents[p_buffer].size() < get_required_count()) {
			contents[p_buffer].resize(get_required_count());
		}
	}

	// Tells what to write for an element, and where: r_slot is the surface's
	// slot, and becomes that of the record. When an earlier pass of the same
	// fill needs another record in the surface's slot, it is an extra one.
	Claim claim(uint32_t &r_slot, const Inputs &p_inputs) {
		if (slots[r_slot].claimed_fill == fill) {
			const Inputs &inputs = contents[current_buffer][r_slot].inputs;
			if (_same_but_lights(inputs, p_inputs) && _same_lights(inputs, p_inputs)) {
				return CLAIM_KEEP;
			}
			r_slot = _take_slot(nullptr);
			extra_slots.push_back(r_slot);
		}
		Slot &slot = slots[r_slot];
		slot.claimed_fill = fill;
		Content &content = contents[current_buffer][r_slot];
		Claim result = CLAIM_WRITE;
		if (content.valid && _same_but_lights(content.inputs, p_inputs)) {
			if (_same_lights(content.inputs, p_inputs)) {
				return CLAIM_KEEP;
			}
			result = CLAIM_WRITE_LIGHTS;
		}
		content.inputs = p_inputs;
		content.valid = true;
		slot.written_fill = fill;
		return result;
	}

	// Calls p_flush(first, count) for the slots written in this fill.
	template <typename F>
	void for_each_written_span(F p_flush) const {
		uint32_t begin = NO_SLOT;
		uint32_t end = 0;
		for (uint32_t i = 0; i < slots.size(); i++) {
			if (slots[i].written_fill != fill) {
				continue;
			}
			if (begin == NO_SLOT) {
				begin = i;
			} else if (i - end > MAX_SPAN_GAP) {
				p_flush(begin, end - begin);
				begin = i;
			}
			end = i + 1;
		}
		if (begin != NO_SLOT) {
			p_flush(begin, end - begin);
		}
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
};
