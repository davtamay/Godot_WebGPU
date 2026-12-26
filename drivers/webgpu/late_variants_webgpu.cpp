/**************************************************************************/
/*  late_variants_webgpu.cpp                                              */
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

// The part of ShaderRD that has a material's shader compiled at run time when
// it was not baked. It is here because upstream has nothing like it: a desktop
// driver compiles such a shader on the spot.

#ifdef WEBGPU_ENABLED

#include "rendering_device_driver_webgpu.h"
#include "runtime_shaders_webgpu.h"

#include "core/os/os.h"
#include "core/templates/local_vector.h"
#include "core/templates/safe_refcount.h"
#include "servers/rendering/renderer_rd/shader_rd.h"

namespace {
struct LateRequest {
	ShaderRD *shader = nullptr;
	RID version;
	int variant = 0;
};

struct HeldResult {
	WebGPURuntimeShaders::Result result;
	uint64_t since_usec = 0;
};
} // namespace

// How long a finished shader waits for background compiles to end before no
// more of them are started for its sake.
static constexpr uint64_t PATIENCE_USEC = 2000000;

// How long it waits at most. Only for a compile that never ends: going ahead
// next to one can lose the device, and a slow device needs many seconds.
static constexpr uint64_t MAX_HOLD_USEC = 60000000;

// How long a frame works on shaders that are compiled at run time. One step
// takes a few milliseconds, and several shaders are often ready at once.
static constexpr uint64_t FRAME_BUDGET_USEC = 2000;

// The variants being compiled at run time, by the number they were asked for.
static HashMap<uint64_t, LateRequest> late_requests;
static Mutex late_requests_mutex;
static SafeNumeric<uint32_t> late_request_count;

// What this platform cannot compile stays unavailable: version_get_shader
// returns a null RID. The actionable cause is reported once instead of letting
// every variant fail. The usual culprit is a material constructed at runtime
// (e.g. StandardMaterial3D.new() in a script): the export-time shader baker
// only sees saved resources, so store such materials as .tres files.
void ShaderRD::_report_missing(Version *p_version) {
#ifdef WEBGPU_MISSED_SHADERS_ENABLED
	WebGPUMissedShaders::report(name, p_version->material_source);
#else
	ERR_PRINT(vformat("Shader '%s' is missing from the baked shader cache and cannot be compiled at runtime. If a script builds materials in code (e.g. StandardMaterial3D.new()), save them as resource files so the exporter can bake their shaders.", name));
#endif
}

// Starts the group of a version that was not baked, if it can be compiled at
// run time.
bool ShaderRD::_start_late_version(Version *p_version, int p_group) {
	// The engine's own shaders are used right after they are made and cannot
	// wait, so only a material's are compiled at run time.
	if (!p_version->from_material || !WebGPURuntimeShaders::is_available()) {
		return false;
	}
#ifdef WEBGPU_MISSED_SHADERS_ENABLED
	WebGPUMissedShaders::report(name, p_version->material_source, true);
#endif
	p_version->late_source_sha1 = _version_get_sha1(p_version);
	p_version->late_variants.resize_initialized(variant_defines.size());
	for (const int &variant : group_to_variant_map[p_group]) {
		if (!variants_enabled[variant]) {
			continue;
		}
		p_version->late_variants.write[variant].state = LateVariant::STATE_MISSING;
		if (p_version->embedded) {
			// Its owner makes all of its pipelines in one go.
			_request_late_variant(p_version, variant);
		}
	}
	return true;
}

// Called when a material sets the version's code. The same code again keeps
// what has arrived or is on its way.
bool ShaderRD::_keeps_late_variants(Version *p_version) {
	p_version->from_material = true;
	return !p_version->late_variants.is_empty() && p_version->late_source_sha1 == _version_get_sha1(p_version);
}

void ShaderRD::_forget_late_variants(Version *p_version) {
	if (p_version->late_variants.is_empty()) {
		return;
	}
	MutexLock lock(late_requests_mutex);
	for (const LateVariant &late : p_version->late_variants) {
		late_requests.erase(late.request);
	}
	late_request_count.set(late_requests.size());
	p_version->late_variants.clear();
}

void ShaderRD::_request_late_variant(Version *p_version, int p_variant) {
	LateVariant &late = p_version->late_variants.write[p_variant];

	CompileData compile_data;
	compile_data.version = p_version;
	compile_data.group = variant_to_group[p_variant];

	WebGPURuntimeShaders::Request request;
	request.name = name + ":" + itos(p_variant);
	request.stage_sources = _build_variant_stage_sources(p_variant, compile_data);
	request.dynamic_buffers = dynamic_buffers;
	{
		static uint64_t last_request = 0;
		MutexLock lock(late_requests_mutex);
		request.id = ++last_request;
		late_requests[request.id] = { this, p_version->self, p_variant };
		late_request_count.set(late_requests.size());
	}
	late.state = LateVariant::STATE_REQUESTED;
	late.request = request.id;
	WebGPURuntimeShaders::request(request);
}

