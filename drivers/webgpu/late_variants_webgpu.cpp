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

#include "runtime_shaders_webgpu.h"
#include "shader_sources_webgpu.h"

#include "core/templates/safe_refcount.h"
#include "servers/rendering/renderer_rd/shader_rd.h"
#include "servers/rendering/shader_include_db.h"

namespace {
struct LateRequest {
	ShaderRD *shader = nullptr;
	RID version;
	int variant = 0;
};
} // namespace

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
	if (WebGPUShaderSources::skips_variant(request.stage_sources)) {
		// The exporter leaves it out of every bake.
		late.state = LateVariant::STATE_NONE;
		return;
	}
	WebGPUShaderSources::prepare(request.stage_sources);
	for (String &source : request.stage_sources.write) {
		if (!source.is_empty()) {
			source = ShaderIncludeDB::parse_include_files(source);
		}
	}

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
	HashMap<ShaderVersionPair, bool> changed;
	WebGPURuntimeShaders::Result result;
	while (WebGPURuntimeShaders::take_result(result)) {
		LateRequest request;
		{
			MutexLock lock(late_requests_mutex);
			HashMap<uint64_t, LateRequest>::Iterator found = late_requests.find(result.id);
			if (!found) {
				continue; // The version was freed or changed meanwhile.
			}
			request = found->value;
			late_requests.remove(found);
			late_request_count.set(late_requests.size());
		}
		Version *version = request.shader->version_owner.get_or_null(request.version);
		ERR_CONTINUE(version == nullptr);

		MutexLock lock(*version->mutex);
		if (request.shader->_finish_late_variant(version, request.variant, result.bytecode, result.status == WebGPURuntimeShaders::STATUS_FAILED)) {
			changed[{ request.shader, request.version }] = version->valid;
		}
	}
	return changed;
}

#endif // WEBGPU_ENABLED
