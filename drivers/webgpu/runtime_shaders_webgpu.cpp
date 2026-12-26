/**************************************************************************/
/*  runtime_shaders_webgpu.cpp                                            */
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

#include "runtime_shaders_webgpu.h"

#ifdef WEBGPU_ENABLED

#include "rendering_shader_container_webgpu.h"
#include "shader_sources_webgpu.h"

#include "core/os/mutex.h"
#include "core/string/print_string.h"
#include "core/templates/hash_map.h"
#include "core/templates/local_vector.h"
#include "servers/rendering/shader_include_db.h"

#include <cstdlib>

// The compiler runs in a Web Worker that the page owns; the functions below are
// in library_godot_webgpu.js. A stage's buffers are allocated there and freed
// here.
extern "C" {
struct GodotWebGPULateStage {
	int32_t id;
	int32_t stage;
	int32_t status;
	uint8_t *wgsl;
	int32_t wgsl_size;
	uint8_t *spirv;
	int32_t spirv_size;
	char *log;
};

int godot_js_webgpu_late_shaders_available();
void godot_js_webgpu_late_shaders_preload();
void godot_js_webgpu_late_shaders_compile(int p_id, int p_stage, const char *p_glsl, int p_client_version, int p_spirv_version);
int godot_js_webgpu_late_shaders_take(GodotWebGPULateStage *r_stage);
}

namespace WebGPURuntimeShaders {

// What the worker reports for a stage, see shader_module/module.cpp. Any other
// value means that there is no usable answer.
enum StageStatus {
	STAGE_STATUS_OK,
	STAGE_STATUS_GLSL_ERROR,
	STAGE_STATUS_PASS_ERROR,
	STAGE_STATUS_TINT_ERROR,
};

struct Job {
	Request request;
	Ref<RenderingShaderContainerWebGPU> container;
	Vector<RenderingDeviceCommons::ShaderStageSPIRVData> stages;
	int waiting = 0;
	Status status = STATUS_COMPILED;
};

static bool available = false;

static Mutex mutex;
static LocalVector<Request> queued;

// What the exporter compiles for: its editor runs on Vulkan, and that driver's
// versions are used for the GLSL (RenderingShaderContainerFormatVulkan). Tint
// does not accept the shaders as an older SPIR-V.
static constexpr RenderingDeviceCommons::ShaderLanguageVersion LANGUAGE_VERSION = RenderingDeviceCommons::SHADER_LANGUAGE_VULKAN_VERSION_1_1;
static constexpr RenderingDeviceCommons::ShaderSpirvVersion SPIRV_VERSION = RenderingDeviceCommons::SHADER_SPIRV_VERSION_1_3;

// By request ID. Render thread only, like the page's side of it.
static HashMap<int, Job> jobs;

// Results of what is not compiled at all. Render thread only.
static LocalVector<Result> skipped;

void initialize() {
	available = godot_js_webgpu_late_shaders_available() != 0;
}

bool is_available() {
	return available;
}

void preload() {
	if (available) {
		godot_js_webgpu_late_shaders_preload();
	}
}

void request(const Request &p_request) {
	MutexLock lock(mutex);
	queued.push_back(p_request);
}

bool start_next() {
	Request next;
	{
		MutexLock lock(mutex);
		if (queued.is_empty()) {
			return false;
		}
		next = queued[0];
		queued.remove_at(0);
	}
	if (WebGPUShaderSources::skips_variant(next.stage_sources)) {
		// The exporter leaves it out of every bake.
		Result result;
		result.id = next.id;
		result.status = STATUS_EXCLUDED;
		skipped.push_back(result);
		return true;
	}
	WebGPUShaderSources::prepare(next.stage_sources);

	Job &job = jobs[(int)next.id];
	job.container.instantiate();
	for (int i = 0; i < next.stage_sources.size(); i++) {
		if (next.stage_sources[i].is_empty()) {
			continue;
		}
		job.waiting++;
		godot_js_webgpu_late_shaders_compile((int)next.id, i, ShaderIncludeDB::parse_include_files(next.stage_sources[i]).utf8().get_data(), LANGUAGE_VERSION, SPIRV_VERSION);
	}
	next.stage_sources.clear(); // Not needed again.
	job.request = next;
	return true;
}

static void _add_stage(Job &p_job, const GodotWebGPULateStage &p_stage) {
	p_job.waiting--;
	if (p_stage.status != STAGE_STATUS_OK) {
		print_verbose(vformat("Shader '%s' stage #%d was not compiled at run time (status %d): %s", p_job.request.name, p_stage.stage, p_stage.status, String::utf8(p_stage.log)));
		const bool excluded = p_stage.status == STAGE_STATUS_PASS_ERROR || p_stage.status == STAGE_STATUS_TINT_ERROR;
		p_job.status = MAX(p_job.status, excluded ? STATUS_EXCLUDED : STATUS_FAILED);
		return;
	}
	PackedByteArray &wgsl = p_job.container->translated_wgsl[p_stage.stage];
	wgsl.resize(p_stage.wgsl_size);
	memcpy(wgsl.ptrw(), p_stage.wgsl, p_stage.wgsl_size);

	RenderingDeviceCommons::ShaderStageSPIRVData stage;
	stage.shader_stage = (RenderingDeviceCommons::ShaderStage)p_stage.stage;
	stage.dynamic_buffers = p_job.request.dynamic_buffers;
	stage.spirv.resize(p_stage.spirv_size);
	memcpy(stage.spirv.ptrw(), p_stage.spirv, p_stage.spirv_size);
	p_job.stages.push_back(stage);
}

bool take_result(Result &r_result) {
	if (!skipped.is_empty()) {
		r_result = skipped[skipped.size() - 1];
		skipped.resize(skipped.size() - 1);
		return true;
	}

	GodotWebGPULateStage stage = {};
	while (godot_js_webgpu_late_shaders_take(&stage)) {
		HashMap<int, Job>::Iterator found = jobs.find(stage.id);
		if (found) {
			_add_stage(found->value, stage);
		}
		free(stage.wgsl);
		free(stage.spirv);
		free(stage.log);
		ERR_CONTINUE(!found);

		Job &job = found->value;
		if (job.waiting > 0) {
			continue;
		}
		r_result = Result();
		r_result.id = job.request.id;
		r_result.status = job.status;
		if (job.status == STATUS_COMPILED) {
			// The exporter's order, whichever stage was finished first.
			struct StageOrder {
				bool operator()(const RenderingDeviceCommons::ShaderStageSPIRVData &p_a, const RenderingDeviceCommons::ShaderStageSPIRVData &p_b) const {
					return p_a.shader_stage < p_b.shader_stage;
				}
			};
			job.stages.sort_custom<StageOrder>();
			if (job.container->set_code_from_spirv(job.request.name, job.stages)) {
				r_result.bytecode = job.container->to_bytes();
			} else {
				r_result.status = STATUS_EXCLUDED;
			}
		}
		jobs.remove(found);
		return true;
	}
	return false;
}

} // namespace WebGPURuntimeShaders

#endif // WEBGPU_ENABLED
