/**************************************************************************/
/*  push_constant_slots_webgpu.h                                           */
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

// Decides which slot of the push-constant buffer a draw or dispatch reads.
// WebGPU has no push constants: the driver keeps them in a storage buffer and
// binds a slot of it with a dynamic offset.
//
// There are two ways to get one. Shared slots are found by their contents. Most
// draws push the same few words every frame, only not at the same place in the
// frame: one object more in a shadow moves every draw after it. Such a draw
// finds its values in the slot that already holds them, and nothing is uploaded.
//
// Owned slots belong to a cached render bundle. It has their offsets recorded and
// can only draw with new values when those are written to the same slots.
//
// This class owns the CPU copy of the buffer and says what to upload; the
// buffer itself belongs to the driver.
class PushConstantSlotsWebGPU {
public:
	static constexpr uint32_t SLOT_SIZE = 256; // Matches the dynamic offset alignment limit.
	static constexpr uint32_t NO_SLOT = UINT32_MAX;

private:
	struct Slot {
		uint32_t hash = 0;
		uint32_t next = NO_SLOT; // In the same bucket.
		uint32_t words = 0;
		uint32_t owner = 0; // 0 when no bundle has it.
		bool in_bucket = false; // A shared slot.
		uint32_t last_frame = 0;
	};

	LocalVector<uint32_t> shadow; // What the buffer holds once the dirty slots are uploaded.
	LocalVector<Slot> slots;
	LocalVector<uint32_t> buckets; // First slot of each; as many as slots, a power of two.
	LocalVector<uint32_t> last_slots; // Of the nth push, the last time.
	LocalVector<uint32_t> dirty_slots;
	LocalVector<uint32_t> dirty_spans;
	uint32_t frame = 64; // Slots start at 0, unused for long.
	uint32_t pushes = 0; // This frame.
	uint32_t used = 0; // Slots of this frame. They must not change before it ends.
	uint32_t hand = 0; // Where the search for a free slot continues.
	uint32_t last_owner = 0;
	bool idle_exhausted = false; // Every slot is likely needed again.
	bool upload_all = false;
	bool dirty_slots_need_sort = false;

	uint32_t *_words_of(uint32_t p_slot) { return shadow.ptr() + p_slot * (SLOT_SIZE / sizeof(uint32_t)); }
	bool _holds(uint32_t p_slot, const uint32_t *p_data, uint32_t p_words);
	void _mark_dirty(uint32_t p_slot);
	uint32_t _use(uint32_t p_slot);
	void _write(uint32_t p_slot, const uint32_t *p_data, uint32_t p_words);
	void _disown(uint32_t p_slot);
	uint32_t _find_free();

public:
	void set_upload_all(bool p_enable) { upload_all = p_enable; }

	// For a new, zeroed buffer of this size: a power of two times SLOT_SIZE.
	// Forgets every slot, also the owned ones.
	void reset(uint32_t p_size);

	// Slots of the frames before may change from here on. Safe although the GPU
	// still draws them: an upload takes its place after the commands submitted.
	void begin_frame();

	// The offset in bytes of a shared slot with these values, or NO_SLOT when
	// this frame uses them all.
	uint32_t push(const uint32_t *p_data, uint32_t p_words);

	// Owned slots. An owner that does not use one for a while can lose it.
	uint32_t create_owner() { return ++last_owner; }
	uint32_t push_owned(uint32_t p_owner, const uint32_t *p_data, uint32_t p_words);

	enum Reuse {
		REUSE_OK, // The slot has the values now.
		REUSE_IN_USE, // It is drawn with others in this frame.
		REUSE_NOT_OWNED, // It is shared, or was lost.
	};
	// For a slot from push (then the owner is 0) or push_owned.
	Reuse reuse(uint32_t p_owner, uint32_t p_offset, const uint32_t *p_data, uint32_t p_words);
	void release_owned(uint32_t p_owner, const LocalVector<uint32_t> &p_offsets);

	// What to upload before the next submission: [begin, end) in bytes, in
	// order. Valid until the next call.
	const LocalVector<uint32_t> &take_dirty_spans();

	const uint8_t *get_shadow() const { return (const uint8_t *)shadow.ptr(); }
	uint32_t get_slot_count() const { return slots.size(); }
	uint32_t get_used_count() const { return used; }
	// Whether the next frames need a larger buffer.
	bool is_crowded() const { return idle_exhausted || used * 2 > slots.size(); }
};
