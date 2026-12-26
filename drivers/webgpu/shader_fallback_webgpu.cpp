/**************************************************************************/
/*  shader_fallback_webgpu.cpp                                            */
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

#include "shader_fallback_webgpu.h"

#ifdef WEBGPU_ENABLED

#include "core/os/mutex.h"
#include "core/templates/hash_map.h"
#include "core/templates/hash_set.h"
#include "core/templates/safe_refcount.h"

#include <cstdlib>

extern "C" {
// Whether the page provides __godotWebGPUShaderFallback().
int godot_js_webgpu_has_shader_fallback();
// Asks the page for a file; the answer carries the id.
void godot_js_webgpu_request_shader(int p_id, const char *p_file);
// Takes one answer, if there is any. The bytes are the caller's to free();
// null means that the page has no such file.
int godot_js_webgpu_take_shader(int *r_id, uint8_t **r_data, int *r_size);
}

namespace WebGPUShaderFallback {

static bool enabled = false;
static thread_local RID current_shader;

static Mutex mutex;
// Files asked for and not answered. The index is the id the page knows.
static LocalVector<String> requested;
static uint32_t sent = 0;
// Answered files. Empty: the page does not have it.
static HashMap<String, Vector<uint8_t>> files;
// What each waiting shader waits for.
static HashMap<RID, HashSet<String>> waiting;
static LocalVector<RID> newly_waiting;
// Whether update() has anything to do.
static SafeFlag active;

void initialize() {
	enabled = godot_js_webgpu_has_shader_fallback() != 0;
}

bool is_enabled() {
	return enabled;
}

MaterialScope::MaterialScope(RID p_shader) :
		previous(current_shader) {
	current_shader = p_shader;
}

MaterialScope::~MaterialScope() {
	current_shader = previous;
}

RID get_current_shader() {
	return current_shader;
}

bool request(const String &p_file, RID p_shader) {
	if (!enabled || p_shader.is_null()) {
		return false;
	}

	MutexLock lock(mutex);
	if (files.has(p_file)) {
		return false;
	}
	if (!requested.has(p_file)) {
		requested.push_back(p_file);
	}
	waiting[p_shader].insert(p_file);
	newly_waiting.push_back(p_shader);
	active.set();
	return true;
}

Vector<uint8_t> get_file(const String &p_file) {
	if (!enabled) {
		return Vector<uint8_t>();
	}
	MutexLock lock(mutex);
	const Vector<uint8_t> *file = files.getptr(p_file);
	return file != nullptr ? *file : Vector<uint8_t>();
}

void forget(RID p_shader) {
	if (!active.is_set()) {
		return;
	}
	MutexLock lock(mutex);
	waiting.erase(p_shader);
	newly_waiting.erase(p_shader);
}

bool update(LocalVector<RID> &r_waiting, LocalVector<RID> &r_answered) {
	if (!active.is_set()) {
		return false;
	}

	MutexLock lock(mutex);
	for (; sent < requested.size(); sent++) {
		godot_js_webgpu_request_shader(sent, requested[sent].utf8().get_data());
	}

	int id = 0;
	uint8_t *data = nullptr;
	int size = 0;
	while (godot_js_webgpu_take_shader(&id, &data, &size)) {
		Vector<uint8_t> file;
		if (data != nullptr) {
			file.resize(size);
			memcpy(file.ptrw(), data, size);
			free(data);
		}
		const String &name = requested[id];
		files.insert(name, file);

		LocalVector<RID> done;
		for (KeyValue<RID, HashSet<String>> &E : waiting) {
			if (E.value.erase(name) && E.value.is_empty()) {
				done.push_back(E.key);
			}
		}
		for (const RID &shader : done) {
			waiting.erase(shader);
			newly_waiting.erase(shader);
			r_answered.push_back(shader);
		}
	}

	for (const RID &shader : newly_waiting) {
		r_waiting.push_back(shader);
	}
	newly_waiting.clear();

	// Answers nobody waits for any more are still taken: they are kept.
	if (files.size() == requested.size()) {
		active.clear();
	}
	return !waiting.is_empty();
}

} // namespace WebGPUShaderFallback

#endif // WEBGPU_ENABLED