// Returns whether the version changed for those who use it.
bool ShaderRD::_finish_late_variant(Version *p_version, int p_variant, const Vector<uint8_t> &p_bytecode, bool p_failed) {
	RID shader;
	if (!p_bytecode.is_empty()) {
		shader = RD::get_singleton()->shader_create_from_bytecode_with_samplers(p_bytecode, RID(), immutable_samplers);
	}
	p_version->variants.write[p_variant] = shader;

	LateVariant *late = p_version->late_variants.ptrw();
	late[p_variant].request = 0;
	late[p_variant].state = p_failed ? LateVariant::STATE_FAILED : LateVariant::STATE_NONE;

	if (p_version->valid) {
		if (p_failed) {
			// Its draws are left out for good, which nothing else would tell.
			_report_missing(p_version);
		}
		return shader.is_valid();
	}

	// All that was asked for before the first draw has to be there.
	bool failed = false;
	for (const LateVariant &E : p_version->late_variants) {
		if (E.state == LateVariant::STATE_REQUESTED) {
			return false;
		}
		failed = failed || E.state == LateVariant::STATE_FAILED;
	}
	if (failed) {
		p_version->late_variants.clear();
		_report_missing(p_version);
	} else {
		p_version->valid = true;
	}
	return true;
}

bool ShaderRD::version_is_pending(RID p_version) {
	if (version_is_valid(p_version)) {
		return false;
	}
	Version *version = version_owner.get_or_null(p_version);
	ERR_FAIL_NULL_V(version, false);

	MutexLock lock(*version->mutex);
	for (const LateVariant &late : version->late_variants) {
		if (late.state == LateVariant::STATE_REQUESTED) {
			return true;
		}
	}
	return false;
}

bool ShaderRD::version_is_late(RID p_version) {
	Version *version = version_owner.get_or_null(p_version);
	ERR_FAIL_NULL_V(version, false);

	MutexLock lock(*version->mutex);
	return !version->late_variants.is_empty();
}

bool ShaderRD::version_awaits_variant(RID p_version, int p_variant) {
	Version *version = version_owner.get_or_null(p_version);
	ERR_FAIL_NULL_V(version, false);

	MutexLock lock(*version->mutex);
	version_is_valid(p_version); // Finds out what is missing if nobody has asked.
	if (version->late_variants.is_empty()) {
		return false;
	}
	ERR_FAIL_INDEX_V(p_variant, version->late_variants.size(), false);
	if (version->late_variants[p_variant].state == LateVariant::STATE_MISSING) {
		_request_late_variant(version, p_variant);
	}
	return version->late_variants[p_variant].state != LateVariant::STATE_NONE;
}

bool ShaderRD::has_late_requests() {
	return late_request_count.get() > 0;
}

HashMap<ShaderRD::ShaderVersionPair, bool> ShaderRD::take_late_variants() {
	// The pipelines of a sky, fog, particle or canvas item shader compile
	// synchronously when they are first bound. Next to background compiles that
	// can lose the device on some phones (see RenderingDeviceDriverWebGPU::
	// _request_background_compile), and here it is this code that picks the
	// moment. So these wait until no background compile runs, and no shader that
	// would start one is handed out in the same frame, nor while one of them has
	// waited for long. Only the render thread comes here.
	static LocalVector<HeldResult> held;
	static bool sync_waits_long = false; // As of the last frame.

	// Every frame does at least one step of each kind, so nothing waits forever
	// on a slow device. What is left over is for the next frames; there is one
	// for as long as has_late_requests().
	const uint64_t now = OS::get_singleton()->get_ticks_usec();
	const auto is_budget_spent = [now]() {
		return OS::get_singleton()->get_ticks_usec() - now >= FRAME_BUDGET_USEC;
	};
	bool worked = true;
	while (worked) {
		worked = WebGPURuntimeShaders::start_next();
		WebGPURuntimeShaders::Result taken;
		if (WebGPURuntimeShaders::take_result(taken)) {
			held.push_back({ taken, now });
			worked = true;
		}
		if (is_budget_spent()) {
			break;
		}
	}

	bool compiling = RenderingDeviceDriverWebGPU::has_background_compiles();
	bool hands_out_sync = false;
	const bool drains = sync_waits_long;
	sync_waits_long = false;
	HashMap<ShaderVersionPair, bool> changed;
	for (uint32_t i = 0; i < held.size();) {
		LateRequest request;
		{
			MutexLock lock(late_requests_mutex);
			HashMap<uint64_t, LateRequest>::Iterator found = late_requests.find(held[i].result.id);
			if (!found) {
				held.remove_at(i); // The version was freed or changed meanwhile.
				continue;
			}
			request = found->value;
		}
		Version *version = request.shader->version_owner.get_or_null(request.version);
		const bool is_sync = !RenderingDeviceDriverWebGPU::compiles_in_background(request.shader->name);
		const uint64_t waited_usec = now - held[i].since_usec;
		if ((is_sync ? compiling : (hands_out_sync || drains)) && waited_usec < MAX_HOLD_USEC) {
			sync_waits_long = sync_waits_long || (is_sync && waited_usec >= PATIENCE_USEC);
			i++;
			continue;
		}
		if (is_sync) {
			hands_out_sync = true;
		} else {
			compiling = true;
		}
		const WebGPURuntimeShaders::Result result = held[i].result;
		held.remove_at(i);
		{
			MutexLock lock(late_requests_mutex);
			late_requests.erase(result.id);
			late_request_count.set(late_requests.size());
		}
		ERR_CONTINUE(version == nullptr);

		MutexLock lock(*version->mutex);
		if (request.shader->_finish_late_variant(version, request.variant, result.bytecode, result.status == WebGPURuntimeShaders::STATUS_FAILED)) {
			changed[{ request.shader, request.version }] = version->valid;
		}
		if (is_budget_spent()) {
			break;
		}
	}
	return changed;
}

#endif // WEBGPU_ENABLED
