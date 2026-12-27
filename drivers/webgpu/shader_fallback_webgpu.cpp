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

#include "rendering_device_driver_webgpu.h"
#include "rendering_shader_container_webgpu.h"
#include "shader_source_webgpu.h"

#include "core/io/marshalls.h"
#include "core/os/mutex.h"
#include "core/os/os.h"
#include "core/templates/hash_map.h"
#include "core/templates/hash_set.h"
#include "core/templates/safe_refcount.h"
#include "core/version.h"
#include "servers/rendering/shader_include_db.h"

#include <cstdlib>

extern "C" {
// Whether the page can supply shaders. p_engine: what a stored shader depends
// on besides its name, so that the page keeps those of other engines apart.
int godot_js_webgpu_start_shader_fallback(const char *p_engine);
// Asks the page for a variant; the answer carries the id. The GLSL of a stage
// that the variant lacks is null.
void godot_js_webgpu_request_shader(int p_id, const char *p_variant, const char *const *p_stage_sources, int p_stage_count);
// Takes one answer, if there is any, and returns its Answer. The bytes are the
// caller's to free().
int godot_js_webgpu_take_shader(int *r_id, uint8_t **r_data, int *r_size);
// Hands the page a finished shader to keep for the next visit.
void godot_js_webgpu_store_shader(const char *p_variant, const uint8_t *p_data, int p_size);
}

namespace WebGPUShaderFallback {

enum Answer {
	ANSWER_NONE, // There is no further answer.
	ANSWER_FAILED,
	ANSWER_BINARY, // What store_shader() got.
	// For each stage its number, the sizes of its SPIR-V and WGSL as 32-bit
	// integers, and both.
	ANSWER_STAGES,
};

struct Variant {
	String key;
	String name;
	Vector<uint64_t> dynamic_buffers;
	Vector<String> stage_sources; // Until the page has them.
	State state = STATE_WAITING;
	// Kept for the session, as a material made in code is often freed and made
	// again.
	Vector<uint8_t> binary;
};

// An answer that the engine has not been told of yet.
struct HeldAnswer {
	uint32_t id = 0;
	Vector<uint8_t> binary;
	uint64_t since_usec = 0;
};

// How long an answer waits for background compiles to end before no more of them
// are started for its sake.
static constexpr uint64_t PATIENCE_USEC = 2000000;

// How long it waits at most. Only for a compile that never ends: going ahead
// next to one can lose the device, and a slow device needs many seconds.
static constexpr uint64_t MAX_HOLD_USEC = 60000000;

static bool enabled = false;
static thread_local RID current_shader;

static Mutex mutex;
// Everything that was asked for. The index is the id the page knows.
static LocalVector<Variant> variants;
static HashMap<String, uint32_t> variant_ids;
static uint32_t sent = 0;
static uint32_t answered = 0;
static SafeNumeric<uint32_t> pending_count; // variants.size() - answered.
static LocalVector<HeldAnswer> held;
// What this frame may still hand out, see _begin_frame().
static bool compiling = false;
static bool hands_out_sync = false;
static bool drains = false;
// What each waiting shader waits for.
static HashMap<RID, HashSet<uint32_t>> waiting;
static LocalVector<RID> newly_waiting;
// Whether update() has anything to do.
static SafeFlag active;

void initialize() {
	const String engine = String(GODOT_VERSION_HASH) + "-" + itos(RenderingShaderContainerWebGPU::FORMAT_VERSION);
	enabled = godot_js_webgpu_start_shader_fallback(engine.utf8().get_data()) != 0;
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

static void _wait(RID p_shader, uint32_t p_id) {
	waiting[p_shader].insert(p_id);
	newly_waiting.push_back(p_shader);
	active.set();
}

State find(const String &p_variant, RID p_shader, Vector<uint8_t> &r_binary) {
	MutexLock lock(mutex);
	const uint32_t *id = variant_ids.getptr(p_variant);
	if (id == nullptr) {
		return STATE_UNKNOWN;
	}
	const Variant &variant = variants[*id];
	if (variant.state == STATE_WAITING) {
		_wait(p_shader, *id);
	}
	r_binary = variant.binary;
	return variant.state;
}

void request(const String &p_variant, RID p_shader, const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers) {
	Variant variant;
	variant.key = p_variant;
	variant.name = p_name;
	variant.dynamic_buffers = p_dynamic_buffers;
	variant.stage_sources = p_stage_sources;

	MutexLock lock(mutex);
	uint32_t id = variants.size();
	const uint32_t *known = variant_ids.getptr(p_variant);
	if (known != nullptr) {
		id = *known; // Another thread was faster.
	} else {
		variants.push_back(variant);
		variant_ids.insert(p_variant, id);
		pending_count.increment();
	}
	_wait(p_shader, id);
}

void forget(RID p_shader) {
	if (!active.is_set()) {
		return;
	}
	MutexLock lock(mutex);
	waiting.erase(p_shader);
	newly_waiting.erase(p_shader);
}

bool is_waiting(RID p_shader) {
	MutexLock lock(mutex);
	return waiting.has(p_shader);
}

uint32_t get_pending_count() {
	return pending_count.get();
}

// The shader that an export would have baked, from the module's output.
static Vector<uint8_t> _build_binary(const Variant &p_variant, const uint8_t *p_data, uint32_t p_size) {
	constexpr uint32_t HEADER_SIZE = 12;
	Ref<RenderingShaderContainerWebGPU> container;
	container.instantiate();
	Vector<RenderingDeviceCommons::ShaderStageSPIRVData> stages;
	for (uint32_t at = 0; at < p_size;) {
		ERR_FAIL_COND_V(p_size - at < HEADER_SIZE, Vector<uint8_t>());
		const uint32_t stage = decode_uint32(p_data + at);
		const uint32_t spirv_size = decode_uint32(p_data + at + 4);
		const uint32_t wgsl_size = decode_uint32(p_data + at + 8);
		at += HEADER_SIZE;
		ERR_FAIL_COND_V(stage >= RenderingDeviceCommons::SHADER_STAGE_MAX, Vector<uint8_t>());
		ERR_FAIL_COND_V(spirv_size > p_size - at || wgsl_size > p_size - at - spirv_size, Vector<uint8_t>());

		RenderingDeviceCommons::ShaderStageSPIRVData data;
		data.shader_stage = RenderingDeviceCommons::ShaderStage(stage);
		data.dynamic_buffers = p_variant.dynamic_buffers;
		data.spirv.resize(spirv_size);
		memcpy(data.spirv.ptrw(), p_data + at, spirv_size);
		stages.push_back(data);
		at += spirv_size;

		PackedByteArray wgsl;
		wgsl.resize(wgsl_size);
		memcpy(wgsl.ptrw(), p_data + at, wgsl_size);
		container->translated_wgsl.push_back(wgsl);
		at += wgsl_size;
	}
	ERR_FAIL_COND_V(stages.is_empty() || !container->set_code_from_spirv(p_variant.name, stages), Vector<uint8_t>());
	return container->to_bytes();
}

// The pipelines of a sky, fog, particle or canvas item shader compile
// synchronously when they are first bound. Next to background compiles that can
// lose the device on some phones (see RenderingDeviceDriverWebGPU::
// _request_background_compile), and here it is this code that picks the moment.
// So these wait until no background compile runs, and no shader that would start
// one is handed out in the same frame, nor while one of them has waited for
// long.
static void _begin_frame() {
	const uint64_t now = OS::get_singleton()->get_ticks_usec();
	compiling = RenderingDeviceDriverWebGPU::has_background_compiles();
	hands_out_sync = false;
	drains = false;
	for (const HeldAnswer &answer : held) {
		drains = drains || (now - answer.since_usec >= PATIENCE_USEC && !RenderingDeviceDriverWebGPU::compiles_in_background(variants[answer.id].name));
	}
}

// Returns whether there was an answer to hand out.
static bool _hand_out_answer(LocalVector<RID> &r_answered) {
	const uint64_t now = OS::get_singleton()->get_ticks_usec();
	for (uint32_t i = 0; i < held.size(); i++) {
		const uint32_t id = held[i].id;
		Variant &variant = variants[id];
		const bool is_sync = !RenderingDeviceDriverWebGPU::compiles_in_background(variant.name);
		if ((is_sync ? compiling : (hands_out_sync || drains)) && now - held[i].since_usec < MAX_HOLD_USEC) {
			continue;
		}
		if (is_sync) {
			hands_out_sync = true;
			RenderingDeviceDriverWebGPU::announce_sync_compile();
		} else {
			compiling = true;
		}

		variant.binary = held[i].binary;
		variant.state = variant.binary.is_empty() ? STATE_FAILED : STATE_READY;
		held.remove_at(i);
		answered++;
		pending_count.decrement();
		for (KeyValue<RID, HashSet<uint32_t>> &E : waiting) {
			if (E.value.erase(id) && !r_answered.has(E.key)) {
				r_answered.push_back(E.key);
			}
		}
		return true;
	}
	return false;
}

// Returns whether there was a request to send.
static bool _send_request() {
	if (sent == variants.size()) {
		return false;
	}
	Variant &variant = variants[sent];
	WebGPUShaderSource::prepare(variant.stage_sources);
	LocalVector<CharString> sources;
	for (const String &source : variant.stage_sources) {
		sources.push_back(source.is_empty() ? CharString() : ShaderIncludeDB::parse_include_files(source).utf8());
	}
	variant.stage_sources.clear();
	LocalVector<const char *> pointers;
	for (const CharString &source : sources) {
		pointers.push_back(source.length() ? source.get_data() : nullptr);
	}
	godot_js_webgpu_request_shader(sent, variant.key.utf8().get_data(), pointers.ptr(), pointers.size());
	sent++;
	return true;
}

// Returns whether there was an answer to take.
static bool _take_answer() {
	int id = 0;
	uint8_t *data = nullptr;
	int size = 0;
	const int answer = godot_js_webgpu_take_shader(&id, &data, &size);
	if (answer == ANSWER_NONE) {
		return false;
	}
	const Variant &variant = variants[id];
	Vector<uint8_t> binary;
	if (answer == ANSWER_BINARY) {
		binary.resize(size);
		memcpy(binary.ptrw(), data, size);
	} else if (answer == ANSWER_STAGES) {
		binary = _build_binary(variant, data, size);
		if (!binary.is_empty()) {
			godot_js_webgpu_store_shader(variant.key.utf8().get_data(), binary.ptr(), binary.size());
		}
	}
	free(data);
	held.push_back({ (uint32_t)id, binary, OS::get_singleton()->get_ticks_usec() });
	return true;
}

bool update(bool p_new_frame, LocalVector<RID> &r_waiting, LocalVector<RID> &r_answered, bool &r_worked) {
	r_worked = false;
	if (!active.is_set()) {
		return false;
	}

	MutexLock lock(mutex);
	if (p_new_frame) {
		_begin_frame();
	}
	const bool has_sent = _send_request();
	const bool has_taken = _take_answer();
	const bool has_handed_out = _hand_out_answer(r_answered);
	r_worked = has_sent || has_taken || has_handed_out;
	for (const RID &shader : r_answered) {
		if (waiting[shader].is_empty()) {
			waiting.erase(shader);
		}
	}

	for (const RID &shader : newly_waiting) {
		if (waiting.has(shader) && !r_waiting.has(shader)) {
			r_waiting.push_back(shader);
		}
	}
	newly_waiting.clear();

	// Answers nobody waits for any more are still taken: they are kept.
	if (answered == variants.size()) {
		active.clear();
	}
	return !waiting.is_empty();
}

} // namespace WebGPUShaderFallback

#endif // WEBGPU_ENABLED
