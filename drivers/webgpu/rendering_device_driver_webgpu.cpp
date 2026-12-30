/**************************************************************************/
/*  rendering_device_driver_webgpu.cpp                                    */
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

#include "rendering_device_driver_webgpu.h"

#include "first_images_webgpu.h"
#include "frame_trace_webgpu.h"
#include "missed_shaders_webgpu.h"
#include "recorded_shaders_webgpu.h"
#include "shader_fallback_webgpu.h"



#include "core/config/project_settings.h"
#include "core/crypto/crypto_core.h"
#include "core/io/file_access.h"
#include "core/os/os.h"
#include "core/string/print_string.h"
#include "core/version.h"
#include "servers/rendering/rendering_server_default.h"

#include <emscripten/proxying.h>
#include <emscripten/threading.h>

#include <type_traits>
#include <zstd.h>

// The emdawnwebgpu bindings keep their JS object tables on the thread that
// imported the device, and WebGPU objects cannot be shared across workers.
// The engine creates resources from worker threads (ShaderRD variant loads,
// resource loading), so creation and destruction proxy synchronously to the
// main thread. The main thread processes the system proxying queue while it
// is blocked on futexes (e.g. waiting on WorkerThreadPool group tasks), so
// the queue can run while the main thread waits for those tasks. Texture
// and buffer uploads also record transfer commands on resource-loader threads;
// their commands must use the same table as resource creation.
template <typename F>
static auto _webgpu_run_on_main(F p_func) -> decltype(p_func()) {
	using ReturnType = decltype(p_func());
	if constexpr (std::is_void_v<ReturnType>) {
		struct Context {
			F *func;
		} context = { &p_func };
		emscripten_proxy_sync(emscripten_proxy_get_system_queue(), emscripten_main_runtime_thread_id(), [](void *p_context) { (*((Context *)p_context)->func)(); }, &context);
	} else {
		ReturnType result{};
		struct Context {
			F *func;
			ReturnType *result;
		} context = { &p_func, &result };
		emscripten_proxy_sync(emscripten_proxy_get_system_queue(), emscripten_main_runtime_thread_id(), [](void *p_context) { Context *c = (Context *)p_context; *c->result = (*c->func)(); }, &context);
		return result;
	}
}

// Re-enters the same method on the main thread (where the guard passes).
#define WEBGPU_MAIN_THREAD_GUARD(...)                                 \
	if (!emscripten_is_main_runtime_thread()) {                       \
		return _webgpu_run_on_main([&]() { return __VA_ARGS__; });    \
	}


// See platform/web/js/libs/library_godot_webgpu.js.
extern "C" {
// Returns 1 for bgra8unorm, 2 for rgba8unorm.
int godot_js_webgpu_preferred_format();
// 0 when the page URL carries ?nobundles (benchmark A/B switch).
int godot_js_webgpu_use_bundles();
// 0 when the page URL carries ?nodestroy (freed resources only released).
int godot_js_webgpu_use_deferred_destroy();
// 1 when the browser understands GPUTextureUsage.TRANSIENT_ATTACHMENT
// (core in Chromium 149+, no adapter feature to request).
int godot_js_webgpu_has_transient_attachments();
// 0 when the page URL carries ?noswizzle (benchmark A/B switch for the
// native view-swizzle path).
int godot_js_webgpu_use_native_swizzle();
// 0 when the page URL carries ?nobc (benchmark A/B switch for
// block-compressed texture support).
int godot_js_webgpu_use_bc();
// 0 when the page URL carries ?noetc (benchmark A/B switch for the mobile
// compressed-texture families, ETC2/EAC and ASTC together).
int godot_js_webgpu_use_etc();
// Publishes the pipeline-warm backlog (queued + compiles in flight) to the
// page, so a loading overlay can hold until the first-visit compile settles.
void godot_js_webgpu_report_warm_pending(int p_pending);
// 0 when the page URL carries ?nowarm (benchmark A/B switch for the
// background pipeline warm).
int godot_js_webgpu_use_warm();
int godot_js_webgpu_pack_covers_warm();
int godot_js_webgpu_use_pipeline_gate();
WGPURenderPipeline godot_js_webgpu_try_ready_pipeline(WGPUDevice p_device, const WGPURenderPipelineDescriptor *p_desc);
// 0 when the page URL carries ?nopipelinekeys (A/B switch for the recorded
// pipeline list); 1 when it carries ?recordpipelines.
int godot_js_webgpu_use_pipeline_keys();
// 0 when the page URL carries ?nopipelinehold (A/B switch for holding frames
// while recorded pipelines compile).
int godot_js_webgpu_use_pipeline_hold();
int godot_js_webgpu_clean_reveal();
// 0 when the page URL carries ?nocompileskip.
int godot_js_webgpu_use_compile_skip();
// 0 when the page URL carries ?nolazymodules.
int godot_js_webgpu_use_lazy_modules();
// 1 when the page asks for other-MSAA twins (?precompilemsaa or
// window.__godotWebGPUPrecompileOtherMsaa).
int godot_js_webgpu_precompile_other_msaa();
// Publishes the sum as window.__godotWebGPUCompilesPending. The loading screen
// waits for the pipelines only.
void godot_js_webgpu_report_compiles_pending(int p_pipelines, int p_late_shaders);
// ?precompilemax=N: recorded pipelines compiling at once (-1 = default).
int godot_js_webgpu_precompile_max();
int godot_js_webgpu_boot_slots();
// 0 when the page URL carries ?noeagermodules (A/B switch for creating the
// shader modules of recorded pipelines when their shader loads).
int godot_js_webgpu_eager_modules();
// 1 while the page's start-up loading screen is up (GodotWebGPUHold).
int godot_js_webgpu_loading_shown();
int godot_js_webgpu_use_late_fallbacks();
int godot_js_webgpu_use_held_fallbacks();
// 0 when the page URL carries ?classicmsaa (A/B switch for resolving MSAA
// inside the last pass that draws to the image).
int godot_js_webgpu_use_in_pass_msaa_resolve();
// 1 on tile-based GPUs, 0 elsewhere or with ?computeglow; ?rasterglow forces 1.
int godot_js_webgpu_prefers_render_pass_effects();
// Shows (pending > 0) or removes (0) the page note for held frames.
void godot_js_webgpu_report_frame_hold(int p_pending);
void godot_js_webgpu_report_one_time_work();
int godot_js_webgpu_record_pipelines();
// Publishes the recorded keys as the text of a keys file.
void godot_js_webgpu_publish_pipeline_keys(const char *p_text);
// 0 when the page URL carries ?nofastpath (benchmark A/B switch for the
// identity bundle fast path).
int godot_js_webgpu_use_fastpath();
// 0 on tile-based GPUs or with ?noindirect, 1 elsewhere or with ?indirect
// (indirect draw parameters in cached bundles).
int godot_js_webgpu_use_indirect();
// 0 when the page URL carries ?nodiff (benchmark A/B switch for the
// flush of a dynamic buffer that uploads only what changed).
int godot_js_webgpu_use_diff_flush();
// 0 when the page URL carries ?nozeroskip (uploads zeros into new buffers
// like any other data).
int godot_js_webgpu_use_zero_skip();
// 0 when the page URL carries ?nowritebatch (benchmark A/B switch for
// uploading staging regions at submission rather than as each copy is recorded).
int godot_js_webgpu_initial_upload();
int godot_js_webgpu_use_write_batching();
// 0 when the page URL carries ?nostateskip (benchmark A/B switch for
// skipping pipeline and buffer binds that repeat what is already bound).
int godot_js_webgpu_use_state_skip();
// 0 when the page URL carries ?alwayscapture (benchmark A/B switch for
// encoding passes whose streams rarely repeat directly instead of capturing).
int godot_js_webgpu_use_capture_gate();
// N when the page URL carries ?bundleslots=N (benchmark A/B switch for the
// size of each framebuffer's bundle ring), else 0.
int godot_js_webgpu_bundle_slots();
// 0 when the page URL carries ?nojsops (benchmark A/B switch for encoding
// each render-pass command through its own binding call).
int godot_js_webgpu_use_js_ops();
// 0 when the page URL carries ?noflushrange (benchmark A/B switch for
// diffing only the range a flush names instead of the whole buffer).
int godot_js_webgpu_use_flush_range();
// 0 when the page URL carries ?nopasselide (benchmark A/B switch for opening
// load-only render passes at begin even when they draw nothing).
int godot_js_webgpu_use_pass_elide();
int godot_js_webgpu_use_shadow_pass_merge();
// 0 when the page URL carries ?nopcdiff (benchmark A/B switch for uploading
// every push-constant slot each frame instead of only the changed ones).
int godot_js_webgpu_use_push_constant_diff();
// 0 when the page URL carries ?nolazyunmap (benchmark A/B switch for
// uploading a whole staging buffer at every unmap).
int godot_js_webgpu_use_lazy_unmap();
// 0 when the page URL carries ?noreadbackmirror (A/B switch for keeping no
// CPU copy of vertex and index buffers; readbacks of them then return the
// download buffer's unfilled contents, as before).
int godot_js_webgpu_use_readback_mirror();
// 0 when the page URL carries ?noindexarena (index buffers then get their own
// WebGPU buffers, as before the arena; kept as the A/B switch).
int godot_js_webgpu_use_index_arena();
// 0 when the page URL carries ?novertexarena (vertex buffers then get their
// own WebGPU buffers; A/B switch).
int godot_js_webgpu_use_vertex_arena();
// Encodes a pass's packed op stream (see _pass_flush_ops) in one call.
void godot_js_webgpu_pass_ops(void *p_pass, const uint32_t *p_ops, int p_count);
// 1 when the page URL carries ?perfcounters (periodic driver counter print).
int godot_js_webgpu_perf_counters();
// Publishes one window of driver counters to the page (see the JS library).
void godot_js_webgpu_publish_perf(int p_frames, int p_write_buffer_calls, int p_write_buffer_kb, int p_bundle_fastpath, int p_bundle_hash_hits, int p_bundle_builds, int p_bundle_direct, int p_param_writes, int p_bind_groups, int p_pipelines, int p_subgroup_modules, int p_sync_compiles_during_background);
int godot_js_webgpu_use_subgroups();
// 0 when the page URL carries ?notiers (benchmark A/B switch for the
// texture-format-tier paths).
int godot_js_webgpu_use_tiers();
int godot_js_webgpu_sync_pipeline_reuse_count();
}

static uint32_t _data_format_block_info(RenderingDeviceCommons::DataFormat p_format, uint32_t &r_block_w, uint32_t &r_block_h);

// WebGPU exposes a single, implicitly synchronized queue: queue family and
// queue handles are opaque non-zero tokens, submission order is the only
// ordering guarantee, and fences/semaphores are recorded but never waited on
// (a blocking wait on the browser's main thread can never make progress).
static const uint64_t TOKEN_ID = 1;
static const uint64_t TRANSFER_QUEUE_TOKEN_ID = 2;

// Placeholder render-pass encoder of a pass whose opening is deferred (see
// CommandBufferInfo::render_pass_deferred); never handed to the bindings.
#define RENDER_PASS_DEFERRED ((WGPURenderPassEncoder)uintptr_t(1))

// Warm compiles handed to createRenderPipelineAsync/createComputePipelineAsync
// whose callbacks have not fired yet (main-thread only - no atomics needed).
static uint32_t g_warm_inflight = 0;
// The same at the end of the last frame, with those that wait for quiet frames,
// for the render thread.
static std::atomic<bool> g_has_background_compiles = false;
// Set by announce_sync_compile(), until the frame ends.
static std::atomic<bool> g_sync_compile_announced = false;
// The subset of those started from the recorded pipeline list.
static uint32_t g_replay_inflight = 0;
// Frame hold (see wants_frame_hold): on when the recorded list loaded.
static bool g_pipeline_hold_enabled = false;
static bool g_end_on_clean_reveal = false;
// Draws skipped while their pipeline compiles (see command_bind_render_pipeline).
static bool g_compile_skip_enabled = true;
// Compiles of pipelines the engine has created (see wants_frame_hold).
static uint32_t g_engine_inflight = 0;
// The start-up hold is over (see wants_frame_hold).
static bool g_hold_startup_done = false;
// A start-up hold has happened, so the loading screen may be gone.
static bool g_hold_seen = false;
// Frames presented, for the static wants_frame_hold.
static uint64_t g_present_count = 0;
static uint64_t g_hold_started_usec = 0;
static uint64_t g_hold_spent_usec = 0;
static uint32_t g_hold_frames = 0;
// Recorded pipelines queued for a compile slot (see _pump_precompiles).
static uint32_t g_precompiles_queued = 0;

static uint64_t _fnv64(uint64_t p_hash, const void *p_data, size_t p_size) {
	const uint8_t *bytes = (const uint8_t *)p_data;
	for (size_t i = 0; i < p_size; i++) {
		p_hash = (p_hash ^ bytes[i]) * 1099511628211ULL;
	}
	return p_hash;
}

template <typename T>
static uint64_t _fnv64_value(uint64_t p_hash, const T &p_value) {
	return _fnv64(p_hash, &p_value, sizeof(T));
}

static uint64_t _hash_constants(uint64_t p_hash, size_t p_count, const WGPUConstantEntry *p_constants) {
	p_hash = _fnv64_value(p_hash, (uint32_t)p_count);
	for (size_t i = 0; i < p_count; i++) {
		p_hash = _fnv64(p_hash, p_constants[i].key.data, strlen(p_constants[i].key.data));
		p_hash = _fnv64_value(p_hash, p_constants[i].value);
	}
	return p_hash;
}

// A recorded pipeline description is a list of 32-bit words: everything
// _build_render_pipeline or _create_compute_pipeline hands the browser
// except the shader modules and layout, which come from the shader.
static constexpr uint32_t PIPELINE_DESCRIPTION_RENDER = 1;
static constexpr uint32_t PIPELINE_DESCRIPTION_COMPUTE = 2;

static void _describe_u64(LocalVector<uint32_t> &r_words, uint64_t p_value) {
	r_words.push_back(uint32_t(p_value));
	r_words.push_back(uint32_t(p_value >> 32));
}

static void _describe_f32(LocalVector<uint32_t> &r_words, float p_value) {
	uint32_t bits;
	memcpy(&bits, &p_value, sizeof(bits));
	r_words.push_back(bits);
}

static void _describe_constants(LocalVector<uint32_t> &r_words, size_t p_count, const WGPUConstantEntry *p_constants) {
	r_words.push_back(uint32_t(p_count));
	for (size_t i = 0; i < p_count; i++) {
		// Keys are the decimal override ids _specialization_constants_to_wgpu writes.
		r_words.push_back(uint32_t(String::to_int(p_constants[i].key.data)));
		uint64_t bits;
		memcpy(&bits, &p_constants[i].value, sizeof(bits));
		_describe_u64(r_words, bits);
	}
}

static void _describe_render_pipeline(const WGPURenderPipelineDescriptor &p_desc, LocalVector<uint32_t> &r_words) {
	r_words.clear();
	r_words.push_back(PIPELINE_DESCRIPTION_RENDER);
	_describe_constants(r_words, p_desc.vertex.constantCount, p_desc.vertex.constants);
	r_words.push_back(uint32_t(p_desc.vertex.bufferCount));
	for (size_t b = 0; b < p_desc.vertex.bufferCount; b++) {
		const WGPUVertexBufferLayout &buffer = p_desc.vertex.buffers[b];
		_describe_u64(r_words, buffer.arrayStride);
		r_words.push_back(buffer.stepMode);
		r_words.push_back(uint32_t(buffer.attributeCount));
		for (size_t a = 0; a < buffer.attributeCount; a++) {
			r_words.push_back(buffer.attributes[a].format);
			_describe_u64(r_words, buffer.attributes[a].offset);
			r_words.push_back(buffer.attributes[a].shaderLocation);
		}
	}
	r_words.push_back(p_desc.primitive.topology);
	r_words.push_back(p_desc.primitive.stripIndexFormat);
	r_words.push_back(p_desc.primitive.frontFace);
	r_words.push_back(p_desc.primitive.cullMode);
	r_words.push_back(uint32_t(p_desc.primitive.unclippedDepth));
	r_words.push_back(p_desc.multisample.count);
	r_words.push_back(p_desc.multisample.mask);
	r_words.push_back(uint32_t(p_desc.multisample.alphaToCoverageEnabled));
	r_words.push_back(p_desc.depthStencil != nullptr);
	if (p_desc.depthStencil != nullptr) {
		const WGPUDepthStencilState &ds = *p_desc.depthStencil;
		r_words.push_back(ds.format);
		r_words.push_back(ds.depthWriteEnabled);
		r_words.push_back(ds.depthCompare);
		for (const WGPUStencilFaceState *face : { &ds.stencilFront, &ds.stencilBack }) {
			r_words.push_back(face->compare);
			r_words.push_back(face->failOp);
			r_words.push_back(face->depthFailOp);
			r_words.push_back(face->passOp);
		}
		r_words.push_back(ds.stencilReadMask);
		r_words.push_back(ds.stencilWriteMask);
		r_words.push_back(uint32_t(ds.depthBias));
		_describe_f32(r_words, ds.depthBiasSlopeScale);
		_describe_f32(r_words, ds.depthBiasClamp);
	}
	r_words.push_back(p_desc.fragment != nullptr);
	if (p_desc.fragment != nullptr) {
		_describe_constants(r_words, p_desc.fragment->constantCount, p_desc.fragment->constants);
		r_words.push_back(uint32_t(p_desc.fragment->targetCount));
		for (size_t t = 0; t < p_desc.fragment->targetCount; t++) {
			const WGPUColorTargetState &target = p_desc.fragment->targets[t];
			r_words.push_back(target.format);
			_describe_u64(r_words, target.writeMask);
			r_words.push_back(target.blend != nullptr);
			if (target.blend != nullptr) {
				r_words.push_back(target.blend->color.operation);
				r_words.push_back(target.blend->color.srcFactor);
				r_words.push_back(target.blend->color.dstFactor);
				r_words.push_back(target.blend->alpha.operation);
				r_words.push_back(target.blend->alpha.srcFactor);
				r_words.push_back(target.blend->alpha.dstFactor);
			}
		}
	}
}

// Reads a description back; any read past the end marks it invalid.
struct PipelineDescriptionReader {
	const LocalVector<uint32_t> &words;
	uint32_t position = 0;
	bool valid = true;

	uint32_t u32() {
		if (position >= words.size()) {
			valid = false;
			return 0;
		}
		return words[position++];
	}
	uint64_t u64() {
		const uint64_t low = u32();
		return low | (uint64_t(u32()) << 32);
	}
	float f32() {
		const uint32_t bits = u32();
		float value;
		memcpy(&value, &bits, sizeof(value));
		return value;
	}
	void constants(LocalVector<CharString> &r_keys, LocalVector<WGPUConstantEntry> &r_entries) {
		const uint32_t count = u32();
		for (uint32_t i = 0; i < count && valid; i++) {
			r_keys.push_back(String::num_uint64(u32()).utf8());
			const uint64_t bits = u64();
			WGPUConstantEntry entry = WGPU_CONSTANT_ENTRY_INIT;
			memcpy(&entry.value, &bits, sizeof(bits));
			r_entries.push_back(entry);
		}
		// Point at the keys once the vector has stopped growing.
		for (uint32_t i = 0; i < r_entries.size(); i++) {
			r_entries[i].key = { r_keys[i].get_data(), WGPU_STRLEN };
		}
	}
};

// Parses up to 16 hexadecimal digits by hand: hex_to_int is signed and
// rejects values above 2^63.
static bool _parse_hex64(const String &p_text, uint64_t &r_value) {
	if (p_text.is_empty() || p_text.length() > 16) {
		return false;
	}
	r_value = 0;
	for (int c = 0; c < p_text.length(); c++) {
		const char32_t ch = p_text[c];
		const int digit = is_digit(ch) ? int(ch - '0') : (ch >= 'a' && ch <= 'f') ? int(ch - 'a' + 10) : (ch >= 'A' && ch <= 'F') ? int(ch - 'A' + 10) : -1;
		if (digit < 0) {
			return false;
		}
		r_value = (r_value << 4) | uint64_t(digit);
	}
	return true;
}

static WGPURenderPipeline _create_regional_depth_clear(WGPUDevice p_device, WGPUTextureFormat p_format, uint32_t p_samples, RenderingDeviceDriverWebGPU::RegionalDepthClearWarm *p_warm = nullptr);

Error RenderingDeviceDriverWebGPU::initialize(uint32_t p_device_index, uint32_t p_frame_count) {
	ERR_FAIL_COND_V(p_device_index != 0, ERR_INVALID_PARAMETER);
	device = context->get_device();
	ERR_FAIL_NULL_V(device, ERR_UNAVAILABLE);
	queue = wgpuDeviceGetQueue(device);
	ERR_FAIL_NULL_V(queue, ERR_CANT_CREATE);
	WebGPUShaderFallback::initialize();
	const int bundle_mode = godot_js_webgpu_use_bundles();
	use_render_bundles = (bundle_mode & 1) != 0;
	dependency_cache = (bundle_mode & 2) != 0;
	use_deferred_destroy = godot_js_webgpu_use_deferred_destroy() != 0;
	if (!use_deferred_destroy) {
		print_line("WebGPU: freed textures and buffers are only released (?nodestroy).");
	}
	if (!use_render_bundles) {
		print_line("WebGPU: render-bundle caching disabled (?nobundles).");
	}
	const int warm_mode = godot_js_webgpu_use_warm();
	use_pipeline_warm = warm_mode != 0;
	focus_browser_pack = warm_mode == 2;
	const int gate_mode = godot_js_webgpu_use_pipeline_gate();
	use_pipeline_gate = gate_mode != 0;
	adopt_ready_pipelines = gate_mode == 2;
	record_pipelines = godot_js_webgpu_record_pipelines() != 0;
	if (record_pipelines) {
		print_line("WebGPU: recording the pipelines this session binds (?recordpipelines); read window.__godotWebGPUPipelineKeys.");
	}
	const int key_mode = godot_js_webgpu_use_pipeline_keys();
	if (key_mode != 0) {
		_load_pipeline_keys(key_mode == 2 && !record_pipelines);
	}
	// Held at start-up while the pipelines the engine has created compile,
	// with or without a recorded list (see wants_frame_hold).
	const int hold_mode = godot_js_webgpu_use_pipeline_hold();
	g_pipeline_hold_enabled = hold_mode != 0;
	g_end_on_clean_reveal = hold_mode == 2;
	if (!g_pipeline_hold_enabled) {
		print_line("WebGPU: frames are not held while pipelines compile at start-up (?nopipelinehold).");
	}
	if (!use_pipeline_warm) {
		print_line("WebGPU: background pipeline warming disabled (?nowarm).");
	}
	g_compile_skip_enabled = godot_js_webgpu_use_compile_skip() != 0;
	use_lazy_modules = godot_js_webgpu_use_lazy_modules() != 0;
	use_late_fallbacks = godot_js_webgpu_use_late_fallbacks() != 0;
	use_held_fallbacks = godot_js_webgpu_use_held_fallbacks() != 0;
	if (!use_late_fallbacks) {
		print_line("WebGPU: fallback scene shaders compile behind the loading screen (?earlyfallbacks).");
	}
	if (!use_lazy_modules) {
		print_line("WebGPU: shader modules created with their shaders (?nolazymodules).");
	}
	if (!g_compile_skip_enabled) {
		print_line("WebGPU: draws wait for pipelines still compiling (?nocompileskip).");
	}
	use_bundle_fastpath = godot_js_webgpu_use_fastpath() != 0;
	if (!use_bundle_fastpath) {
		print_line("WebGPU: identity bundle fast path disabled (?nofastpath).");
	}
	use_indirect_params = godot_js_webgpu_use_indirect() != 0;
	if (!use_indirect_params) {
		print_verbose("WebGPU: cached bundles record literal draw parameters.");
	}
	use_diff_flush = godot_js_webgpu_use_diff_flush() != 0;
	use_zero_skip = godot_js_webgpu_use_zero_skip() != 0;
	if (!use_zero_skip) {
		print_line("WebGPU: uploading zeros into new buffers like any other data (?nozeroskip).");
	}
	if (!use_diff_flush) {
		print_line("WebGPU: range-diffed dynamic flushes disabled (?nodiff).");
	}
	use_in_pass_msaa_resolve = godot_js_webgpu_use_in_pass_msaa_resolve() != 0;
	use_render_pass_effects = godot_js_webgpu_prefers_render_pass_effects() != 0;
	print_verbose(vformat("WebGPU: glow drawn with %s.", use_render_pass_effects ? "render passes" : "compute"));
	eager_modules = godot_js_webgpu_eager_modules() != 0;
	if (!eager_modules) {
		print_line("WebGPU: shader modules of recorded pipelines created at their first compile (?noeagermodules).");
	}
	{
		const int max = godot_js_webgpu_precompile_max();
		boot_slots = max < 0 ? (uint32_t)godot_js_webgpu_boot_slots() : 0;
		if (boot_slots) {
			print_line(vformat("WGPU_START demand_slots=%d", boot_slots));
		}
		if (max >= 0) {
			precompile_max = (uint32_t)max;
			print_line(vformat("WebGPU: at most %d recorded pipelines compile at once (?precompilemax, 0 = no limit).", max));
		}
	}
	if (!use_in_pass_msaa_resolve) {
		print_line("WebGPU: MSAA resolved in passes of its own (?classicmsaa).");
	}
	const int upload_mode = godot_js_webgpu_initial_upload();
	use_initial_upload = upload_mode != 0;
	use_array_upload = upload_mode == 2;
	use_write_batching = godot_js_webgpu_use_write_batching() != 0;
	if (!use_write_batching) {
		print_line("WebGPU: staging uploads per copy, not batched at submission (?nowritebatch).");
	}
	use_state_skip = godot_js_webgpu_use_state_skip() != 0;
	if (!use_state_skip) {
		print_line("WebGPU: repeated pipeline and buffer binds encoded as issued (?nostateskip).");
	}
	use_capture_gate = godot_js_webgpu_use_capture_gate() != 0;
	if (!use_capture_gate) {
		print_line("WebGPU: every pass captured for bundling, repeating or not (?alwayscapture).");
	}
	const int bundle_slots = godot_js_webgpu_bundle_slots();
	if (bundle_slots > 0) {
		bundle_slot_count = CLAMP((uint32_t)bundle_slots, 1u, FramebufferInfo::BUNDLE_SLOTS);
		print_line(vformat("WebGPU: %d bundle slots per framebuffer (?bundleslots).", bundle_slot_count));
	}
	use_js_ops = godot_js_webgpu_use_js_ops() != 0;
	if (!use_js_ops) {
		print_line("WebGPU: render-pass commands encoded one binding call each (?nojsops).");
	}
	use_flush_range = godot_js_webgpu_use_flush_range() != 0;
	if (!use_flush_range) {
		print_line("WebGPU: ranged flushes diff the whole buffer (?noflushrange).");
	}
	use_pass_elide = godot_js_webgpu_use_pass_elide() != 0;
	use_shadow_pass_merge = godot_js_webgpu_use_shadow_pass_merge() != 0;
	if (!use_pass_elide) {
		print_line("WebGPU: load-only render passes open at begin, drawing or not (?nopasselide).");
	}
	if (godot_js_webgpu_use_push_constant_diff() == 0) {
		push_constant_slots.set_upload_all(true);
		print_line("WebGPU: every push-constant slot is uploaded each frame (?nopcdiff).");
	}
	use_readback_mirror = godot_js_webgpu_use_readback_mirror() != 0;
	if (!use_readback_mirror) {
		print_line("WebGPU: vertex and index buffers keep no CPU copy; reading them back returns garbage (?noreadbackmirror).");
	}
	use_index_arena = godot_js_webgpu_use_index_arena() != 0;
	if (use_index_arena) {
		print_line("WebGPU: small index buffers share arena buffers; draws offset firstIndex instead of rebinding (?noindexarena turns this off).");
	}
	use_vertex_arena = godot_js_webgpu_use_vertex_arena() != 0;
	if (use_vertex_arena) {
		print_line("WebGPU: small vertex buffers share arena buffers; single-stream draws offset baseVertex instead of rebinding (?novertexarena turns this off).");
	}
	use_lazy_unmap = godot_js_webgpu_use_lazy_unmap() != 0;
	if (!use_lazy_unmap) {
		print_line("WebGPU: unmapping a staging buffer uploads all of it (?nolazyunmap).");
	}
	perf_counters_enabled = godot_js_webgpu_perf_counters() != 0;
	if (perf_counters_enabled) {
		print_line("WebGPU: driver perf counters enabled (?perfcounters).");
	}
	device_has_transient_attachments = godot_js_webgpu_has_transient_attachments() != 0;
	const bool use_tiers = godot_js_webgpu_use_tiers() != 0;
	device_has_texture_formats_tier1 = use_tiers && wgpuDeviceHasFeature(device, WGPUFeatureName_TextureFormatsTier1);
	device_has_texture_formats_tier2 = use_tiers && wgpuDeviceHasFeature(device, WGPUFeatureName_TextureFormatsTier2);
	if (device_has_texture_formats_tier1 || device_has_texture_formats_tier2) {
		print_verbose(vformat("WebGPU: texture format tiers granted: tier1=%s tier2=%s.", device_has_texture_formats_tier1 ? "yes" : "no", device_has_texture_formats_tier2 ? "yes" : "no"));
	}

	if (wgpuDeviceGetLimits(device, &device_limits) != WGPUStatus_Success) {
		ERR_FAIL_V_MSG(ERR_CANT_CREATE, "Failed to query WebGPU device limits.");
	}

	// Shadow atlases clear one tile with a small depth-only pipeline. Created
	// at first use, it was compiled synchronously in the frame that first drew
	// a shadow, while the start-up pipeline compiles were running; compiling
	// it now in the background means it is ready by then. Shadow atlases use
	// one of these two formats (rendering/lights_and_shadows/*_shadow/16_bits).
	const WGPUTextureFormat shadow_formats[2] = { WGPUTextureFormat_Depth16Unorm, WGPUTextureFormat_Depth32Float };
	for (uint32_t i = 0; i < 2; i++) {
		regional_depth_clear_warm[i] = memnew(RegionalDepthClearWarm);
		regional_depth_clear_warm[i]->format = shadow_formats[i];
		_create_regional_depth_clear(device, shadow_formats[i], 1, regional_depth_clear_warm[i]);
	}
	device_has_shader_f16 = wgpuDeviceHasFeature(device, WGPUFeatureName_ShaderF16);
	device_has_subgroups = wgpuDeviceHasFeature(device, WGPUFeatureName_Subgroups) && godot_js_webgpu_use_subgroups() != 0;
	device_has_depth_clip_control = wgpuDeviceHasFeature(device, WGPUFeatureName_DepthClipControl);
	device_has_timestamp_query = wgpuDeviceHasFeature(device, WGPUFeatureName_TimestampQuery);
	device_has_texture_swizzle = wgpuDeviceHasFeature(device, WGPUFeatureName_TextureComponentSwizzle) && godot_js_webgpu_use_native_swizzle() != 0;
	print_verbose(device_has_texture_swizzle ? "WebGPU: texture swizzles served by native view swizzles." : "WebGPU: texture swizzles emulated by texel expansion at upload.");
	device_has_texture_compression_bc = wgpuDeviceHasFeature(device, WGPUFeatureName_TextureCompressionBC) && godot_js_webgpu_use_bc() != 0;
	const bool use_etc = godot_js_webgpu_use_etc() != 0;
	device_has_texture_compression_etc2 = use_etc && wgpuDeviceHasFeature(device, WGPUFeatureName_TextureCompressionETC2);
	device_has_texture_compression_astc = use_etc && wgpuDeviceHasFeature(device, WGPUFeatureName_TextureCompressionASTC);
	device_has_indirect_first_instance = wgpuDeviceHasFeature(device, WGPUFeatureName_IndirectFirstInstance);

	ERR_FAIL_COND_V(!_push_constant_ring_allocate(PUSH_CONSTANT_RING_SIZE), ERR_CANT_CREATE);

	capabilities.device_family = DEVICE_UNKNOWN;
	capabilities.version_major = 1;
	capabilities.version_minor = 0;
	return OK;
}

/******************/
/**** COMMANDS ****/
/******************/

RenderingDeviceDriver::CommandQueueFamilyID RenderingDeviceDriverWebGPU::command_queue_family_get(BitField<CommandQueueFamilyBits> p_cmd_queue_family_bits, RenderingContextDriver::SurfaceID p_surface) {
	// The single WebGPU queue supports graphics, compute, transfer, and present.
	return CommandQueueFamilyID(TOKEN_ID);
}

RenderingDeviceDriver::CommandQueueID RenderingDeviceDriverWebGPU::command_queue_create(CommandQueueFamilyID p_cmd_queue_family, bool p_identify_as_main_queue) {
	ERR_FAIL_COND_V(!p_cmd_queue_family, CommandQueueID());
	return CommandQueueID(p_identify_as_main_queue ? TOKEN_ID : TRANSFER_QUEUE_TOKEN_ID);
}

Error RenderingDeviceDriverWebGPU::command_queue_execute_and_present(CommandQueueID p_cmd_queue, VectorView<SemaphoreID> p_wait_semaphores, VectorView<CommandBufferID> p_cmd_buffers, VectorView<SemaphoreID> p_cmd_semaphores, FenceID p_cmd_fence, VectorView<SwapChainID> p_swap_chains) {
	WEBGPU_MAIN_THREAD_GUARD(command_queue_execute_and_present(p_cmd_queue, p_wait_semaphores, p_cmd_buffers, p_cmd_semaphores, p_cmd_fence, p_swap_chains));
	if (p_cmd_buffers.size() > 0) {
		LocalVector<WGPUCommandBuffer> wgpu_buffers;
		wgpu_buffers.reserve(p_cmd_buffers.size());
		for (uint32_t i = 0; i < p_cmd_buffers.size(); i++) {
			CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffers[i].id;
			ERR_FAIL_NULL_V_MSG(cb_info->command_buffer, ERR_INVALID_PARAMETER, "Command buffer was not ended before submission.");
			wgpu_buffers.push_back(cb_info->command_buffer);
		}
		{
			WebGPUFrameTrace::Scope flush_time(WebGPUFrameTrace::FLUSH_MS);
			_flush_pending_shadow_writes();
		}
		const LocalVector<uint32_t> &push_constant_spans = push_constant_slots.take_dirty_spans();
		for (uint32_t i = 0; i < push_constant_spans.size(); i += 2) {
			const uint32_t begin = push_constant_spans[i];
			if (perf_counters_enabled) {
				perf.push_spans++;
				perf.push_bytes += push_constant_spans[i + 1] - begin;
			}
			_counted_write_buffer(push_constant_buffer, begin, push_constant_slots.get_shadow() + begin, push_constant_spans[i + 1] - begin);
		}
		// Persistent-map writes have no flush on coherent-memory platforms;
		// push dirty buffers before their commands execute.
		for (BufferInfo *dynamic_buffer : dynamic_buffers_all) {
			if (dynamic_buffer->dirty) {
				_flush_dynamic_buffer(dynamic_buffer);
			}
		}
		wgpuQueueSubmit(queue, wgpu_buffers.size(), wgpu_buffers.ptr());
		WebGPUFrameTrace::count(WebGPUFrameTrace::SUBMITS);
		for (uint32_t i = 0; i < p_cmd_buffers.size(); i++) {
			CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffers[i].id;
			wgpuCommandBufferRelease(cb_info->command_buffer);
			cb_info->command_buffer = nullptr;
		}
	}

	for (uint32_t i = 0; i < p_swap_chains.size(); i++) {
		SwapChainInfo *swap_chain = (SwapChainInfo *)p_swap_chains[i].id;
		if (!swap_chain->framebuffer.views.is_empty()) {
			wgpuTextureViewRelease(swap_chain->framebuffer.views[0]);
			swap_chain->framebuffer.views.clear();
		}
		if (swap_chain->current_texture != nullptr) {
			wgpuTextureRelease(swap_chain->current_texture);
			swap_chain->current_texture = nullptr;
		}
		// No wgpuSurfacePresent here: the browser presents when control
		// returns to the event loop, and emdawnwebgpu aborts on the call.
	}

	// Upload workers share the physical queue, but an upload submission is
	// not a rendered frame and must not advance presentation/cache ages.
	if (p_cmd_queue.id == TRANSFER_QUEUE_TOKEN_ID) {
		return OK;
	}
	_flush_frame_end_compiles();
	_pump_precompiles();
	_pump_msaa_twins();
	// After the frame's submission, hand a few deferred pipelines to the
	// browser for background compilation (runs on the main thread, where
	// the spontaneous completion callbacks also fire).
	_pump_pipeline_warm_queue();
	g_has_background_compiles = g_warm_inflight > 0 || !frame_end_compiles.is_empty();
#ifdef WEBGPU_MISSED_SHADERS_ENABLED
	WebGPUMissedShaders::flush();
#endif
	present_count++;
	if (present_count == 120) {
		WebGPUFirstImages::finish(); // The first scene has loaded.
	}
	g_present_count = present_count;
	perf.frames++;
	const uint32_t PERF_WINDOW = 120;
	if (perf.frames >= PERF_WINDOW) {
		// Published to the page every window whether or not the print is on:
		// the counters describe work no engine-level statistic can see (the
		// calls the driver makes into the browser, and how often a render
		// bundle is reused instead of rebuilt), and on a phone the console
		// that carries the printed line is unreachable.
		godot_js_webgpu_publish_perf(perf.frames, perf.write_buffer_calls, (int)(perf.write_buffer_bytes / 1024),
				perf.bundle_fastpath_hits, perf.bundle_hash_hits, perf.bundle_builds, perf.bundle_direct,
				perf.indirect_param_writes, perf.bind_groups_created, perf.pipelines_created, perf.native_subgroup_modules, sync_compiles_during_background_total);
		if (perf_counters_enabled) {
			print_line(vformat("WGPUDEPS enabled=%d kept=%d invalidated=%d fallback=%d groups=%d filters=%d",
					int(dependency_cache), perf.dependency_kept, perf.dependency_invalidated, perf.dependency_fallback, group_dependencies.size(), bundle_dependencies.size()));
			print_line(vformat("WGPUPERF frames=%d wb_calls=%d wb_kb=%d fastpath=%d hash_hit=%d builds=%d direct=%d param_writes=%d bg_new=%d pipe_new=%d sg_new=%d sync_bg=%d",
					perf.frames, perf.write_buffer_calls, (int)(perf.write_buffer_bytes / 1024),
					perf.bundle_fastpath_hits, perf.bundle_hash_hits, perf.bundle_builds, perf.bundle_direct,
					perf.indirect_param_writes, perf.bind_groups_created, perf.pipelines_created, perf.native_subgroup_modules, perf.sync_compiles_during_background));
			print_line(vformat("WGPUATTR0 eligible=%d epoch_rejects=%d param_rejects=%d push_rejects=%d push_calls=%d push_spans=%d", perf.eligible, perf.epoch_rejects, perf.param_rejects, perf.push_rejects, perf.push_calls, perf.push_spans));
			print_line(vformat("WGPUATTR1 push_bytes=%d push_reuses=%d pass_binds=%d bundle_binds=%d attachment_only_frees=%d", perf.push_bytes, perf.push_reuses, perf.pass_binds, perf.bundle_binds, perf.attachment_only_frees));
			print_line(vformat("WGPUBUNDLE_EPOCH diagnostic=references-v2 epoch=%d buffer=%d unreferenced_buffer=%d texture=%d sampler=%d shader=%d uniform=%d pipeline=%d",
					resource_epoch, perf.bundle_buffer_invalidations, perf.bundle_buffer_unreferenced_frees,
					perf.bundle_texture_invalidations, perf.bundle_sampler_invalidations, perf.bundle_shader_invalidations,
					perf.bundle_uniform_invalidations, perf.bundle_pipeline_invalidations));
		}
		perf = PerfCounters();
	}
	return OK;
}

void RenderingDeviceDriverWebGPU::command_queue_free(CommandQueueID p_cmd_queue) {
	// Token handle; the queue belongs to the device.
}

RenderingDeviceDriver::CommandPoolID RenderingDeviceDriverWebGPU::command_pool_create(CommandQueueFamilyID p_cmd_queue_family, CommandBufferType p_cmd_buffer_type) {
	ERR_FAIL_COND_V_MSG(p_cmd_buffer_type != COMMAND_BUFFER_TYPE_PRIMARY, CommandPoolID(), "Secondary command buffers are not supported by the WebGPU driver.");
	CommandPoolInfo *pool = memnew(CommandPoolInfo);
	pool->buffer_type = p_cmd_buffer_type;
	return CommandPoolID(pool);
}

void RenderingDeviceDriverWebGPU::command_pool_free(CommandPoolID p_cmd_pool) {
	WEBGPU_MAIN_THREAD_GUARD(command_pool_free(p_cmd_pool));
	CommandPoolInfo *pool = (CommandPoolInfo *)p_cmd_pool.id;
	for (CommandBufferInfo *cb_info : pool->command_buffers) {
		_close_held_depth_pass(cb_info);
		if (cb_info->render_pass_encoder != nullptr && !cb_info->render_pass_deferred) {
			wgpuRenderPassEncoderRelease(cb_info->render_pass_encoder);
		}
		if (cb_info->encoder != nullptr) {
			wgpuCommandEncoderRelease(cb_info->encoder);
		}
		if (cb_info->command_buffer != nullptr) {
			wgpuCommandBufferRelease(cb_info->command_buffer);
		}
		memdelete(cb_info);
	}
	memdelete(pool);
}

RenderingDeviceDriver::CommandBufferID RenderingDeviceDriverWebGPU::command_buffer_create(CommandPoolID p_cmd_pool) {
	CommandPoolInfo *pool = (CommandPoolInfo *)p_cmd_pool.id;
	CommandBufferInfo *cb_info = memnew(CommandBufferInfo);
	pool->command_buffers.push_back(cb_info);
	return CommandBufferID(cb_info);
}

bool RenderingDeviceDriverWebGPU::command_buffer_begin(CommandBufferID p_cmd_buffer) {
	WEBGPU_MAIN_THREAD_GUARD(command_buffer_begin(p_cmd_buffer));
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_close_held_depth_pass(cb_info);
	cb_info->command_group_active = false;
	if (cb_info->command_buffer != nullptr) {
		wgpuCommandBufferRelease(cb_info->command_buffer);
		cb_info->command_buffer = nullptr;
	}
	cb_info->encoder = wgpuDeviceCreateCommandEncoder(device, nullptr);
	ERR_FAIL_NULL_V(cb_info->encoder, false);
	cb_info->current_shader = nullptr;
	cb_info->bind_group_dirty_mask = 0;
	cb_info->push_constant_dirty = false;
	cb_info->push_constant_offset = 0;
	cb_info->push_constant_lost = false;
	for (uint32_t i = 0; i < MAX_BIND_GROUPS; i++) {
		cb_info->pending_bind_groups[i] = nullptr;
		cb_info->pending_dynamic_offsets[i].clear();
	}
	return true;
}

void RenderingDeviceDriverWebGPU::command_clear_color_texture(CommandBufferID p_cmd_buffer, TextureID p_texture, TextureLayout p_texture_layout, const Color &p_color, const TextureSubresourceRange &p_subresources) {
	WEBGPU_MAIN_THREAD_GUARD(command_clear_color_texture(p_cmd_buffer, p_texture, p_texture_layout, p_color, p_subresources));
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	const TextureInfo *texture = (const TextureInfo *)p_texture.id;
	ERR_FAIL_NULL(cb_info->encoder);
	_end_compute_pass(cb_info);
	uint32_t clear_block_w = 1, clear_block_h = 1;
	if (_data_format_block_info(texture->format, clear_block_w, clear_block_h) != 0) {
		// Block-compressed textures are sampled-only content; nothing clears
		// them, and the texel zero-fill below cannot express block rows.
		return;
	}
	if ((texture->usage & (WGPUTextureUsage)WGPUTextureUsage_TransientAttachment) != 0) {
		// A transient attachment's contents never outlive the pass that
		// writes them, so a clear of its own cannot be observed by anything:
		// whichever pass reads it next supplies its own load op. WebGPU also
		// forbids the store this clear would need (the multisampled colour
		// buffer of a mobile scene is cleared this way every frame).
		return;
	}
	if ((texture->usage & WGPUTextureUsage_RenderAttachment) == 0 || wgpuTextureGetDimension(texture->texture) == WGPUTextureDimension_3D) {
		// Non-renderable (e.g. storage-only fog maps) and 3D textures cannot
		// take the render-pass clear below; they are zeroed by copying from
		// a buffer that is never written. A copy is recorded in order with
		// the frame's other commands and needs no CPU work: the zero-filled
		// upload it replaces built and sent 25 MB from the CPU each time the
		// render targets were recreated (a settings change).
		if (p_color != Color(0, 0, 0, 0)) {
			print_verbose("WebGPU: clearing a non-renderable texture to a non-zero color is unsupported; clearing to zero instead.");
		}
		const bool is_3d = wgpuTextureGetDimension(texture->texture) == WGPUTextureDimension_3D;
		// The PHYSICAL texel size: storage-format substitution can promote the
		// texture to a wider format than the engine-side one (r16f/r8 -> r32f
		// and friends), and a zero-fill sized from the engine format then
		// passes a bytesPerRow smaller than the real row - Dawn rejects the
		// write and the texture keeps its previous contents (SDFGI's cascade
		// scratch was the first caught doing it).
		uint32_t pixel_size = get_image_format_pixel_size(texture->format);
		switch (texture->wgpu_format) {
			case WGPUTextureFormat_RGBA8Unorm:
			case WGPUTextureFormat_R32Float:
			case WGPUTextureFormat_R32Uint:
			case WGPUTextureFormat_R32Sint:
				pixel_size = 4;
				break;
			case WGPUTextureFormat_RGBA16Float:
			case WGPUTextureFormat_RG32Uint:
			case WGPUTextureFormat_RG32Sint:
				pixel_size = 8;
				break;
			default:
				break;
		}
		for (uint32_t mip = 0; mip < p_subresources.mipmap_count; mip++) {
			const uint32_t mip_level = p_subresources.base_mipmap + mip;
			const uint32_t w = MAX(1u, wgpuTextureGetWidth(texture->texture) >> mip_level);
			const uint32_t h = MAX(1u, wgpuTextureGetHeight(texture->texture) >> mip_level);
			const uint32_t d = is_3d ? MAX(1u, wgpuTextureGetDepthOrArrayLayers(texture->texture) >> mip_level) : p_subresources.layer_count;
			const uint32_t bytes_per_row = STEPIFY(w * pixel_size, 256u);
			WGPUBuffer zeros = _get_zero_buffer((uint64_t)bytes_per_row * h);
			ERR_FAIL_NULL(zeros);
			for (uint32_t z = 0; z < d; z++) {
				WGPUTexelCopyBufferInfo src = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
				src.buffer = zeros;
				src.layout.offset = 0;
				src.layout.bytesPerRow = bytes_per_row;
				src.layout.rowsPerImage = h;
				WGPUTexelCopyTextureInfo dst = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
				dst.texture = texture->texture;
				dst.mipLevel = mip_level;
				dst.origin = { 0, 0, is_3d ? z : p_subresources.base_layer + z };
				WGPUExtent3D extent = { w, h, 1 };
				wgpuCommandEncoderCopyBufferToTexture(cb_info->encoder, &src, &dst, &extent);
			}
		}
		return;
	}
	// WebGPU has no texture clear command; run an empty render pass with a
	// clear load op per mip/layer.
	for (uint32_t mip = 0; mip < p_subresources.mipmap_count; mip++) {
		for (uint32_t layer = 0; layer < p_subresources.layer_count; layer++) {
			WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
			view_desc.format = texture->wgpu_format;
			view_desc.dimension = WGPUTextureViewDimension_2D;
			view_desc.baseMipLevel = p_subresources.base_mipmap + mip;
			view_desc.mipLevelCount = 1;
			view_desc.baseArrayLayer = p_subresources.base_layer + layer;
			view_desc.arrayLayerCount = 1;
			WGPUTextureView view = wgpuTextureCreateView(texture->texture, &view_desc);
			ERR_FAIL_NULL(view);
			WGPURenderPassColorAttachment color_attachment = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
			color_attachment.view = view;
			color_attachment.loadOp = WGPULoadOp_Clear;
			color_attachment.storeOp = WGPUStoreOp_Store;
			color_attachment.clearValue = { p_color.r, p_color.g, p_color.b, p_color.a };
			WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
			pass_desc.colorAttachmentCount = 1;
			pass_desc.colorAttachments = &color_attachment;
			WGPURenderPassEncoder pass = wgpuCommandEncoderBeginRenderPass(cb_info->encoder, &pass_desc);
			ERR_FAIL_NULL(pass);
			wgpuRenderPassEncoderEnd(pass);
			wgpuRenderPassEncoderRelease(pass);
			wgpuTextureViewRelease(view);
		}
	}
}

void RenderingDeviceDriverWebGPU::timestamp_query_pool_get_results(QueryPoolID p_pool_id, uint32_t p_query_count, uint64_t *r_results) {
	const TimestampPoolInfo *pool = (const TimestampPoolInfo *)p_pool_id.id;
	const bool matching = pool && pool->values_count == p_query_count;
	for (uint32_t i = 0; i < p_query_count; i++) {
		r_results[i] = matching ? pool->values[i] : 0;
	}
}

void RenderingDeviceDriverWebGPU::command_timestamp_query_pool_reset(CommandBufferID p_cmd_buffer, QueryPoolID p_pool_id, uint32_t p_query_count) {
	TimestampPoolInfo *pool = (TimestampPoolInfo *)p_pool_id.id;
	if (pool) {
		pool->written = 0;
		pool->resolve_pending = false;
	}
}

void RenderingDeviceDriverWebGPU::command_timestamp_write(CommandBufferID p_cmd_buffer, QueryPoolID p_pool_id, uint32_t p_index) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	TimestampPoolInfo *pool = (TimestampPoolInfo *)p_pool_id.id;
	if (!cb_info || !cb_info->encoder || !pool || !pool->query_set || p_index >= pool->count) {
		return;
	}
	// An empty compute pass exists purely to carry the timestamp: WebGPU can
	// only write one at a pass boundary, and a pass with no dispatches costs
	// nothing. Any open pass must be closed first, or the encoder rejects it.
	_end_compute_pass(cb_info);
	WGPUPassTimestampWrites writes = WGPU_PASS_TIMESTAMP_WRITES_INIT;
	writes.querySet = pool->query_set;
	writes.beginningOfPassWriteIndex = p_index;
	writes.endOfPassWriteIndex = pool->count; // scratch slot, never read
	WGPUComputePassDescriptor desc = WGPU_COMPUTE_PASS_DESCRIPTOR_INIT;
	desc.timestampWrites = &writes;
	WGPUComputePassEncoder pass = wgpuCommandEncoderBeginComputePass(cb_info->encoder, &desc);
	if (pass) {
		wgpuComputePassEncoderEnd(pass);
		wgpuComputePassEncoderRelease(pass);
		pool->written = MAX(pool->written, p_index + 1);
		pool->resolve_pending = true;
	}
}

// Resolve the pools written last frame and start reading them back. Runs at
// the start of the next frame (begin_segment), when every write of the frame
// before has been submitted: the engine submits several command buffers per
// frame, and resolving after any one of them captured queries not yet written.
// There is no synchronous map on the web, so results land a frame or two
// later; the engine reads a pool only once its frame comes round again.
void RenderingDeviceDriverWebGPU::_resolve_timestamp_pools() {
	WGPUCommandEncoder enc = nullptr;
	LocalVector<TimestampPoolInfo::Readback *> started;
	LocalVector<TimestampPoolInfo *> started_pools;
	for (TimestampPoolInfo *pool : timestamp_pools) {
		if (!pool->query_set || !pool->resolve_pending || pool->written == 0) {
			continue;
		}
		pool->resolve_pending = false;
		TimestampPoolInfo::Readback *readback = &pool->readbacks[pool->next_readback];
		if (readback->in_flight) {
			continue; // Every readback still mapping: this frame goes unmeasured.
		}
		pool->next_readback = (pool->next_readback + 1) % TimestampPoolInfo::READBACK_COUNT;
		if (!enc) {
			enc = wgpuDeviceCreateCommandEncoder(device, nullptr);
			ERR_FAIL_NULL(enc);
		}
		wgpuCommandEncoderResolveQuerySet(enc, pool->query_set, 0, pool->written, pool->resolve, 0);
		wgpuCommandEncoderCopyBufferToBuffer(enc, pool->resolve, 0, readback->buffer, 0, (uint64_t)pool->written * sizeof(uint64_t));
		readback->count = pool->written;
		readback->in_flight = true;
		started.push_back(readback);
		started_pools.push_back(pool);
	}
	if (!enc) {
		return;
	}
	WGPUCommandBuffer cb = wgpuCommandEncoderFinish(enc, nullptr);
	wgpuQueueSubmit(queue, 1, &cb);
	WebGPUFrameTrace::count(WebGPUFrameTrace::SUBMITS);
	wgpuCommandBufferRelease(cb);
	wgpuCommandEncoderRelease(enc);

	// Map only after submission: mapping a buffer the queue is still writing
	// is invalid.
	for (uint32_t i = 0; i < started.size(); i++) {
		WGPUBufferMapCallbackInfo cb_info = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
		cb_info.mode = WGPUCallbackMode_AllowSpontaneous;
		cb_info.userdata1 = started_pools[i];
		cb_info.userdata2 = started[i];
		cb_info.callback = [](WGPUMapAsyncStatus p_status, WGPUStringView, void *p_user1, void *p_user2) {
			TimestampPoolInfo *pool = (TimestampPoolInfo *)p_user1;
			TimestampPoolInfo::Readback *readback = (TimestampPoolInfo::Readback *)p_user2;
			if (p_status == WGPUMapAsyncStatus_Success) {
				const uint64_t *src = (const uint64_t *)wgpuBufferGetConstMappedRange(readback->buffer, 0, (size_t)readback->count * sizeof(uint64_t));
				if (src) {
					for (uint32_t j = 0; j < readback->count && j < pool->values.size(); j++) {
						pool->values[j] = src[j];
					}
					pool->values_count = readback->count;
				}
				wgpuBufferUnmap(readback->buffer);
			}
			readback->in_flight = false;
			_release_timestamp_pool(pool);
		};
		started_pools[i]->references++;
		wgpuBufferMapAsync(started[i]->buffer, WGPUMapMode_Read, 0, (size_t)started[i]->count * sizeof(uint64_t), cb_info);
	}
}

void RenderingDeviceDriverWebGPU::command_buffer_end(CommandBufferID p_cmd_buffer) {
	WEBGPU_MAIN_THREAD_GUARD(command_buffer_end(p_cmd_buffer));
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->encoder);
	_end_compute_pass(cb_info);
	cb_info->command_group_active = false;
	cb_info->command_buffer = wgpuCommandEncoderFinish(cb_info->encoder, nullptr);
	wgpuCommandEncoderRelease(cb_info->encoder);
	cb_info->encoder = nullptr;
}

void RenderingDeviceDriverWebGPU::command_group_begin(CommandBufferID p_cmd_buffer) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_close_held_depth_pass(cb_info);
	cb_info->command_group_active = true;
}

void RenderingDeviceDriverWebGPU::command_group_end(CommandBufferID p_cmd_buffer) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_close_held_depth_pass(cb_info);
	cb_info->command_group_active = false;
}

// WebGPU load operations apply to the whole texture view. For a shadow
// atlas tile, load its neighbors and rasterize the clear inside the tile.
static WGPURenderPipeline _create_regional_depth_clear(WGPUDevice p_device, WGPUTextureFormat p_format, uint32_t p_samples, RenderingDeviceDriverWebGPU::RegionalDepthClearWarm *p_warm) {
	static constexpr char vertex_source[] = R"(
@vertex fn main(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
	let uv = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
	return vec4f(uv * 2.0 - 1.0, 0.0, 1.0);
}
)";
	WGPUShaderSourceWGSL source = WGPU_SHADER_SOURCE_WGSL_INIT;
	source.code = { vertex_source, sizeof(vertex_source) - 1 };
	WGPUShaderModuleDescriptor module_desc = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
	module_desc.nextInChain = &source.chain;
	WGPUShaderModule module = wgpuDeviceCreateShaderModule(p_device, &module_desc);
	ERR_FAIL_NULL_V(module, nullptr);

	WGPUDepthStencilState depth = WGPU_DEPTH_STENCIL_STATE_INIT;
	depth.format = p_format;
	depth.depthWriteEnabled = WGPUOptionalBool_True;
	depth.depthCompare = WGPUCompareFunction_Always;
	WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
	desc.label = { "Regional depth clear", WGPU_STRLEN };
	desc.vertex.module = module;
	desc.vertex.entryPoint = { "main", WGPU_STRLEN };
	desc.primitive.topology = WGPUPrimitiveTopology_TriangleList;
	desc.multisample.count = p_samples;
	desc.depthStencil = &depth;
	if (p_warm != nullptr) {
		WGPUCreateRenderPipelineAsyncCallbackInfo callback_info = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
		callback_info.mode = WGPUCallbackMode_AllowSpontaneous;
		callback_info.userdata1 = p_warm;
		callback_info.callback = [](WGPUCreatePipelineAsyncStatus p_status, WGPURenderPipeline p_pipeline, WGPUStringView, void *p_user1, void *) {
			RenderingDeviceDriverWebGPU::RegionalDepthClearWarm *warm = (RenderingDeviceDriverWebGPU::RegionalDepthClearWarm *)p_user1;
			warm->pending = false;
			if (warm->orphaned) {
				if (p_pipeline) {
					wgpuRenderPipelineRelease(p_pipeline);
				}
				memdelete(warm);
				return;
			}
			if (p_status == WGPUCreatePipelineAsyncStatus_Success) {
				warm->pipeline = p_pipeline;
			} else if (p_pipeline) {
				wgpuRenderPipelineRelease(p_pipeline);
			}
		};
		p_warm->pending = true;
		wgpuDeviceCreateRenderPipelineAsync(p_device, &desc, callback_info);
		wgpuShaderModuleRelease(module);
		return nullptr;
	}
	WGPURenderPipeline pipeline = wgpuDeviceCreateRenderPipeline(p_device, &desc);
	wgpuShaderModuleRelease(module);
	return pipeline;
}

void RenderingDeviceDriverWebGPU::_free_regional_depth_clear_warm() {
	for (RegionalDepthClearWarm *&warm : regional_depth_clear_warm) {
		if (warm == nullptr) {
			continue;
		}
		if (warm->pending) {
			// The callback frees it.
			warm->orphaned = true;
		} else {
			if (warm->pipeline) {
				wgpuRenderPipelineRelease(warm->pipeline);
			}
			memdelete(warm);
		}
		warm = nullptr;
	}
}

void RenderingDeviceDriverWebGPU::command_begin_render_pass(CommandBufferID p_cmd_buffer, RenderPassID p_render_pass, FramebufferID p_framebuffer, CommandBufferType p_cmd_buffer_type, const Rect2i &p_rect, VectorView<RenderPassClearValue> p_clear_values) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	RenderPassInfo *pass = (RenderPassInfo *)p_render_pass.id;
	FramebufferInfo *framebuffer = (FramebufferInfo *)p_framebuffer.id;
	ERR_FAIL_NULL(cb_info->encoder);
	_end_compute_pass(cb_info, true);
	ERR_FAIL_COND(framebuffer->views.size() < pass->attachments.size());

	// WebGPU allows at most 8 color attachments; fixed stack storage keeps
	// this per-pass path allocation-free.
	WGPURenderPassColorAttachment color_attachments[8];
	uint32_t color_attachment_count = 0;
	WGPURenderPassDepthStencilAttachment depth_attachment = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
	bool has_depth = false;
	for (uint32_t i = 0; i < pass->attachments.size(); i++) {
		const RenderPassAttachment &attachment = pass->attachments[i];
		if (attachment.is_resolve_target) {
			continue;
		}
		// A transient attachment lives in tile memory and its contents may
		// not outlive the pass, which is the promise the renderer made by
		// asking for one: it resolves inside the pass and never reads the
		// multisampled buffer afterwards. Some of its passes still ask for a
		// store, which WebGPU rejects outright, and the resolve target
		// already holds the result, so the store is dropped. Without a
		// resolve there is nowhere for the contents to go and the promise
		// was wrong, which is worth saying once.
		const bool transient = i < framebuffer->transient.size() && framebuffer->transient[i];
		if (transient && attachment.store_op == WGPUStoreOp_Store && attachment.resolve_attachment < 0 && !transient_store_reported) {
			transient_store_reported = true;
			ERR_PRINT(vformat("A transient attachment (%dx%d) is stored by a pass that does not resolve it, so its contents are lost. The renderer asked for tile-memory storage for a buffer it reads later.", framebuffer->width, framebuffer->height));
		}
		if (attachment.is_depth_stencil) {
			depth_attachment.view = framebuffer->views[i];
			depth_attachment.depthLoadOp = attachment.load_op;
			depth_attachment.depthStoreOp = transient ? WGPUStoreOp_Discard : attachment.store_op;
			// Stencil ops are only valid on formats with a stencil aspect;
			// leaving them Undefined is required for depth-only attachments.
			const bool has_stencil_aspect = attachment.format == WGPUTextureFormat_Depth24PlusStencil8 || attachment.format == WGPUTextureFormat_Depth32FloatStencil8 || attachment.format == WGPUTextureFormat_Stencil8;
			if (has_stencil_aspect) {
				depth_attachment.stencilLoadOp = attachment.stencil_load_op;
				depth_attachment.stencilStoreOp = transient ? WGPUStoreOp_Discard : attachment.stencil_store_op;
			}
			if (i < p_clear_values.size()) {
				depth_attachment.depthClearValue = p_clear_values[i].depth;
				if (has_stencil_aspect) {
					depth_attachment.stencilClearValue = p_clear_values[i].stencil;
				}
			}
			has_depth = true;
		} else {
			WGPURenderPassColorAttachment color_attachment = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
			color_attachment.view = framebuffer->views[i];
			// The swap chain pass predates render_pass_create and decides its
			// load op from the presence of clear values.
			color_attachment.loadOp = pass->from_swap_chain ? (p_clear_values.size() > 0 ? WGPULoadOp_Clear : WGPULoadOp_Load) : attachment.load_op;
			color_attachment.storeOp = transient ? WGPUStoreOp_Discard : attachment.store_op;
			if (attachment.resolve_attachment >= 0) {
				color_attachment.resolveTarget = framebuffer->views[attachment.resolve_attachment];
			}
			if (i < p_clear_values.size()) {
				const Color &color = p_clear_values[i].color;
				color_attachment.clearValue = { color.r, color.g, color.b, color.a };
			}
			ERR_FAIL_COND(color_attachment_count >= 8);
			color_attachments[color_attachment_count++] = color_attachment;
		}
	}

	const bool regional_depth_pass = has_depth && pass->attachments.size() == 1 && depth_attachment.stencilLoadOp == WGPULoadOp_Undefined &&
			!framebuffer->transient[0] && p_rect.has_area() && p_rect != Rect2i(0, 0, framebuffer->width, framebuffer->height);
	const bool clear_region = regional_depth_pass && depth_attachment.depthLoadOp == WGPULoadOp_Clear;
	if (regional_depth_pass) {
		depth_attachment.depthStoreOp = WGPUStoreOp_Store;
		if (clear_region) {
			if (!pass->regional_depth_clear) {
				const RenderPassAttachment &attachment = pass->attachments[0];
				for (RegionalDepthClearWarm *warm : regional_depth_clear_warm) {
					if (warm != nullptr && warm->pipeline != nullptr && warm->format == attachment.format && attachment.texture_samples == 1) {
						wgpuRenderPipelineAddRef(warm->pipeline);
						pass->regional_depth_clear = warm->pipeline;
						break;
					}
				}
				if (!pass->regional_depth_clear) {
					pass->regional_depth_clear = _create_regional_depth_clear(device, attachment.format, attachment.texture_samples);
				}
			}
			ERR_FAIL_NULL(pass->regional_depth_clear);
			depth_attachment.depthLoadOp = WGPULoadOp_Load;
		}
	}

	// Commands in one graph group have no dependencies on each other. The
	// graph specifically treats non-overlapping attachment regions as independent,
	// while tracking buffer and sampled/storage-texture hazards normally. Never
	// merge across that boundary, even when the depth view happens to match.
	cb_info->depth_pass_mergeable = use_shadow_pass_merge && cb_info->command_group_active &&
			regional_depth_pass && pass->attachments[0].texture_samples == 1 &&
			depth_attachment.depthLoadOp == WGPULoadOp_Load && depth_attachment.depthStoreOp == WGPUStoreOp_Store;
	cb_info->depth_pass_view = cb_info->depth_pass_mergeable ? depth_attachment.view : nullptr;
	const bool reuse_depth_pass = cb_info->depth_pass_mergeable && cb_info->held_depth_pass != nullptr &&
			cb_info->held_depth_view == depth_attachment.view && cb_info->held_depth_epoch == resource_epoch;
	if (!reuse_depth_pass) {
		_close_held_depth_pass(cb_info);
	}

	WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
	pass_desc.colorAttachmentCount = color_attachment_count;
	pass_desc.colorAttachments = color_attachments;
	if (has_depth) {
		pass_desc.depthStencilAttachment = &depth_attachment;
	}

	bool elidable = use_pass_elide && !clear_region && !pass->from_swap_chain && !pass->attachment_less;
	for (uint32_t i = 0; i < color_attachment_count && elidable; i++) {
		elidable = color_attachments[i].loadOp == WGPULoadOp_Load && color_attachments[i].resolveTarget == nullptr;
	}
	if (has_depth && elidable) {
		elidable = depth_attachment.depthLoadOp == WGPULoadOp_Load && (depth_attachment.stencilLoadOp == WGPULoadOp_Undefined || depth_attachment.stencilLoadOp == WGPULoadOp_Load);
	}
	cb_info->render_pass_has_work = false;
	cb_info->render_skip_draws = false;
	if (reuse_depth_pass) {
		cb_info->render_pass_deferred = false;
		cb_info->render_pass_encoder = cb_info->held_depth_pass;
		cb_info->held_depth_pass = nullptr;
		cb_info->held_depth_view = nullptr;
		// A new WebGPU pass starts with a full attachment scissor. In
		// particular, the regional clear must not inherit the previous tile's
		// scissor. The draw-list instructions set the tile viewport/scissor next.
		wgpuRenderPassEncoderSetViewport(cb_info->render_pass_encoder, 0, 0, framebuffer->width, framebuffer->height, 0.0f, 1.0f);
		wgpuRenderPassEncoderSetScissorRect(cb_info->render_pass_encoder, 0, 0, framebuffer->width, framebuffer->height);
	} else if (elidable) {
		for (uint32_t i = 0; i < color_attachment_count; i++) {
			cb_info->deferred_colors[i] = color_attachments[i];
		}
		cb_info->deferred_depth = depth_attachment;
		cb_info->deferred_pass_desc = pass_desc;
		cb_info->deferred_pass_desc.colorAttachments = cb_info->deferred_colors;
		cb_info->deferred_pass_desc.depthStencilAttachment = has_depth ? &cb_info->deferred_depth : nullptr;
		cb_info->render_pass_deferred = true;
		cb_info->render_pass_encoder = RENDER_PASS_DEFERRED;
	} else {
		cb_info->render_pass_deferred = false;
		cb_info->render_pass_encoder = wgpuCommandEncoderBeginRenderPass(cb_info->encoder, &pass_desc);
	}
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	if (clear_region) {
		// Clip-space z=0 maps to the viewport's minimum depth. The viewport
		// bounds the triangle, so the clear needs no uniforms or bind groups.
		WGPURenderPassEncoder encoder = cb_info->render_pass_encoder;
		wgpuRenderPassEncoderSetPipeline(encoder, pass->regional_depth_clear);
		wgpuRenderPassEncoderSetViewport(encoder, p_rect.position.x, p_rect.position.y, p_rect.size.x, p_rect.size.y, depth_attachment.depthClearValue, 1.0f);
		wgpuRenderPassEncoderDraw(encoder, 3, 1, 0, 0);
		wgpuRenderPassEncoderSetViewport(encoder, 0, 0, framebuffer->width, framebuffer->height, 0.0f, 1.0f);
	}
	cb_info->reset_bound_state();
	cb_info->js_ops.clear();
	cb_info->current_shader = nullptr;
	cb_info->bind_group_dirty_mask = 0;
	for (uint32_t i = 0; i < MAX_BIND_GROUPS; i++) {
		cb_info->pending_bind_groups[i] = nullptr;
		cb_info->pending_dynamic_offsets[i].clear();
	}
	// The swap-chain pass builds its pass info outside render_pass_create;
	// its single blit draw is not worth the bundle bookkeeping.
	cb_info->render_bundleable = use_render_bundles && !pass->from_swap_chain;
	if (cb_info->render_bundleable) {
		if (framebuffer->position_frame != present_count) {
			framebuffer->position_frame = present_count;
			framebuffer->next_position = 0;
		}
		const uint32_t position = MIN(framebuffer->next_position, FramebufferInfo::CAPTURE_POSITIONS - 1);
		framebuffer->next_position++;
		cb_info->render_capture_position = position;
		if (use_capture_gate && present_count < framebuffer->capture_positions[position].skip_until) {
			// This position's streams have not been repeating: buffering,
			// comparing and hashing them only to replay them costs more than
			// encoding directly.
			cb_info->render_bundleable = false;
		}
	}
	cb_info->render_records.clear();
	cb_info->render_draw_params.clear();
	_push_constants_clear_capture(cb_info);
	cb_info->render_pass_info = pass;
	cb_info->render_framebuffer = framebuffer;
}

static _FORCE_INLINE_ uint64_t _fnv1a64_append(uint64_t p_hash, const void *p_data, size_t p_size) {
	const uint8_t *bytes = (const uint8_t *)p_data;
	for (size_t i = 0; i < p_size; i++) {
		p_hash = (p_hash ^ bytes[i]) * 0x100000001b3ULL;
	}
	return p_hash;
}

void RenderingDeviceDriverWebGPU::_record_render_command(CommandBufferInfo *p_cb_info, const RenderCommandRecord &p_record) {
	// Hashing is deferred to command_end_render_pass: the steady state
	// resolves through the identity fast path there and never hashes at all.
	p_cb_info->render_records.push_back(p_record);
}

void RenderingDeviceDriverWebGPU::_render_pass_flush_records(CommandBufferInfo *p_cb_info) {
	// Pass-encoder-only state (viewport/scissor/blend constant) arrived
	// after draw-side commands: bundles cannot express it, so the capture is
	// encoded directly and bundling ends for this pass.
	_push_constants_share(p_cb_info);
	_replay_render_records(p_cb_info, p_cb_info->render_pass_encoder, nullptr);
	p_cb_info->render_records.clear();
	p_cb_info->render_draw_params.clear();
	_push_constants_clear_capture(p_cb_info);
	p_cb_info->render_bundleable = false;
}

// Ops of the render-pass stream, one u32 opcode followed by its words.
// Handles are wasm32 pointers; 64-bit offsets travel as low and high words.
enum PassOp : uint32_t {
	PASS_OP_SET_PIPELINE = 1, // pipeline
	PASS_OP_SET_BIND_GROUP = 2, // index, group, count, offsets[count]
	PASS_OP_SET_VERTEX_BUFFER = 3, // slot, buffer, offset lo, offset hi
	PASS_OP_SET_INDEX_BUFFER = 4, // buffer, format, offset lo, offset hi
	PASS_OP_DRAW = 5, // vertex count, instance count, first vertex, first instance
	PASS_OP_DRAW_INDEXED = 6, // index count, instance count, first index, base vertex, first instance
	PASS_OP_DRAW_INDIRECT = 7, // buffer, offset lo, offset hi
	PASS_OP_DRAW_INDEXED_INDIRECT = 8, // buffer, offset lo, offset hi
	PASS_OP_SET_VIEWPORT = 9, // x, y, width, height, min depth, max depth (f32 bits)
	PASS_OP_SET_SCISSOR_RECT = 10, // x, y, width, height
	PASS_OP_SET_BLEND_CONSTANT = 11, // r, g, b, a (f32 bits)
	PASS_OP_SET_STENCIL_REFERENCE = 12, // reference
};

static _FORCE_INLINE_ uint32_t _pass_handle(const void *p_handle) {
	return uint32_t(uintptr_t(p_handle));
}

static _FORCE_INLINE_ uint32_t _pass_float(float p_value) {
	uint32_t bits;
	memcpy(&bits, &p_value, sizeof(bits));
	return bits;
}

void RenderingDeviceDriverWebGPU::_pass_set_pipeline(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPURenderPipeline p_pipeline) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetPipeline(p_pass, p_pipeline);
		return;
	}
	p_cb_info->js_ops.push_back(PASS_OP_SET_PIPELINE);
	p_cb_info->js_ops.push_back(_pass_handle(p_pipeline));
}

void RenderingDeviceDriverWebGPU::_pass_set_bind_group(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_index, WGPUBindGroup p_group, size_t p_offset_count, const uint32_t *p_offsets) {
	if (perf_counters_enabled) {
		perf.pass_binds++;
	}
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetBindGroup(p_pass, p_index, p_group, p_offset_count, p_offsets);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_SET_BIND_GROUP);
	ops.push_back(p_index);
	ops.push_back(_pass_handle(p_group));
	ops.push_back(uint32_t(p_offset_count));
	for (size_t i = 0; i < p_offset_count; i++) {
		ops.push_back(p_offsets[i]);
	}
}

void RenderingDeviceDriverWebGPU::_pass_set_vertex_buffer(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_slot, WGPUBuffer p_buffer, uint64_t p_offset, uint64_t p_size) {
	if (!use_js_ops || p_size != WGPU_WHOLE_SIZE) {
		_pass_flush_ops(p_cb_info, p_pass);
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetVertexBuffer(p_pass, p_slot, p_buffer, p_offset, p_size);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_SET_VERTEX_BUFFER);
	ops.push_back(p_slot);
	ops.push_back(_pass_handle(p_buffer));
	ops.push_back(uint32_t(p_offset));
	ops.push_back(uint32_t(p_offset >> 32));
}

void RenderingDeviceDriverWebGPU::_pass_set_index_buffer(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPUBuffer p_buffer, WGPUIndexFormat p_format, uint64_t p_offset, uint64_t p_size) {
	if (!use_js_ops || p_size != WGPU_WHOLE_SIZE) {
		_pass_flush_ops(p_cb_info, p_pass);
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetIndexBuffer(p_pass, p_buffer, p_format, p_offset, p_size);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_SET_INDEX_BUFFER);
	ops.push_back(_pass_handle(p_buffer));
	ops.push_back(uint32_t(p_format));
	ops.push_back(uint32_t(p_offset));
	ops.push_back(uint32_t(p_offset >> 32));
}

void RenderingDeviceDriverWebGPU::_pass_draw(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_vertex_count, uint32_t p_instance_count, uint32_t p_first_vertex, uint32_t p_first_instance) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderDraw(p_pass, p_vertex_count, p_instance_count, p_first_vertex, p_first_instance);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_DRAW);
	ops.push_back(p_vertex_count);
	ops.push_back(p_instance_count);
	ops.push_back(p_first_vertex);
	ops.push_back(p_first_instance);
}

void RenderingDeviceDriverWebGPU::_pass_draw_indexed(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_index_count, uint32_t p_instance_count, uint32_t p_first_index, int32_t p_base_vertex, uint32_t p_first_instance) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderDrawIndexed(p_pass, p_index_count, p_instance_count, p_first_index, p_base_vertex, p_first_instance);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_DRAW_INDEXED);
	ops.push_back(p_index_count);
	ops.push_back(p_instance_count);
	ops.push_back(p_first_index);
	ops.push_back(uint32_t(p_base_vertex));
	ops.push_back(p_first_instance);
}

void RenderingDeviceDriverWebGPU::_pass_draw_indirect(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPUBuffer p_buffer, uint64_t p_offset) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderDrawIndirect(p_pass, p_buffer, p_offset);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_DRAW_INDIRECT);
	ops.push_back(_pass_handle(p_buffer));
	ops.push_back(uint32_t(p_offset));
	ops.push_back(uint32_t(p_offset >> 32));
}

void RenderingDeviceDriverWebGPU::_pass_draw_indexed_indirect(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPUBuffer p_buffer, uint64_t p_offset) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderDrawIndexedIndirect(p_pass, p_buffer, p_offset);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_DRAW_INDEXED_INDIRECT);
	ops.push_back(_pass_handle(p_buffer));
	ops.push_back(uint32_t(p_offset));
	ops.push_back(uint32_t(p_offset >> 32));
}

void RenderingDeviceDriverWebGPU::_pass_set_viewport(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, float p_x, float p_y, float p_width, float p_height, float p_min_depth, float p_max_depth) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetViewport(p_pass, p_x, p_y, p_width, p_height, p_min_depth, p_max_depth);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_SET_VIEWPORT);
	ops.push_back(_pass_float(p_x));
	ops.push_back(_pass_float(p_y));
	ops.push_back(_pass_float(p_width));
	ops.push_back(_pass_float(p_height));
	ops.push_back(_pass_float(p_min_depth));
	ops.push_back(_pass_float(p_max_depth));
}

void RenderingDeviceDriverWebGPU::_pass_set_scissor_rect(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_x, uint32_t p_y, uint32_t p_width, uint32_t p_height) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetScissorRect(p_pass, p_x, p_y, p_width, p_height);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_SET_SCISSOR_RECT);
	ops.push_back(p_x);
	ops.push_back(p_y);
	ops.push_back(p_width);
	ops.push_back(p_height);
}

void RenderingDeviceDriverWebGPU::_pass_set_blend_constant(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, const WGPUColor *p_color) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetBlendConstant(p_pass, p_color);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_SET_BLEND_CONSTANT);
	ops.push_back(_pass_float(float(p_color->r)));
	ops.push_back(_pass_float(float(p_color->g)));
	ops.push_back(_pass_float(float(p_color->b)));
	ops.push_back(_pass_float(float(p_color->a)));
}

void RenderingDeviceDriverWebGPU::_pass_set_stencil_reference(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_reference) {
	if (!use_js_ops) {
		p_pass = _render_pass_open(p_cb_info);
		wgpuRenderPassEncoderSetStencilReference(p_pass, p_reference);
		return;
	}
	LocalVector<uint32_t> &ops = p_cb_info->js_ops;
	ops.push_back(PASS_OP_SET_STENCIL_REFERENCE);
	ops.push_back(p_reference);
}

void RenderingDeviceDriverWebGPU::_pass_flush_ops(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass) {
	if (p_cb_info->js_ops.is_empty()) {
		return;
	}
	p_pass = _render_pass_open(p_cb_info);
	godot_js_webgpu_pass_ops(p_pass, p_cb_info->js_ops.ptr(), int(p_cb_info->js_ops.size()));
	p_cb_info->js_ops.clear();
}

WGPURenderPassEncoder RenderingDeviceDriverWebGPU::_render_pass_open(const CommandBufferInfo *p_cb_info) {
	if (!p_cb_info->render_pass_deferred) {
		return p_cb_info->render_pass_encoder;
	}
	CommandBufferInfo *cb_info = const_cast<CommandBufferInfo *>(p_cb_info);
	cb_info->render_pass_encoder = wgpuCommandEncoderBeginRenderPass(cb_info->encoder, &cb_info->deferred_pass_desc);
	cb_info->render_pass_deferred = false;
	return cb_info->render_pass_encoder;
}

void RenderingDeviceDriverWebGPU::_replay_render_records(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass_encoder, WGPURenderBundleEncoder p_bundle_encoder, WGPUBuffer p_indirect_params) {
	// With p_indirect_params (bundle recording only), draws read their
	// parameters from that buffer at 20-byte slots in draw order instead of
	// baking them into the bundle - a later parameter change is then a queue
	// write, not a bundle rebuild.
	uint32_t draw_slot = 0;
	bool push_constants_lost = false;
	for (const RenderCommandRecord &rec : p_cb_info->render_records) {
		if (unlikely(push_constants_lost) && rec.type >= RenderCommandRecord::TYPE_DRAW) {
			continue; // See command_bind_push_constants.
		}
		switch (rec.type) {
			case RenderCommandRecord::TYPE_SET_PIPELINE: {
				if (p_bundle_encoder != nullptr) {
					wgpuRenderBundleEncoderSetPipeline(p_bundle_encoder, rec.set_pipeline.pipeline);
				} else {
					_pass_set_pipeline(p_cb_info, p_pass_encoder, rec.set_pipeline.pipeline);
				}
			} break;
			case RenderCommandRecord::TYPE_SET_BIND_GROUP: {
				const uint32_t *offsets = rec.set_bind_group.offset_count == 0 ? nullptr : rec.set_bind_group.offsets;
				uint32_t push_offsets[9];
				if (rec.set_bind_group.has_push_index) {
					const uint32_t last = rec.set_bind_group.offset_count - 1;
					memcpy(push_offsets, offsets, last * sizeof(uint32_t));
					push_offsets[last] = p_cb_info->render_push_offsets[offsets[last]];
					push_constants_lost = push_offsets[last] == PushConstantSlotsWebGPU::NO_SLOT;
					if (unlikely(push_constants_lost)) {
						break;
					}
					offsets = push_offsets;
				}
				if (p_bundle_encoder != nullptr) {
					if (perf_counters_enabled) {
						perf.bundle_binds++;
					}
					wgpuRenderBundleEncoderSetBindGroup(p_bundle_encoder, rec.set_bind_group.index, rec.set_bind_group.group, rec.set_bind_group.offset_count, offsets);
				} else {
					_pass_set_bind_group(p_cb_info, p_pass_encoder, rec.set_bind_group.index, rec.set_bind_group.group, rec.set_bind_group.offset_count, offsets);
				}
			} break;
			case RenderCommandRecord::TYPE_SET_VERTEX_BUFFER: {
				if (p_bundle_encoder != nullptr) {
					bundle_buffer_references.insert(rec.set_vertex_buffer.buffer);
					wgpuRenderBundleEncoderSetVertexBuffer(p_bundle_encoder, rec.set_vertex_buffer.slot, rec.set_vertex_buffer.buffer, rec.set_vertex_buffer.offset, WGPU_WHOLE_SIZE);
				} else {
					_pass_set_vertex_buffer(p_cb_info, p_pass_encoder, rec.set_vertex_buffer.slot, rec.set_vertex_buffer.buffer, rec.set_vertex_buffer.offset, WGPU_WHOLE_SIZE);
				}
			} break;
			case RenderCommandRecord::TYPE_SET_INDEX_BUFFER: {
				if (p_bundle_encoder != nullptr) {
					bundle_buffer_references.insert(rec.set_index_buffer.buffer);
					wgpuRenderBundleEncoderSetIndexBuffer(p_bundle_encoder, rec.set_index_buffer.buffer, rec.set_index_buffer.format, rec.set_index_buffer.offset, WGPU_WHOLE_SIZE);
				} else {
					_pass_set_index_buffer(p_cb_info, p_pass_encoder, rec.set_index_buffer.buffer, rec.set_index_buffer.format, rec.set_index_buffer.offset, WGPU_WHOLE_SIZE);
				}
			} break;
			case RenderCommandRecord::TYPE_DRAW: {
				const DrawParams &params = p_cb_info->render_draw_params[rec.draw.param_index];
				if (p_bundle_encoder != nullptr) {
					if (p_indirect_params != nullptr) {
						wgpuRenderBundleEncoderDrawIndirect(p_bundle_encoder, p_indirect_params, (uint64_t)draw_slot * sizeof(DrawParams));
					} else {
						wgpuRenderBundleEncoderDraw(p_bundle_encoder, params.args[0], params.args[1], params.args[2], params.args[3]);
					}
				} else {
					_pass_draw(p_cb_info, p_pass_encoder, params.args[0], params.args[1], params.args[2], params.args[3]);
				}
				draw_slot++;
			} break;
			case RenderCommandRecord::TYPE_DRAW_INDEXED: {
				const DrawParams &params = p_cb_info->render_draw_params[rec.draw_indexed.param_index];
				if (p_bundle_encoder != nullptr) {
					if (p_indirect_params != nullptr) {
						wgpuRenderBundleEncoderDrawIndexedIndirect(p_bundle_encoder, p_indirect_params, (uint64_t)draw_slot * sizeof(DrawParams));
					} else {
						wgpuRenderBundleEncoderDrawIndexed(p_bundle_encoder, params.args[0], params.args[1], params.args[2], (int32_t)params.args[3], params.args[4]);
					}
				} else {
					_pass_draw_indexed(p_cb_info, p_pass_encoder, params.args[0], params.args[1], params.args[2], (int32_t)params.args[3], params.args[4]);
				}
				draw_slot++;
			} break;
			case RenderCommandRecord::TYPE_DRAW_INDIRECT: {
				if (p_bundle_encoder != nullptr) {
					bundle_buffer_references.insert(rec.draw_indirect.buffer);
					wgpuRenderBundleEncoderDrawIndirect(p_bundle_encoder, rec.draw_indirect.buffer, rec.draw_indirect.offset);
				} else {
					_pass_draw_indirect(p_cb_info, p_pass_encoder, rec.draw_indirect.buffer, rec.draw_indirect.offset);
				}
			} break;
			case RenderCommandRecord::TYPE_DRAW_INDEXED_INDIRECT: {
				if (p_bundle_encoder != nullptr) {
					bundle_buffer_references.insert(rec.draw_indirect.buffer);
					wgpuRenderBundleEncoderDrawIndexedIndirect(p_bundle_encoder, rec.draw_indirect.buffer, rec.draw_indirect.offset);
				} else {
					_pass_draw_indexed_indirect(p_cb_info, p_pass_encoder, rec.draw_indirect.buffer, rec.draw_indirect.offset);
				}
			} break;
		}
	}
}

// Defined with the dynamic-buffer upload below.
static uint64_t _first_difference(const uint8_t *p_a, const uint8_t *p_b, uint64_t p_size);

// WebGPU supports 1 and 4 samples per texture only.
static uint32_t _wgpu_sample_count(RenderingDeviceCommons::TextureSamples p_samples) {
	return p_samples == RenderingDeviceCommons::TEXTURE_SAMPLES_1 ? 1u : 4u;
}

// Only inspect the command stream when a new bundle is published. A
// missing group, a borrowed target, or exhaustion leaves the entry on the
// original global-epoch path. Sampler, shader and pipeline frees are barriers.
void RenderingDeviceDriverWebGPU::_remember_bundle(WGPURenderBundle p_bundle, const CommandBufferInfo *p_cb) {
	if (bundle_dependencies.size() >= Dependencies::MAX_BUNDLES || p_cb->render_framebuffer->borrowed) {
		return;
	}
	Dependencies::Filter filter;
	for (const RenderCommandRecord &rec : p_cb->render_records) {
		switch (rec.type) {
			case RenderCommandRecord::TYPE_SET_BIND_GROUP: {
				const LocalVector<uint64_t> *inputs = group_dependencies.getptr(rec.set_bind_group.group);
				if (inputs == nullptr) {
					return;
				}
				filter.add(Dependencies::key(Dependencies::GROUP, uintptr_t(rec.set_bind_group.group)));
				for (uint64_t id : *inputs) {
					filter.add(id);
				}
			} break;
			case RenderCommandRecord::TYPE_SET_VERTEX_BUFFER:
				filter.add(Dependencies::key(Dependencies::BUFFER, uintptr_t(rec.set_vertex_buffer.buffer)));
				break;
			case RenderCommandRecord::TYPE_SET_INDEX_BUFFER:
				filter.add(Dependencies::key(Dependencies::BUFFER, uintptr_t(rec.set_index_buffer.buffer)));
				break;
			case RenderCommandRecord::TYPE_DRAW_INDIRECT:
			case RenderCommandRecord::TYPE_DRAW_INDEXED_INDIRECT:
				filter.add(Dependencies::key(Dependencies::BUFFER, uintptr_t(rec.draw_indirect.buffer)));
				break;
			case RenderCommandRecord::TYPE_SET_PIPELINE:
			case RenderCommandRecord::TYPE_DRAW:
			case RenderCommandRecord::TYPE_DRAW_INDEXED:
				break;
			default:
				return;
		}
	}
	bundle_dependencies.insert(p_bundle, filter);
}

void RenderingDeviceDriverWebGPU::command_end_render_pass(CommandBufferID p_cmd_buffer) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	if (cb_info->render_pass_deferred && !cb_info->render_pass_has_work) {
		// Loads and stores only, and nothing drew: the pass would leave its
		// attachments as they are, so it is never opened. Its state commands
		// (viewport, scissor, binds) go with it.
		cb_info->js_ops.clear();
		cb_info->render_pass_deferred = false;
		cb_info->render_pass_encoder = nullptr;
		cb_info->render_bundleable = false;
		cb_info->render_records.clear();
		cb_info->render_draw_params.clear();
		_push_constants_clear_capture(cb_info);
		cb_info->render_pass_info = nullptr;
		cb_info->render_framebuffer = nullptr;
		return;
	}
	if (cb_info->render_bundleable && cb_info->render_records.size() > 0) {
		FramebufferInfo *framebuffer = cb_info->render_framebuffer;
		const uint64_t record_bytes = (uint64_t)cb_info->render_records.size() * sizeof(RenderCommandRecord);
		const uint64_t param_bytes = (uint64_t)cb_info->render_draw_params.size() * sizeof(DrawParams);
		if (perf_counters_enabled) {
			perf.eligible++;
		}
		// A cached indirect bundle may have been built when all firstInstance
		// values were zero. A later parameter upload must satisfy the same
		// feature constraint as the original recording.
		const auto can_encode_indirect = [&]() {
			if (!device_has_indirect_first_instance) {
				for (const RenderCommandRecord &rec : cb_info->render_records) {
					if ((rec.type == RenderCommandRecord::TYPE_DRAW && cb_info->render_draw_params[rec.draw.param_index].args[3] != 0) ||
							(rec.type == RenderCommandRecord::TYPE_DRAW_INDEXED && cb_info->render_draw_params[rec.draw_indexed.param_index].args[4] != 0)) {
						return false;
					}
				}
			}
			return true;
		};
		const auto hash_stream = [&]() {
			uint64_t hash = _fnv1a64_append(0xcbf29ce484222325ULL, cb_info->render_records.ptr(), record_bytes);
			if (!use_indirect_params) {
				// Bundles draw with literal parameters, so each set of them is
				// a stream of its own.
				hash = _fnv1a64_append(hash, cb_info->render_draw_params.ptr(), param_bytes);
			}
			return hash;
		};
		uint64_t stream_hash = use_bundle_fastpath ? 0 : hash_stream();
		WGPURenderBundle bundle = nullptr;
		bool matched = false;
		BundleCacheEntry *replaced = nullptr;
		bool give_push_slots = false;
		// Refresh all slots before any push-slot release or replacement decision.
		// The exact stream, draw-parameter, per-submit and push checks below
		// are still mandatory even when every retirement was unrelated.
		if (dependency_cache) {
			for (BundleCacheEntry &entry : framebuffer->bundle_cache) {
				if (entry.bundle && entry.epoch != resource_epoch) {
					const Dependencies::Filter *filter = bundle_dependencies.getptr(entry.bundle);
					if (dependency_journal.compatible(filter, entry.epoch, resource_epoch)) {
						entry.epoch = resource_epoch;
						perf.dependency_kept++;
					} else if (filter) {
						bundle_dependencies.erase(entry.bundle);
						perf.dependency_invalidated++;
					} else {
						perf.dependency_fallback++;
					}
				}
			}
		}
		// Several entries can match: passes that repeat in a frame with other
		// parameters or push constants, like shadow cascades with the same
		// objects, need one each.
		for (uint32_t slot = 0; slot < bundle_slot_count && bundle == nullptr; slot++) {
			BundleCacheEntry &entry = framebuffer->bundle_cache[slot];
			if (perf_counters_enabled && entry.bundle != nullptr && entry.epoch != resource_epoch) {
				perf.epoch_rejects++;
			}
			if (entry.bundle == nullptr || entry.epoch != resource_epoch) {
				continue;
			}
			if (use_bundle_fastpath) {
				// Identity fast path: an exact compare against each cached
				// entry's record stream (_first_difference, as memcmp is a byte
				// loop in this build). Mismatches exit at the first differing
				// block, and a match needs no hashing at all.
				if (entry.records.size() != cb_info->render_records.size() ||
						_first_difference((const uint8_t *)entry.records.ptr(), (const uint8_t *)cb_info->render_records.ptr(), record_bytes) < record_bytes) {
					continue;
				}
			} else if (entry.hash != stream_hash) {
				continue;
			}
			// Records match; reconcile the draw parameters and push constants
			// (excluded from the identity by construction).
			const bool drawn_this_frame = entry.last_param_frame == present_count;
			const uint64_t first_change = param_bytes == 0 ? 0 : _first_difference((const uint8_t *)entry.params.ptr(), (const uint8_t *)cb_info->render_draw_params.ptr(), param_bytes);
			const bool same_params = first_change >= param_bytes;
			if (!same_params && (!use_indirect_params || (!entry.params_baked && !can_encode_indirect()))) {
				continue;
			}
			matched = true;
			stream_hash = entry.hash;
			if (!same_params && (entry.params_baked || drawn_this_frame)) {
				if (perf_counters_enabled) {
					perf.param_rejects++;
				}
				// Literal-draw bundle, or this entry already executed this
				// frame with other parameters (queue writes land before the
				// whole submit): it cannot draw these.
				give_push_slots = give_push_slots || !entry.params_baked;
				continue;
			}
			const PushConstantSlotsWebGPU::Reuse reuse = _push_constants_reuse_bundle(cb_info, entry);
			if (perf_counters_enabled && reuse != PushConstantSlotsWebGPU::REUSE_OK) {
				perf.push_rejects++;
			}
			if (reuse != PushConstantSlotsWebGPU::REUSE_OK) {
				// Build one with slots where the constants can change, in place
				// of this one unless it is needed for another pass.
				give_push_slots = true;
				if (reuse == PushConstantSlotsWebGPU::REUSE_NOT_OWNED && !drawn_this_frame) {
					replaced = &entry;
				}
				continue;
			}
			if (!same_params) {
				uint64_t begin = 0;
				uint64_t end = param_bytes;
				const uint8_t *incoming = (const uint8_t *)cb_info->render_draw_params.ptr();
				uint8_t *cached = (uint8_t *)entry.params.ptr();
#ifdef WEBGPU_TRIM_INDIRECT_UPLOADS
				// Keep one queue write. first_change can be the start of a
				// differing word or a byte in the tail. Both offsets must
				// be four-byte aligned. Trim unchanged suffixes in blocks.
				begin = first_change & ~uint64_t(3);
				while (end - begin > 64 && memcmp(incoming + end - 64, cached + end - 64, 64) == 0) {
					end -= 64;
				}
#endif
				_counted_write_buffer(entry.params_buffer, begin, incoming + begin, end - begin);
				memcpy(cached + begin, incoming + begin, end - begin);
				perf.indirect_param_writes++;
			}
			bundle = entry.bundle;
			entry.last_param_frame = present_count;
			if (use_bundle_fastpath) {
				perf.bundle_fastpath_hits++;
				if (WebGPUFrameTrace::enabled) {
					WebGPUFrameTrace::sample[WebGPUFrameTrace::BUNDLE_HITS]++;
				}
			} else {
				perf.bundle_hash_hits++;
				if (WebGPUFrameTrace::enabled) {
					WebGPUFrameTrace::sample[WebGPUFrameTrace::BUNDLE_HITS]++;
				}
			}
		}
		if (bundle == nullptr && (!matched || give_push_slots)) {
			if (!matched && use_bundle_fastpath) {
				stream_hash = hash_stream();
			}
			const bool give_in_place = replaced != nullptr;
			if (!give_in_place) {
				// The entry not drawn for the longest time.
				replaced = &framebuffer->bundle_cache[0];
				for (uint32_t slot = 0; slot < bundle_slot_count; slot++) {
					BundleCacheEntry &entry = framebuffer->bundle_cache[slot];
					if (entry.bundle == nullptr || entry.epoch != resource_epoch) {
						replaced = &entry;
						break;
					}
					if (entry.last_param_frame < replaced->last_param_frame) {
						replaced = &entry;
					}
				}
			}
			// Build a bundle only for a stream seen before: a first sighting
			// encodes directly and just notes the hash, so passes that never
			// repeat (one-off passes, structure churn) cost nothing beyond
			// the capture itself. A stream that matched has been seen, but with
			// more passes alike than entries it would push out one that is
			// needed again, every frame.
			constexpr uint64_t IDLE_FRAMES = 8;
			bool build_bundle = matched && (replaced->bundle == nullptr || replaced->epoch != resource_epoch || give_in_place || present_count - replaced->last_param_frame >= IDLE_FRAMES);
			if (!matched) {
				const uint32_t push_hash = hash_murmur3_buffer(cb_info->render_push_words.ptr(), cb_info->render_push_words.size() * sizeof(uint32_t));
				for (uint32_t slot = 0; slot < bundle_slot_count; slot++) {
					if (framebuffer->recent_hashes[slot] == stream_hash) {
						build_bundle = true;
						give_push_slots = framebuffer->recent_push_hashes[slot] != push_hash;
						framebuffer->recent_push_hashes[slot] = push_hash;
						break;
					}
				}
				if (!build_bundle) {
					framebuffer->recent_push_hashes[framebuffer->recent_hash_next] = push_hash;
				}
			}
			if (!build_bundle && !matched) {
				framebuffer->recent_hashes[framebuffer->recent_hash_next] = stream_hash;
				framebuffer->recent_hash_next = (framebuffer->recent_hash_next + 1) % bundle_slot_count;
			}
			if (build_bundle) {
				// Second sighting: record it into a bundle so subsequent
				// structurally identical frames replay it with a single call.
				// Draws go through an indirect-args buffer where legal, so
				// parameter-only changes keep hitting this entry.
				bool indirect_ok = use_indirect_params && param_bytes > 0 && can_encode_indirect();
				WGPUBuffer params_buffer = nullptr;
				if (indirect_ok) {
					WGPUBufferDescriptor params_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
					params_desc.usage = WGPUBufferUsage_Indirect | WGPUBufferUsage_CopyDst;
					params_desc.size = param_bytes;
					params_buffer = wgpuDeviceCreateBuffer(device, &params_desc);
					if (params_buffer != nullptr) {
						_counted_write_buffer(params_buffer, 0, cb_info->render_draw_params.ptr(), param_bytes);
					} else {
						indirect_ok = false;
					}
				}
				WGPUTextureFormat color_formats[8];
				uint32_t color_format_count = 0;
				WGPURenderBundleEncoderDescriptor bundle_desc = WGPU_RENDER_BUNDLE_ENCODER_DESCRIPTOR_INIT;
				for (const RenderPassAttachment &attachment : cb_info->render_pass_info->attachments) {
					if (attachment.is_resolve_target) {
						continue;
					}
					bundle_desc.sampleCount = attachment.texture_samples;
					if (attachment.is_depth_stencil) {
						bundle_desc.depthStencilFormat = attachment.format;
					} else if (color_format_count < 8) {
						color_formats[color_format_count++] = attachment.format;
					}
				}
				bundle_desc.colorFormatCount = color_format_count;
				bundle_desc.colorFormats = color_formats;
				for (BundleCacheEntry &entry : framebuffer->bundle_cache) {
					if (entry.epoch != resource_epoch) {
						// Never replayed again.
						push_constant_slots.release_owned(entry.push_owner, entry.push_offsets);
						entry.push_offsets.clear();
					}
				}
				const uint32_t push_owner = give_push_slots ? push_constant_slots.create_owner() : 0;
				WGPURenderBundleEncoder bundle_encoder = nullptr;
				if (_push_constants_give_to_bundle(cb_info, push_owner)) {
					bundle_encoder = wgpuDeviceCreateRenderBundleEncoder(device, &bundle_desc);
				}
				if (bundle_encoder != nullptr) {
					_replay_render_records(cb_info, nullptr, bundle_encoder, indirect_ok ? params_buffer : nullptr);
					bundle = wgpuRenderBundleEncoderFinish(bundle_encoder, nullptr);
					wgpuRenderBundleEncoderRelease(bundle_encoder);
				}
				if (bundle != nullptr) {
					perf.bundle_builds++;
					if (WebGPUFrameTrace::enabled) {
						WebGPUFrameTrace::sample[WebGPUFrameTrace::BUNDLE_BUILDS]++;
					}
					BundleCacheEntry &evict = *replaced;
					if (evict.bundle != nullptr) {
						if (dependency_cache) {
							bundle_dependencies.erase(evict.bundle);
						}
						wgpuRenderBundleRelease(evict.bundle);
					}
					if (evict.params_buffer != nullptr) {
						wgpuBufferRelease(evict.params_buffer);
					}
					push_constant_slots.release_owned(evict.push_owner, evict.push_offsets);
					evict.push_owner = push_owner;
					evict.push_offsets = cb_info->render_push_offsets;
					evict.hash = stream_hash;
					evict.epoch = resource_epoch;
					evict.bundle = bundle;
					if (dependency_cache) {
						_remember_bundle(bundle, cb_info);
					}
					evict.params_buffer = indirect_ok ? params_buffer : nullptr;
					evict.params_baked = !indirect_ok;
					evict.last_param_frame = present_count;
					evict.records.clear();
					evict.records.resize(cb_info->render_records.size());
					memcpy(evict.records.ptr(), cb_info->render_records.ptr(), record_bytes);
					evict.params.clear();
					evict.params.resize(cb_info->render_draw_params.size());
					if (param_bytes > 0) {
						memcpy(evict.params.ptr(), cb_info->render_draw_params.ptr(), param_bytes);
					}
				} else {
					push_constant_slots.release_owned(push_owner, cb_info->render_push_offsets);
					if (params_buffer != nullptr) {
						wgpuBufferRelease(params_buffer);
					}
				}
			}
		}
		{
			// A position that hits on fewer than a quarter of its captures
			// goes direct for a few seconds, then is measured again.
			FramebufferInfo::CapturePosition &position = framebuffer->capture_positions[cb_info->render_capture_position];
			position.captures++;
			if (matched && bundle != nullptr) {
				// Also when it was just built once more for its push constants:
				// the stream does repeat.
				position.hits++;
			}
			if (position.captures >= 32) {
				if (position.hits * 4 < position.captures) {
					position.skip_until = present_count + 240;
				}
				position.captures = 0;
				position.hits = 0;
			}
		}
		if (bundle != nullptr) {
			_pass_flush_ops(cb_info, cb_info->render_pass_encoder);
			wgpuRenderPassEncoderExecuteBundles(_render_pass_open(cb_info), 1, &bundle);
		} else {
			// First sighting of this stream (or bundle creation failed, or an
			// unusable parameter mismatch): encode the capture directly - the
			// cost of the old path.
			perf.bundle_direct++;
			_push_constants_share(cb_info);
			_replay_render_records(cb_info, cb_info->render_pass_encoder, nullptr);
		}
	}
	_pass_flush_ops(cb_info, cb_info->render_pass_encoder);
	WGPURenderPassEncoder pass_encoder = _render_pass_open(cb_info);
	if (cb_info->depth_pass_mergeable) {
		cb_info->held_depth_pass = pass_encoder;
		cb_info->held_depth_view = cb_info->depth_pass_view;
		cb_info->held_depth_epoch = resource_epoch;
	} else {
		wgpuRenderPassEncoderEnd(pass_encoder);
		wgpuRenderPassEncoderRelease(pass_encoder);
	}
	cb_info->render_pass_encoder = nullptr;
	cb_info->render_bundleable = false;
	cb_info->render_records.clear();
	cb_info->render_draw_params.clear();
	_push_constants_clear_capture(cb_info);
	cb_info->render_pass_info = nullptr;
	cb_info->render_framebuffer = nullptr;
}

/*******************/
/**** SWAP CHAIN ***/
/*******************/

RenderingDeviceDriver::SwapChainID RenderingDeviceDriverWebGPU::swap_chain_create(RenderingContextDriver::SurfaceID p_surface) {
	SwapChainInfo *swap_chain = memnew(SwapChainInfo);
	swap_chain->surface = p_surface;
	if (godot_js_webgpu_preferred_format() == 2) {
		swap_chain->wgpu_format = WGPUTextureFormat_RGBA8Unorm;
		swap_chain->data_format = DATA_FORMAT_R8G8B8A8_UNORM;
	} else {
		swap_chain->wgpu_format = WGPUTextureFormat_BGRA8Unorm;
		swap_chain->data_format = DATA_FORMAT_B8G8R8A8_UNORM;
	}
	RenderPassAttachment color_attachment;
	color_attachment.format = swap_chain->wgpu_format;
	swap_chain->render_pass.attachments.push_back(color_attachment);
	swap_chain->render_pass.from_swap_chain = true;
	return SwapChainID(swap_chain);
}

Error RenderingDeviceDriverWebGPU::swap_chain_resize(CommandQueueID p_cmd_queue, SwapChainID p_swap_chain, uint32_t p_desired_framebuffer_count) {
	SwapChainInfo *swap_chain = (SwapChainInfo *)p_swap_chain.id;
	const uint32_t width = context->surface_get_width(swap_chain->surface);
	const uint32_t height = context->surface_get_height(swap_chain->surface);
	ERR_FAIL_COND_V_MSG(width == 0 || height == 0, ERR_SKIP, "Surface size is not set.");

	WGPUSurfaceConfiguration config = WGPU_SURFACE_CONFIGURATION_INIT;
	config.device = device;
	config.format = swap_chain->wgpu_format;
	// CopyDst on top of the default RenderAttachment lets blit-style paths
	// copy directly into the acquired texture.
	config.usage = WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopyDst;
	config.width = width;
	config.height = height;
	wgpuSurfaceConfigure(context->get_wgpu_surface(swap_chain->surface), &config);

	swap_chain->framebuffer.width = width;
	swap_chain->framebuffer.height = height;
	swap_chain->configured = true;
	context->surface_set_needs_resize(swap_chain->surface, false);
	return OK;
}

RenderingDeviceDriver::FramebufferID RenderingDeviceDriverWebGPU::swap_chain_acquire_framebuffer(CommandQueueID p_cmd_queue, SwapChainID p_swap_chain, bool &r_resize_required) {
	SwapChainInfo *swap_chain = (SwapChainInfo *)p_swap_chain.id;
	if (!swap_chain->configured || context->surface_get_needs_resize(swap_chain->surface)) {
		r_resize_required = true;
		return FramebufferID();
	}

	WGPUSurfaceTexture surface_texture = WGPU_SURFACE_TEXTURE_INIT;
	wgpuSurfaceGetCurrentTexture(context->get_wgpu_surface(swap_chain->surface), &surface_texture);
	switch (surface_texture.status) {
		case WGPUSurfaceGetCurrentTextureStatus_SuccessOptimal:
		case WGPUSurfaceGetCurrentTextureStatus_SuccessSuboptimal:
			break;
		case WGPUSurfaceGetCurrentTextureStatus_Outdated:
		case WGPUSurfaceGetCurrentTextureStatus_Lost:
			r_resize_required = true;
			return FramebufferID();
		default:
			// The canvas can legitimately have no current texture, e.g.
			// while an immersive WebXR session owns the compositor; skip
			// presenting this frame (the caller tolerates a null
			// framebuffer without a resize).
			print_verbose("WebGPU: no current surface texture; skipping presentation this frame.");
			return FramebufferID();
	}

	WebGPUFrameTrace::count(WebGPUFrameTrace::ACQUIRED);
	swap_chain->current_texture = surface_texture.texture;
	WGPUTextureView view = wgpuTextureCreateView(surface_texture.texture, nullptr);
	ERR_FAIL_NULL_V(view, FramebufferID());
	swap_chain->framebuffer.views.clear();
	swap_chain->framebuffer.views.push_back(view);
	return FramebufferID(&swap_chain->framebuffer);
}

RenderingDeviceDriver::RenderPassID RenderingDeviceDriverWebGPU::swap_chain_get_render_pass(SwapChainID p_swap_chain) {
	SwapChainInfo *swap_chain = (SwapChainInfo *)p_swap_chain.id;
	return RenderPassID(&swap_chain->render_pass);
}

RenderingDeviceDriver::DataFormat RenderingDeviceDriverWebGPU::swap_chain_get_format(SwapChainID p_swap_chain) {
	return ((SwapChainInfo *)p_swap_chain.id)->data_format;
}

void RenderingDeviceDriverWebGPU::swap_chain_free(SwapChainID p_swap_chain) {
	SwapChainInfo *swap_chain = (SwapChainInfo *)p_swap_chain.id;
	if (!swap_chain->framebuffer.views.is_empty()) {
		wgpuTextureViewRelease(swap_chain->framebuffer.views[0]);
	}
	if (swap_chain->current_texture != nullptr) {
		wgpuTextureRelease(swap_chain->current_texture);
	}
	if (swap_chain->configured) {
		wgpuSurfaceUnconfigure(context->get_wgpu_surface(swap_chain->surface));
	}
	memdelete(swap_chain);
}

/*******************/
/**** RESOURCES ****/
/*******************/

// Uncompressed color, packed, and depth/stencil formats plus the BC family.
// ETC2/EAC and ASTC (mobile-web) are deferred until a consumer exists.


#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

static WGPUTextureViewDimension _texture_type_to_wgpu_view_dimension(RenderingDeviceCommons::TextureType p_type);
static bool _is_depth_stencil_format(RenderingDeviceCommons::DataFormat p_format);

// Maps a WGSL storage texture format token to its WGPUTextureFormat. Used
// when reflection lacks the image format (GLSL allows format-less writeonly
// images) -- the baked WGSL declaration is authoritative.
static WGPUTextureFormat _wgsl_storage_format_to_wgpu(const String &p_format) {
	if (p_format == "rgb10a2unorm") {
		return WGPUTextureFormat_RGB10A2Unorm;
	} else if (p_format == "rgba8unorm") {
		return WGPUTextureFormat_RGBA8Unorm;
	} else if (p_format == "rgba8snorm") {
		return WGPUTextureFormat_RGBA8Snorm;
	} else if (p_format == "rgba8uint") {
		return WGPUTextureFormat_RGBA8Uint;
	} else if (p_format == "rgba8sint") {
		return WGPUTextureFormat_RGBA8Sint;
	} else if (p_format == "rgba16uint") {
		return WGPUTextureFormat_RGBA16Uint;
	} else if (p_format == "rgba16sint") {
		return WGPUTextureFormat_RGBA16Sint;
	} else if (p_format == "rgba16float") {
		return WGPUTextureFormat_RGBA16Float;
	} else if (p_format == "r32uint") {
		return WGPUTextureFormat_R32Uint;
	} else if (p_format == "r32sint") {
		return WGPUTextureFormat_R32Sint;
	} else if (p_format == "r32float") {
		return WGPUTextureFormat_R32Float;
	} else if (p_format == "rg32uint") {
		return WGPUTextureFormat_RG32Uint;
	} else if (p_format == "rg32sint") {
		return WGPUTextureFormat_RG32Sint;
	} else if (p_format == "rg32float") {
		return WGPUTextureFormat_RG32Float;
	} else if (p_format == "rgba32uint") {
		return WGPUTextureFormat_RGBA32Uint;
	} else if (p_format == "rgba32sint") {
		return WGPUTextureFormat_RGBA32Sint;
	} else if (p_format == "rgba32float") {
		return WGPUTextureFormat_RGBA32Float;
	} else if (p_format == "bgra8unorm") {
		return WGPUTextureFormat_BGRA8Unorm;
	}
	return WGPUTextureFormat_Undefined;
}

static WGPUComponentSwizzle _texture_swizzle_to_wgpu(RenderingDeviceCommons::TextureSwizzle p_swizzle, WGPUComponentSwizzle p_identity) {
	switch (p_swizzle) {
		case RenderingDeviceCommons::TEXTURE_SWIZZLE_IDENTITY:
			return p_identity;
		case RenderingDeviceCommons::TEXTURE_SWIZZLE_ZERO:
			return WGPUComponentSwizzle_Zero;
		case RenderingDeviceCommons::TEXTURE_SWIZZLE_ONE:
			return WGPUComponentSwizzle_One;
		case RenderingDeviceCommons::TEXTURE_SWIZZLE_R:
			return WGPUComponentSwizzle_R;
		case RenderingDeviceCommons::TEXTURE_SWIZZLE_G:
			return WGPUComponentSwizzle_G;
		case RenderingDeviceCommons::TEXTURE_SWIZZLE_B:
			return WGPUComponentSwizzle_B;
		case RenderingDeviceCommons::TEXTURE_SWIZZLE_A:
			return WGPUComponentSwizzle_A;
		default:
			return p_identity;
	}
}

static WGPUTextureFormat _data_format_to_wgpu(RenderingDeviceCommons::DataFormat p_format) {
	switch (p_format) {
		case RenderingDeviceCommons::DATA_FORMAT_R8_UNORM:
			return WGPUTextureFormat_R8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_R8_SNORM:
			return WGPUTextureFormat_R8Snorm;
		case RenderingDeviceCommons::DATA_FORMAT_R8_UINT:
			return WGPUTextureFormat_R8Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R8_SINT:
			return WGPUTextureFormat_R8Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_UNORM:
			return WGPUTextureFormat_RG8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_SNORM:
			return WGPUTextureFormat_RG8Snorm;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_UINT:
			// Substituted globally (not just for storage usage): the clustered
			// renderer's voxel GI buffer is both a prepass color attachment and
			// a storage image (the MSAA GI resolve writes it), and rg8ui is not
			// a WGSL storage format. rg32uint keeps the two-component uint
			// fragment output and u32 sampling compatible everywhere.
			return WGPUTextureFormat_RG32Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_SINT:
			return WGPUTextureFormat_RG8Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_UNORM:
			return WGPUTextureFormat_RGBA8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_SNORM:
			return WGPUTextureFormat_RGBA8Snorm;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_UINT:
			return WGPUTextureFormat_RGBA8Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_SINT:
			return WGPUTextureFormat_RGBA8Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_SRGB:
			return WGPUTextureFormat_RGBA8UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_B8G8R8A8_UNORM:
			return WGPUTextureFormat_BGRA8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_B8G8R8A8_SRGB:
			return WGPUTextureFormat_BGRA8UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_R16_UINT:
			return WGPUTextureFormat_R16Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R16_SINT:
			return WGPUTextureFormat_R16Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R16_SFLOAT:
			return WGPUTextureFormat_R16Float;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_UINT:
			return WGPUTextureFormat_RG16Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_SINT:
			return WGPUTextureFormat_RG16Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_SFLOAT:
			// Substituted globally (not just for storage usage): the motion
			// vector buffers pair an rg16f MSAA attachment with a
			// storage-substituted resolve target, and resolve pairs must
			// match formats. Fragment outputs and sampling are
			// format-agnostic in WGSL, so widening is transparent.
			return WGPUTextureFormat_RGBA16Float;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_UINT:
			return WGPUTextureFormat_RGBA16Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_SINT:
			return WGPUTextureFormat_RGBA16Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_SFLOAT:
			return WGPUTextureFormat_RGBA16Float;
		case RenderingDeviceCommons::DATA_FORMAT_R32_UINT:
			return WGPUTextureFormat_R32Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R32_SINT:
			return WGPUTextureFormat_R32Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R32_SFLOAT:
			return WGPUTextureFormat_R32Float;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_UINT:
			return WGPUTextureFormat_RG32Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_SINT:
			return WGPUTextureFormat_RG32Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_SFLOAT:
			return WGPUTextureFormat_RG32Float;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_UINT:
			return WGPUTextureFormat_RGBA32Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_SINT:
			return WGPUTextureFormat_RGBA32Sint;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_SFLOAT:
			return WGPUTextureFormat_RGBA32Float;
		case RenderingDeviceCommons::DATA_FORMAT_A2B10G10R10_UNORM_PACK32:
			return WGPUTextureFormat_RGB10A2Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_B10G11R11_UFLOAT_PACK32:
			return WGPUTextureFormat_RG11B10Ufloat;
		case RenderingDeviceCommons::DATA_FORMAT_E5B9G9R9_UFLOAT_PACK32:
			return WGPUTextureFormat_RGB9E5Ufloat;
		case RenderingDeviceCommons::DATA_FORMAT_D16_UNORM:
			return WGPUTextureFormat_Depth16Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_X8_D24_UNORM_PACK32:
			return WGPUTextureFormat_Depth24Plus;
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT:
			return WGPUTextureFormat_Depth32Float;
		case RenderingDeviceCommons::DATA_FORMAT_S8_UINT:
			return WGPUTextureFormat_Stencil8;
		case RenderingDeviceCommons::DATA_FORMAT_D24_UNORM_S8_UINT:
			return WGPUTextureFormat_Depth24PlusStencil8;
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT_S8_UINT:
			return WGPUTextureFormat_Depth32FloatStencil8;
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGB_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGBA_UNORM_BLOCK:
			// WebGPU has no RGB-only BC1 enum; the RGBA decode of RGB-mode
			// blocks yields opaque alpha, so the mapping is lossless.
			return WGPUTextureFormat_BC1RGBAUnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGB_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGBA_SRGB_BLOCK:
			return WGPUTextureFormat_BC1RGBAUnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_BC2_UNORM_BLOCK:
			return WGPUTextureFormat_BC2RGBAUnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC2_SRGB_BLOCK:
			return WGPUTextureFormat_BC2RGBAUnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_BC3_UNORM_BLOCK:
			return WGPUTextureFormat_BC3RGBAUnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC3_SRGB_BLOCK:
			return WGPUTextureFormat_BC3RGBAUnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_BC4_UNORM_BLOCK:
			return WGPUTextureFormat_BC4RUnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC4_SNORM_BLOCK:
			return WGPUTextureFormat_BC4RSnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC5_UNORM_BLOCK:
			return WGPUTextureFormat_BC5RGUnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC5_SNORM_BLOCK:
			return WGPUTextureFormat_BC5RGSnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC6H_UFLOAT_BLOCK:
			return WGPUTextureFormat_BC6HRGBUfloat;
		case RenderingDeviceCommons::DATA_FORMAT_BC6H_SFLOAT_BLOCK:
			return WGPUTextureFormat_BC6HRGBFloat;
		case RenderingDeviceCommons::DATA_FORMAT_BC7_UNORM_BLOCK:
			return WGPUTextureFormat_BC7RGBAUnorm;
		case RenderingDeviceCommons::DATA_FORMAT_BC7_SRGB_BLOCK:
			return WGPUTextureFormat_BC7RGBAUnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8_UNORM_BLOCK:
			return WGPUTextureFormat_ETC2RGB8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8_SRGB_BLOCK:
			return WGPUTextureFormat_ETC2RGB8UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A1_UNORM_BLOCK:
			return WGPUTextureFormat_ETC2RGB8A1Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A1_SRGB_BLOCK:
			return WGPUTextureFormat_ETC2RGB8A1UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A8_UNORM_BLOCK:
			return WGPUTextureFormat_ETC2RGBA8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK:
			return WGPUTextureFormat_ETC2RGBA8UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11_UNORM_BLOCK:
			return WGPUTextureFormat_EACR11Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11_SNORM_BLOCK:
			return WGPUTextureFormat_EACR11Snorm;
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11G11_UNORM_BLOCK:
			return WGPUTextureFormat_EACRG11Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11G11_SNORM_BLOCK:
			return WGPUTextureFormat_EACRG11Snorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_4x4_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC4x4Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_4x4_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC4x4UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x4_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC5x4Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x4_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC5x4UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x5_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC5x5Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x5_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC5x5UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x5_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC6x5Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x5_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC6x5UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x6_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC6x6Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x6_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC6x6UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x5_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC8x5Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x5_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC8x5UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x6_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC8x6Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x6_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC8x6UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x8_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC8x8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x8_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC8x8UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x5_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC10x5Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x5_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC10x5UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x6_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC10x6Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x6_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC10x6UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x8_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC10x8Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x8_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC10x8UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x10_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC10x10Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x10_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC10x10UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x10_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC12x10Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x10_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC12x10UnormSrgb;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x12_UNORM_BLOCK:
			return WGPUTextureFormat_ASTC12x12Unorm;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x12_SRGB_BLOCK:
			return WGPUTextureFormat_ASTC12x12UnormSrgb;
		default:
			return WGPUTextureFormat_Undefined;
	}
}

// Bytes per texel for the uncompressed formats mapped above; 0 if unknown or
// block-compressed.
static uint32_t _data_format_texel_size(RenderingDeviceCommons::DataFormat p_format) {
	switch (p_format) {
		case RenderingDeviceCommons::DATA_FORMAT_R8_UNORM:
		case RenderingDeviceCommons::DATA_FORMAT_R8_SNORM:
		case RenderingDeviceCommons::DATA_FORMAT_R8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_S8_UINT:
			return 1;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_UNORM:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_SNORM:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_D16_UNORM:
			return 2;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_UNORM:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_SNORM:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_SRGB:
		case RenderingDeviceCommons::DATA_FORMAT_B8G8R8A8_UNORM:
		case RenderingDeviceCommons::DATA_FORMAT_B8G8R8A8_SRGB:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_R32_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_A2B10G10R10_UNORM_PACK32:
		case RenderingDeviceCommons::DATA_FORMAT_B10G11R11_UFLOAT_PACK32:
		case RenderingDeviceCommons::DATA_FORMAT_E5B9G9R9_UFLOAT_PACK32:
		case RenderingDeviceCommons::DATA_FORMAT_X8_D24_UNORM_PACK32:
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_D24_UNORM_S8_UINT:
			return 4;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT_S8_UINT:
			return 8;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_SFLOAT:
			return 16;
		default:
			return 0;
	}
}

// Block size and bytes-per-block for the compressed formats mapped above;
// returns 0 (blocks left 1x1) for uncompressed formats. Copy commands take
// texel extents but express their buffer layout in block rows (WebGPU's rule
// for compressed formats). BC and ETC2/EAC blocks are 4x4; ASTC blocks carry
// their dimensions in the format.
static uint32_t _data_format_block_info(RenderingDeviceCommons::DataFormat p_format, uint32_t &r_block_w, uint32_t &r_block_h) {
	r_block_w = 1;
	r_block_h = 1;
	switch (p_format) {
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGB_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGB_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGBA_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC1_RGBA_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC4_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC4_SNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A1_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A1_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11_SNORM_BLOCK:
			r_block_w = 4;
			r_block_h = 4;
			return 8;
		case RenderingDeviceCommons::DATA_FORMAT_BC2_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC2_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC3_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC3_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC5_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC5_SNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC6H_UFLOAT_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC6H_SFLOAT_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC7_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_BC7_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A8_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11G11_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_EAC_R11G11_SNORM_BLOCK:
			r_block_w = 4;
			r_block_h = 4;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_4x4_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_4x4_SRGB_BLOCK:
			r_block_w = 4;
			r_block_h = 4;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x4_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x4_SRGB_BLOCK:
			r_block_w = 5;
			r_block_h = 4;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x5_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_5x5_SRGB_BLOCK:
			r_block_w = 5;
			r_block_h = 5;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x5_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x5_SRGB_BLOCK:
			r_block_w = 6;
			r_block_h = 5;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x6_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_6x6_SRGB_BLOCK:
			r_block_w = 6;
			r_block_h = 6;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x5_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x5_SRGB_BLOCK:
			r_block_w = 8;
			r_block_h = 5;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x6_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x6_SRGB_BLOCK:
			r_block_w = 8;
			r_block_h = 6;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x8_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_8x8_SRGB_BLOCK:
			r_block_w = 8;
			r_block_h = 8;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x5_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x5_SRGB_BLOCK:
			r_block_w = 10;
			r_block_h = 5;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x6_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x6_SRGB_BLOCK:
			r_block_w = 10;
			r_block_h = 6;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x8_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x8_SRGB_BLOCK:
			r_block_w = 10;
			r_block_h = 8;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x10_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_10x10_SRGB_BLOCK:
			r_block_w = 10;
			r_block_h = 10;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x10_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x10_SRGB_BLOCK:
			r_block_w = 12;
			r_block_h = 10;
			return 16;
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x12_UNORM_BLOCK:
		case RenderingDeviceCommons::DATA_FORMAT_ASTC_12x12_SRGB_BLOCK:
			r_block_w = 12;
			r_block_h = 12;
			return 16;
		default:
			return 0;
	}
}

RenderingDeviceDriver::QueryPoolID RenderingDeviceDriverWebGPU::timestamp_query_pool_create(uint32_t p_query_count) {
	WEBGPU_MAIN_THREAD_GUARD(timestamp_query_pool_create(p_query_count));
	TimestampPoolInfo *pool = memnew(TimestampPoolInfo);
	pool->count = p_query_count;
	pool->values.resize(p_query_count);
	for (uint32_t i = 0; i < p_query_count; i++) {
		pool->values[i] = 0;
	}
	// Without the feature the pool stays a benign token: the engine's profiling
	// scaffolding keeps working and simply reads zeros, as it did before.
	if (device_has_timestamp_query && p_query_count > 0) {
		WGPUQuerySetDescriptor qs_desc = WGPU_QUERY_SET_DESCRIPTOR_INIT;
		qs_desc.type = WGPUQueryType_Timestamp;
		// One extra slot as a scratch target. The pinned emdawnwebgpu bindings
		// marshal BOTH write indices unconditionally, so WGPU_QUERY_SET_INDEX_
		// UNDEFINED reaches JS as a literal 0xFFFFFFFF index and invalidates the
		// pass - the port cannot express "no end-of-pass timestamp". Pointing
		// the unwanted end write at a throwaway slot is the way to say it.
		qs_desc.count = p_query_count + 1;
		pool->query_set = wgpuDeviceCreateQuerySet(device, &qs_desc);

		WGPUBufferDescriptor rb = WGPU_BUFFER_DESCRIPTOR_INIT;
		rb.size = (uint64_t)p_query_count * sizeof(uint64_t);
		rb.usage = WGPUBufferUsage_QueryResolve | WGPUBufferUsage_CopySrc;
		pool->resolve = wgpuDeviceCreateBuffer(device, &rb);

		WGPUBufferDescriptor mb = WGPU_BUFFER_DESCRIPTOR_INIT;
		mb.size = rb.size;
		mb.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
		for (TimestampPoolInfo::Readback &readback : pool->readbacks) {
			readback.buffer = wgpuDeviceCreateBuffer(device, &mb);
		}
	}
	timestamp_pools.push_back(pool);
	return QueryPoolID(pool);
}

void RenderingDeviceDriverWebGPU::timestamp_query_pool_free(QueryPoolID p_pool_id) {
	WEBGPU_MAIN_THREAD_GUARD(timestamp_query_pool_free(p_pool_id));
	TimestampPoolInfo *pool = (TimestampPoolInfo *)p_pool_id.id;
	ERR_FAIL_NULL(pool);
	timestamp_pools.erase(pool);
	_release_timestamp_pool(pool);
}

void RenderingDeviceDriverWebGPU::_release_timestamp_pool(TimestampPoolInfo *pool) {
	if (--pool->references != 0) {
		return;
	}
	if (pool->query_set) {
		wgpuQuerySetRelease(pool->query_set);
	}
	if (pool->resolve) {
		wgpuBufferRelease(pool->resolve);
	}
	for (TimestampPoolInfo::Readback &readback : pool->readbacks) {
		if (readback.buffer) {
			wgpuBufferRelease(readback.buffer);
		}
	}
	memdelete(pool);
}

RenderingDeviceDriver::BufferID RenderingDeviceDriverWebGPU::buffer_create(uint64_t p_size, BitField<BufferUsageBits> p_usage, MemoryAllocationType p_allocation_type, uint64_t p_frames_drawn) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_create(p_size, p_usage, p_allocation_type, p_frames_drawn));

	ERR_FAIL_COND_V_MSG(p_usage.has_flag(BUFFER_USAGE_DEVICE_ADDRESS_BIT), BufferID(), "Buffer device addresses are not supported by WebGPU.");

	WGPUBufferUsage usage = WGPUBufferUsage_None;
	if (p_usage.has_flag(BUFFER_USAGE_TRANSFER_FROM_BIT)) {
		usage |= WGPUBufferUsage_CopySrc;
	}
	if (p_usage.has_flag(BUFFER_USAGE_TRANSFER_TO_BIT)) {
		usage |= WGPUBufferUsage_CopyDst;
	}
	if (p_usage.has_flag(BUFFER_USAGE_UNIFORM_BIT)) {
		usage |= WGPUBufferUsage_Uniform;
	}
	if (p_usage.has_flag(BUFFER_USAGE_STORAGE_BIT)) {
		usage |= WGPUBufferUsage_Storage;
	}
	if (p_usage.has_flag(BUFFER_USAGE_TEXEL_BIT)) {
		// No WGSL equivalent; bound only as a placeholder storage buffer.
		usage |= WGPUBufferUsage_Storage;
	}
	if (p_usage.has_flag(BUFFER_USAGE_INDEX_BIT)) {
		usage |= WGPUBufferUsage_Index;
	}
	if (p_usage.has_flag(BUFFER_USAGE_VERTEX_BIT)) {
		usage |= WGPUBufferUsage_Vertex;
	}
	if (p_usage.has_flag(BUFFER_USAGE_INDIRECT_BIT)) {
		usage |= WGPUBufferUsage_Indirect;
	}
	if (p_allocation_type == MEMORY_ALLOCATION_TYPE_CPU) {
		// CPU staging buffers also serve as sources for owned async snapshots.
		usage |= WGPUBufferUsage_CopyDst | WGPUBufferUsage_CopySrc;
	}

	const bool dynamic = p_usage.has_flag(BUFFER_USAGE_DYNAMIC_PERSISTENT_BIT);
	// Round up to 4 bytes: wgpuQueueWriteBuffer only accepts 4-byte-aligned
	// sizes, so the direct-write upload path pads odd-sized writes. The padding
	// must FIT inside the buffer, or the write falls back to an encoded copy -
	// which never lands in session-created buffers under XR. Exactly-sized odd
	// allocations (16-bit index buffers with an odd index count, e.g. glTF
	// models loaded mid-session) rendered invisible without this.
	uint64_t alloc_size = (p_size + 3ull) & ~3ull;
	if (dynamic) {
		usage |= WGPUBufferUsage_CopyDst; // The shadow flush uses wgpuQueueWriteBuffer.
	}

	const uint64_t copy_usage = WGPUBufferUsage_CopyDst | WGPUBufferUsage_CopySrc;
	uint64_t arena_usage = 0;
	uint64_t arena_alignment = 0;
	if (!dynamic && p_allocation_type != MEMORY_ALLOCATION_TYPE_CPU && alloc_size <= INDEX_ARENA_MAX_ALLOCATION) {
		if (use_index_arena && (usage & WGPUBufferUsage_Index) && (usage & ~(WGPUBufferUsage_Index | copy_usage)) == 0) {
			arena_usage = WGPUBufferUsage_Index | copy_usage;
			arena_alignment = INDEX_ARENA_ALIGNMENT;
		} else if (use_vertex_arena && (usage & WGPUBufferUsage_Vertex) && (usage & ~(WGPUBufferUsage_Vertex | copy_usage)) == 0) {
			arena_usage = WGPUBufferUsage_Vertex | copy_usage;
			arena_alignment = VERTEX_ARENA_ALIGNMENT;
		}
	}
	if (arena_usage != 0) {
		int32_t chunk = -1;
		uint64_t offset = 0;
		if (_index_arena_allocate(alloc_size, arena_usage, arena_alignment, chunk, offset)) {
			BufferInfo *buffer = memnew(BufferInfo);
			buffer->buffer = index_arena_chunks[chunk].buffer;
			buffer->base = offset;
			buffer->arena_chunk = chunk;
			buffer->geometry = true;
			buffer->size = alloc_size;
			buffer->requested_size = p_size;
			buffer->creation_epoch = xr_import_epoch;
			if (use_readback_mirror) {
				buffer->mirror = (uint8_t *)memalloc(alloc_size);
				memset(buffer->mirror, 0, alloc_size);
			}
			return BufferID(buffer);
		}
	}

	WGPUBufferDescriptor buffer_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
	buffer_desc.usage = usage;
	buffer_desc.size = alloc_size;
	WGPUBuffer wgpu_buffer = wgpuDeviceCreateBuffer(device, &buffer_desc);
	ERR_FAIL_NULL_V(wgpu_buffer, BufferID());

	BufferInfo *buffer = memnew(BufferInfo);
	buffer->buffer = wgpu_buffer;
	buffer->size = alloc_size;
	buffer->requested_size = p_size;
	buffer->geometry = (usage & (WGPUBufferUsage_Vertex | WGPUBufferUsage_Index)) != 0;
	buffer->copy_only = (usage & ~(WGPUBufferUsage_CopySrc | WGPUBufferUsage_CopyDst)) == 0;
	buffer->creation_epoch = xr_import_epoch;
	if (dynamic) {
		buffer->dynamic = true;
		buffer->shadow = (uint8_t *)memalloc(alloc_size);
		memset(buffer->shadow, 0, alloc_size);
		dynamic_buffers_all.push_back(buffer);
		return BufferID(buffer);
	}
	if (p_allocation_type == MEMORY_ALLOCATION_TYPE_CPU) {
		// Padded like the GPU buffer so aligned tail writes read valid bytes.
		buffer->shadow = (uint8_t *)memalloc(alloc_size);
		memset(buffer->shadow + p_size, 0, alloc_size - p_size);
	} else if (use_readback_mirror && (usage & (WGPUBufferUsage_Vertex | WGPUBufferUsage_Index))) {
		// Mesh data is read back by Mesh.surface_get_arrays() and
		// PrimitiveMesh.get_mesh_arrays(); a new buffer starts zeroed, as
		// the GPU one does.
		buffer->mirror = (uint8_t *)memalloc(alloc_size);
		memset(buffer->mirror, 0, alloc_size);
	}
	return BufferID(buffer);
}

bool RenderingDeviceDriverWebGPU::_index_arena_allocate(uint64_t p_size, uint64_t p_usage, uint64_t p_alignment, int32_t &r_chunk, uint64_t &r_offset) {
	// Sizes are whole multiples of the alignment, so every range starts on it.
	const uint64_t size = (p_size + p_alignment - 1) / p_alignment * p_alignment;
	for (int32_t pass = 0; pass < 2; pass++) {
		for (uint32_t c = 0; c < index_arena_chunks.size(); c++) {
			IndexArenaChunk &chunk = index_arena_chunks[c];
			if (chunk.usage != p_usage) {
				continue;
			}
			for (uint32_t i = 0; i < chunk.free_ranges.size(); i++) {
				IndexArenaRange &range = chunk.free_ranges[i];
				if (range.size < size) {
					continue;
				}
				r_chunk = (int32_t)c;
				r_offset = range.offset;
				range.offset += size;
				range.size -= size;
				if (range.size == 0) {
					chunk.free_ranges.remove_at(i);
				}
				if (r_offset < chunk.used_high) {
					// Reused bytes: give the new buffer the zeroed contents a
					// new WebGPU buffer has. The write is queue-ordered after
					// all work already submitted against the old contents.
					_counted_write_buffer(chunk.buffer, r_offset, index_arena_zeros, MIN(size, chunk.used_high - r_offset));
				}
				chunk.used_high = MAX(chunk.used_high, r_offset + size);
				return true;
			}
		}
		if (pass == 1) {
			break;
		}
		WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
		desc.label = { (p_usage & WGPUBufferUsage_Vertex) ? "Godot vertex arena" : "Godot index arena", WGPU_STRLEN };
		desc.usage = (WGPUBufferUsage)p_usage;
		desc.size = INDEX_ARENA_CHUNK_SIZE;
		WGPUBuffer chunk_buffer = wgpuDeviceCreateBuffer(device, &desc);
		if (chunk_buffer == nullptr) {
			return false;
		}
		index_arena_chunks.resize(index_arena_chunks.size() + 1);
		IndexArenaChunk &added = index_arena_chunks[index_arena_chunks.size() - 1];
		added.buffer = chunk_buffer;
		added.size = INDEX_ARENA_CHUNK_SIZE;
		added.usage = p_usage;
		added.alignment = p_alignment;
		added.free_ranges.push_back({ 0, INDEX_ARENA_CHUNK_SIZE });
		if (index_arena_zeros == nullptr) {
			index_arena_zeros = (uint8_t *)memalloc(INDEX_ARENA_MAX_ALLOCATION);
			memset(index_arena_zeros, 0, INDEX_ARENA_MAX_ALLOCATION);
		}
	}
	return false;
}

void RenderingDeviceDriverWebGPU::_free_index_arena() {
	for (IndexArenaChunk &chunk : index_arena_chunks) {
		if (chunk.buffer != nullptr) {
			wgpuBufferDestroy(chunk.buffer);
			wgpuBufferRelease(chunk.buffer);
		}
	}
	index_arena_chunks.clear();
	if (index_arena_zeros != nullptr) {
		memfree(index_arena_zeros);
		index_arena_zeros = nullptr;
	}
}

void RenderingDeviceDriverWebGPU::_index_arena_release(int32_t p_chunk, uint64_t p_offset, uint64_t p_size) {
	ERR_FAIL_INDEX(p_chunk, (int32_t)index_arena_chunks.size());
	IndexArenaChunk &chunk = index_arena_chunks[p_chunk];
	const uint64_t size = (p_size + chunk.alignment - 1) / chunk.alignment * chunk.alignment;
	uint32_t i = 0;
	while (i < chunk.free_ranges.size() && chunk.free_ranges[i].offset < p_offset) {
		i++;
	}
	chunk.free_ranges.insert(i, { p_offset, size });
	// Merge with the following and preceding ranges.
	if (i + 1 < chunk.free_ranges.size() && chunk.free_ranges[i].offset + chunk.free_ranges[i].size == chunk.free_ranges[i + 1].offset) {
		chunk.free_ranges[i].size += chunk.free_ranges[i + 1].size;
		chunk.free_ranges.remove_at(i + 1);
	}
	if (i > 0 && chunk.free_ranges[i - 1].offset + chunk.free_ranges[i - 1].size == chunk.free_ranges[i].offset) {
		chunk.free_ranges[i - 1].size += chunk.free_ranges[i].size;
		chunk.free_ranges.remove_at(i);
	}
}

void RenderingDeviceDriverWebGPU::_invalidate_buffer_bundles(WGPUBuffer p_buffer) {
	if (bundle_buffer_references.erase(p_buffer) || dependency_cache) {
		resource_epoch++;
		if (dependency_cache) {
			dependency_journal.retire(resource_epoch, Dependencies::BUFFER, uintptr_t(p_buffer));
		}
		perf.bundle_buffer_invalidations++;
	} else {
		perf.bundle_buffer_unreferenced_frees++;
	}
}

void RenderingDeviceDriverWebGPU::buffer_free(BufferID p_buffer) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_free(p_buffer));
	if (((BufferInfo *)p_buffer.id)->arena_chunk < 0) {
		// An arena range's chunk handle stays alive, so no bundle can see a
		// recycled handle; a cached bundle replays only when the current
		// binds match its recorded ones exactly, and then reads whatever the
		// range holds at execution time. Invalidating here would drop every
		// cached bundle each time a small mesh buffer is freed.
		_invalidate_buffer_bundles(((BufferInfo *)p_buffer.id)->buffer);
	} else if (dependency_cache) {
		// A range can be recycled. Conservatively invalidate the entire chunk.
		dependency_journal.retire(++resource_epoch, Dependencies::BUFFER, uintptr_t(((BufferInfo *)p_buffer.id)->buffer));
	}
	{
		BufferInfo *freed = (BufferInfo *)p_buffer.id;
		if (freed->dynamic) {
			dynamic_buffers_all.erase(freed);
		}
		for (uint32_t i = pending_shadow_writes.size(); i > 0; i--) {
			if (pending_shadow_writes[i - 1].buffer == freed) {
				pending_shadow_writes.remove_at_unordered(i - 1);
			}
		}
	}
	BufferInfo *buffer = (BufferInfo *)p_buffer.id;
	if (buffer->arena_chunk >= 0) {
		// The chunk stays alive; its range returns after the destroy delay
		// (commands recorded against it may not be submitted yet).
		PendingArenaFree pending;
		pending.chunk = buffer->arena_chunk;
		pending.offset = buffer->base;
		pending.size = buffer->size;
		pending.frame = segment_count;
		pending_arena_frees.push_back(pending);
	} else if (use_deferred_destroy) {
		PendingDestroy pending;
		pending.buffer = buffer->buffer;
		pending.frame = segment_count;
		pending_destroys.push_back(pending);
	} else {
		wgpuBufferRelease(buffer->buffer);
	}
	if (buffer->shadow != nullptr) {
		memfree(buffer->shadow);
	}
	if (buffer->last_upload != nullptr) {
		memfree(buffer->last_upload);
	}
	if (buffer->mirror != nullptr) {
		memfree(buffer->mirror);
	}
	memdelete(buffer);
}

uint64_t RenderingDeviceDriverWebGPU::buffer_get_allocation_size(BufferID p_buffer) {
	return ((BufferInfo *)p_buffer.id)->size;
}

uint8_t *RenderingDeviceDriverWebGPU::buffer_persistent_map_advance(BufferID p_buffer, uint64_t p_frames_drawn) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_persistent_map_advance(p_buffer, p_frames_drawn));
	BufferInfo *buffer = (BufferInfo *)p_buffer.id;
	ERR_FAIL_COND_V_MSG(!buffer->dynamic, nullptr, "Buffer must have BUFFER_USAGE_DYNAMIC_PERSISTENT_BIT. Use buffer_map() instead.");
#ifdef DEBUG_ENABLED
	ERR_FAIL_COND_V_MSG(buffer->last_frame_mapped == p_frames_drawn, nullptr, "Buffers with BUFFER_USAGE_DYNAMIC_PERSISTENT_BIT must only be mapped once per frame. The second map would replace what the frame's earlier draws read.");
	buffer->last_frame_mapped = p_frames_drawn;
#endif
	buffer->dirty = true;
	return buffer->shadow;
}

// True when the 64 bytes at p_a and p_b differ anywhere.
static inline bool _block64_differs(const uint8_t *p_a, const uint8_t *p_b) {
#ifdef __wasm_simd128__
	const v128_t d0 = wasm_v128_xor(wasm_v128_load(p_a), wasm_v128_load(p_b));
	const v128_t d1 = wasm_v128_xor(wasm_v128_load(p_a + 16), wasm_v128_load(p_b + 16));
	const v128_t d2 = wasm_v128_xor(wasm_v128_load(p_a + 32), wasm_v128_load(p_b + 32));
	const v128_t d3 = wasm_v128_xor(wasm_v128_load(p_a + 48), wasm_v128_load(p_b + 48));
	return wasm_v128_any_true(wasm_v128_or(wasm_v128_or(d0, d1), wasm_v128_or(d2, d3)));
#else
	uint64_t acc = 0;
	for (uint32_t i = 0; i < 64; i += 8) {
		uint64_t a, b;
		memcpy(&a, p_a + i, 8);
		memcpy(&b, p_b + i, 8);
		acc |= a ^ b;
	}
	return acc != 0;
#endif
}

// First and last differing 8-byte words of two equally sized ranges. memcmp
// here is a byte loop; whole 64-byte blocks are compared first (four 16-byte
// SIMD compares, since an unchanged buffer is the common case), then 8-byte
// words locate the difference inside the first block that has one.
static uint64_t _first_difference(const uint8_t *p_a, const uint8_t *p_b, uint64_t p_size) {
	uint64_t i = 0;
	while (i + 64 <= p_size && !_block64_differs(p_a + i, p_b + i)) {
		i += 64;
	}
	for (; i + 8 <= p_size; i += 8) {
		uint64_t a, b;
		memcpy(&a, p_a + i, 8);
		memcpy(&b, p_b + i, 8);
		if (a != b) {
			return i;
		}
	}
	for (; i < p_size; i++) {
		if (p_a[i] != p_b[i]) {
			return i;
		}
	}
	return p_size;
}

// Whether every byte is zero (scanned a word at a time).
static bool _bytes_are_zero(const uint8_t *p_data, uint64_t p_size) {
	uint64_t i = 0;
	for (; i + 8 <= p_size; i += 8) {
		uint64_t word;
		memcpy(&word, p_data + i, 8);
		if (word != 0) {
			return false;
		}
	}
	for (; i < p_size; i++) {
		if (p_data[i] != 0) {
			return false;
		}
	}
	return true;
}

void RenderingDeviceDriverWebGPU::_flush_dynamic_buffer(BufferInfo *p_buffer, uint64_t p_offset, uint64_t p_size) {
	const uint8_t *src = p_buffer->shadow;
	const uint64_t size = p_buffer->size;
	p_buffer->dirty = false;
	if (!use_diff_flush) {
		_counted_write_buffer(p_buffer->buffer, 0, src, size);
		return;
	}
	if (p_buffer->last_upload == nullptr) {
		p_buffer->last_upload = (uint8_t *)memalloc(size);
		if (!use_zero_skip) {
			_counted_write_buffer(p_buffer->buffer, 0, src, size);
			memcpy(p_buffer->last_upload, src, size);
			return;
		}
		// A WebGPU buffer starts out zeroed and nothing has written this one
		// yet, so it is compared with zeros: only what holds data is uploaded
		// (a Forward+ game's first frames uploaded 24 MB of mostly zeros).
		memset(p_buffer->last_upload, 0, size);
		p_offset = 0;
		p_size = size;
	}
	uint8_t *last = p_buffer->last_upload;
	// Whole blocks of 64 bytes are compared and written. A ranged flush names
	// the only bytes written since the map, so the scan stays in its blocks.
	// Changes this close together share a write: a call of
	// wgpuQueueWriteBuffer costs about as much as copying 3 KB more.
	static constexpr uint64_t BLOCK = 64;
	static constexpr uint64_t MAX_GAP = 2048;
	uint64_t at = MIN(p_offset, size) & ~(BLOCK - 1);
	const uint64_t range_end = p_size >= size - MIN(p_offset, size) ? size : MIN(size, (p_offset + p_size + BLOCK - 1) & ~(BLOCK - 1));
	while (at < range_end) {
		const uint64_t first = at + _first_difference(last + at, src + at, range_end - at);
		if (first >= range_end) {
			break;
		}
		const uint64_t begin = first & ~(BLOCK - 1);
		uint64_t end = begin + BLOCK;
		for (at = end; at < range_end && at - end < MAX_GAP; at += BLOCK) {
			const uint64_t block_size = MIN(BLOCK, range_end - at);
			if (block_size == BLOCK ? _block64_differs(last + at, src + at) : _first_difference(last + at, src + at, block_size) < block_size) {
				end = at + BLOCK;
			}
		}
		end = MIN(end, range_end);
		_counted_write_buffer(p_buffer->buffer, begin, src + begin, end - begin);
		memcpy(last + begin, src + begin, end - begin);
	}
}

void RenderingDeviceDriverWebGPU::buffer_flush(BufferID p_buffer) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_flush(p_buffer));
	BufferInfo *buffer = (BufferInfo *)p_buffer.id;
	ERR_FAIL_COND(!buffer->dynamic);
	// Executes before any subsequently submitted command buffer, matching the
	// staging shadow semantics in buffer_unmap().
	_flush_dynamic_buffer(buffer);
}

void RenderingDeviceDriverWebGPU::buffer_flush_range(BufferID p_buffer, uint64_t p_offset, uint64_t p_size) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_flush_range(p_buffer, p_offset, p_size));
	BufferInfo *buffer = (BufferInfo *)p_buffer.id;
	ERR_FAIL_COND(!buffer->dynamic);
	if (!use_flush_range) {
		_flush_dynamic_buffer(buffer);
		return;
	}
	_flush_dynamic_buffer(buffer, p_offset, p_size);
}

uint64_t RenderingDeviceDriverWebGPU::buffer_get_dynamic_offsets(Span<BufferID> p_buffers) {
	return 0; // See BufferInfo::dynamic.
}

uint32_t RenderingDeviceDriverWebGPU::uniform_sets_get_dynamic_offsets(VectorView<UniformSetID> p_uniform_sets, ShaderID p_shader, uint32_t p_first_set_index, uint32_t p_set_count) const {
	return 0; // See BufferInfo::dynamic.
}

uint8_t *RenderingDeviceDriverWebGPU::buffer_map(BufferID p_buffer) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_map(p_buffer));
	ERR_FAIL_COND_V_MSG(((BufferInfo *)p_buffer.id)->dynamic, nullptr, "Use buffer_persistent_map_advance() for dynamic buffers.");
	BufferInfo *buffer = (BufferInfo *)p_buffer.id;
	ERR_FAIL_NULL_V_MSG(buffer->shadow, nullptr, "Only CPU (upload) buffers can be mapped by the WebGPU driver; downloads are not supported yet.");
	return buffer->shadow;
}

void RenderingDeviceDriverWebGPU::buffer_readback_async(VectorView<BufferReadbackRegion> p_regions, uint64_t p_size, const Callable &p_callback) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_readback_async(p_regions, p_size, p_callback));

	// No driver, RenderingDevice, source buffer or frame pointers survive this
	// call. Submission order snapshots the data before staging can be reused.
	struct Readback {
		struct Region {
			uint64_t source_offset;
			uint64_t destination_offset;
			uint64_t size;
		};
		WGPUBuffer buffer = nullptr;
		LocalVector<Region> regions;
		PackedByteArray data;
		Callable callback;
		uint64_t mapped_size = 0;
	};
	Readback *readback = memnew(Readback);
	readback->callback = p_callback;
	readback->data.resize(p_size);
	uint64_t snapshot_size = 0;
	for (uint32_t i = 0; i < p_regions.size(); i++) {
		const BufferReadbackRegion &region = p_regions[i];
		const BufferInfo *source = (const BufferInfo *)region.buffer.id;
		if (!source || region.offset > source->requested_size || region.size > source->requested_size - region.offset || region.destination_offset > p_size || region.size > p_size - region.destination_offset) {
			p_callback.call_deferred(PackedByteArray());
			memdelete(readback);
			ERR_FAIL_MSG("Invalid asynchronous readback region.");
		}
		uint64_t prefix = region.offset & 3;
		readback->regions.push_back({ snapshot_size + prefix, region.destination_offset, region.size });
		snapshot_size += (prefix + region.size + 3) & ~uint64_t(3);
	}
	if (snapshot_size == 0) {
		p_callback.call_deferred(readback->data);
		memdelete(readback);
		return;
	}
	if (snapshot_size > device_limits.maxBufferSize - 7) {
		p_callback.call_deferred(PackedByteArray());
		memdelete(readback);
		ERR_FAIL_MSG("Asynchronous readback snapshot exceeds the device buffer limit.");
	}
	WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
	desc.label = { "Godot async readback", WGPU_STRLEN };
	desc.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
	desc.size = (snapshot_size + 7) & ~uint64_t(7);
	readback->mapped_size = desc.size;
	readback->buffer = wgpuDeviceCreateBuffer(device, &desc);
	WGPUCommandEncoder encoder = wgpuDeviceCreateCommandEncoder(device, nullptr);
	uint64_t offset = 0;
	for (uint32_t i = 0; i < p_regions.size(); i++) {
		const BufferReadbackRegion &region = p_regions[i];
		uint64_t size = ((region.offset & 3) + region.size + 3) & ~uint64_t(3);
		const BufferInfo *source = (const BufferInfo *)region.buffer.id;
		wgpuCommandEncoderCopyBufferToBuffer(encoder, source->buffer, source->base + (region.offset & ~uint64_t(3)), readback->buffer, offset, size);
		offset += size;
	}
	WGPUCommandBuffer commands = wgpuCommandEncoderFinish(encoder, nullptr);
	wgpuQueueSubmit(queue, 1, &commands);
	WebGPUFrameTrace::count(WebGPUFrameTrace::SUBMITS);
	wgpuCommandBufferRelease(commands);
	wgpuCommandEncoderRelease(encoder);
	WGPUBufferMapCallbackInfo callback = WGPU_BUFFER_MAP_CALLBACK_INFO_INIT;
	callback.mode = WGPUCallbackMode_AllowSpontaneous;
	callback.userdata1 = readback;
	callback.callback = [](WGPUMapAsyncStatus p_status, WGPUStringView, void *p_user, void *) {
		Readback *pending = (Readback *)p_user;
		const uint8_t *data = p_status == WGPUMapAsyncStatus_Success ? (const uint8_t *)wgpuBufferGetConstMappedRange(pending->buffer, 0, pending->mapped_size) : nullptr;
		if (data) {
			for (const Readback::Region &region : pending->regions) {
				memcpy(pending->data.ptrw() + region.destination_offset, data + region.source_offset, region.size);
			}
		} else {
			pending->data.clear();
			ERR_PRINT("WebGPU asynchronous GPU readback failed.");
		}
		if (p_status == WGPUMapAsyncStatus_Success) {
			wgpuBufferUnmap(pending->buffer);
		}
		wgpuBufferDestroy(pending->buffer);
		wgpuBufferRelease(pending->buffer);
		pending->callback.call_deferred(pending->data);
		memdelete(pending);
	};
	wgpuBufferMapAsync(readback->buffer, WGPUMapMode_Read, 0, readback->mapped_size, callback);
}

void RenderingDeviceDriverWebGPU::buffer_unmap(BufferID p_buffer) {
	WEBGPU_MAIN_THREAD_GUARD(buffer_unmap(p_buffer));
	BufferInfo *buffer = (BufferInfo *)p_buffer.id;
	ERR_FAIL_NULL(buffer->shadow);
	if (use_lazy_unmap && buffer->copy_only) {
		// A staging buffer is only read on the GPU by buffer and texture
		// copies, and each of those uploads exactly the bytes it reads from
		// the shadow first (command_copy_buffer,
		// command_copy_buffer_to_texture). Uploading the whole buffer here
		// duplicated that for every map: the canvas renderer maps the
		// staging block for each shape it builds, so an every-frame HUD of
		// circles uploaded the block hundreds of times a frame. A CPU buffer
		// with a binding usage can be read directly and is still uploaded.
		return;
	}
	_counted_write_buffer(buffer->buffer, 0, buffer->shadow, buffer->size);
}

// WebGPU only allows view reinterpretation between srgb/non-srgb siblings,
// and the sibling must be declared in viewFormats at texture creation.
static bool _wgpu_format_supports_storage(WGPUTextureFormat p_format, bool p_tier1) {
	switch (p_format) {
		case WGPUTextureFormat_RGB10A2Unorm:
			// texture-formats-tier1 grants (read/write-only) storage access;
			// the format is deliberately NOT in the substitution table, so a
			// tier1 device runs the compute octmap path the patch-68 probe
			// selects, and every other device keeps the raster path.
			return p_tier1;
		case WGPUTextureFormat_RGBA8Unorm:
		case WGPUTextureFormat_RGBA8Snorm:
		case WGPUTextureFormat_RGBA8Uint:
		case WGPUTextureFormat_RGBA8Sint:
		case WGPUTextureFormat_RGBA16Float:
		case WGPUTextureFormat_RGBA16Uint:
		case WGPUTextureFormat_RGBA16Sint:
		case WGPUTextureFormat_R32Float:
		case WGPUTextureFormat_RG32Float:
		case WGPUTextureFormat_RGBA32Float:
		case WGPUTextureFormat_R32Uint:
		case WGPUTextureFormat_R32Sint:
		case WGPUTextureFormat_RG32Uint:
		case WGPUTextureFormat_RG32Sint:
		case WGPUTextureFormat_RGBA32Uint:
		case WGPUTextureFormat_RGBA32Sint:
			return true;
		default:
			return false;
	}
}

// Storage-format substitution mirror of the bake-time SPIR-V pass: formats
// WGSL cannot use for storage images are created as value-compatible legal
// ones (the baked shaders declare the substituted format, so bindings and
// layouts agree end to end).
static WGPUTextureFormat _wgpu_storage_substitute(WGPUTextureFormat p_format) {
	switch (p_format) {
		case WGPUTextureFormat_R16Float:
			return WGPUTextureFormat_R32Float;
		case WGPUTextureFormat_RG16Float:
			return WGPUTextureFormat_RGBA16Float;
		case WGPUTextureFormat_RG11B10Ufloat:
			return WGPUTextureFormat_RGBA16Float;
		case WGPUTextureFormat_R8Unorm:
			// r32f rather than rgba8: read_write access stays legal.
			return WGPUTextureFormat_R32Float;
		case WGPUTextureFormat_RG8Unorm:
			return WGPUTextureFormat_RGBA8Unorm;
		case WGPUTextureFormat_RG16Sint:
			return WGPUTextureFormat_RG32Sint;
		case WGPUTextureFormat_R16Uint:
			return WGPUTextureFormat_R32Uint;
		default:
			return p_format;
	}
}

static WGPUTextureFormat _wgpu_srgb_sibling(WGPUTextureFormat p_format) {
	switch (p_format) {
		case WGPUTextureFormat_RGBA8Unorm:
			return WGPUTextureFormat_RGBA8UnormSrgb;
		case WGPUTextureFormat_RGBA8UnormSrgb:
			return WGPUTextureFormat_RGBA8Unorm;
		case WGPUTextureFormat_BGRA8Unorm:
			return WGPUTextureFormat_BGRA8UnormSrgb;
		case WGPUTextureFormat_BGRA8UnormSrgb:
			return WGPUTextureFormat_BGRA8Unorm;
		case WGPUTextureFormat_BC1RGBAUnorm:
			return WGPUTextureFormat_BC1RGBAUnormSrgb;
		case WGPUTextureFormat_BC1RGBAUnormSrgb:
			return WGPUTextureFormat_BC1RGBAUnorm;
		case WGPUTextureFormat_BC2RGBAUnorm:
			return WGPUTextureFormat_BC2RGBAUnormSrgb;
		case WGPUTextureFormat_BC2RGBAUnormSrgb:
			return WGPUTextureFormat_BC2RGBAUnorm;
		case WGPUTextureFormat_BC3RGBAUnorm:
			return WGPUTextureFormat_BC3RGBAUnormSrgb;
		case WGPUTextureFormat_BC3RGBAUnormSrgb:
			return WGPUTextureFormat_BC3RGBAUnorm;
		case WGPUTextureFormat_BC7RGBAUnorm:
			return WGPUTextureFormat_BC7RGBAUnormSrgb;
		case WGPUTextureFormat_BC7RGBAUnormSrgb:
			return WGPUTextureFormat_BC7RGBAUnorm;
		case WGPUTextureFormat_ETC2RGB8Unorm:
			return WGPUTextureFormat_ETC2RGB8UnormSrgb;
		case WGPUTextureFormat_ETC2RGB8UnormSrgb:
			return WGPUTextureFormat_ETC2RGB8Unorm;
		case WGPUTextureFormat_ETC2RGB8A1Unorm:
			return WGPUTextureFormat_ETC2RGB8A1UnormSrgb;
		case WGPUTextureFormat_ETC2RGB8A1UnormSrgb:
			return WGPUTextureFormat_ETC2RGB8A1Unorm;
		case WGPUTextureFormat_ETC2RGBA8Unorm:
			return WGPUTextureFormat_ETC2RGBA8UnormSrgb;
		case WGPUTextureFormat_ETC2RGBA8UnormSrgb:
			return WGPUTextureFormat_ETC2RGBA8Unorm;
		case WGPUTextureFormat_ASTC4x4Unorm:
			return WGPUTextureFormat_ASTC4x4UnormSrgb;
		case WGPUTextureFormat_ASTC4x4UnormSrgb:
			return WGPUTextureFormat_ASTC4x4Unorm;
		case WGPUTextureFormat_ASTC5x4Unorm:
			return WGPUTextureFormat_ASTC5x4UnormSrgb;
		case WGPUTextureFormat_ASTC5x4UnormSrgb:
			return WGPUTextureFormat_ASTC5x4Unorm;
		case WGPUTextureFormat_ASTC5x5Unorm:
			return WGPUTextureFormat_ASTC5x5UnormSrgb;
		case WGPUTextureFormat_ASTC5x5UnormSrgb:
			return WGPUTextureFormat_ASTC5x5Unorm;
		case WGPUTextureFormat_ASTC6x5Unorm:
			return WGPUTextureFormat_ASTC6x5UnormSrgb;
		case WGPUTextureFormat_ASTC6x5UnormSrgb:
			return WGPUTextureFormat_ASTC6x5Unorm;
		case WGPUTextureFormat_ASTC6x6Unorm:
			return WGPUTextureFormat_ASTC6x6UnormSrgb;
		case WGPUTextureFormat_ASTC6x6UnormSrgb:
			return WGPUTextureFormat_ASTC6x6Unorm;
		case WGPUTextureFormat_ASTC8x5Unorm:
			return WGPUTextureFormat_ASTC8x5UnormSrgb;
		case WGPUTextureFormat_ASTC8x5UnormSrgb:
			return WGPUTextureFormat_ASTC8x5Unorm;
		case WGPUTextureFormat_ASTC8x6Unorm:
			return WGPUTextureFormat_ASTC8x6UnormSrgb;
		case WGPUTextureFormat_ASTC8x6UnormSrgb:
			return WGPUTextureFormat_ASTC8x6Unorm;
		case WGPUTextureFormat_ASTC8x8Unorm:
			return WGPUTextureFormat_ASTC8x8UnormSrgb;
		case WGPUTextureFormat_ASTC8x8UnormSrgb:
			return WGPUTextureFormat_ASTC8x8Unorm;
		case WGPUTextureFormat_ASTC10x5Unorm:
			return WGPUTextureFormat_ASTC10x5UnormSrgb;
		case WGPUTextureFormat_ASTC10x5UnormSrgb:
			return WGPUTextureFormat_ASTC10x5Unorm;
		case WGPUTextureFormat_ASTC10x6Unorm:
			return WGPUTextureFormat_ASTC10x6UnormSrgb;
		case WGPUTextureFormat_ASTC10x6UnormSrgb:
			return WGPUTextureFormat_ASTC10x6Unorm;
		case WGPUTextureFormat_ASTC10x8Unorm:
			return WGPUTextureFormat_ASTC10x8UnormSrgb;
		case WGPUTextureFormat_ASTC10x8UnormSrgb:
			return WGPUTextureFormat_ASTC10x8Unorm;
		case WGPUTextureFormat_ASTC10x10Unorm:
			return WGPUTextureFormat_ASTC10x10UnormSrgb;
		case WGPUTextureFormat_ASTC10x10UnormSrgb:
			return WGPUTextureFormat_ASTC10x10Unorm;
		case WGPUTextureFormat_ASTC12x10Unorm:
			return WGPUTextureFormat_ASTC12x10UnormSrgb;
		case WGPUTextureFormat_ASTC12x10UnormSrgb:
			return WGPUTextureFormat_ASTC12x10Unorm;
		case WGPUTextureFormat_ASTC12x12Unorm:
			return WGPUTextureFormat_ASTC12x12UnormSrgb;
		case WGPUTextureFormat_ASTC12x12UnormSrgb:
			return WGPUTextureFormat_ASTC12x12Unorm;
		default:
			return WGPUTextureFormat_Undefined;
	}
}

RenderingDeviceDriver::TextureID RenderingDeviceDriverWebGPU::texture_create(const TextureFormat &p_format, const TextureView &p_view) {
	WEBGPU_MAIN_THREAD_GUARD(texture_create(p_format, p_view));
	ERR_FAIL_COND_V_MSG(p_view.format != p_format.format, TextureID(), "Texture views with a different format are not supported by the WebGPU driver yet.");
	const bool identity_swizzle = p_view.swizzle_r == TEXTURE_SWIZZLE_R && p_view.swizzle_g == TEXTURE_SWIZZLE_G && p_view.swizzle_b == TEXTURE_SWIZZLE_B && p_view.swizzle_a == TEXTURE_SWIZZLE_A;
	TextureInfo::SwizzleExpand swizzle_expand = TextureInfo::SWIZZLE_EXPAND_NONE;
	// Native view swizzles (texture-component-swizzle, stable since Chrome
	// 143): the texture keeps its real format and the default view remaps
	// components, replacing the CPU texel expansion below. Swizzled views are
	// sampling-only in WebGPU, so any attachment or storage usage falls back
	// to the emulation.
	const bool native_swizzle = !identity_swizzle && device_has_texture_swizzle &&
			!(p_format.usage_bits & (TEXTURE_USAGE_COLOR_ATTACHMENT_BIT | TEXTURE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT | TEXTURE_USAGE_STORAGE_BIT | TEXTURE_USAGE_STORAGE_ATOMIC_BIT | TEXTURE_USAGE_VRS_ATTACHMENT_BIT));
	if (!identity_swizzle && !native_swizzle) {
		// WebGPU has no view swizzle: emulate the engine's patterns by
		// promoting to RGBA8 and expanding texels at upload.
		const bool rrr = p_view.swizzle_r == TEXTURE_SWIZZLE_R && p_view.swizzle_g == TEXTURE_SWIZZLE_R && p_view.swizzle_b == TEXTURE_SWIZZLE_R;
		if (p_format.format == DATA_FORMAT_R8G8_UNORM && rrr && p_view.swizzle_a == TEXTURE_SWIZZLE_G) {
			swizzle_expand = TextureInfo::SWIZZLE_EXPAND_RG_TO_RRRG;
		} else if (p_format.format == DATA_FORMAT_R8_UNORM && rrr && p_view.swizzle_a == TEXTURE_SWIZZLE_ONE) {
			swizzle_expand = TextureInfo::SWIZZLE_EXPAND_R_TO_RRR1;
		} else if (p_format.format == DATA_FORMAT_R8_UNORM && p_view.swizzle_r == TEXTURE_SWIZZLE_ZERO && p_view.swizzle_g == TEXTURE_SWIZZLE_ZERO && p_view.swizzle_b == TEXTURE_SWIZZLE_ZERO && p_view.swizzle_a == TEXTURE_SWIZZLE_R) {
			swizzle_expand = TextureInfo::SWIZZLE_EXPAND_R_TO_000R;
		} else if (p_view.swizzle_r == TEXTURE_SWIZZLE_R && p_view.swizzle_g == TEXTURE_SWIZZLE_G && p_view.swizzle_b == TEXTURE_SWIZZLE_B && p_view.swizzle_a == TEXTURE_SWIZZLE_ONE) {
			// Force-opaque alpha: pass through; the stored alpha of the
			// engine's formats using this pattern is already opaque.
			swizzle_expand = TextureInfo::SWIZZLE_EXPAND_NONE;
		} else {
			ERR_FAIL_V_MSG(TextureID(), vformat("Unsupported texture swizzle (%d,%d,%d,%d) for format %d on WebGPU.", p_view.swizzle_r, p_view.swizzle_g, p_view.swizzle_b, p_view.swizzle_a, p_format.format));
		}
	}
	WGPUTextureFormat wgpu_format = swizzle_expand != TextureInfo::SWIZZLE_EXPAND_NONE ? WGPUTextureFormat_RGBA8Unorm : _data_format_to_wgpu(p_format.format);
	if (p_format.samples != TEXTURE_SAMPLES_1 && p_format.format == DATA_FORMAT_R8G8_UINT) {
		// The rg8ui->rg32uint storage substitution only applies to
		// single-sample textures (rg32uint cannot be multisampled; the MSAA
		// voxel GI buffer is consumed by a compute resolve sampling u32).
		wgpu_format = WGPUTextureFormat_RG8Uint;
	}
	ERR_FAIL_COND_V_MSG(wgpu_format == WGPUTextureFormat_Undefined, TextureID(), vformat("Unsupported texture format %d on the WebGPU driver.", p_format.format));

	WGPUTextureUsage usage = WGPUTextureUsage_None;
	if (p_format.usage_bits & (TEXTURE_USAGE_SAMPLING_BIT | TEXTURE_USAGE_INPUT_ATTACHMENT_BIT)) {
		usage |= WGPUTextureUsage_TextureBinding;
	}
	if (p_format.usage_bits & (TEXTURE_USAGE_STORAGE_BIT | TEXTURE_USAGE_STORAGE_ATOMIC_BIT)) {
		// Degrade instead of failing: upstream creates the default VRS
		// texture as R8Uint storage unconditionally, a combination WebGPU
		// rejects at the descriptor level. The texture only breaks if a
		// shader actually reads it as a storage image, which Dawn validates
		// at bind group creation.
		if (!_wgpu_format_supports_storage(wgpu_format, device_has_texture_formats_tier1)) {
			// Mirror of the bake-time SPIR-V substitution: the shaders
			// declare the substituted format, so the texture must be it.
			wgpu_format = _wgpu_storage_substitute(wgpu_format);
		}
		if (_wgpu_format_supports_storage(wgpu_format, device_has_texture_formats_tier1)) {
			usage |= WGPUTextureUsage_StorageBinding;
		}
		// Tint converts read-only storage images into sampled textures
		// (textureLoad), and clears of non-renderable textures go through
		// writeTexture; storage textures therefore always carry the
		// TextureBinding and CopyDst usages too.
		usage |= WGPUTextureUsage_TextureBinding | WGPUTextureUsage_CopyDst;
	}
	if (p_format.usage_bits & (TEXTURE_USAGE_COLOR_ATTACHMENT_BIT | TEXTURE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT)) {
		usage |= WGPUTextureUsage_RenderAttachment;
	}
	if (p_format.usage_bits & (TEXTURE_USAGE_CAN_COPY_FROM_BIT | TEXTURE_USAGE_CPU_READ_BIT)) {
		usage |= WGPUTextureUsage_CopySrc;
	}
	if (p_format.usage_bits & (TEXTURE_USAGE_CAN_COPY_TO_BIT | TEXTURE_USAGE_CAN_UPDATE_BIT)) {
		usage |= WGPUTextureUsage_CopyDst;
	}

	// Tile-memory scratch (Chromium 149+): a transient attachment's contents
	// never leave the pass, so the browser can keep it in on-chip tile memory
	// without allocating VRAM - the biggest bandwidth lever on mobile GPUs.
	// The engine's TRANSIENT_BIT carries exactly that contract (the Vulkan
	// driver maps it to lazily-allocated transient images); WebGPU's rules
	// forbid every other usage on such a texture, including declared view
	// formats, so the usage collapses to the attachment bit alone. Browsers
	// without the flag simply treat the texture as a plain attachment.
	const bool transient_attachment = device_has_transient_attachments &&
			(p_format.usage_bits & TEXTURE_USAGE_TRANSIENT_BIT) &&
			(p_format.usage_bits & (TEXTURE_USAGE_COLOR_ATTACHMENT_BIT | TEXTURE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT));
	if (transient_attachment) {
		usage = WGPUTextureUsage_RenderAttachment | (WGPUTextureUsage)WGPUTextureUsage_TransientAttachment;
	}
	WGPUTextureDescriptor texture_desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
	texture_desc.usage = usage;
	texture_desc.format = wgpu_format;
	const WGPUTextureFormat srgb_sibling = _wgpu_srgb_sibling(wgpu_format);
	// A view may only use a format the texture declared up front, and an sRGB
	// view may not carry storage usage. WebGPU lets a view name its own usage
	// to resolve that, but the pinned emdawnwebgpu bindings do not marshal
	// WGPUTextureViewDescriptor::usage, so a view always inherits the
	// texture's - which means a texture cannot be both storage-capable and
	// readable as sRGB here, and one of the two has to give.
	//
	// The engine says which it wants: a texture that lists the sRGB sibling
	// in shareable_formats is going to be read through an sRGB view. That is
	// the decal atlas, which is filled by raster draws and never bound as a
	// storage image, so its storage usage is the safe thing to drop. Skipping
	// the declaration instead is what made decals sample without the
	// sRGB->linear conversion, roughly doubling their mid-tones until they
	// saturated into a hard-edged block.
	// Only a real sibling counts: a shareable format WebGPU has no mapping
	// for (SDFGI's R4G4B4A4 occlusion view) must not read as "sibling
	// shareable" through two Undefined values comparing equal.
	bool srgb_sibling_shareable = false;
	for (uint32_t i = 0; srgb_sibling != WGPUTextureFormat_Undefined && i < (uint32_t)p_format.shareable_formats.size(); i++) {
		if (_data_format_to_wgpu(p_format.shareable_formats[i]) == srgb_sibling) {
			srgb_sibling_shareable = true;
			break;
		}
	}
	if (srgb_sibling_shareable && (usage & WGPUTextureUsage_StorageBinding)) {
		usage &= ~(WGPUTextureUsage)WGPUTextureUsage_StorageBinding;
		texture_desc.usage = usage;
		print_verbose("WebGPU: dropped storage usage from a texture that is read as sRGB (a view cannot have both).");
	}
	// Declaring a view format can cost a GPU its lossless compression of the
	// texture. A single-sampled one may still be shared later (Texture2DRD
	// reads any RD texture as sRGB), but a multisampled one is only ever
	// drawn to and resolved, so it declares the sibling only if listed.
	const bool declare_srgb_sibling = srgb_sibling != WGPUTextureFormat_Undefined && (srgb_sibling_shareable || p_format.samples == TEXTURE_SAMPLES_1) && (usage & WGPUTextureUsage_StorageBinding) == 0 && !transient_attachment;
	if (declare_srgb_sibling) {
		texture_desc.viewFormatCount = 1;
		texture_desc.viewFormats = &srgb_sibling;
	}
	texture_desc.mipLevelCount = p_format.mipmaps;
	// WebGPU has only 1 and 4 samples; 2x, 8x and above use 4x (on tiled GPUs
	// 2x costs the same as 4x). Attachments and pipelines map the same way.
	texture_desc.sampleCount = _wgpu_sample_count(p_format.samples);
	switch (p_format.texture_type) {
		case TEXTURE_TYPE_1D:
			texture_desc.dimension = WGPUTextureDimension_1D;
			texture_desc.size = { p_format.width, 1, 1 };
			break;
		case TEXTURE_TYPE_3D:
			texture_desc.dimension = WGPUTextureDimension_3D;
			texture_desc.size = { p_format.width, p_format.height, p_format.depth };
			break;
		default: // 2D, cube, and array variants: layers go in depthOrArrayLayers.
			texture_desc.dimension = WGPUTextureDimension_2D;
			texture_desc.size = { p_format.width, p_format.height, p_format.array_layers };
			break;
	}

	WGPUTexture wgpu_texture = wgpuDeviceCreateTexture(device, &texture_desc);
	ERR_FAIL_NULL_V(wgpu_texture, TextureID());
	// Explicit view: the default view of a cube texture is 2d-array, which
	// breaks cube sampling.
	WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
	view_desc.format = wgpu_format; // p_view.format equals p_format.format (checked above); use the possibly promoted format.
	view_desc.dimension = _texture_type_to_wgpu_view_dimension(p_format.texture_type);
	WGPUTextureComponentSwizzleDescriptor swizzle_desc = WGPU_TEXTURE_COMPONENT_SWIZZLE_DESCRIPTOR_INIT;
	if (native_swizzle) {
		swizzle_desc.swizzle.r = _texture_swizzle_to_wgpu(p_view.swizzle_r, WGPUComponentSwizzle_R);
		swizzle_desc.swizzle.g = _texture_swizzle_to_wgpu(p_view.swizzle_g, WGPUComponentSwizzle_G);
		swizzle_desc.swizzle.b = _texture_swizzle_to_wgpu(p_view.swizzle_b, WGPUComponentSwizzle_B);
		swizzle_desc.swizzle.a = _texture_swizzle_to_wgpu(p_view.swizzle_a, WGPUComponentSwizzle_A);
		// Swizzled views are sampling-only; the usage gate above guarantees
		// TextureBinding is a subset of the texture's usage.
		view_desc.usage = WGPUTextureUsage_TextureBinding;
		view_desc.nextInChain = &swizzle_desc.chain;
	}
	WGPUTextureView wgpu_view = wgpuTextureCreateView(wgpu_texture, &view_desc);
	if (wgpu_view == nullptr) {
		wgpuTextureRelease(wgpu_texture);
		ERR_FAIL_V(TextureID());
	}

	TextureInfo *texture = memnew(TextureInfo);
	texture->texture = wgpu_texture;
	texture->view = wgpu_view;
	texture->view_dimension = view_desc.dimension;
	texture->usage = usage;
	texture->wgpu_format = wgpu_format;
	texture->srgb_sibling_declared = declare_srgb_sibling;
	texture->format = p_format.format;
	texture->swizzle_expand = swizzle_expand;
	const uint64_t texel_size = MAX(1U, _data_format_texel_size(p_format.format));
	texture->allocation_size = (uint64_t)p_format.width * p_format.height * MAX(p_format.depth, p_format.array_layers) * texel_size * (p_format.mipmaps > 1 ? 4 : 3) / 3;
	return TextureID(texture);
}

RenderingDeviceDriver::TextureID RenderingDeviceDriverWebGPU::texture_create_from_extension(uint64_t p_native_texture, TextureType p_type, DataFormat p_format, uint32_t p_array_layers, bool p_depth_stencil, uint32_t p_mipmaps) {
	WEBGPU_MAIN_THREAD_GUARD(texture_create_from_extension(p_native_texture, p_type, p_format, p_array_layers, p_depth_stencil, p_mipmaps));
	// External imports only happen for XR layer textures; entering a session
	// moves buffer creation into the epoch whose encoded copies are broken
	// on Galaxy XR's Chrome (see command_copy_buffer).
	xr_import_epoch++;
	WGPUTexture wgpu_texture = (WGPUTexture)p_native_texture;
	ERR_FAIL_NULL_V(wgpu_texture, TextureID());
	WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
	view_desc.dimension = _texture_type_to_wgpu_view_dimension(p_type);
	if (view_desc.dimension != WGPUTextureViewDimension_3D) {
		view_desc.arrayLayerCount = p_array_layers;
	}
	view_desc.mipLevelCount = p_mipmaps;
	WGPUTextureView wgpu_view = wgpuTextureCreateView(wgpu_texture, &view_desc);
	ERR_FAIL_NULL_V(wgpu_view, TextureID());

	TextureInfo *texture = memnew(TextureInfo);
	texture->texture = wgpu_texture;
	texture->view = wgpu_view;
	texture->view_dimension = view_desc.dimension;
	texture->borrowed = true;
	texture->usage = wgpuTextureGetUsage(wgpu_texture);
	texture->wgpu_format = _data_format_to_wgpu(p_format);
	texture->format = p_format;
	texture->owned = false;
	return TextureID(texture);
}

BitField<RenderingDeviceDriver::TextureUsageBits> RenderingDeviceDriverWebGPU::texture_get_usages_supported_by_format(DataFormat p_format, bool p_cpu_readable) {
	const WGPUTextureFormat format = _data_format_to_wgpu(p_format);
	// BitField's default constructor leaves the value UNINITIALIZED.
	BitField<TextureUsageBits> supported = {};
	if (format == WGPUTextureFormat_Undefined) {
		return supported;
	}
	if (format == WGPUTextureFormat_Depth32FloatStencil8) {
		// Optional WebGPU feature the loader does not request; report it
		// unsupported so callers fall back (e.g. the scene depth buffer
		// probe picks Depth24PlusStencil8 instead).
		return supported;
	}
	const bool bc_family = p_format >= DATA_FORMAT_BC1_RGB_UNORM_BLOCK && p_format <= DATA_FORMAT_BC7_SRGB_BLOCK;
	const bool etc2_family = p_format >= DATA_FORMAT_ETC2_R8G8B8_UNORM_BLOCK && p_format <= DATA_FORMAT_EAC_R11G11_SNORM_BLOCK;
	const bool astc_family = p_format >= DATA_FORMAT_ASTC_4x4_UNORM_BLOCK && p_format <= DATA_FORMAT_ASTC_12x12_SRGB_BLOCK;
	const bool compressed = bc_family || etc2_family || astc_family;
	if ((bc_family && !device_has_texture_compression_bc) ||
			(etc2_family && !device_has_texture_compression_etc2) ||
			(astc_family && !device_has_texture_compression_astc)) {
		// The loader requests each texture-compression-* feature
		// adapter-gated (BC on desktop GPUs, ETC2/ASTC on mobile GPUs);
		// families the device lacks report zero usage so the engine takes
		// its CPU-decompress fallback instead of a failing create.
		return supported;
	}
	supported.set_flag(TEXTURE_USAGE_SAMPLING_BIT);
	supported.set_flag(TEXTURE_USAGE_CAN_UPDATE_BIT);
	supported.set_flag(TEXTURE_USAGE_CAN_COPY_FROM_BIT);
	supported.set_flag(TEXTURE_USAGE_CAN_COPY_TO_BIT);
	if (_is_depth_stencil_format(p_format)) {
		supported.set_flag(TEXTURE_USAGE_DEPTH_STENCIL_ATTACHMENT_BIT);
		supported.set_flag(TEXTURE_USAGE_INPUT_ATTACHMENT_BIT);
	} else if (!compressed) {
		supported.set_flag(TEXTURE_USAGE_COLOR_ATTACHMENT_BIT);
		supported.set_flag(TEXTURE_USAGE_INPUT_ATTACHMENT_BIT);
	}
	switch (format) {
		case WGPUTextureFormat_RGBA8Unorm:
		case WGPUTextureFormat_RGBA8Snorm:
		case WGPUTextureFormat_RGBA8Uint:
		case WGPUTextureFormat_RGBA8Sint:
		case WGPUTextureFormat_RGBA16Float:
		case WGPUTextureFormat_RGBA16Uint:
		case WGPUTextureFormat_RGBA16Sint:
		case WGPUTextureFormat_R32Float:
		case WGPUTextureFormat_RG32Float:
		case WGPUTextureFormat_RGBA32Float:
		case WGPUTextureFormat_R32Uint:
		case WGPUTextureFormat_R32Sint:
		case WGPUTextureFormat_RG32Uint:
		case WGPUTextureFormat_RG32Sint:
		case WGPUTextureFormat_RGBA32Uint:
		case WGPUTextureFormat_RGBA32Sint:
			supported.set_flag(TEXTURE_USAGE_STORAGE_BIT);
			break;
		default:
			break;
	}
	if (_wgpu_storage_substitute(format) != format) {
		// Delivered through the storage-format substitution (the texture is
		// created as the substituted format; baked shaders declare it too).
		supported.set_flag(TEXTURE_USAGE_STORAGE_BIT);
	}
	if (format == WGPUTextureFormat_R32Uint || format == WGPUTextureFormat_R32Sint) {
		supported.set_flag(TEXTURE_USAGE_STORAGE_ATOMIC_BIT);
	}
	return supported;
}

// An sRGB view may not carry storage usage, so it names its usage explicitly
// rather than inheriting the texture's. Applies to views of views too, since
// the recorded format may already be the sibling.
//
// NOTE: the pinned emdawnwebgpu bindings do not marshal this field, so it has
// no effect today - texture_create keeps storage off any texture that will be
// viewed as sRGB, which is what actually makes these views valid. Setting it
// is still correct per the API, and becomes the real fix once the port
// forwards it.
void RenderingDeviceDriverWebGPU::_apply_srgb_view_usage(WGPUTextureViewDescriptor &r_view_desc, const TextureInfo *p_original) {
	if (r_view_desc.format != WGPUTextureFormat_RGBA8UnormSrgb && r_view_desc.format != WGPUTextureFormat_BGRA8UnormSrgb) {
		return;
	}
	if (p_original->usage == WGPUTextureUsage_None) {
		// Unknown source usage: assume the common render-target set.
		r_view_desc.usage = WGPUTextureUsage_TextureBinding | WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_CopySrc | WGPUTextureUsage_CopyDst;
		return;
	}
	r_view_desc.usage = p_original->usage & ~(WGPUTextureUsage)WGPUTextureUsage_StorageBinding;
}

RenderingDeviceDriver::TextureID RenderingDeviceDriverWebGPU::texture_create_shared(TextureID p_original_texture, const TextureView &p_view) {
	WEBGPU_MAIN_THREAD_GUARD(texture_create_shared(p_original_texture, p_view));
	const TextureInfo *original = (const TextureInfo *)p_original_texture.id;
	// WebGPU views have no component swizzle; non-identity swizzles fall back
	// to the plain channels.
	WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
	view_desc.format = _data_format_to_wgpu(p_view.format);
	// Only srgb/non-srgb reinterpretation is expressible; other formats
	// degrade to the texture's own (raw reinterpretation is unavailable).
	if (view_desc.format != original->wgpu_format && (view_desc.format != _wgpu_srgb_sibling(original->wgpu_format) || !original->srgb_sibling_declared)) {
		view_desc.format = original->wgpu_format;
	}
	view_desc.dimension = original->view_dimension;
	_apply_srgb_view_usage(view_desc, original);
	WGPUTextureView view = wgpuTextureCreateView(original->texture, &view_desc);
	ERR_FAIL_NULL_V(view, TextureID());

	TextureInfo *texture = memnew(TextureInfo);
	texture->texture = original->texture;
	texture->borrowed = original->borrowed;
	texture->view = view;
	texture->view_dimension = view_desc.dimension;
	texture->usage = original->usage;
	texture->wgpu_format = view_desc.format;
	texture->format = p_view.format;
	texture->srgb_sibling_declared = original->srgb_sibling_declared;
	texture->owned = false;
	return TextureID(texture);
}

RenderingDeviceDriver::TextureID RenderingDeviceDriverWebGPU::texture_create_shared_from_slice(TextureID p_original_texture, const TextureView &p_view, TextureSliceType p_slice_type, uint32_t p_layer, uint32_t p_layers, uint32_t p_mipmap, uint32_t p_mipmaps) {
	WEBGPU_MAIN_THREAD_GUARD(texture_create_shared_from_slice(p_original_texture, p_view, p_slice_type, p_layer, p_layers, p_mipmap, p_mipmaps));
	const TextureInfo *original = (const TextureInfo *)p_original_texture.id;
	WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
	view_desc.format = _data_format_to_wgpu(p_view.format);
	if (view_desc.format != original->wgpu_format && (view_desc.format != _wgpu_srgb_sibling(original->wgpu_format) || !original->srgb_sibling_declared)) {
		view_desc.format = original->wgpu_format;
	}
	_apply_srgb_view_usage(view_desc, original);
	view_desc.baseMipLevel = p_mipmap;
	view_desc.mipLevelCount = p_mipmaps;
	view_desc.baseArrayLayer = p_layer;
	view_desc.arrayLayerCount = p_layers;
	switch (p_slice_type) {
		case TEXTURE_SLICE_2D:
			view_desc.dimension = WGPUTextureViewDimension_2D;
			break;
		case TEXTURE_SLICE_2D_ARRAY:
			view_desc.dimension = WGPUTextureViewDimension_2DArray;
			break;
		case TEXTURE_SLICE_CUBEMAP:
			view_desc.dimension = WGPUTextureViewDimension_Cube;
			break;
		case TEXTURE_SLICE_3D:
			view_desc.dimension = WGPUTextureViewDimension_3D;
			break;
		default:
			ERR_FAIL_V_MSG(TextureID(), vformat("Unsupported texture slice type %d on the WebGPU driver.", p_slice_type));
	}
	WGPUTextureView view = wgpuTextureCreateView(original->texture, &view_desc);
	ERR_FAIL_NULL_V(view, TextureID());

	TextureInfo *texture = memnew(TextureInfo);
	texture->texture = original->texture;
	texture->borrowed = original->borrowed;
	texture->view = view;
	texture->view_dimension = view_desc.dimension;
	texture->usage = original->usage;
	texture->wgpu_format = view_desc.format;
	texture->format = p_view.format;
	texture->srgb_sibling_declared = original->srgb_sibling_declared;
	texture->owned = false;
	return TextureID(texture);
}

void RenderingDeviceDriverWebGPU::texture_free(TextureID p_texture) {
	WEBGPU_MAIN_THREAD_GUARD(texture_free(p_texture));
	TextureInfo *texture = (TextureInfo *)p_texture.id;
	// A render bundle cannot encode attachments. Only engine-owned textures
	// whose actual usage excludes both binding modes are eligible. Imported
	// handles, aliases and unknown usage retain conservative invalidation.
	const bool unbindable = texture->owned && texture->usage != 0 && (texture->usage & (WGPUTextureUsage_TextureBinding | WGPUTextureUsage_StorageBinding)) == 0;
	if (perf_counters_enabled && unbindable) {
		perf.attachment_only_frees++;
	}
#ifdef WEBGPU_SKIP_UNBINDABLE_EPOCH
	constexpr bool skip_unbindable = true;
#else
	constexpr bool skip_unbindable = false;
#endif
	if (!skip_unbindable || !unbindable) {
		perf.bundle_texture_invalidations++;
		resource_epoch++;
	}
	wgpuTextureViewRelease(texture->view);
	if (dependency_cache && texture->owned && texture->usage != 0 && (!unbindable || !skip_unbindable)) {
		dependency_journal.retire(resource_epoch, Dependencies::TEXTURE, uintptr_t(texture->texture));
	}
	if (texture->depth_only_view != nullptr) {
		wgpuTextureViewRelease(texture->depth_only_view);
	}
	if (texture->owned) {
		if (use_deferred_destroy) {
			PendingDestroy pending;
			pending.texture = texture->texture;
			pending.frame = segment_count;
			pending_destroys.push_back(pending);
		} else {
			wgpuTextureRelease(texture->texture);
		}
	}
	memdelete(texture);
}

WGPUBuffer RenderingDeviceDriverWebGPU::_get_zero_buffer(uint64_t p_size) {
	if (zero_buffer != nullptr && zero_buffer_size >= p_size) {
		return zero_buffer;
	}
	if (zero_buffer != nullptr) {
		// Commands already recorded may still copy from it.
		PendingDestroy pending;
		pending.buffer = zero_buffer;
		pending.frame = segment_count;
		pending_destroys.push_back(pending);
	}
	WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
	desc.usage = WGPUBufferUsage_CopySrc;
	desc.size = STEPIFY(p_size, 4u);
	zero_buffer = wgpuDeviceCreateBuffer(device, &desc);
	zero_buffer_size = zero_buffer != nullptr ? desc.size : 0;
	return zero_buffer;
}

void RenderingDeviceDriverWebGPU::_destroy_freed_resources() {
	uint32_t kept = 0;
	for (uint32_t i = 0; i < pending_destroys.size(); i++) {
		const PendingDestroy &pending = pending_destroys[i];
		if (segment_count < pending.frame + DESTROY_DELAY_FRAMES) {
			pending_destroys[kept++] = pending;
			continue;
		}
		// destroy() waits for work already submitted; the delay only covers
		// commands recorded against the resource but not yet submitted.
		if (pending.texture != nullptr) {
			wgpuTextureDestroy(pending.texture);
			wgpuTextureRelease(pending.texture);
		} else {
			wgpuBufferDestroy(pending.buffer);
			wgpuBufferRelease(pending.buffer);
		}
	}
	pending_destroys.resize(kept);
	kept = 0;
	for (uint32_t i = 0; i < pending_arena_frees.size(); i++) {
		const PendingArenaFree &pending = pending_arena_frees[i];
		if (segment_count < pending.frame + DESTROY_DELAY_FRAMES) {
			pending_arena_frees[kept++] = pending;
			continue;
		}
		_index_arena_release(pending.chunk, pending.offset, pending.size);
	}
	pending_arena_frees.resize(kept);
}

uint64_t RenderingDeviceDriverWebGPU::texture_get_allocation_size(TextureID p_texture) {
	return ((TextureInfo *)p_texture.id)->allocation_size;
}

void RenderingDeviceDriverWebGPU::texture_get_copyable_layout(TextureID p_texture, const TextureSubresource &p_subresource, TextureCopyableLayout *r_layout) {
	TextureInfo *texture = (TextureInfo *)p_texture.id;
	const uint32_t width = MAX(1U, wgpuTextureGetWidth(texture->texture) >> p_subresource.mipmap);
	const uint32_t height = MAX(1U, wgpuTextureGetHeight(texture->texture) >> p_subresource.mipmap);
	uint32_t block_w = 1, block_h = 1;
	const uint32_t block_bytes = _data_format_block_info(texture->format, block_w, block_h);
	if (block_bytes != 0) {
		// Block-compressed: the layout is expressed in block rows.
		const uint64_t blocks_x = (width + block_w - 1) / block_w;
		const uint64_t blocks_y = (height + block_h - 1) / block_h;
		const uint64_t row_pitch = (blocks_x * block_bytes + 255) & ~255ULL;
		r_layout->row_pitch = row_pitch;
		r_layout->size = row_pitch * blocks_y;
		return;
	}
	const uint32_t texel_size = _data_format_texel_size(texture->format);
	ERR_FAIL_COND_MSG(texel_size == 0, "Copyable layout requested for an unmapped format.");
	// WebGPU requires 256-byte row alignment for buffer <-> texture copies.
	const uint64_t row_pitch = (uint64_t(width) * texel_size + 255) & ~255ULL;
	r_layout->row_pitch = row_pitch;
	r_layout->size = row_pitch * height;
}

RenderingDeviceDriver::SamplerID RenderingDeviceDriverWebGPU::sampler_create(const SamplerState &p_state) {
	WEBGPU_MAIN_THREAD_GUARD(sampler_create(p_state));
	ERR_FAIL_COND_V_MSG(p_state.unnormalized_uvw, SamplerID(), "Unnormalized sampler coordinates are not supported by WebGPU.");

	// Border colors do not exist in WebGPU; CLAMP_TO_BORDER degrades to
	// CLAMP_TO_EDGE (the renderer-level fallback patch will handle the
	// difference where it matters).
	auto repeat_to_wgpu = [](SamplerRepeatMode p_mode) {
		switch (p_mode) {
			case SAMPLER_REPEAT_MODE_REPEAT:
				return WGPUAddressMode_Repeat;
			case SAMPLER_REPEAT_MODE_MIRRORED_REPEAT:
				return WGPUAddressMode_MirrorRepeat;
			default:
				return WGPUAddressMode_ClampToEdge;
		}
	};

	WGPUSamplerDescriptor sampler_desc = WGPU_SAMPLER_DESCRIPTOR_INIT;
	sampler_desc.addressModeU = repeat_to_wgpu(p_state.repeat_u);
	sampler_desc.addressModeV = repeat_to_wgpu(p_state.repeat_v);
	sampler_desc.addressModeW = repeat_to_wgpu(p_state.repeat_w);
	sampler_desc.magFilter = p_state.mag_filter == SAMPLER_FILTER_LINEAR ? WGPUFilterMode_Linear : WGPUFilterMode_Nearest;
	sampler_desc.minFilter = p_state.min_filter == SAMPLER_FILTER_LINEAR ? WGPUFilterMode_Linear : WGPUFilterMode_Nearest;
	sampler_desc.mipmapFilter = p_state.mip_filter == SAMPLER_FILTER_LINEAR ? WGPUMipmapFilterMode_Linear : WGPUMipmapFilterMode_Nearest;
	// WebGPU requires 0 <= lodMinClamp <= lodMaxClamp.
	sampler_desc.lodMinClamp = MAX(p_state.min_lod, 0.0f);
	sampler_desc.lodMaxClamp = CLAMP(p_state.max_lod, sampler_desc.lodMinClamp, 32.0f);
	if (p_state.enable_compare) {
		switch (p_state.compare_op) {
			case COMPARE_OP_NEVER:
				sampler_desc.compare = WGPUCompareFunction_Never;
				break;
			case COMPARE_OP_LESS:
				sampler_desc.compare = WGPUCompareFunction_Less;
				break;
			case COMPARE_OP_EQUAL:
				sampler_desc.compare = WGPUCompareFunction_Equal;
				break;
			case COMPARE_OP_LESS_OR_EQUAL:
				sampler_desc.compare = WGPUCompareFunction_LessEqual;
				break;
			case COMPARE_OP_GREATER:
				sampler_desc.compare = WGPUCompareFunction_Greater;
				break;
			case COMPARE_OP_NOT_EQUAL:
				sampler_desc.compare = WGPUCompareFunction_NotEqual;
				break;
			case COMPARE_OP_GREATER_OR_EQUAL:
				sampler_desc.compare = WGPUCompareFunction_GreaterEqual;
				break;
			default:
				sampler_desc.compare = WGPUCompareFunction_Always;
				break;
		}
	}
	// WebGPU requires all three filters to be linear when anisotropy is
	// enabled; degrade to no anisotropy otherwise (upstream enables it on
	// nearest-filter samplers).
	const bool all_linear = p_state.mag_filter == SAMPLER_FILTER_LINEAR && p_state.min_filter == SAMPLER_FILTER_LINEAR && p_state.mip_filter == SAMPLER_FILTER_LINEAR;
	sampler_desc.maxAnisotropy = (p_state.use_anisotropy && all_linear) ? (uint16_t)CLAMP((int)p_state.anisotropy_max, 1, 16) : 1;

	WGPUSampler sampler = wgpuDeviceCreateSampler(device, &sampler_desc);
	ERR_FAIL_NULL_V(sampler, SamplerID());
	if (p_state.enable_compare) {
		comparison_samplers.insert((uint64_t)sampler);
	}
	if (p_state.lod_bias != 0.0f) {
		// Not a sampler property in WebGPU; see _get_sampler_bias_buffer().
		sampler_lod_biases[(uint64_t)sampler] = p_state.lod_bias;
	}
	return SamplerID(sampler);
}

void RenderingDeviceDriverWebGPU::sampler_free(SamplerID p_sampler) {
	comparison_samplers.erase((uint64_t)p_sampler.id);
	WEBGPU_MAIN_THREAD_GUARD(sampler_free(p_sampler));
	sampler_lod_biases.erase((uint64_t)p_sampler.id);
	perf.bundle_sampler_invalidations++;
	resource_epoch++; // Invalidates cached render bundles (see BundleCacheEntry).
	wgpuSamplerRelease((WGPUSampler)p_sampler.id);
}

bool RenderingDeviceDriverWebGPU::sampler_is_format_supported_for_filter(DataFormat p_format, SamplerFilter p_filter) {
	if (p_filter != SAMPLER_FILTER_LINEAR) {
		return true;
	}
	// 32-bit float formats are not filterable without the float32-filterable
	// feature.
	switch (p_format) {
		case DATA_FORMAT_R32_SFLOAT:
		case DATA_FORMAT_R32G32_SFLOAT:
		case DATA_FORMAT_R32G32B32A32_SFLOAT:
			return false;
		default:
			return _data_format_to_wgpu(p_format) != WGPUTextureFormat_Undefined;
	}
}

/******************/
/**** TRANSFER ****/
/******************/

void RenderingDeviceDriverWebGPU::command_clear_buffer(CommandBufferID p_cmd_buffer, BufferID p_buffer, uint64_t p_offset, uint64_t p_size) {
	WEBGPU_MAIN_THREAD_GUARD(command_clear_buffer(p_cmd_buffer, p_buffer, p_offset, p_size));
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_end_compute_pass(cb_info);
	ERR_FAIL_NULL(cb_info->encoder);
	BufferInfo *buffer = (BufferInfo *)p_buffer.id;
	if (buffer->mirror != nullptr && p_offset < buffer->size) {
		memset(buffer->mirror + p_offset, 0, MIN(p_size, buffer->size - p_offset));
	}
	wgpuCommandEncoderClearBuffer(cb_info->encoder, buffer->buffer, buffer->base + p_offset, p_size);
}

// The engine writes a frame's buffer updates into many small regions of a
// staging buffer and records a copy out of each. Uploading each region as its
// copy was recorded cost a writeBuffer per region, about 55 a frame on the gate
// scene. They are uploaded at the next submission instead, neighbours merged:
// every copy that reads them is in a command buffer submitted after that, and
// the engine never reuses a staging region within a frame.
void RenderingDeviceDriverWebGPU::_upload_shadow_region(BufferInfo *p_buffer, uint64_t p_offset, uint64_t p_size) {
	if (p_size == 0) {
		return;
	}
	if (!use_write_batching) {
		_counted_write_buffer(p_buffer->buffer, p_offset, p_buffer->shadow + p_offset, p_size);
		return;
	}
	// Staging allocations usually advance in order. Keep one record per
	// contiguous run, leaving interleaved buffers to the submission pass.
	const PendingShadowWrite write = { p_buffer, p_offset, p_offset + p_size };
	const uint32_t count = pending_shadow_writes.size();
	if (count == 0 || !pending_shadow_writes[count - 1].merge(write)) {
		pending_shadow_writes.push_back(write);
	}
}

void RenderingDeviceDriverWebGPU::_flush_pending_shadow_writes() {
	if (pending_shadow_writes.size() > 1) {
		pending_shadow_writes.sort_custom<PendingShadowWriteOrder>();
	}
	uint32_t i = 0;
	while (i < pending_shadow_writes.size()) {
		PendingShadowWrite write = pending_shadow_writes[i++];
		while (i < pending_shadow_writes.size() && write.merge(pending_shadow_writes[i])) {
			i++;
		}
		_counted_write_buffer(write.buffer->buffer, write.begin, write.buffer->shadow + write.begin, write.end - write.begin);
	}
	pending_shadow_writes.clear();
}

// Reuse immutable constant tiles within a segment. Transparent LA8 font
// atlas space is usually (255, 0), not all zeros. Uploading that repeated
// pattern for every tile and glyph sent tens of MB at countdown time.
WGPUBuffer RenderingDeviceDriverWebGPU::_constant_texture_upload(const uint8_t *p_data, uint32_t p_row_bytes, uint32_t p_row_pitch, uint32_t p_rows) {
	constexpr uint64_t TILE_SIZE = 65536;
	const uint64_t size = uint64_t(p_row_pitch) * p_rows;
	if (size < 4096 || size > TILE_SIZE || p_row_bytes == 0 || (p_row_bytes & 3u) != 0) {
		return nullptr;
	}
	uint32_t pattern;
	memcpy(&pattern, p_data, sizeof(pattern));
	// Row padding is not copied into the texture and may be uninitialized.
	// Comparing it would reject constant image tiles for irrelevant bytes.
	for (uint32_t row = 0; row < p_rows; row++) {
		for (uint32_t i = 0; i < p_row_bytes; i += 4) {
			uint32_t word;
			memcpy(&word, p_data + uint64_t(row) * p_row_pitch + i, sizeof(word));
			if (word != pattern) {
				return nullptr;
			}
		}
	}
	const WGPUBuffer *cached = constant_tile_buffers.getptr(pattern);
	if (cached != nullptr) {
		return *cached;
	}
	if (constant_tile_buffers.size() >= 4) {
		return nullptr; // Bound transient storage to 256 KiB per segment.
	}
	WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
	desc.label = { "Godot constant upload tile", WGPU_STRLEN };
	desc.usage = WGPUBufferUsage_CopySrc | WGPUBufferUsage_CopyDst;
	desc.size = TILE_SIZE;
	WGPUBuffer buffer = wgpuDeviceCreateBuffer(device, &desc);
	if (buffer == nullptr) {
		return nullptr;
	}
	if (pattern != 0) {
		LocalVector<uint32_t> data;
		data.resize(TILE_SIZE / sizeof(uint32_t));
		for (uint32_t &word : data) {
			word = pattern;
		}
		_counted_write_buffer(buffer, 0, data.ptr(), TILE_SIZE);
	}
	constant_tile_buffers.insert(pattern, buffer);
	return buffer;
}

void RenderingDeviceDriverWebGPU::_mirror_buffer_copy(const BufferInfo *p_src, BufferInfo *p_dst, VectorView<BufferCopyRegion> p_regions) {
	// Mirrors are updated when the copy is encoded. The render graph keeps
	// a write and a later read of one buffer in order, so a download encoded
	// after the copies that filled a buffer sees their bytes.
	const uint8_t *src_bytes = p_src->mirror != nullptr ? p_src->mirror : (p_src->dynamic ? nullptr : p_src->shadow);
	uint8_t *dst_bytes = p_dst->mirror;
	if (dst_bytes == nullptr && p_dst->shadow != nullptr && !p_dst->dynamic) {
		// A download into a CPU buffer, read after the engine waits for it.
		dst_bytes = p_dst->shadow;
		// Async downloads use GPU snapshots, not this optional synchronous
		// mirror. GPU-written storage buffers intentionally have no mirror.
	}
	if (src_bytes == nullptr || dst_bytes == nullptr) {
		return;
	}
	for (uint32_t i = 0; i < p_regions.size(); i++) {
		const BufferCopyRegion &region = p_regions[i];
		if (region.src_offset >= p_src->size || region.dst_offset >= p_dst->size) {
			continue;
		}
		const uint64_t size = MIN(region.size, MIN(p_src->size - region.src_offset, p_dst->size - region.dst_offset));
		memmove(dst_bytes + region.dst_offset, src_bytes + region.src_offset, size);
	}
}

void RenderingDeviceDriverWebGPU::command_copy_buffer(CommandBufferID p_cmd_buffer, BufferID p_src_buffer, BufferID p_dst_buffer, VectorView<BufferCopyRegion> p_regions) {
	WEBGPU_MAIN_THREAD_GUARD(command_copy_buffer(p_cmd_buffer, p_src_buffer, p_dst_buffer, p_regions));
	const bool trace_geometry = WebGPUFrameTrace::enabled && ((BufferInfo *)p_dst_buffer.id)->geometry;
	WebGPUFrameTrace::Scope geometry_time(WebGPUFrameTrace::GEOMETRY_MS, trace_geometry);
	if (trace_geometry) {
		for (uint32_t i = 0; i < p_regions.size(); i++) {
			WebGPUFrameTrace::sample[WebGPUFrameTrace::GEOMETRY_BYTES] += p_regions[i].size;
		}
	}
	_mirror_buffer_copy((const BufferInfo *)p_src_buffer.id, (BufferInfo *)p_dst_buffer.id, p_regions);
		// The engine keeps staging buffers persistently mapped and never calls
	// unmap (Vulkan memory is coherent), so the shadow's bytes have not
	// reached the GPU buffer. Queue writes execute before this command
	// buffer's submission, which restores the intended ordering.
	{
		// When the source is an engine staging buffer (persistently mapped,
		// bytes live in our CPU shadow), write the bytes straight into the
		// destination region instead of staging-write + encoded copy: queue
		// writes execute before this command buffer's submission, so the
		// ordering is identical - and on Galaxy XR's Chrome, encoded
		// buffer-to-buffer copies into session-created buffers never land
		// while direct queue writes do.
		BufferInfo *src_sync = (BufferInfo *)p_src_buffer.id;
		BufferInfo *dst = (BufferInfo *)p_dst_buffer.id;
		// Destinations created before any XR layer import (creation_epoch 0)
		// must NOT take the direct-write shortcut: queue writes jump ahead
		// of the frame's encoded commands, so a destination region updated
		// several times per frame with draws between (the canvas state UBO,
		// boot-created) would serve its LAST value to ALL of the frame's
		// draws. Those get the staging shadow flushed (queue write into the
		// staging ring is safe - regions are never reused within a frame)
		// and fall through to the ordered encoded copy, which works fine
		// for boot-created destinations on Galaxy XR too.
		if (src_sync->shadow != nullptr && !src_sync->dynamic && dst->creation_epoch == 0) {
			// Regions of zeros (the engine initializing a new buffer) become a
			// clear of the destination: same result, without sending the
			// zeros to the GPU process (13 MB in a Forward+ game's first
			// frames). Clears need 4-byte offsets and sizes.
			uint64_t zero_mask = 0;
			for (uint32_t i = 0; i < p_regions.size(); i++) {
				const BufferCopyRegion &region = p_regions[i];
				if (use_zero_skip && i < 64 && ((region.dst_offset | region.size) & 3u) == 0 && region.src_offset + region.size <= src_sync->size && _bytes_are_zero(src_sync->shadow + region.src_offset, region.size)) {
					zero_mask |= uint64_t(1) << i;
					continue;
				}
				const uint64_t sync_offset = region.src_offset & ~3ull;
				const uint64_t sync_size = MIN((((region.src_offset + region.size + 3ull) & ~3ull) - sync_offset), src_sync->size - sync_offset) & ~3ull;
				_upload_shadow_region(src_sync, sync_offset, sync_size);
			}
			if (zero_mask != 0) {
				CommandBufferInfo *cb_zero = (CommandBufferInfo *)p_cmd_buffer.id;
				_end_compute_pass(cb_zero);
				ERR_FAIL_NULL(cb_zero->encoder);
				for (uint32_t i = 0; i < p_regions.size(); i++) {
					const BufferCopyRegion &region = p_regions[i];
					if (i < 64 && (zero_mask & (uint64_t(1) << i)) != 0) {
						wgpuCommandEncoderClearBuffer(cb_zero->encoder, dst->buffer, dst->base + region.dst_offset, region.size);
					} else {
						_encode_buffer_copy(cb_zero->encoder, src_sync, region.src_offset, dst, region.dst_offset, region.size);
					}
				}
				return;
			}
		} else if (src_sync->shadow != nullptr && !src_sync->dynamic) {
			bool all_direct = true;
			for (uint32_t i = 0; i < p_regions.size(); i++) {
				const BufferCopyRegion &region = p_regions[i];
				const uint64_t dst_offset = region.dst_offset & ~3ull;
				const uint64_t lead = region.dst_offset - dst_offset;
				const uint64_t src_offset = region.src_offset - lead;
				const uint64_t write_size = (region.size + lead + 3ull) & ~3ull;
				// writeBuffer requires 4-byte-aligned size AND no overflow
				// past the buffer end; fall back to the staging copy when
				// the padded write would not fit.
				if (dst_offset + write_size > dst->size) {
					all_direct = false;
					const uint64_t sync_offset = region.src_offset & ~3ull;
					const uint64_t sync_size = MIN((((region.src_offset + region.size + 3ull) & ~3ull) - sync_offset), src_sync->size - sync_offset) & ~3ull;
					_upload_shadow_region(src_sync, sync_offset, sync_size);
					continue;
				}
				_counted_write_buffer(dst->buffer, dst->base + dst_offset, src_sync->shadow + src_offset, write_size);
			}
			if (all_direct) {
				return;
			}
			// Mixed case: encode copies only for the regions that fell back.
			CommandBufferInfo *cb_fallback = (CommandBufferInfo *)p_cmd_buffer.id;
			_end_compute_pass(cb_fallback);
			ERR_FAIL_NULL(cb_fallback->encoder);
			for (uint32_t i = 0; i < p_regions.size(); i++) {
				const BufferCopyRegion &region = p_regions[i];
				const uint64_t dst_offset = region.dst_offset & ~3ull;
				const uint64_t write_size = (region.size + (region.dst_offset - dst_offset) + 3ull) & ~3ull;
				if (dst_offset + write_size > dst->size) {
					_encode_buffer_copy(cb_fallback->encoder, src_sync, region.src_offset, dst, region.dst_offset, region.size);
				}
			}
			return;
		}
	}
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_end_compute_pass(cb_info);
	ERR_FAIL_NULL(cb_info->encoder);
	for (uint32_t i = 0; i < p_regions.size(); i++) {
		const BufferCopyRegion &region = p_regions[i];
		_encode_buffer_copy(cb_info->encoder, (BufferInfo *)p_src_buffer.id, region.src_offset, (BufferInfo *)p_dst_buffer.id, region.dst_offset, region.size);
	}
}

void RenderingDeviceDriverWebGPU::_encode_buffer_copy(WGPUCommandEncoder p_encoder, const BufferInfo *p_src, uint64_t p_src_offset, const BufferInfo *p_dst, uint64_t p_dst_offset, uint64_t p_size) {
	// WebGPU requires buffer copy offsets and sizes in multiples of 4, and one
	// invalid copy invalidates the command buffer and every other upload in
	// it. A 16-bit index buffer with an odd index count has an odd byte size.
	// When the copy runs to the end of the destination's requested size, the
	// size is rounded up into the allocation padding (allocations are rounded
	// to 4 bytes, so the extra bytes exist on both sides and hold nothing).
	uint64_t size = p_size;
	if ((size & 3u) != 0) {
		const uint64_t padded = (size + 3u) & ~3ull;
		if (p_dst_offset + size >= p_dst->requested_size && p_src_offset + padded <= p_src->size && p_dst_offset + padded <= p_dst->size) {
			size = padded;
		} else {
			// Rounding would overwrite live bytes after the range: copy the
			// aligned part and lose the tail, which beats losing the frame.
			size &= ~3ull;
		}
	}
	const bool offsets_aligned = ((p_src_offset | p_dst_offset) & 3u) == 0;
	if ((!offsets_aligned || size < p_size) && !unaligned_copy_reported) {
		unaligned_copy_reported = true;
		ERR_PRINT(vformat("WebGPU: a buffer copy (src offset %d, dst offset %d, size %d) is not 4-byte aligned; the unaligned part is dropped.", p_src_offset, p_dst_offset, p_size));
	}
	if (!offsets_aligned || size == 0) {
		return;
	}
	wgpuCommandEncoderCopyBufferToBuffer(p_encoder, p_src->buffer, p_src->base + p_src_offset, p_dst->buffer, p_dst->base + p_dst_offset, size);
}

// Copies of compressed textures cover whole blocks, also in the mip levels
// smaller than one: WebGPU takes their size rounded up.
static WGPUExtent3D _texture_copy_extent(const Vector3i &p_size, uint32_t p_block_w, uint32_t p_block_h) {
	return { (((uint32_t)p_size.x + p_block_w - 1u) / p_block_w) * p_block_w, (((uint32_t)p_size.y + p_block_h - 1u) / p_block_h) * p_block_h, (uint32_t)p_size.z };
}

static WGPUTexelCopyTextureInfo _texel_copy_texture_info(WGPUTexture p_texture, uint32_t p_mipmap, const Vector3i &p_offset, uint32_t p_layer) {
	WGPUTexelCopyTextureInfo info = WGPU_TEXEL_COPY_TEXTURE_INFO_INIT;
	info.texture = p_texture;
	info.mipLevel = p_mipmap;
	// WebGPU addresses array layers through origin.z (there is no separate
	// subresource field); RD supplies layers via the subresource and z = 0
	// for arrays, so the two never collide.
	info.origin = { (uint32_t)p_offset.x, (uint32_t)p_offset.y, (uint32_t)p_offset.z + p_layer };
	return info;
}

bool RenderingDeviceDriverWebGPU::texture_write_initial(TextureID p_id, const TextureFormat &p_format, const Vector<Vector<uint8_t>> &p_data) {
	// The loader owns every layer until this synchronous call returns. Only
	// opt-in arrays can cross threads. One proxy replaces the staging sequence.
	const uint32_t layers = p_format.array_layers;
	if (!use_initial_upload || !layers || layers > 32 || layers != (uint32_t)p_data.size() || (layers > 1 && !use_array_upload)) {
		return false;
	}
	if (layers > 1) {
		WEBGPU_MAIN_THREAD_GUARD(texture_write_initial(p_id, p_format, p_data));
	}
	if (!emscripten_is_main_runtime_thread() || xr_import_epoch != 0 || !queue || !p_id.id || p_data[0].size() < 65536 ||
			p_format.mipmaps == 0 || p_format.mipmaps > 16 || p_format.width == 0 || p_format.height == 0 || p_format.width > 32768 || p_format.height > 32768) {
		return false;
	}
	TextureInfo *tex = (TextureInfo *)p_id.id;
	if (!tex->owned || tex->borrowed || !tex->texture || tex->swizzle_expand != TextureInfo::SWIZZLE_EXPAND_NONE ||
			!(tex->usage & WGPUTextureUsage_CopyDst) || (tex->usage & (WGPUTextureUsage_RenderAttachment | WGPUTextureUsage_StorageBinding))) {
		return false;
	}

	uint32_t block = 1;
	uint32_t stride;
	switch (tex->wgpu_format) {
		case WGPUTextureFormat_R8Unorm:
			stride = 1;
			break;
		case WGPUTextureFormat_RGBA8Unorm:
		case WGPUTextureFormat_RGBA8UnormSrgb:
			stride = 4;
			break;
		case WGPUTextureFormat_RGBA16Float:
		case WGPUTextureFormat_RGB9E5Ufloat:
			if (layers == 1) {
				return false;
			}
			stride = tex->wgpu_format == WGPUTextureFormat_RGBA16Float ? 8 : 4;
			break;
		case WGPUTextureFormat_BC1RGBAUnorm:
		case WGPUTextureFormat_BC1RGBAUnormSrgb:
			block = 4;
			stride = 8;
			break;
		case WGPUTextureFormat_BC5RGUnorm:
			block = 4;
			stride = 16;
			break;
		default:
			return false;
	}

	// Validate the entire tightly packed chain before queueing any level.
	// WebGPU writeTexture takes block rows, without staging's 256-byte pitch.
	struct Level {
		WGPUExtent3D extent;
		uint32_t pitch;
		uint32_t rows;
		uint64_t end;
	};
	Level levels[16];
	uint64_t total = 0;
	for (uint32_t i = 0; i < p_format.mipmaps; i++) {
		const uint32_t cols = (MAX(1u, p_format.width >> i) + block - 1) / block;
		const uint32_t rows = (MAX(1u, p_format.height >> i) + block - 1) / block;
		total += uint64_t(cols) * rows * stride;
		levels[i] = { { cols * block, rows * block, 1 }, cols * stride, rows, total };
	}
	// Never partially write an array then fall back. Limit synchronous
	// work on the browser thread even for an explicitly enabled export.
	if (layers > 1 && (total * layers > 32ull * 1024 * 1024 || p_format.mipmaps * layers > 192)) {
		return false;
	}
	for (uint32_t layer = 0; layer < layers; layer++) {
		if (total != (uint64_t)p_data[layer].size()) {
			return false;
		}
	}
	if (godot_js_webgpu_initial_upload() < (layers > 1 ? 2 : 1)) {
		return false;
	}
	WebGPUFrameTrace::Scope upload_time(layers > 1 ? WebGPUFrameTrace::ARRAY_MS : WebGPUFrameTrace::TEXTURE_MS);
	if (WebGPUFrameTrace::enabled) {
		WebGPUFrameTrace::sample[layers > 1 ? WebGPUFrameTrace::ARRAY_BYTES : WebGPUFrameTrace::TEXTURE_BYTES] += total * layers;
		if (layers > 1) {
			WebGPUFrameTrace::sample[WebGPUFrameTrace::ARRAY_LAYERS] += layers;
		}
	}
	for (uint32_t layer = 0; layer < layers; layer++) {
		const Vector<uint8_t> &p_bytes = p_data[layer];
		for (uint32_t i = 0; i < p_format.mipmaps; i++) {
			const uint64_t offset = i == 0 ? 0 : levels[i - 1].end;
			WGPUTexelCopyTextureInfo dst = _texel_copy_texture_info(tex->texture, i, Vector3i(), layer);
			WGPUTexelCopyBufferLayout layout = {};
			layout.bytesPerRow = levels[i].pitch;
			layout.rowsPerImage = levels[i].rows;
			// Queue writes copy from WASM before returning. No host address or
			// GPU handle is retained and all later submits see the entire chain.
			wgpuQueueWriteTexture(queue, &dst, p_bytes.ptr() + offset, levels[i].end - offset, &layout, &levels[i].extent);
		}
	}
	return true;
}

void RenderingDeviceDriverWebGPU::command_copy_texture(CommandBufferID p_cmd_buffer, TextureID p_src_texture, TextureLayout p_src_texture_layout, TextureID p_dst_texture, TextureLayout p_dst_texture_layout, VectorView<TextureCopyRegion> p_regions) {
	WEBGPU_MAIN_THREAD_GUARD(command_copy_texture(p_cmd_buffer, p_src_texture, p_src_texture_layout, p_dst_texture, p_dst_texture_layout, p_regions));
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_end_compute_pass(cb_info);
	ERR_FAIL_NULL(cb_info->encoder);
	uint32_t block_w = 1, block_h = 1;
	_data_format_block_info(((TextureInfo *)p_src_texture.id)->format, block_w, block_h);
	for (uint32_t i = 0; i < p_regions.size(); i++) {
		const TextureCopyRegion &region = p_regions[i];
		WGPUTexelCopyTextureInfo src = _texel_copy_texture_info(((TextureInfo *)p_src_texture.id)->texture, region.src_subresources.mipmap, region.src_offset, region.src_subresources.base_layer);
		WGPUTexelCopyTextureInfo dst = _texel_copy_texture_info(((TextureInfo *)p_dst_texture.id)->texture, region.dst_subresources.mipmap, region.dst_offset, region.dst_subresources.base_layer);
		WGPUExtent3D size = _texture_copy_extent(region.size, block_w, block_h);
		wgpuCommandEncoderCopyTextureToTexture(cb_info->encoder, &src, &dst, &size);
	}
}

void RenderingDeviceDriverWebGPU::command_resolve_texture(CommandBufferID p_cmd_buffer, TextureID p_src_texture, TextureLayout p_src_texture_layout, uint32_t p_src_layer, uint32_t p_src_mipmap, TextureID p_dst_texture, TextureLayout p_dst_texture_layout, uint32_t p_dst_layer, uint32_t p_dst_mipmap) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	const TextureInfo *src = (const TextureInfo *)p_src_texture.id;
	const TextureInfo *dst = (const TextureInfo *)p_dst_texture.id;
	ERR_FAIL_NULL(cb_info->encoder);
	_end_compute_pass(cb_info);
	// WebGPU has no standalone resolve command; run an empty render pass over
	// the multisampled source with the destination as its resolve target (the
	// resolve happens at pass end regardless of draws).
	WGPUTextureViewDescriptor src_view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
	src_view_desc.format = src->wgpu_format;
	src_view_desc.dimension = WGPUTextureViewDimension_2D;
	src_view_desc.baseMipLevel = p_src_mipmap;
	src_view_desc.mipLevelCount = 1;
	src_view_desc.baseArrayLayer = p_src_layer;
	src_view_desc.arrayLayerCount = 1;
	WGPUTextureView src_view = wgpuTextureCreateView(src->texture, &src_view_desc);
	ERR_FAIL_NULL(src_view);
	WGPUTextureViewDescriptor dst_view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
	dst_view_desc.format = dst->wgpu_format;
	dst_view_desc.dimension = WGPUTextureViewDimension_2D;
	dst_view_desc.baseMipLevel = p_dst_mipmap;
	dst_view_desc.mipLevelCount = 1;
	dst_view_desc.baseArrayLayer = p_dst_layer;
	dst_view_desc.arrayLayerCount = 1;
	WGPUTextureView dst_view = wgpuTextureCreateView(dst->texture, &dst_view_desc);
	if (dst_view == nullptr) {
		wgpuTextureViewRelease(src_view);
		ERR_FAIL_MSG("Failed to create the resolve target view.");
	}
	WGPURenderPassColorAttachment color_attachment = WGPU_RENDER_PASS_COLOR_ATTACHMENT_INIT;
	color_attachment.view = src_view;
	color_attachment.resolveTarget = dst_view;
	color_attachment.loadOp = WGPULoadOp_Load;
	// The resolve target receives the result, so storing the multisampled
	// source is only needed if something reads it again. A transient one is
	// never read outside its pass by definition, and WebGPU rejects a store
	// on it outright.
	const bool src_transient = (src->usage & (WGPUTextureUsage)WGPUTextureUsage_TransientAttachment) != 0;
	color_attachment.storeOp = src_transient ? WGPUStoreOp_Discard : WGPUStoreOp_Store;
	WGPURenderPassDescriptor pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
	pass_desc.colorAttachmentCount = 1;
	pass_desc.colorAttachments = &color_attachment;
	WGPURenderPassEncoder pass = wgpuCommandEncoderBeginRenderPass(cb_info->encoder, &pass_desc);
	if (pass != nullptr) {
		wgpuRenderPassEncoderEnd(pass);
		wgpuRenderPassEncoderRelease(pass);
	}
	wgpuTextureViewRelease(src_view);
	wgpuTextureViewRelease(dst_view);
}

void RenderingDeviceDriverWebGPU::command_copy_buffer_to_texture(CommandBufferID p_cmd_buffer, BufferID p_src_buffer, TextureID p_dst_texture, TextureLayout p_dst_texture_layout, VectorView<BufferTextureCopyRegion> p_regions) {
	WEBGPU_MAIN_THREAD_GUARD(command_copy_buffer_to_texture(p_cmd_buffer, p_src_buffer, p_dst_texture, p_dst_texture_layout, p_regions));
	const bool trace_array = WebGPUFrameTrace::enabled && ((TextureInfo *)p_dst_texture.id)->view_dimension == WGPUTextureViewDimension_2DArray;
	WebGPUFrameTrace::Scope upload_time(trace_array ? WebGPUFrameTrace::ARRAY_MS : WebGPUFrameTrace::TEXTURE_MS);
		{
		TextureInfo *dst_expand = (TextureInfo *)p_dst_texture.id;
		if (dst_expand->swizzle_expand != TextureInfo::SWIZZLE_EXPAND_NONE) {
			// Swizzle-emulated texture: the GPU texture is RGBA8 while the
			// engine supplies R8/R8G8 texels. Expand on the CPU and write
			// through the queue (ordered before this submission's commands).
			const BufferInfo *src_expand = (const BufferInfo *)p_src_buffer.id;
			ERR_FAIL_NULL(src_expand->shadow);
			const uint32_t src_texel = dst_expand->swizzle_expand == TextureInfo::SWIZZLE_EXPAND_RG_TO_RRRG ? 2 : 1;
			for (uint32_t i = 0; i < p_regions.size(); i++) {
				const BufferTextureCopyRegion &region = p_regions[i];
				const uint32_t w = (uint32_t)region.texture_region_size.x;
				const uint32_t rows = (uint32_t)region.texture_region_size.y * (uint32_t)region.texture_region_size.z;
				const uint32_t src_pitch = region.row_pitch != 0 ? (uint32_t)region.row_pitch : w * src_texel;
				LocalVector<uint8_t> expanded;
				expanded.resize(w * 4 * rows);
				for (uint32_t row = 0; row < rows; row++) {
					const uint8_t *src_row = src_expand->shadow + region.buffer_offset + (uint64_t)row * src_pitch;
					uint8_t *dst_row = expanded.ptr() + (uint64_t)row * w * 4;
					for (uint32_t x = 0; x < w; x++) {
						const uint8_t c0 = src_row[x * src_texel];
						switch (dst_expand->swizzle_expand) {
							case TextureInfo::SWIZZLE_EXPAND_RG_TO_RRRG: {
								dst_row[x * 4 + 0] = c0;
								dst_row[x * 4 + 1] = c0;
								dst_row[x * 4 + 2] = c0;
								dst_row[x * 4 + 3] = src_row[x * 2 + 1];
							} break;
							case TextureInfo::SWIZZLE_EXPAND_R_TO_RRR1: {
								dst_row[x * 4 + 0] = c0;
								dst_row[x * 4 + 1] = c0;
								dst_row[x * 4 + 2] = c0;
								dst_row[x * 4 + 3] = 255;
							} break;
							default: {
								dst_row[x * 4 + 0] = 0;
								dst_row[x * 4 + 1] = 0;
								dst_row[x * 4 + 2] = 0;
								dst_row[x * 4 + 3] = c0;
							} break;
						}
					}
				}
				WGPUTexelCopyTextureInfo dst_info = _texel_copy_texture_info(dst_expand->texture, region.texture_subresource.mipmap, region.texture_offset, region.texture_subresource.layer);
				WGPUTexelCopyBufferLayout layout = {};
				layout.offset = 0;
				layout.bytesPerRow = w * 4;
				layout.rowsPerImage = region.texture_region_size.y;
				WGPUExtent3D extent = { w, (uint32_t)region.texture_region_size.y, (uint32_t)region.texture_region_size.z };
				if (WebGPUFrameTrace::enabled) {
					WebGPUFrameTrace::sample[trace_array ? WebGPUFrameTrace::ARRAY_BYTES : WebGPUFrameTrace::TEXTURE_BYTES] += expanded.size();
				}
				wgpuQueueWriteTexture(queue, &dst_info, expanded.ptr(), expanded.size(), &layout, &extent);
			}
			return;
		}
	}
	// See command_copy_buffer: persistently mapped staging never unmaps, so
	// push each region's source bytes from the shadow before the copy runs.
	LocalVector<WGPUBuffer> constant_sources;
	constant_sources.resize_initialized(p_regions.size());
	{
		BufferInfo *src_sync = (BufferInfo *)p_src_buffer.id;
		if (src_sync->shadow != nullptr && !src_sync->dynamic) {
			TextureInfo *dst_sync = (TextureInfo *)p_dst_texture.id;
			uint32_t sync_block_w = 1, sync_block_h = 1;
			const uint32_t sync_block_bytes = _data_format_block_info(dst_sync->format, sync_block_w, sync_block_h);
			for (uint32_t i = 0; i < p_regions.size(); i++) {
				const BufferTextureCopyRegion &region = p_regions[i];
				const uint32_t sync_bytes_per_row = region.row_pitch != 0 ? (uint32_t)region.row_pitch : (sync_block_bytes != 0 ? (((uint32_t)region.texture_region_size.x + sync_block_w - 1u) / sync_block_w) * sync_block_bytes : (uint32_t)region.texture_region_size.x * _data_format_texel_size(dst_sync->format));
				const uint32_t sync_rows = sync_block_bytes != 0 ? (((uint32_t)region.texture_region_size.y + sync_block_h - 1u) / sync_block_h) : (uint32_t)region.texture_region_size.y;
				const uint64_t data_size = (uint64_t)sync_bytes_per_row * (uint64_t)sync_rows * (uint64_t)region.texture_region_size.z;
				if (WebGPUFrameTrace::enabled) {
					WebGPUFrameTrace::sample[trace_array ? WebGPUFrameTrace::ARRAY_BYTES : WebGPUFrameTrace::TEXTURE_BYTES] += data_size;
				}
				const uint64_t write_offset = region.buffer_offset & ~3ull;
				const uint64_t write_size = MIN((((region.buffer_offset + data_size + 3ull) & ~3ull) - write_offset), src_sync->size - write_offset);
				if (use_zero_skip && src_sync->copy_only && region.buffer_offset == write_offset) {
					const uint32_t row_bytes = sync_block_bytes != 0 ? (((uint32_t)region.texture_region_size.x + sync_block_w - 1u) / sync_block_w) * sync_block_bytes : (uint32_t)region.texture_region_size.x * _data_format_texel_size(dst_sync->format);
					if (data_size <= write_size) {
						constant_sources[i] = _constant_texture_upload(src_sync->shadow + write_offset, row_bytes, sync_bytes_per_row, sync_rows * (uint32_t)region.texture_region_size.z);
					}
				}
				if (constant_sources[i] == nullptr) {
					_upload_shadow_region(src_sync, write_offset, write_size);
				}
			}
		}
	}
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_end_compute_pass(cb_info);
	ERR_FAIL_NULL(cb_info->encoder);
	TextureInfo *texture = (TextureInfo *)p_dst_texture.id;
	uint32_t block_w = 1, block_h = 1;
	const uint32_t block_bytes = _data_format_block_info(texture->format, block_w, block_h);
	for (uint32_t i = 0; i < p_regions.size(); i++) {
		const BufferTextureCopyRegion &region = p_regions[i];
		WGPUTexelCopyBufferInfo src = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
		src.buffer = constant_sources[i] != nullptr ? constant_sources[i] : ((BufferInfo *)p_src_buffer.id)->buffer;
		src.layout.offset = constant_sources[i] != nullptr ? 0 : region.buffer_offset;
		// For compressed formats the buffer layout is expressed in block
		// rows (the extent stays in texels, in whole blocks).
		const uint32_t buffer_rows = block_bytes != 0 ? (((uint32_t)region.texture_region_size.y + block_h - 1u) / block_h) : (uint32_t)region.texture_region_size.y;
		const uint32_t bytes_per_row = region.row_pitch != 0 ? (uint32_t)region.row_pitch : (block_bytes != 0 ? (((uint32_t)region.texture_region_size.x + block_w - 1u) / block_w) * block_bytes : (uint32_t)region.texture_region_size.x * _data_format_texel_size(texture->format));
		src.layout.bytesPerRow = bytes_per_row;
		src.layout.rowsPerImage = buffer_rows;
		WGPUTexelCopyTextureInfo dst = _texel_copy_texture_info(((TextureInfo *)p_dst_texture.id)->texture, region.texture_subresource.mipmap, region.texture_offset, region.texture_subresource.layer);
		WGPUExtent3D size = _texture_copy_extent(region.texture_region_size, block_w, block_h);
		if (bytes_per_row % 256 != 0 && (buffer_rows > 1 || region.texture_region_size.z > 1)) {
			// WebGPU requires bytesPerRow to be a multiple of 256 for
			// multi-row copies, and depth subresources must be copied whole:
			// repack small uploads (e.g. 4x4 default textures) through a
			// transient 256-stride buffer.
			const uint32_t rows = buffer_rows * (uint32_t)region.texture_region_size.z;
			const uint32_t packed_stride = (bytes_per_row + 255u) & ~255u;
			WGPUBufferDescriptor staging_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
			staging_desc.usage = WGPUBufferUsage_CopySrc | WGPUBufferUsage_CopyDst;
			staging_desc.size = (uint64_t)rows * packed_stride;
			WGPUBuffer staging = wgpuDeviceCreateBuffer(device, &staging_desc);
			ERR_FAIL_NULL(staging);
			for (uint32_t row = 0; row < rows; row++) {
				wgpuCommandEncoderCopyBufferToBuffer(cb_info->encoder, src.buffer, src.layout.offset + (uint64_t)row * bytes_per_row, staging, (uint64_t)row * packed_stride, bytes_per_row);
			}
			WGPUTexelCopyBufferInfo packed_src = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
			packed_src.buffer = staging;
			packed_src.layout.offset = 0;
			packed_src.layout.bytesPerRow = packed_stride;
			packed_src.layout.rowsPerImage = buffer_rows;
			wgpuCommandEncoderCopyBufferToTexture(cb_info->encoder, &packed_src, &dst, &size);
			wgpuBufferRelease(staging);
			continue;
		}
		wgpuCommandEncoderCopyBufferToTexture(cb_info->encoder, &src, &dst, &size);
	}
}

void RenderingDeviceDriverWebGPU::command_copy_texture_to_buffer(CommandBufferID p_cmd_buffer, TextureID p_src_texture, TextureLayout p_src_texture_layout, BufferID p_dst_buffer, VectorView<BufferTextureCopyRegion> p_regions) {
	WEBGPU_MAIN_THREAD_GUARD(command_copy_texture_to_buffer(p_cmd_buffer, p_src_texture, p_src_texture_layout, p_dst_buffer, p_regions));
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	_end_compute_pass(cb_info);
	ERR_FAIL_NULL(cb_info->encoder);
	TextureInfo *texture = (TextureInfo *)p_src_texture.id;
	uint32_t block_w = 1, block_h = 1;
	const uint32_t block_bytes = _data_format_block_info(texture->format, block_w, block_h);
	for (uint32_t i = 0; i < p_regions.size(); i++) {
		const BufferTextureCopyRegion &region = p_regions[i];
		WGPUTexelCopyTextureInfo src = _texel_copy_texture_info(((TextureInfo *)p_src_texture.id)->texture, region.texture_subresource.mipmap, region.texture_offset, region.texture_subresource.layer);
		WGPUTexelCopyBufferInfo dst = WGPU_TEXEL_COPY_BUFFER_INFO_INIT;
		dst.buffer = ((BufferInfo *)p_dst_buffer.id)->buffer;
		dst.layout.offset = region.buffer_offset;
		dst.layout.bytesPerRow = region.row_pitch != 0 ? (uint32_t)region.row_pitch : (block_bytes != 0 ? (((uint32_t)region.texture_region_size.x + block_w - 1u) / block_w) * block_bytes : (uint32_t)region.texture_region_size.x * _data_format_texel_size(texture->format));
		dst.layout.rowsPerImage = block_bytes != 0 ? (((uint32_t)region.texture_region_size.y + block_h - 1u) / block_h) : (uint32_t)region.texture_region_size.y;
		WGPUExtent3D size = _texture_copy_extent(region.texture_region_size, block_w, block_h);
		wgpuCommandEncoderCopyTextureToBuffer(cb_info->encoder, &src, &dst, &size);
	}
}

/****************/
/**** LIMITS ****/
/****************/

uint64_t RenderingDeviceDriverWebGPU::limit_get(Limit p_limit) {
	switch (p_limit) {
		case LIMIT_MAX_BOUND_UNIFORM_SETS:
			return device_limits.maxBindGroups;
		case LIMIT_MAX_FRAMEBUFFER_COLOR_ATTACHMENTS:
			return device_limits.maxColorAttachments;
		case LIMIT_MAX_TEXTURES_PER_UNIFORM_SET:
		case LIMIT_MAX_TEXTURES_PER_SHADER_STAGE:
			return device_limits.maxSampledTexturesPerShaderStage;
		case LIMIT_MAX_SAMPLERS_PER_UNIFORM_SET:
		case LIMIT_MAX_SAMPLERS_PER_SHADER_STAGE:
			return device_limits.maxSamplersPerShaderStage;
		case LIMIT_MAX_STORAGE_BUFFERS_PER_UNIFORM_SET:
		case LIMIT_MAX_STORAGE_BUFFERS_PER_SHADER_STAGE:
			// One storage buffer per stage is the driver's own: the push
			// constant ring (PUSH_CONSTANT_BINDING). Report what the engine
			// may bind.
			return device_limits.maxStorageBuffersPerShaderStage - 1;
		case LIMIT_MAX_STORAGE_IMAGES_PER_UNIFORM_SET:
		case LIMIT_MAX_STORAGE_IMAGES_PER_SHADER_STAGE:
			return device_limits.maxStorageTexturesPerShaderStage;
		case LIMIT_MAX_UNIFORM_BUFFERS_PER_UNIFORM_SET:
		case LIMIT_MAX_UNIFORM_BUFFERS_PER_SHADER_STAGE:
			return device_limits.maxUniformBuffersPerShaderStage;
		case LIMIT_MAX_FRAMEBUFFER_HEIGHT:
		case LIMIT_MAX_FRAMEBUFFER_WIDTH:
		case LIMIT_MAX_TEXTURE_SIZE_2D:
		case LIMIT_MAX_TEXTURE_SIZE_CUBE:
		case LIMIT_MAX_VIEWPORT_DIMENSIONS_X:
		case LIMIT_MAX_VIEWPORT_DIMENSIONS_Y:
			return device_limits.maxTextureDimension2D;
		case LIMIT_MAX_TEXTURE_SIZE_1D:
			return device_limits.maxTextureDimension1D;
		case LIMIT_MAX_TEXTURE_SIZE_3D:
			return device_limits.maxTextureDimension3D;
		case LIMIT_MAX_TEXTURE_ARRAY_LAYERS:
			return device_limits.maxTextureArrayLayers;
		case LIMIT_MAX_UNIFORM_BUFFER_SIZE:
			return device_limits.maxUniformBufferBindingSize;
		case LIMIT_MAX_VERTEX_INPUT_ATTRIBUTES:
			return device_limits.maxVertexAttributes;
		case LIMIT_MAX_VERTEX_INPUT_BINDINGS:
			return device_limits.maxVertexBuffers;
		case LIMIT_MAX_VERTEX_INPUT_BINDING_STRIDE:
			return device_limits.maxVertexBufferArrayStride;
		case LIMIT_MIN_UNIFORM_BUFFER_OFFSET_ALIGNMENT:
			return device_limits.minUniformBufferOffsetAlignment;
		case LIMIT_MAX_COMPUTE_SHARED_MEMORY_SIZE:
			return device_limits.maxComputeWorkgroupStorageSize;
		case LIMIT_MAX_COMPUTE_WORKGROUP_COUNT_X:
		case LIMIT_MAX_COMPUTE_WORKGROUP_COUNT_Y:
		case LIMIT_MAX_COMPUTE_WORKGROUP_COUNT_Z:
			return device_limits.maxComputeWorkgroupsPerDimension;
		case LIMIT_MAX_COMPUTE_WORKGROUP_INVOCATIONS:
			return device_limits.maxComputeInvocationsPerWorkgroup;
		case LIMIT_MAX_COMPUTE_WORKGROUP_SIZE_X:
			return device_limits.maxComputeWorkgroupSizeX;
		case LIMIT_MAX_COMPUTE_WORKGROUP_SIZE_Y:
			return device_limits.maxComputeWorkgroupSizeY;
		case LIMIT_MAX_COMPUTE_WORKGROUP_SIZE_Z:
			return device_limits.maxComputeWorkgroupSizeZ;
		case LIMIT_MAX_SHADER_VARYINGS:
			// The renderers reserve the locations below their first material
			// varying (15 in 3D) for everything any variant may pass, two of
			// them always used. The bake numbers only those a shader passes
			// (spirv_preprocess::pack_stage_interface), so the other 13 do not
			// count against a material; shader_create checks the real number.
			return device_limits.maxInterStageShaderVariables + 13;
		case LIMIT_MAX_PUSH_CONSTANT_SIZE:
			// Push constants will be emulated with a uniform buffer.
			return 128;
		case LIMIT_MAX_DRAW_INDEXED_INDEX:
		case LIMIT_MAX_VERTEX_INPUT_ATTRIBUTE_OFFSET:
			return UINT32_MAX;
		default:
			// Conservative catch-all for limits WebGPU does not express.
			return 65536;
	}
}

/*****************/
/**** SHADERS ****/
/*****************/

static WGPUTextureViewDimension _texture_type_to_wgpu_view_dimension(RenderingDeviceCommons::TextureType p_type) {
	switch (p_type) {
		case RenderingDeviceCommons::TEXTURE_TYPE_1D:
			return WGPUTextureViewDimension_1D;
		case RenderingDeviceCommons::TEXTURE_TYPE_2D:
			return WGPUTextureViewDimension_2D;
		case RenderingDeviceCommons::TEXTURE_TYPE_2D_ARRAY:
			return WGPUTextureViewDimension_2DArray;
		case RenderingDeviceCommons::TEXTURE_TYPE_CUBE:
			return WGPUTextureViewDimension_Cube;
		case RenderingDeviceCommons::TEXTURE_TYPE_CUBE_ARRAY:
			return WGPUTextureViewDimension_CubeArray;
		case RenderingDeviceCommons::TEXTURE_TYPE_3D:
			return WGPUTextureViewDimension_3D;
		default:
			return WGPUTextureViewDimension_2D;
	}
}

// The sample class a texture format serves: integer formats can only be bound
// where the shader declares an integer texture, and the reverse.
static WGPUTextureSampleType _wgpu_format_sample_class(WGPUTextureFormat p_format) {
	switch (p_format) {
		case WGPUTextureFormat_R8Uint:
		case WGPUTextureFormat_RG8Uint:
		case WGPUTextureFormat_RGBA8Uint:
		case WGPUTextureFormat_R16Uint:
		case WGPUTextureFormat_RG16Uint:
		case WGPUTextureFormat_RGBA16Uint:
		case WGPUTextureFormat_R32Uint:
		case WGPUTextureFormat_RG32Uint:
		case WGPUTextureFormat_RGBA32Uint:
		case WGPUTextureFormat_Stencil8:
			return WGPUTextureSampleType_Uint;
		case WGPUTextureFormat_R8Sint:
		case WGPUTextureFormat_RG8Sint:
		case WGPUTextureFormat_RGBA8Sint:
		case WGPUTextureFormat_R16Sint:
		case WGPUTextureFormat_RG16Sint:
		case WGPUTextureFormat_RGBA16Sint:
		case WGPUTextureFormat_R32Sint:
		case WGPUTextureFormat_RG32Sint:
		case WGPUTextureFormat_RGBA32Sint:
			return WGPUTextureSampleType_Sint;
		default:
			return WGPUTextureSampleType_Float;
	}
}

static bool _wgpu_sample_class_matches(WGPUTextureSampleType p_declared, WGPUTextureFormat p_format) {
	const WGPUTextureSampleType cls = _wgpu_format_sample_class(p_format);
	switch (p_declared) {
		case WGPUTextureSampleType_Uint:
			return cls == WGPUTextureSampleType_Uint;
		case WGPUTextureSampleType_Sint:
			return cls == WGPUTextureSampleType_Sint;
		case WGPUTextureSampleType_Float:
		case WGPUTextureSampleType_UnfilterableFloat:
			return cls == WGPUTextureSampleType_Float;
		default:
			return true; // Depth slots follow the depth-specific rules at bind time.
	}
}

static WGPUTextureSampleType _data_format_to_wgpu_sample_type(RenderingDeviceCommons::DataFormat p_format) {
switch (p_format) {
		case RenderingDeviceCommons::DATA_FORMAT_D16_UNORM:
		case RenderingDeviceCommons::DATA_FORMAT_X8_D24_UNORM_PACK32:
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_D24_UNORM_S8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT_S8_UINT:
			return WGPUTextureSampleType_Depth;
		case RenderingDeviceCommons::DATA_FORMAT_R8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_UINT:
			return WGPUTextureSampleType_Uint;
		case RenderingDeviceCommons::DATA_FORMAT_R8_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_SINT:
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_SINT:
			return WGPUTextureSampleType_Sint;
		default:
			return WGPUTextureSampleType_Float;
	}
}

bool RenderingDeviceDriverWebGPU::_decompress_wgsl(const uint8_t *p_code, uint32_t p_size, uint32_t p_flags, uint8_t *r_code, uint32_t p_decoded_size) {
	// Plain containers remain compatible. Bit 8 adds a SHA-256 dictionary
	// reference before the standard Zstd frame; older runtimes reject that frame.
	if (p_flags == 0) {
		ERR_FAIL_COND_V(p_size != p_decoded_size, false);
		memcpy(r_code, p_code, p_size);
		return true;
	}
	if (p_flags == 1) {
		const size_t size = ZSTD_decompress(r_code, p_decoded_size, p_code, p_size);
		return !ZSTD_isError(size) && size == p_decoded_size;
	}
	ERR_FAIL_COND_V_MSG(p_flags != 0x101 || p_size <= 32, false, "GODOT_WEBGPU_SHADER_DICTIONARY_V1: unsupported payload.");
	const String digest = String::hex_encode_buffer(p_code, 32);
	const auto decompress = [&](const ZSTD_DDict *p_dictionary) {
		ZSTD_DCtx *context = ZSTD_createDCtx();
		ERR_FAIL_NULL_V(context, false);
		const size_t size = ZSTD_decompress_usingDDict(context, r_code, p_decoded_size, p_code + 32, p_size - 32, p_dictionary);
		ZSTD_freeDCtx(context);
		return !ZSTD_isError(size) && size == p_decoded_size;
	};
	// Several threads load shaders. The lock is held while decoding, since
	// loading a dictionary may free others.
	{
		RWLockRead lock(shader_dictionary_lock);
		if (shader_dictionaries.has(digest)) {
			return decompress(shader_dictionaries[digest]);
		}
	}
	RWLockWrite lock(shader_dictionary_lock);
	if (!shader_dictionaries.has(digest)) {
		Ref<FileAccess> file = FileAccess::open("res://.godot/webgpu/dictionaries/" + digest + ".zdict", FileAccess::READ);
		ERR_FAIL_COND_V_MSG(file.is_null() || file->get_length() == 0 || file->get_length() > 1048576, false, "GODOT_WEBGPU_SHADER_DICTIONARY_V2: missing or oversized WebGPU shader dictionary.");
		Vector<uint8_t> bytes = file->get_buffer(file->get_length());
		uint8_t hash[32];
		ERR_FAIL_COND_V(CryptoCore::sha256(bytes.ptr(), bytes.size(), hash) != OK, false);
		ERR_FAIL_COND_V_MSG(memcmp(hash, p_code, 32) != 0, false, "WebGPU shader dictionary hash mismatch.");
		// Prepare once rather than rebuilding the dictionary's decoding tables
		// for every stage. Account for the actual allocation, including tables.
		ZSTD_DDict *dictionary = ZSTD_createDDict(bytes.ptr(), bytes.size());
		ERR_FAIL_NULL_V(dictionary, false);
		const uint64_t allocation = ZSTD_sizeof_DDict(dictionary);
		if (shader_dictionaries.size() >= 16 || shader_dictionary_bytes + allocation > 4194304) {
			_clear_shader_dictionaries();
		}
		shader_dictionaries.insert(digest, dictionary);
		shader_dictionary_bytes += allocation;
	}
	return decompress(shader_dictionaries[digest]);
}

void RenderingDeviceDriverWebGPU::_clear_shader_dictionaries() {
	for (const KeyValue<String, ZSTD_DDict *> &entry : shader_dictionaries) {
		ZSTD_freeDDict(entry.value);
	}
	shader_dictionaries.clear();
	shader_dictionary_bytes = 0;
}

RenderingDeviceDriverWebGPU::~RenderingDeviceDriverWebGPU() {
	_clear_shader_dictionaries();
	_free_regional_depth_clear_warm();
	_free_index_arena();
	_free_sampler_bias_buffers();
}

RenderingDeviceDriver::ShaderID RenderingDeviceDriverWebGPU::shader_create_from_container(const Ref<RenderingShaderContainer> &p_shader_container, const Vector<ImmutableSampler> &p_immutable_samplers) {
	// Runs on the thread that loads the shader, several at once: reading the
	// WGSL takes far longer than creating the objects, which only the main
	// thread can do (see _shader_create_objects).
	const ShaderReflection reflection = p_shader_container->get_shader_reflection();

	ShaderInfo *shader = memnew(ShaderInfo);
	shader->name = p_shader_container->shader_name;
	shader->draws_skippable_while_compiling = compiles_in_background(p_shader_container->shader_name.get_data());
	shader->draws_skippable_during_startup = shader->draws_skippable_while_compiling || strncmp(p_shader_container->shader_name.get_data(), "Blit", 4) == 0 || strncmp(p_shader_container->shader_name.get_data(), "Tonemap", 7) == 0;
	// These read a depth attachment through a combined sampler, which WebGPU
	// only admits as an unfilterable binding with a non-filtering sampler.
	// Downsampling reads the depth attachment directly when MSAA is disabled,
	// and a resolved float texture otherwise; its gather/texel-center reads
	// do not need linear filtering. The motion-vector debug view samples one
	// texel per 32-pixel cell from velocity and depth.
	shader->combined_slots_read_depth = shader->name == "CubeToDpShaderRD" || shader->name == "SsEffectsDownsampleShaderRD" || shader->name == "MotionVectorsShaderRD";
	shader->push_constant_size = reflection.push_constant_size;
	shader->fragment_output_mask = reflection.fragment_output_mask;
	bool set0_only_push_constant = false;
	uint32_t native_modules = 0;
	for (const ShaderSpecializationConstant &constant : reflection.specialization_constants) {
		shader->specialization_constant_ids.push_back(constant.constant_id);
	}

	// Declared (group << 32 | binding) pairs per stage, parsed from the WGSL
	// text: the transform removes unused declarations per stage, so this is
	// the exact visibility each binding needs. Bindings no stage declares
	// (e.g. dead-eliminated arrays) get empty visibility and count toward no
	// per-stage limits.
	HashSet<uint64_t> stage_bindings[SHADER_STAGE_MAX];
	// WGSL-declared binding kinds the reflection cannot express: comparison
	// samplers and depth textures need matching layout entry types.
	HashSet<uint64_t> comparison_sampler_bindings;
	HashSet<uint64_t> depth_texture_bindings;
	LocalVector<uint64_t> shadow_atlases;
	LocalVector<Pair<uint64_t, uint64_t>> static_texture_sampler_pairs;
	// Storage texture <format, access> parsed from the WGSL declarations;
	// reflection can lack the format (format-less writeonly GLSL images).
	HashMap<uint64_t, Pair<WGPUTextureFormat, WGPUStorageTextureAccess>> storage_texture_decls;
	// Sampled texture component types parsed from the WGSL (texture_2d<u32>
	// etc.); Tint also converts read-only storage images into sampled
	// textures, so reflection alone cannot type these bindings.
	HashMap<uint64_t, WGPUTextureSampleType> sampled_texture_decls;
	// Texture bindings whose identifier is used in any way other than a
	// direct textureLoad call; float slots never used that way become
	// UnfilterableFloat (see ShaderInfo::load_only_float_bindings).
	HashSet<uint64_t> filter_used_texture_keys;
	// Bindings the WGSL declares as multisampled textures; the layout must
	// carry the multisampled flag.
	HashSet<uint64_t> multisampled_texture_bindings;
	// Storage buffer access parsed from the WGSL: true when any stage
	// declares var<storage, read_write>. Reflection's writable flag is
	// merged across stages, which wrongly makes read-only vertex bindings
	// read-write (invalid with Vertex visibility in WebGPU).
	HashMap<uint64_t, bool> storage_buffer_read_write;

	const RenderingShaderContainerWebGPU *webgpu_container = Object::cast_to<RenderingShaderContainerWebGPU>(p_shader_container.ptr());
	for (int64_t i = 0; i < p_shader_container->shaders.size(); i++) {
		const RenderingShaderContainer::Shader &stage = p_shader_container->shaders[i];
		ShaderInfo::StageCode code;
		code.bytes = stage.code_compressed_bytes;
		code.size = stage.code_decompressed_size;
		code.compression_flags = stage.code_compression_flags;
		WebGPUShaderInterface facts;
		// Devices with the subgroups feature take the stage's native wave-op
		// translation when the bake produced one (same bindings, real wave
		// coherence in the clustered light loop).
		if (device_has_subgroups && webgpu_container != nullptr && i < webgpu_container->native_shaders.size() && webgpu_container->native_shaders[i].code_decompressed_size > 0) {
			const RenderingShaderContainerWebGPU::NativeShader &native = webgpu_container->native_shaders[i];
			code.bytes = native.code_compressed_bytes;
			code.size = native.code_decompressed_size;
			code.compression_flags = native.code_compression_flags;
			native_modules++;
		} else if (native_modules == 0 && webgpu_container != nullptr && i < webgpu_container->interfaces.size()) {
			// Not after a native translation, which its hash does not cover.
			facts = webgpu_container->interfaces[i];
		}
		if (!facts.valid) {
			Vector<uint8_t> wgsl;
			if (!_get_wgsl(code, wgsl)) {
				shader_free(ShaderID(shader));
				ERR_FAIL_V_MSG(ShaderID(), vformat("Failed to decompress WGSL for stage #%d.", i));
			}
			facts = WebGPUShaderInterface::read(wgsl.ptr(), wgsl.size(), stage.shader_stage, shader->source_hash);
		}

		if (facts.uses_f16 && !device_has_shader_f16) {
			// Without the shader-f16 device feature, a module that enables
			// it would be an error object that poisons every frame command
			// buffer it touches. Fail cleanly instead. (Reachable only if
			// the capability report and the baked group selection disagree.)
			shader_free(ShaderID(shader));
			ERR_FAIL_V_MSG(ShaderID(), "Shader requires f16, which the WebGPU device does not have enabled.");
		}
		if (stage.shader_stage == SHADER_STAGE_VERTEX || stage.shader_stage == SHADER_STAGE_FRAGMENT) {
			shader->over_inter_stage_limit = shader->over_inter_stage_limit || facts.inter_stage_values > device_limits.maxInterStageShaderVariables;
		}
		const auto key_of = [&](uint32_t p_index) {
			return ((uint64_t)facts.bindings[p_index].group << 32) | facts.bindings[p_index].binding;
		};
		for (uint32_t b = 0; b < facts.bindings.size(); b++) {
			const WebGPUShaderInterface::Binding &declared = facts.bindings[b];
			const uint32_t flags = declared.flags;
			const uint64_t key = key_of(b);
			stage_bindings[stage.shader_stage].insert(key);
			if (flags & WebGPUShaderInterface::BINDING_MULTISAMPLED) {
				multisampled_texture_bindings.insert(key);
			}
			if (flags & WebGPUShaderInterface::BINDING_STORAGE_BUFFER) {
				const bool *existing = storage_buffer_read_write.getptr(key);
				storage_buffer_read_write.insert(key, (existing != nullptr && *existing) || (flags & WebGPUShaderInterface::BINDING_READ_WRITE));
			}
			if (flags & WebGPUShaderInterface::BINDING_STORAGE_TEXTURE) {
				const WGPUTextureFormat decl_format = _wgsl_storage_format_to_wgpu(declared.storage_format);
				const WGPUStorageTextureAccess decl_access = (flags & WebGPUShaderInterface::BINDING_WRITE_ONLY) ? WGPUStorageTextureAccess_WriteOnly : ((flags & WebGPUShaderInterface::BINDING_READ_WRITE) ? WGPUStorageTextureAccess_ReadWrite : WGPUStorageTextureAccess_ReadOnly);
				if (decl_format != WGPUTextureFormat_Undefined) {
					storage_texture_decls.insert(key, Pair<WGPUTextureFormat, WGPUStorageTextureAccess>(decl_format, decl_access));
					// Tier-gated declarations: the bake ships them for
					// every device (valid WGSL text), but creating the
					// module on a device without the format tier would
					// print a Dawn validation error. Fail the variant
					// cleanly instead - the engine treats a null variant
					// exactly like a bake hole and takes the fallback
					// path its capability probes select anyway.
					if (!_wgpu_storage_decl_supported_by_device(decl_format, decl_access)) {
						print_verbose(vformat("WebGPU: shader '%s' declares storage format/access beyond this device's texture format tiers; variant left empty.", String::utf8(shader->name.get_data())));
						shader_free(ShaderID(shader));
						return ShaderID();
					}
				}
			}
			if (flags & WebGPUShaderInterface::BINDING_COMPARISON_SAMPLER) {
				comparison_sampler_bindings.insert(key);
			}
			if (flags & WebGPUShaderInterface::BINDING_DEPTH_TEXTURE) {
				depth_texture_bindings.insert(key);
			}
			if (flags & WebGPUShaderInterface::BINDING_UINT_TEXTURE) {
				sampled_texture_decls.insert(key, WGPUTextureSampleType_Uint);
			} else if (flags & WebGPUShaderInterface::BINDING_SINT_TEXTURE) {
				sampled_texture_decls.insert(key, WGPUTextureSampleType_Sint);
			} else if (flags & WebGPUShaderInterface::BINDING_FLOAT_TEXTURE) {
				sampled_texture_decls.insert(key, WGPUTextureSampleType_Float);
			}
			if (flags & WebGPUShaderInterface::BINDING_NOT_ONLY_LOADED) {
				filter_used_texture_keys.insert(key);
			}
			if (flags & WebGPUShaderInterface::BINDING_SAMPLES_DEPTH) {
				shader->nonfiltering_samplers.insert(key);
			}
			// The effects that sample the scene's depth buffer through a
			// combined sampler (depth of field, subsurface scattering) call it
			// source_depth.
			if (flags & WebGPUShaderInterface::BINDING_SOURCE_DEPTH) {
				shader->combined_depth_bindings.insert(key);
			}
			if (flags & WebGPUShaderInterface::BINDING_SHADOW_ATLAS) {
				shadow_atlases.push_back(key);
			}
		}
		for (const WebGPUShaderInterface::SampledPair &pair : facts.sampled_pairs) {
			static_texture_sampler_pairs.push_back(Pair<uint64_t, uint64_t>(key_of(pair.texture), key_of(pair.sampler)));
		}
		shader->module_override_ids.resize(shader->module_override_ids.size() + 1);
		for (const uint32_t &id : facts.override_ids) {
			shader->module_override_ids[shader->module_override_ids.size() - 1].insert(id);
		}

		// The module is created the first time a pipeline needs it: each one
		// costs the browser's GPU process about 3.4 MB (360 modules of
		// Glowline's shaders: +1.2 GB), and the engine creates a shader for
		// every variant whether or not anything draws with it.
		shader->stage_code.push_back(code);
		shader->modules.push_back(nullptr);
		shader->module_stages.push_back((ShaderStage)stage.shader_stage);
		shader->source_hash = facts.source_hash;
	}

	// Float texture slots never used with a filtering call become
	// UnfilterableFloat, which additionally admits depth-aspect views (the
	// GI pass texelFetches the raw depth buffer through a plain texture2D).
	for (const KeyValue<uint64_t, WGPUTextureSampleType> &kv : sampled_texture_decls) {
		if (kv.value == WGPUTextureSampleType_Float && !filter_used_texture_keys.has(kv.key)) {
			shader->load_only_float_bindings.insert(kv.key);
		}
	}

	// Depth-format slots: reflection formats plus WGSL texture_depth_*
	// declarations. Samplers statically paired with them must not filter
	// (WebGPU forbids filtering depth textures).
	{
		HashSet<uint64_t> depth_slots;
		for (const uint64_t &e : depth_texture_bindings) {
			depth_slots.insert(e);
		}
		for (int64_t set_index = 0; set_index < reflection.uniform_sets.size(); set_index++) {
			uint32_t depth_scan_combined = 0;
			for (const ShaderUniform &uniform : reflection.uniform_sets[set_index]) {
				const uint32_t remapped = uniform.binding + depth_scan_combined;
				const bool is_depth_format = uniform.texture_format == DATA_FORMAT_D16_UNORM || uniform.texture_format == DATA_FORMAT_X8_D24_UNORM_PACK32 || uniform.texture_format == DATA_FORMAT_D32_SFLOAT;
				if (is_depth_format && (uniform.type == UNIFORM_TYPE_TEXTURE || uniform.type == UNIFORM_TYPE_SAMPLER_WITH_TEXTURE)) {
					depth_slots.insert(((uint64_t)set_index << 32) | remapped);
				}
				if (uniform.type == UNIFORM_TYPE_SAMPLER_WITH_TEXTURE) {
					depth_scan_combined++;
				}
			}
		}
		// Volumetric fog reads the shadow atlases without a comparison, so
		// nothing in its WGSL says they are depth textures.
		for (const uint64_t &slot : shadow_atlases) {
			if (!depth_texture_bindings.has(slot)) {
				depth_slots.insert(slot);
				shader->load_only_float_bindings.insert(slot);
			}
		}
		for (const Pair<uint64_t, uint64_t> &pair : static_texture_sampler_pairs) {
			if (depth_slots.has(pair.first)) {
				shader->nonfiltering_samplers.insert(pair.second);
			}
		}
		for (const uint64_t &e : depth_slots) {
			shader->depth_declared_bindings.insert(e);
		}
		for (const uint64_t &e : comparison_sampler_bindings) {
			shader->comparison_declared_bindings.insert(e);
		}
	}

	// Visibility from the per-stage WGSL declarations collected above.
	auto binding_visibility = [&](uint32_t p_group, uint32_t p_binding) -> WGPUShaderStage {
		WGPUShaderStage visibility = WGPUShaderStage_None;
		const uint64_t key = ((uint64_t)p_group << 32) | p_binding;
		for (uint32_t stage_index = 0; stage_index < shader->module_stages.size(); stage_index++) {
			if (!stage_bindings[shader->module_stages[stage_index]].has(key)) {
				continue;
			}
			switch (shader->module_stages[stage_index]) {
				case SHADER_STAGE_VERTEX:
					visibility |= WGPUShaderStage_Vertex;
					break;
				case SHADER_STAGE_FRAGMENT:
					visibility |= WGPUShaderStage_Fragment;
					break;
				case SHADER_STAGE_COMPUTE:
					visibility |= WGPUShaderStage_Compute;
					break;
				default:
					break;
			}
		}
		return visibility;
	};

	// Per-stage sampler/texture budgets are summed across the whole pipeline
	// layout; ubershaders can exceed them in the vertex stage (dynamic
	// branching keeps every declaration alive). Cap vertex visibility at the
	// device budget: vertex-stage material sampling is exceedingly rare, and
	// an over-budget layout would poison every frame command buffer that
	// binds it.
	uint32_t vertex_samplers_used = 0;
	uint32_t vertex_textures_used = 0;
	auto cap_vertex_budget = [&](WGPUBindGroupLayoutEntry &p_entry) {
		if ((p_entry.visibility & WGPUShaderStage_Vertex) == 0) {
			return;
		}
		if (p_entry.sampler.type != WGPUSamplerBindingType_BindingNotUsed) {
			if (vertex_samplers_used >= device_limits.maxSamplersPerShaderStage) {
				p_entry.visibility &= ~WGPUShaderStage_Vertex;
				return;
			}
			vertex_samplers_used++;
		}
		if (p_entry.texture.sampleType != WGPUTextureSampleType_BindingNotUsed) {
			if (vertex_textures_used >= device_limits.maxSampledTexturesPerShaderStage) {
				p_entry.visibility &= ~WGPUShaderStage_Vertex;
				return;
			}
			vertex_textures_used++;
		}
	};

	// Per-stage binding budgets are summed across the whole pipeline layout.
	// Tally the REAL entries (their visibility is the per-stage WGSL usage the
	// layouts bind with) and fail before creating a layout that would exceed a
	// device limit: Dawn would hand back an error object that poisons every
	// frame binding it, whereas a null shader is handled by the engine.
	struct StageBudget {
		uint32_t samplers = 0;
		uint32_t textures = 0;
		uint32_t storage_textures = 0;
		uint32_t storage_buffers = 0;
		uint32_t uniform_buffers = 0;
		uint32_t material_textures = 0;
	};
	// The material's own maps live in this set (MATERIAL_UNIFORM_SET in the
	// renderers). Naming their share turns an engine limit into something the
	// person who authored the material can act on.
	const int64_t MATERIAL_UNIFORM_SET = 3;
	StageBudget budgets[3];
	const WGPUShaderStage budget_stage_bits[3] = { WGPUShaderStage_Vertex, WGPUShaderStage_Fragment, WGPUShaderStage_Compute };
	const char *budget_stage_names[3] = { "vertex", "fragment", "compute" };
	auto check_budget = [&](const LocalVector<WGPUBindGroupLayoutEntry> &p_entries, int64_t p_set_index) -> String {
		for (const WGPUBindGroupLayoutEntry &e : p_entries) {
			for (uint32_t st = 0; st < 3; st++) {
				if ((e.visibility & budget_stage_bits[st]) == 0) {
					continue;
				}
				if (e.sampler.type != WGPUSamplerBindingType_BindingNotUsed) {
					budgets[st].samplers++;
				} else if (e.texture.sampleType != WGPUTextureSampleType_BindingNotUsed) {
					budgets[st].textures++;
					if (p_set_index == MATERIAL_UNIFORM_SET) {
						budgets[st].material_textures++;
					}
				} else if (e.storageTexture.access != WGPUStorageTextureAccess_BindingNotUsed) {
					budgets[st].storage_textures++;
				} else if (e.buffer.type == WGPUBufferBindingType_Uniform) {
					budgets[st].uniform_buffers++;
				} else if (e.buffer.type != WGPUBufferBindingType_BindingNotUsed) {
					budgets[st].storage_buffers++;
				}
			}
		}
		for (uint32_t st = 0; st < 3; st++) {
			const StageBudget &b = budgets[st];
			if (b.samplers > device_limits.maxSamplersPerShaderStage || b.textures > device_limits.maxSampledTexturesPerShaderStage || b.storage_textures > device_limits.maxStorageTexturesPerShaderStage || b.storage_buffers > device_limits.maxStorageBuffersPerShaderStage || b.uniform_buffers > device_limits.maxUniformBuffersPerShaderStage) {
				String hint;
				if (b.textures > device_limits.maxSampledTexturesPerShaderStage && b.material_textures > 0) {
					// Packing is the standard fix and Godot already ships the
					// material for it, so say so rather than leaving the author
					// to guess which of their maps is the expensive one.
					hint = vformat(" %d of those textures are this material's own maps: an ORMMaterial3D packs occlusion, roughness and metallic into one texture and frees two bindings, and unused maps can be disabled on the material.", b.material_textures);
				}
				return vformat("Shader '%s' exceeds this device's per-stage binding limits at set %d (%s stage: %d samplers, %d textures, %d storage textures, %d storage buffers, %d uniform buffers; limits %d/%d/%d/%d/%d).%s", String(shader->name.get_data()), p_set_index, budget_stage_names[st], b.samplers, b.textures, b.storage_textures, b.storage_buffers, b.uniform_buffers, device_limits.maxSamplersPerShaderStage, device_limits.maxSampledTexturesPerShaderStage, device_limits.maxStorageTexturesPerShaderStage, device_limits.maxStorageBuffersPerShaderStage, device_limits.maxUniformBuffersPerShaderStage, hint);
			}
		}
		return String();
	};

	// Bind group layouts. Binding numbers follow the fixed remaps described in
	// rendering_shader_container_webgpu.h: combined image samplers shift later
	// bindings up and add a sampler right after their texture, and push
	// constants live in a reserved uniform buffer binding.
	LocalVector<LocalVector<WGPUBindGroupLayoutEntry>> layouts;
	layouts.resize(reflection.uniform_sets.size());
	for (int64_t set_index = 0; set_index < reflection.uniform_sets.size(); set_index++) {
		LocalVector<WGPUBindGroupLayoutEntry> &entries = layouts[set_index];
		uint32_t combined_before = 0;
		for (const ShaderUniform &uniform : reflection.uniform_sets[set_index]) {
			const uint32_t remapped_binding = uniform.binding + combined_before;
			WGPUBindGroupLayoutEntry entry = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
			entry.binding = remapped_binding;
			entry.visibility = binding_visibility((uint32_t)set_index, remapped_binding);
			if (uniform.length > 1 && (uniform.type == UNIFORM_TYPE_TEXTURE || uniform.type == UNIFORM_TYPE_IMAGE || uniform.type == UNIFORM_TYPE_SAMPLER)) {
				// Arrayed handles fan out to one binding per element (see
				// ARRAY_BINDING_BASE). The module may not reference them (the
				// shader transform removes unused declarations); WebGPU allows
				// layouts to declare bindings the shader does not use.
				if ((uint32_t)uniform.length > RenderingShaderContainerWebGPU::ARRAY_BINDING_STRIDE) {
					shader_free(ShaderID(shader));
					ERR_FAIL_V_MSG(ShaderID(), vformat("Arrayed uniform at set %d binding %d has %d elements; the WebGPU driver supports at most %d.", (int)set_index, uniform.binding, uniform.length, RenderingShaderContainerWebGPU::ARRAY_BINDING_STRIDE));
				}
				bool wgsl_flattened = false;
				{
					const uint64_t plain_key = ((uint64_t)set_index << 32) | remapped_binding;
					const uint64_t fanned_key = ((uint64_t)set_index << 32) | (RenderingShaderContainerWebGPU::ARRAY_BINDING_BASE + uniform.binding * RenderingShaderContainerWebGPU::ARRAY_BINDING_STRIDE);
					bool plain_declared = false;
					bool fanned_declared = false;
					for (uint32_t stage = 0; stage < SHADER_STAGE_MAX; stage++) {
						plain_declared = plain_declared || stage_bindings[stage].has(plain_key);
						fanned_declared = fanned_declared || stage_bindings[stage].has(fanned_key);
					}
					// No fanned declarations = either the bake-time truncation
					// pass collapsed the array (plain declared) or the array
					// is fully dead-eliminated; both use the single-binding
					// representation (fanning a dead array can push bindings
					// past maxBindingsPerBindGroup, e.g. the GI shader's
					// arrays at high binding indices).
					wgsl_flattened = !fanned_declared;
					(void)plain_declared;
				}
				if (wgsl_flattened) {
					// The bake-time flatten pass collapsed the array to one
					// handle at the original binding.
					shader->flattened_array_bindings.insert(((uint64_t)set_index << 32) | remapped_binding);
					WGPUBindGroupLayoutEntry single_entry = entry;
					single_entry.binding = remapped_binding;
					single_entry.visibility = binding_visibility((uint32_t)set_index, remapped_binding);
					if (uniform.type == UNIFORM_TYPE_SAMPLER) {
						single_entry.sampler.type = WGPUSamplerBindingType_Filtering;
					} else if (uniform.type == UNIFORM_TYPE_TEXTURE) {
						// The WGSL declaration types the binding (integer
						// textures such as SDFGI's packed radiance); reflection
						// only knows the format for storage images.
						const WGPUTextureSampleType *sampled_decl = sampled_texture_decls.getptr(((uint64_t)set_index << 32) | remapped_binding);
						single_entry.texture.sampleType = depth_texture_bindings.has(((uint64_t)set_index << 32) | remapped_binding) ? WGPUTextureSampleType_Depth : (sampled_decl != nullptr ? *sampled_decl : _data_format_to_wgpu_sample_type(uniform.texture_format));
						single_entry.texture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
						shader->texture_slot_types.insert(((uint64_t)set_index << 32) | remapped_binding, ShaderInfo::TextureSlotType{ single_entry.texture.sampleType, single_entry.texture.viewDimension });
					} else {
						const Pair<WGPUTextureFormat, WGPUStorageTextureAccess> *decl = storage_texture_decls.getptr(((uint64_t)set_index << 32) | remapped_binding);
						single_entry.storageTexture.access = decl != nullptr ? decl->second : (uniform.writable ? WGPUStorageTextureAccess_ReadWrite : WGPUStorageTextureAccess_ReadOnly);
						// Storage textures are created with the substituted format
						// (see texture_create); the layout has to agree, or the
						// binding is both a format mismatch and - for formats that
						// are not storage-capable at all - invalid on its own.
						const WGPUTextureFormat sf = decl != nullptr ? decl->first : _data_format_to_wgpu(uniform.texture_format);
						single_entry.storageTexture.format = _wgpu_storage_substitute(sf != WGPUTextureFormat_Undefined ? sf : WGPUTextureFormat_RGBA8Unorm);
						single_entry.storageTexture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
					}
					entries.push_back(single_entry);
					continue;
				}
				for (uint32_t element = 0; element < (uint32_t)uniform.length; element++) {
					WGPUBindGroupLayoutEntry element_entry = entry;
					element_entry.binding = RenderingShaderContainerWebGPU::ARRAY_BINDING_BASE + uniform.binding * RenderingShaderContainerWebGPU::ARRAY_BINDING_STRIDE + element;
					element_entry.visibility = binding_visibility((uint32_t)set_index, element_entry.binding);
					if (uniform.type == UNIFORM_TYPE_SAMPLER) {
						element_entry.sampler.type = comparison_sampler_bindings.has(((uint64_t)set_index << 32) | element_entry.binding) ? WGPUSamplerBindingType_Comparison : (shader->nonfiltering_samplers.has(((uint64_t)set_index << 32) | element_entry.binding) ? WGPUSamplerBindingType_NonFiltering : WGPUSamplerBindingType_Filtering);
					} else if (uniform.type == UNIFORM_TYPE_TEXTURE) {
						const WGPUTextureSampleType *sampled_decl = sampled_texture_decls.getptr(((uint64_t)set_index << 32) | element_entry.binding);
						element_entry.texture.sampleType = depth_texture_bindings.has(((uint64_t)set_index << 32) | element_entry.binding) ? WGPUTextureSampleType_Depth : (sampled_decl != nullptr ? *sampled_decl : _data_format_to_wgpu_sample_type(uniform.texture_format));
						element_entry.texture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
						shader->texture_slot_types.insert(((uint64_t)set_index << 32) | element_entry.binding, ShaderInfo::TextureSlotType{ element_entry.texture.sampleType, element_entry.texture.viewDimension });
					} else {
						const Pair<WGPUTextureFormat, WGPUStorageTextureAccess> *decl = storage_texture_decls.getptr(((uint64_t)set_index << 32) | element_entry.binding);
						element_entry.storageTexture.access = decl != nullptr ? decl->second : (uniform.writable ? WGPUStorageTextureAccess_ReadWrite : WGPUStorageTextureAccess_ReadOnly);
						const WGPUTextureFormat ef = decl != nullptr ? decl->first : _data_format_to_wgpu(uniform.texture_format);
						element_entry.storageTexture.format = _wgpu_storage_substitute(ef != WGPUTextureFormat_Undefined ? ef : WGPUTextureFormat_RGBA8Unorm);
						element_entry.storageTexture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
					}
					entries.push_back(element_entry);
				}
				continue;
			}
			switch (uniform.type) {
				case UNIFORM_TYPE_SAMPLER:
					entry.sampler.type = comparison_sampler_bindings.has(((uint64_t)set_index << 32) | entry.binding) ? WGPUSamplerBindingType_Comparison : (shader->nonfiltering_samplers.has(((uint64_t)set_index << 32) | entry.binding) ? WGPUSamplerBindingType_NonFiltering : WGPUSamplerBindingType_Filtering);
					break;
				case UNIFORM_TYPE_TEXTURE:
				case UNIFORM_TYPE_INPUT_ATTACHMENT: {
					const WGPUTextureSampleType *sampled_decl = sampled_texture_decls.getptr(((uint64_t)set_index << 32) | entry.binding);
					entry.texture.sampleType = depth_texture_bindings.has(((uint64_t)set_index << 32) | entry.binding) ? WGPUTextureSampleType_Depth : (sampled_decl != nullptr ? *sampled_decl : _data_format_to_wgpu_sample_type(uniform.texture_format));
					entry.texture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
					entry.texture.multisampled = multisampled_texture_bindings.has(((uint64_t)set_index << 32) | entry.binding);
					if (entry.texture.multisampled && entry.texture.sampleType == WGPUTextureSampleType_Float) {
						// Multisampled bindings cannot be filterable.
						entry.texture.sampleType = WGPUTextureSampleType_UnfilterableFloat;
					}
					if (entry.texture.sampleType == WGPUTextureSampleType_Float && shader->load_only_float_bindings.has(((uint64_t)set_index << 32) | entry.binding)) {
						// textureLoad-only slot: unfilterable also admits
						// depth-aspect views (all float formats stay valid).
						entry.texture.sampleType = WGPUTextureSampleType_UnfilterableFloat;
					}
					shader->texture_slot_types.insert(((uint64_t)set_index << 32) | entry.binding, ShaderInfo::TextureSlotType{ entry.texture.sampleType, entry.texture.viewDimension });
				} break;
				case UNIFORM_TYPE_IMAGE: {
					// Tint converts read-only storage images into sampled
					// textures (textureLoad); the layout must match the WGSL.
					const WGPUTextureSampleType *sampled_decl = sampled_texture_decls.getptr(((uint64_t)set_index << 32) | entry.binding);
					if (sampled_decl != nullptr && !storage_texture_decls.has(((uint64_t)set_index << 32) | entry.binding)) {
						entry.texture.sampleType = *sampled_decl;
						entry.texture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
						break;
					}
					// The WGSL declaration is authoritative for both format
					// (reflection can lack it for format-less writeonly GLSL
					// images) and access mode. A binding absent from every
					// stage's WGSL (dead-eliminated) whose reflected format
					// cannot be used for storage gets a self-consistent
					// placeholder (r32float read + a substitute texture at
					// bind time) so the layout stays valid.
					const Pair<WGPUTextureFormat, WGPUStorageTextureAccess> *decl = storage_texture_decls.getptr(((uint64_t)set_index << 32) | entry.binding);
					WGPUTextureFormat storage_format = _wgpu_storage_substitute(decl != nullptr ? decl->first : _data_format_to_wgpu(uniform.texture_format));
					if (decl == nullptr && (!_wgpu_format_supports_storage(storage_format, device_has_texture_formats_tier1) || (uniform.writable == 0 && storage_format != WGPUTextureFormat_R32Float && storage_format != WGPUTextureFormat_R32Uint && storage_format != WGPUTextureFormat_R32Sint))) {
						shader->dead_storage_bindings.insert(((uint64_t)set_index << 32) | entry.binding);
						entry.storageTexture.access = WGPUStorageTextureAccess_ReadOnly;
						entry.storageTexture.format = WGPUTextureFormat_R32Float;
						entry.storageTexture.viewDimension = WGPUTextureViewDimension_2D;
						break;
					}
					const bool rw_ok = storage_format == WGPUTextureFormat_R32Float || storage_format == WGPUTextureFormat_R32Uint || storage_format == WGPUTextureFormat_R32Sint;
					entry.storageTexture.access = decl != nullptr ? decl->second : (uniform.writable ? (rw_ok ? WGPUStorageTextureAccess_ReadWrite : WGPUStorageTextureAccess_WriteOnly) : WGPUStorageTextureAccess_ReadOnly);
					entry.storageTexture.format = storage_format != WGPUTextureFormat_Undefined ? storage_format : WGPUTextureFormat_RGBA8Unorm;
					entry.storageTexture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
				} break;
				case UNIFORM_TYPE_UNIFORM_BUFFER:
					entry.buffer.type = WGPUBufferBindingType_Uniform;
					break;
				case UNIFORM_TYPE_UNIFORM_BUFFER_DYNAMIC:
					entry.buffer.type = WGPUBufferBindingType_Uniform;
					entry.buffer.hasDynamicOffset = true;
					break;
				case UNIFORM_TYPE_STORAGE_BUFFER_DYNAMIC: {
					// No WGSL declaration in any stage = dead-eliminated
					// binding; ReadOnly keeps the layout valid everywhere.
					const bool *rw = storage_buffer_read_write.getptr(((uint64_t)set_index << 32) | entry.binding);
					entry.buffer.type = (rw != nullptr && *rw) ? WGPUBufferBindingType_Storage : WGPUBufferBindingType_ReadOnlyStorage;
					entry.buffer.hasDynamicOffset = true;
				} break;
				case UNIFORM_TYPE_TEXTURE_BUFFER:
				case UNIFORM_TYPE_SAMPLER_WITH_TEXTURE_BUFFER:
				case UNIFORM_TYPE_IMAGE_BUFFER:
					// Texel buffers have no WGSL equivalent; the transform
					// removes their (unused) declarations from the modules,
					// so a placeholder storage binding keeps layouts and
					// bind groups consistent.
					entry.buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
					break;
				case UNIFORM_TYPE_STORAGE_BUFFER: {
					// No WGSL declaration in any stage = dead-eliminated
					// binding; ReadOnly keeps the layout valid everywhere.
					const bool *rw = storage_buffer_read_write.getptr(((uint64_t)set_index << 32) | entry.binding);
					entry.buffer.type = (rw != nullptr && *rw) ? WGPUBufferBindingType_Storage : WGPUBufferBindingType_ReadOnlyStorage;
				} break;
				case UNIFORM_TYPE_SAMPLER_WITH_TEXTURE: {
					const WGPUTextureSampleType *combined_decl = sampled_texture_decls.getptr(((uint64_t)set_index << 32) | entry.binding);
					entry.texture.sampleType = depth_texture_bindings.has(((uint64_t)set_index << 32) | entry.binding) ? WGPUTextureSampleType_Depth : (combined_decl != nullptr ? *combined_decl : _data_format_to_wgpu_sample_type(uniform.texture_format));
					entry.texture.viewDimension = _texture_type_to_wgpu_view_dimension(uniform.texture_type);
					entry.texture.multisampled = multisampled_texture_bindings.has(((uint64_t)set_index << 32) | entry.binding);
					if (entry.texture.multisampled && entry.texture.sampleType == WGPUTextureSampleType_Float) {
						// Multisampled bindings cannot be filterable.
						entry.texture.sampleType = WGPUTextureSampleType_UnfilterableFloat;
					}
					if (entry.texture.sampleType == WGPUTextureSampleType_Float && shader->load_only_float_bindings.has(((uint64_t)set_index << 32) | entry.binding)) {
						// textureLoad-only slot: unfilterable also admits
						// depth-aspect views (all float formats stay valid).
						entry.texture.sampleType = WGPUTextureSampleType_UnfilterableFloat;
					}
					const bool reads_depth = shader->combined_slot_reads_depth((uint32_t)set_index, entry.binding);
					if (entry.texture.sampleType == WGPUTextureSampleType_Float && reads_depth) {
						entry.texture.sampleType = WGPUTextureSampleType_UnfilterableFloat;
					}
					cap_vertex_budget(entry);
					entries.push_back(entry);
						WGPUBindGroupLayoutEntry sampler_entry = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
					sampler_entry.binding = remapped_binding + 1;
					sampler_entry.visibility = binding_visibility((uint32_t)set_index, remapped_binding + 1);
					sampler_entry.sampler.type = comparison_sampler_bindings.has(((uint64_t)set_index << 32) | sampler_entry.binding) ? WGPUSamplerBindingType_Comparison : (reads_depth ? WGPUSamplerBindingType_NonFiltering : WGPUSamplerBindingType_Filtering);
						cap_vertex_budget(sampler_entry);
					entries.push_back(sampler_entry);
					combined_before++;
					continue;
				}
				default:
					shader_free(ShaderID(shader));
					ERR_FAIL_V_MSG(ShaderID(), vformat("Unsupported uniform type %d in set %d binding %d on the WebGPU driver.", uniform.type, set_index, uniform.binding));
			}
			cap_vertex_budget(entry);
			entries.push_back(entry);
		}

		if (shader->push_constant_size > 0 && (uint32_t)set_index == RenderingShaderContainerWebGPU::PUSH_CONSTANT_GROUP) {
			set0_only_push_constant = entries.is_empty();
			WGPUBindGroupLayoutEntry pc_entry = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
			pc_entry.binding = RenderingShaderContainerWebGPU::PUSH_CONSTANT_BINDING;
			pc_entry.visibility = binding_visibility(RenderingShaderContainerWebGPU::PUSH_CONSTANT_GROUP, RenderingShaderContainerWebGPU::PUSH_CONSTANT_BINDING);
			pc_entry.buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
			pc_entry.buffer.hasDynamicOffset = true;
			entries.push_back(pc_entry);
		}

		if ((uint32_t)set_index == RenderingShaderContainerWebGPU::SAMPLER_BIAS_GROUP) {
			const WGPUShaderStage bias_visibility = binding_visibility(RenderingShaderContainerWebGPU::SAMPLER_BIAS_GROUP, RenderingShaderContainerWebGPU::SAMPLER_BIAS_BINDING);
			if (bias_visibility != WGPUShaderStage_None) {
				WGPUBindGroupLayoutEntry bias_entry = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
				bias_entry.binding = RenderingShaderContainerWebGPU::SAMPLER_BIAS_BINDING;
				bias_entry.visibility = bias_visibility;
				bias_entry.buffer.type = WGPUBufferBindingType_Uniform;
				entries.push_back(bias_entry);
			}
		}

		{
			const String over = check_budget(entries, set_index);
			if (!over.is_empty()) {
				shader_free(ShaderID(shader));
				ERR_FAIL_V_MSG(ShaderID(), over);
			}
		}
	}

	// A push-constant-only shader with no set 0 still needs the reserved binding.
	if (shader->push_constant_size > 0 && layouts.is_empty()) {
		set0_only_push_constant = true;
		WGPUBindGroupLayoutEntry pc_entry = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
		pc_entry.binding = RenderingShaderContainerWebGPU::PUSH_CONSTANT_BINDING;
		pc_entry.visibility = binding_visibility(RenderingShaderContainerWebGPU::PUSH_CONSTANT_GROUP, RenderingShaderContainerWebGPU::PUSH_CONSTANT_BINDING);
		pc_entry.buffer.type = WGPUBufferBindingType_ReadOnlyStorage;
		pc_entry.buffer.hasDynamicOffset = true;
		layouts.resize(1);
		layouts[0].push_back(pc_entry);
		const String over = check_budget(layouts[0], 0);
		if (!over.is_empty()) {
			shader_free(ShaderID(shader));
			ERR_FAIL_V_MSG(ShaderID(), over);
		}
	}

	return _shader_create_objects(shader, layouts, set0_only_push_constant, native_modules);
}

WGPUBindGroupLayout RenderingDeviceDriverWebGPU::_acquire_bind_group_layout(const ShaderInfo *p_shader, uint32_t p_set_index, const LocalVector<WGPUBindGroupLayoutEntry> &p_entries) {
	// The variants of a shader mostly have the same layouts. Uniform sets keep
	// one bind group per layout, and what goes into it also depends on how the
	// shader uses each binding (see _uniform_set_build), so only shaders that
	// agree on that share one. The name keeps the label right.
	LayoutKey key;
	key.words.push_back(hash_djb2_buffer((const uint8_t *)p_shader->name.get_data(), p_shader->name.length()));
	key.words.push_back(p_set_index);
	key.words.push_back(p_shader->combined_slots_read_depth ? 1 : 0);
	for (const WGPUBindGroupLayoutEntry &entry : p_entries) {
		const uint64_t slot = ((uint64_t)p_set_index << 32) | entry.binding;
		uint32_t use = 0;
		uint32_t bit = 1;
		for (const HashSet<uint64_t> *slots : { &p_shader->nonfiltering_samplers, &p_shader->depth_declared_bindings, &p_shader->load_only_float_bindings, &p_shader->combined_depth_bindings, &p_shader->flattened_array_bindings, &p_shader->comparison_declared_bindings, &p_shader->dead_storage_bindings }) {
			use |= slots->has(slot) ? bit : 0;
			bit <<= 1;
		}
		for (const uint32_t &word : { entry.binding, (uint32_t)entry.visibility, use, (uint32_t)entry.buffer.type, (uint32_t)entry.buffer.hasDynamicOffset, (uint32_t)entry.buffer.minBindingSize, (uint32_t)entry.sampler.type, (uint32_t)entry.texture.sampleType, (uint32_t)entry.texture.viewDimension, (uint32_t)entry.texture.multisampled, (uint32_t)entry.storageTexture.access, (uint32_t)entry.storageTexture.format, (uint32_t)entry.storageTexture.viewDimension }) {
			key.words.push_back(word);
		}
	}
	WGPUBindGroupLayout layout = bind_group_layout_cache.acquire(key);
	if (layout == nullptr) {
		WGPUBindGroupLayoutDescriptor layout_desc = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
		layout_desc.label = { p_shader->name.get_data(), WGPU_STRLEN };
		layout_desc.entryCount = p_entries.size();
		layout_desc.entries = p_entries.ptr();
		layout = wgpuDeviceCreateBindGroupLayout(device, &layout_desc);
		if (layout != nullptr) {
			bind_group_layout_cache.add(key, layout);
		}
	}
	return layout;
}

WGPUPipelineLayout RenderingDeviceDriverWebGPU::_acquire_pipeline_layout(const LocalVector<WGPUBindGroupLayout> &p_layouts) {
	// Every shader using a pipeline layout also holds its bind group layouts,
	// so none of these handles can be reused while the key is in the cache.
	LayoutKey key;
	for (const WGPUBindGroupLayout &layout : p_layouts) {
		key.words.push_back((uint32_t)(uintptr_t)layout);
	}
	WGPUPipelineLayout pipeline_layout = pipeline_layout_cache.acquire(key);
	if (pipeline_layout == nullptr) {
		WGPUPipelineLayoutDescriptor pipeline_layout_desc = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
		pipeline_layout_desc.bindGroupLayoutCount = p_layouts.size();
		pipeline_layout_desc.bindGroupLayouts = p_layouts.ptr();
		pipeline_layout = wgpuDeviceCreatePipelineLayout(device, &pipeline_layout_desc);
		if (pipeline_layout != nullptr) {
			pipeline_layout_cache.add(key, pipeline_layout);
		}
	}
	return pipeline_layout;
}

RenderingDeviceDriver::ShaderID RenderingDeviceDriverWebGPU::_shader_create_objects(ShaderInfo *shader, const LocalVector<LocalVector<WGPUBindGroupLayoutEntry>> &p_layouts, bool p_set0_only_push_constant, uint32_t p_native_modules) {
	WEBGPU_MAIN_THREAD_GUARD(_shader_create_objects(shader, p_layouts, p_set0_only_push_constant, p_native_modules));
	perf.native_subgroup_modules += p_native_modules;
	for (uint32_t set_index = 0; set_index < p_layouts.size(); set_index++) {
		const LocalVector<WGPUBindGroupLayoutEntry> &entries = p_layouts[set_index];
		WGPUBindGroupLayout layout = _acquire_bind_group_layout(shader, set_index, entries);
		if (layout == nullptr) {
			shader_free(ShaderID(shader));
			ERR_FAIL_V_MSG(ShaderID(), vformat("Failed to create a bind group layout for set %d.", set_index));
		}
		shader->bind_group_layouts.push_back(layout);
		shader->layout_bindings.resize(shader->layout_bindings.size() + 1);
		for (const WGPUBindGroupLayoutEntry &recorded_entry : entries) {
			shader->layout_bindings[shader->layout_bindings.size() - 1].insert(recorded_entry.binding);
		}
	}

	for (uint32_t i = 0; i < shader->layout_bindings.size() && i < 32; i++) {
		if (shader->layout_bindings[i].has(uint32_t(RenderingShaderContainerWebGPU::PUSH_CONSTANT_BINDING))) {
			shader->push_constant_set_mask |= 1u << i;
		}
	}

	// Set 0 with nothing but the reserved binding never gets a
	// uniform_set_create call; give the shader a ready-made bind group.
	if (p_set0_only_push_constant) {
		shader->push_constant_bind_group = _shader_build_push_constant_bind_group(shader);
		shader->push_constant_bind_group_epoch = push_constant_epoch;
		if (shader->push_constant_bind_group == nullptr) {
			shader_free(ShaderID(shader));
			ERR_FAIL_V_MSG(ShaderID(), "Failed to create the push-constant bind group.");
		}
	}

	shader->pipeline_layout = _acquire_pipeline_layout(shader->bind_group_layouts);
	if (shader->pipeline_layout == nullptr) {
		shader_free(ShaderID(shader));
		ERR_FAIL_V_MSG(ShaderID(), "Failed to create the pipeline layout.");
	}
	if (!use_lazy_modules && !_ensure_shader_modules(shader)) {
		shader_free(ShaderID(shader));
		return ShaderID();
	}
	_precompile_recorded(shader);
	return ShaderID(shader);
}

void RenderingDeviceDriverWebGPU::shader_free(ShaderID p_shader) {
	WEBGPU_MAIN_THREAD_GUARD(shader_free(p_shader));
	perf.bundle_shader_invalidations++;
	resource_epoch++; // Invalidates cached render bundles (see BundleCacheEntry).
	ShaderInfo *shader = (ShaderInfo *)p_shader.id;
	for (uint32_t i = 0; i < precompile_queue.size();) {
		if (precompile_queue[i].shader == shader) {
			precompile_queue.remove_at(i);
		} else {
			i++;
		}
	}
	g_precompiles_queued = precompile_queue.size();
	shader_destroy_modules(p_shader);
	if (shader->pipeline_layout != nullptr && pipeline_layout_cache.release(shader->pipeline_layout)) {
		wgpuPipelineLayoutRelease(shader->pipeline_layout);
	}
	for (WGPUBindGroupLayout layout : shader->bind_group_layouts) {
		if (bind_group_layout_cache.release(layout)) {
			_uniform_sets_drop_layout(layout);
			wgpuBindGroupLayoutRelease(layout);
		}
	}
	if (shader->push_constant_bind_group != nullptr) {
		_release_group(shader->push_constant_bind_group);
	}
	memdelete(shader);
}

void RenderingDeviceDriverWebGPU::shader_destroy_modules(ShaderID p_shader) {
	WEBGPU_MAIN_THREAD_GUARD(shader_destroy_modules(p_shader));
	ShaderInfo *shader = (ShaderInfo *)p_shader.id;
	// Pipelines are built when first bound, which can come after this: the
	// modules are released and recreated from the kept WGSL if needed.
	for (WGPUShaderModule &module : shader->modules) {
		if (module != nullptr) {
			wgpuShaderModuleRelease(module);
			module = nullptr;
		}
	}
	shader->modules_created = false;
}

/*******************/
/**** PIPELINES ****/
/*******************/



static const char *SHADER_ENTRY_POINT = "main"; // Tint keeps the SPIR-V entry point name.

static bool _is_depth_stencil_format(RenderingDeviceCommons::DataFormat p_format) {
	switch (p_format) {
		case RenderingDeviceCommons::DATA_FORMAT_D16_UNORM:
		case RenderingDeviceCommons::DATA_FORMAT_X8_D24_UNORM_PACK32:
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT:
		case RenderingDeviceCommons::DATA_FORMAT_S8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_D16_UNORM_S8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_D24_UNORM_S8_UINT:
		case RenderingDeviceCommons::DATA_FORMAT_D32_SFLOAT_S8_UINT:
			return true;
		default:
			return false;
	}
}

static WGPUBlendFactor _blend_factor_to_wgpu(RenderingDeviceCommons::BlendFactor p_factor) {
	switch (p_factor) {
		case RenderingDeviceCommons::BLEND_FACTOR_ZERO:
			return WGPUBlendFactor_Zero;
		case RenderingDeviceCommons::BLEND_FACTOR_ONE:
			return WGPUBlendFactor_One;
		case RenderingDeviceCommons::BLEND_FACTOR_SRC_COLOR:
			return WGPUBlendFactor_Src;
		case RenderingDeviceCommons::BLEND_FACTOR_ONE_MINUS_SRC_COLOR:
			return WGPUBlendFactor_OneMinusSrc;
		case RenderingDeviceCommons::BLEND_FACTOR_DST_COLOR:
			return WGPUBlendFactor_Dst;
		case RenderingDeviceCommons::BLEND_FACTOR_ONE_MINUS_DST_COLOR:
			return WGPUBlendFactor_OneMinusDst;
		case RenderingDeviceCommons::BLEND_FACTOR_SRC_ALPHA:
			return WGPUBlendFactor_SrcAlpha;
		case RenderingDeviceCommons::BLEND_FACTOR_ONE_MINUS_SRC_ALPHA:
			return WGPUBlendFactor_OneMinusSrcAlpha;
		case RenderingDeviceCommons::BLEND_FACTOR_DST_ALPHA:
			return WGPUBlendFactor_DstAlpha;
		case RenderingDeviceCommons::BLEND_FACTOR_ONE_MINUS_DST_ALPHA:
			return WGPUBlendFactor_OneMinusDstAlpha;
		case RenderingDeviceCommons::BLEND_FACTOR_CONSTANT_COLOR:
		case RenderingDeviceCommons::BLEND_FACTOR_CONSTANT_ALPHA:
			return WGPUBlendFactor_Constant;
		case RenderingDeviceCommons::BLEND_FACTOR_ONE_MINUS_CONSTANT_COLOR:
		case RenderingDeviceCommons::BLEND_FACTOR_ONE_MINUS_CONSTANT_ALPHA:
			return WGPUBlendFactor_OneMinusConstant;
		case RenderingDeviceCommons::BLEND_FACTOR_SRC_ALPHA_SATURATE:
			return WGPUBlendFactor_SrcAlphaSaturated;
		default:
			return WGPUBlendFactor_Undefined; // SRC1 factors need dual-source blending.
	}
}

static WGPUBlendOperation _blend_op_to_wgpu(RenderingDeviceCommons::BlendOperation p_op) {
	switch (p_op) {
		case RenderingDeviceCommons::BLEND_OP_ADD:
			return WGPUBlendOperation_Add;
		case RenderingDeviceCommons::BLEND_OP_SUBTRACT:
			return WGPUBlendOperation_Subtract;
		case RenderingDeviceCommons::BLEND_OP_REVERSE_SUBTRACT:
			return WGPUBlendOperation_ReverseSubtract;
		case RenderingDeviceCommons::BLEND_OP_MINIMUM:
			return WGPUBlendOperation_Min;
		default:
			return WGPUBlendOperation_Max;
	}
}

static WGPUStencilOperation _stencil_op_to_wgpu(RenderingDeviceCommons::StencilOperation p_op) {
	switch (p_op) {
		case RenderingDeviceCommons::STENCIL_OP_KEEP:
			return WGPUStencilOperation_Keep;
		case RenderingDeviceCommons::STENCIL_OP_ZERO:
			return WGPUStencilOperation_Zero;
		case RenderingDeviceCommons::STENCIL_OP_REPLACE:
			return WGPUStencilOperation_Replace;
		case RenderingDeviceCommons::STENCIL_OP_INCREMENT_AND_CLAMP:
			return WGPUStencilOperation_IncrementClamp;
		case RenderingDeviceCommons::STENCIL_OP_DECREMENT_AND_CLAMP:
			return WGPUStencilOperation_DecrementClamp;
		case RenderingDeviceCommons::STENCIL_OP_INVERT:
			return WGPUStencilOperation_Invert;
		case RenderingDeviceCommons::STENCIL_OP_INCREMENT_AND_WRAP:
			return WGPUStencilOperation_IncrementWrap;
		default:
			return WGPUStencilOperation_DecrementWrap;
	}
}

static WGPUCompareFunction _compare_op_to_wgpu(RenderingDeviceCommons::CompareOperator p_op) {
	switch (p_op) {
		case RenderingDeviceCommons::COMPARE_OP_NEVER:
			return WGPUCompareFunction_Never;
		case RenderingDeviceCommons::COMPARE_OP_LESS:
			return WGPUCompareFunction_Less;
		case RenderingDeviceCommons::COMPARE_OP_EQUAL:
			return WGPUCompareFunction_Equal;
		case RenderingDeviceCommons::COMPARE_OP_LESS_OR_EQUAL:
			return WGPUCompareFunction_LessEqual;
		case RenderingDeviceCommons::COMPARE_OP_GREATER:
			return WGPUCompareFunction_Greater;
		case RenderingDeviceCommons::COMPARE_OP_NOT_EQUAL:
			return WGPUCompareFunction_NotEqual;
		case RenderingDeviceCommons::COMPARE_OP_GREATER_OR_EQUAL:
			return WGPUCompareFunction_GreaterEqual;
		default:
			return WGPUCompareFunction_Always;
	}
}

static WGPUVertexFormat _vertex_format_to_wgpu(RenderingDeviceCommons::DataFormat p_format) {
	switch (p_format) {
		case RenderingDeviceCommons::DATA_FORMAT_R32_SFLOAT:
			return WGPUVertexFormat_Float32;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_SFLOAT:
			return WGPUVertexFormat_Float32x2;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32_SFLOAT:
			return WGPUVertexFormat_Float32x3;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_SFLOAT:
			return WGPUVertexFormat_Float32x4;
		case RenderingDeviceCommons::DATA_FORMAT_R32_UINT:
			return WGPUVertexFormat_Uint32;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_UINT:
			return WGPUVertexFormat_Uint32x2;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32_UINT:
			return WGPUVertexFormat_Uint32x3;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_UINT:
			return WGPUVertexFormat_Uint32x4;
		case RenderingDeviceCommons::DATA_FORMAT_R32_SINT:
			return WGPUVertexFormat_Sint32;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32_SINT:
			return WGPUVertexFormat_Sint32x2;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32_SINT:
			return WGPUVertexFormat_Sint32x3;
		case RenderingDeviceCommons::DATA_FORMAT_R32G32B32A32_SINT:
			return WGPUVertexFormat_Sint32x4;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_SFLOAT:
			return WGPUVertexFormat_Float16x2;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_SFLOAT:
			return WGPUVertexFormat_Float16x4;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_UNORM:
			return WGPUVertexFormat_Unorm8x4;
		case RenderingDeviceCommons::DATA_FORMAT_R8G8B8A8_UINT:
			return WGPUVertexFormat_Uint8x4;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16_UNORM:
			return WGPUVertexFormat_Unorm16x2;
		case RenderingDeviceCommons::DATA_FORMAT_R16G16B16A16_UNORM:
			return WGPUVertexFormat_Unorm16x4;
		default:
			return (WGPUVertexFormat)0; // No undefined member in the enum; 0 is unused.
	}
}

RenderingDeviceDriver::VertexFormatID RenderingDeviceDriverWebGPU::vertex_format_create(Span<VertexAttribute> p_vertex_attribs, const VertexAttributeBindingsMap &p_vertex_bindings) {
	WEBGPU_MAIN_THREAD_GUARD(vertex_format_create(p_vertex_attribs, p_vertex_bindings));
	VertexFormatInfo *format = memnew(VertexFormatInfo);
	// One WGPU buffer layout per binding, in binding order.
	LocalVector<uint32_t> bindings;
	for (const KeyValue<uint32_t, VertexAttributeBinding> &binding : p_vertex_bindings) {
		bindings.push_back(binding.key);
	}
	bindings.sort();

	format->attributes.resize(bindings.size());
	for (uint32_t i = 0; i < bindings.size(); i++) {
		for (const VertexAttribute &attribute : p_vertex_attribs) {
			const uint32_t attribute_binding = attribute.binding == UINT32_MAX ? attribute.location : attribute.binding;
			if (attribute_binding != bindings[i]) {
				continue;
			}
			WGPUVertexAttribute wgpu_attribute = {};
			wgpu_attribute.format = _vertex_format_to_wgpu(attribute.format);
			if (wgpu_attribute.format == (WGPUVertexFormat)0) {
				memdelete(format);
				ERR_FAIL_V_MSG(VertexFormatID(), vformat("Unsupported vertex format %d on the WebGPU driver.", attribute.format));
			}
			wgpu_attribute.offset = attribute.offset;
			wgpu_attribute.shaderLocation = attribute.location;
			format->attributes[i].push_back(wgpu_attribute);
		}
	}

	for (uint32_t i = 0; i < bindings.size(); i++) {
		const VertexAttributeBinding &binding = p_vertex_bindings[bindings[i]];
		WGPUVertexBufferLayout layout = {};
		layout.arrayStride = binding.stride;
		layout.stepMode = binding.frequency == VERTEX_FREQUENCY_INSTANCE ? WGPUVertexStepMode_Instance : WGPUVertexStepMode_Vertex;
		layout.attributeCount = format->attributes[i].size();
		layout.attributes = format->attributes[i].ptr();
		format->buffer_layouts.push_back(layout);
	}
	for (uint32_t i = 0; i < format->buffer_layouts.size(); i++) {
		const WGPUVertexBufferLayout &layout = format->buffer_layouts[i];
		if (layout.stepMode != WGPUVertexStepMode_Vertex || layout.arrayStride == 0) {
			continue;
		}
		if (format->single_vertex_slot >= 0) {
			format->single_vertex_slot = -1; // Several per-vertex streams.
			break;
		}
		format->single_vertex_slot = (int32_t)i;
		format->single_vertex_stride = layout.arrayStride;
	}
	return VertexFormatID(format);
}

void RenderingDeviceDriverWebGPU::vertex_format_free(VertexFormatID p_vertex_format) {
	WEBGPU_MAIN_THREAD_GUARD(vertex_format_free(p_vertex_format));
	memdelete((VertexFormatInfo *)p_vertex_format.id);
}

RenderingDeviceDriver::RenderPassID RenderingDeviceDriverWebGPU::render_pass_create(VectorView<Attachment> p_attachments, VectorView<Subpass> p_subpasses, VectorView<SubpassDependency> p_subpass_dependencies, uint32_t p_view_count, AttachmentReference p_fragment_density_map_attachment) {
	WEBGPU_MAIN_THREAD_GUARD(render_pass_create(p_attachments, p_subpasses, p_subpass_dependencies, p_view_count, p_fragment_density_map_attachment));
	ERR_FAIL_COND_V_MSG(p_subpasses.size() > 1, RenderPassID(), "Multiple subpasses are not supported by WebGPU.");
	ERR_FAIL_COND_V_MSG(p_view_count > 1, RenderPassID(), "Multiview is not supported by the WebGPU driver yet.");

	RenderPassInfo *pass = memnew(RenderPassInfo);
	for (uint32_t i = 0; i < p_attachments.size(); i++) {
		const Attachment &attachment = p_attachments[i];
		RenderPassAttachment pass_attachment;
		pass_attachment.format = _data_format_to_wgpu(attachment.format);
		if (attachment.samples != TEXTURE_SAMPLES_1 && attachment.format == DATA_FORMAT_R8G8_UINT) {
			// The rg8ui->rg32uint storage substitution only applies to
			// single-sample textures (rg32uint cannot be multisampled; the
			// MSAA twin is resolved by a compute shader that samples it as
			// u32, which is format-agnostic).
			pass_attachment.format = WGPUTextureFormat_RG8Uint;
		}
		pass_attachment.is_depth_stencil = _is_depth_stencil_format(attachment.format);
		pass_attachment.texture_samples = _wgpu_sample_count(attachment.samples);
		pass_attachment.load_op = attachment.load_op == ATTACHMENT_LOAD_OP_LOAD ? WGPULoadOp_Load : WGPULoadOp_Clear;
		pass_attachment.store_op = attachment.store_op == ATTACHMENT_STORE_OP_STORE ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
		pass_attachment.stencil_load_op = attachment.stencil_load_op == ATTACHMENT_LOAD_OP_LOAD ? WGPULoadOp_Load : WGPULoadOp_Clear;
		pass_attachment.stencil_store_op = attachment.stencil_store_op == ATTACHMENT_STORE_OP_STORE ? WGPUStoreOp_Store : WGPUStoreOp_Discard;
		pass->attachments.push_back(pass_attachment);
	}
	if (p_attachments.size() == 0) {
		// An attachment-less pass (fragment side effects only): WebGPU needs
		// at least one attachment, so the pass carries a synthetic R8 color
		// target that pipelines never write (see framebuffer_create).
		RenderPassAttachment dummy;
		dummy.format = WGPUTextureFormat_R8Unorm;
		dummy.is_depth_stencil = false;
		dummy.texture_samples = 1;
		dummy.load_op = WGPULoadOp_Clear;
		dummy.store_op = WGPUStoreOp_Discard;
		pass->attachments.push_back(dummy);
		pass->attachment_less = true;
	}
	if (p_subpasses.size() == 1) {
		const Subpass &subpass = p_subpasses[0];
		for (uint32_t c = 0; c < subpass.color_references.size(); c++) {
			if (c >= subpass.resolve_references.size()) {
				continue;
			}
			const uint32_t color_index = subpass.color_references[c].attachment;
			const uint32_t resolve_index = subpass.resolve_references[c].attachment;
			if (color_index == AttachmentReference::UNUSED || resolve_index == AttachmentReference::UNUSED) {
				continue;
			}
			pass->attachments[color_index].resolve_attachment = (int32_t)resolve_index;
			pass->attachments[resolve_index].is_resolve_target = true;
		}
		if (subpass.depth_resolve_reference.attachment != AttachmentReference::UNUSED) {
			// WebGPU has no in-pass depth resolve; skip the target so the pass
			// stays valid. The multisampled depth still works for the pass
			// itself; only consumers of the resolved copy would be affected.
			pass->attachments[subpass.depth_resolve_reference.attachment].is_resolve_target = true;
			print_verbose("WebGPU: depth resolve attachment ignored (unsupported by WebGPU render passes).");
		}
	}
	return RenderPassID(pass);
}

void RenderingDeviceDriverWebGPU::render_pass_free(RenderPassID p_render_pass) {
	WEBGPU_MAIN_THREAD_GUARD(render_pass_free(p_render_pass));
	RenderPassInfo *pass = (RenderPassInfo *)p_render_pass.id;
	ERR_FAIL_COND(pass->from_swap_chain); // Owned by the swap chain.
	if (pass->regional_depth_clear) {
		wgpuRenderPipelineRelease(pass->regional_depth_clear);
	}
	memdelete(pass);
}

RenderingDeviceDriver::FramebufferID RenderingDeviceDriverWebGPU::framebuffer_create(RenderPassID p_render_pass, VectorView<TextureID> p_attachments, uint32_t p_width, uint32_t p_height) {
	WEBGPU_MAIN_THREAD_GUARD(framebuffer_create(p_render_pass, p_attachments, p_width, p_height));
	FramebufferInfo *framebuffer = memnew(FramebufferInfo);
	framebuffer->width = p_width;
	framebuffer->height = p_height;
	for (uint32_t i = 0; i < p_attachments.size(); i++) {
		const TextureInfo *texture = (const TextureInfo *)p_attachments[i].id;
		framebuffer->borrowed |= texture->borrowed;
		framebuffer->views.push_back(texture->view);
		framebuffer->transient.push_back((texture->usage & (WGPUTextureUsage)WGPUTextureUsage_TransientAttachment) != 0);
	}
	const RenderPassInfo *pass = (const RenderPassInfo *)p_render_pass.id;
	if (pass != nullptr && pass->attachment_less && p_attachments.size() == 0) {
		// The synthetic color target of an attachment-less pass, sized like
		// the framebuffer so the rasterizer covers the same area.
		WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
		desc.usage = WGPUTextureUsage_RenderAttachment;
		desc.dimension = WGPUTextureDimension_2D;
		desc.size = { MAX(1u, p_width), MAX(1u, p_height), 1 };
		desc.format = WGPUTextureFormat_R8Unorm;
		desc.mipLevelCount = 1;
		desc.sampleCount = 1;
		framebuffer->dummy_texture = wgpuDeviceCreateTexture(device, &desc);
		if (framebuffer->dummy_texture == nullptr) {
			memdelete(framebuffer);
			ERR_FAIL_V_MSG(FramebufferID(), "Failed to create the dummy attachment of an attachment-less framebuffer.");
		}
		framebuffer->dummy_view = wgpuTextureCreateView(framebuffer->dummy_texture, nullptr);
		framebuffer->views.push_back(framebuffer->dummy_view);
	}
	return FramebufferID(framebuffer);
}

void RenderingDeviceDriverWebGPU::framebuffer_free(FramebufferID p_framebuffer) {
	WEBGPU_MAIN_THREAD_GUARD(framebuffer_free(p_framebuffer));
	FramebufferInfo *framebuffer = (FramebufferInfo *)p_framebuffer.id;
	for (BundleCacheEntry &entry : framebuffer->bundle_cache) {
		push_constant_slots.release_owned(entry.push_owner, entry.push_offsets);
		if (entry.bundle != nullptr) {
			if (dependency_cache) {
				bundle_dependencies.erase(entry.bundle);
			}
			wgpuRenderBundleRelease(entry.bundle);
		}
		if (entry.params_buffer != nullptr) {
			wgpuBufferRelease(entry.params_buffer);
		}
	}
	// Views are owned by their textures; only the dummy target is ours.
	if (framebuffer->dummy_view != nullptr) {
		wgpuTextureViewRelease(framebuffer->dummy_view);
	}
	if (framebuffer->dummy_texture != nullptr) {
		wgpuTextureRelease(framebuffer->dummy_texture);
	}
	memdelete(framebuffer);
}

WGPUTextureView RenderingDeviceDriverWebGPU::_get_placeholder_float_view() {
	if (placeholder_float_view == nullptr) {
		WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
		desc.usage = WGPUTextureUsage_TextureBinding;
		desc.dimension = WGPUTextureDimension_2D;
		desc.size = { 4, 4, 1 };
		desc.format = WGPUTextureFormat_RGBA8Unorm;
		desc.mipLevelCount = 1;
		desc.sampleCount = 1;
		placeholder_float_texture = wgpuDeviceCreateTexture(device, &desc);
		placeholder_float_view = wgpuTextureCreateView(placeholder_float_texture, nullptr);
	}
	return placeholder_float_view;
}

WGPUTextureView RenderingDeviceDriverWebGPU::_get_placeholder_class_view(WGPUTextureSampleType p_sample_type, WGPUTextureViewDimension p_dimension) {
	const uint32_t key = ((uint32_t)p_sample_type << 8) | (uint32_t)p_dimension;
	WGPUTextureView *existing = placeholder_class_views.getptr(key);
	if (existing != nullptr) {
		return *existing;
	}
	const bool cube = p_dimension == WGPUTextureViewDimension_Cube || p_dimension == WGPUTextureViewDimension_CubeArray;
	WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
	desc.usage = WGPUTextureUsage_TextureBinding;
	desc.dimension = p_dimension == WGPUTextureViewDimension_3D ? WGPUTextureDimension_3D : WGPUTextureDimension_2D;
	desc.size = { 4, 4, (uint32_t)(p_dimension == WGPUTextureViewDimension_3D ? 4 : (cube ? 6 : 1)) };
	desc.format = p_sample_type == WGPUTextureSampleType_Uint ? WGPUTextureFormat_R32Uint : (p_sample_type == WGPUTextureSampleType_Sint ? WGPUTextureFormat_R32Sint : WGPUTextureFormat_RGBA8Unorm);
	desc.mipLevelCount = 1;
	desc.sampleCount = 1;
	WGPUTexture texture = wgpuDeviceCreateTexture(device, &desc);
	ERR_FAIL_NULL_V(texture, nullptr);
	WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
	view_desc.dimension = p_dimension;
	WGPUTextureView view = wgpuTextureCreateView(texture, &view_desc);
	placeholder_class_textures.push_back(texture);
	placeholder_class_views.insert(key, view);
	return view;
}

WGPUTextureView RenderingDeviceDriverWebGPU::_texture_view_for_slot(const ShaderInfo *p_shader, uint32_t p_set, uint32_t p_binding, const TextureInfo *p_texture) {
	// A texture whose sample class disagrees with the layout's declaration
	// (an integer texture in a float slot or the reverse) would make the
	// whole bind group invalid; such slots are bindings the variant never
	// reads (typed from reflection) or debug paths, so a placeholder of the
	// declared class keeps the frame valid.
	const ShaderInfo::TextureSlotType *slot = p_shader->texture_slot_types.getptr(((uint64_t)p_set << 32) | p_binding);
	if (slot != nullptr && !_wgpu_sample_class_matches(slot->sample_type, p_texture->wgpu_format)) {
		return _get_placeholder_class_view(slot->sample_type, slot->dimension);
	}
	return p_texture->view;
}

WGPUTextureView RenderingDeviceDriverWebGPU::_get_placeholder_storage_view() {
	if (placeholder_storage_view == nullptr) {
		WGPUTextureDescriptor desc = WGPU_TEXTURE_DESCRIPTOR_INIT;
		desc.usage = WGPUTextureUsage_StorageBinding;
		desc.dimension = WGPUTextureDimension_2D;
		desc.size = { 4, 4, 1 };
		desc.format = WGPUTextureFormat_R32Float;
		desc.mipLevelCount = 1;
		desc.sampleCount = 1;
		placeholder_storage_texture = wgpuDeviceCreateTexture(device, &desc);
		placeholder_storage_view = wgpuTextureCreateView(placeholder_storage_texture, nullptr);
	}
	return placeholder_storage_view;
}

WGPUSampler RenderingDeviceDriverWebGPU::_get_nonfiltering_sampler() {
	if (nonfiltering_substitute_sampler == nullptr) {
		WGPUSamplerDescriptor desc = WGPU_SAMPLER_DESCRIPTOR_INIT;
		desc.magFilter = WGPUFilterMode_Nearest;
		desc.minFilter = WGPUFilterMode_Nearest;
		desc.mipmapFilter = WGPUMipmapFilterMode_Nearest;
		desc.addressModeU = WGPUAddressMode_ClampToEdge;
		desc.addressModeV = WGPUAddressMode_ClampToEdge;
		desc.addressModeW = WGPUAddressMode_ClampToEdge;
		nonfiltering_substitute_sampler = wgpuDeviceCreateSampler(device, &desc);
	}
	return nonfiltering_substitute_sampler;
}

WGPUBuffer RenderingDeviceDriverWebGPU::_get_sampler_bias_buffer(VectorView<BoundUniform> p_uniforms) {
	SamplerBiasBuffer wanted;
	for (uint32_t i = 0; i < p_uniforms.size(); i++) {
		const BoundUniform &uniform = p_uniforms[i];
		// The shader indexes by the engine's binding, before the shift that
		// combined image samplers cause.
		if (uniform.type == UNIFORM_TYPE_SAMPLER && uniform.ids.size() == 1 && uniform.binding < RenderingShaderContainerWebGPU::SAMPLER_BIAS_COUNT) {
			const float *bias = sampler_lod_biases.getptr((uint64_t)uniform.ids[0].id);
			wanted.biases[uniform.binding] = bias != nullptr ? *bias : 0.0f;
		}
	}
	for (const SamplerBiasBuffer &entry : sampler_bias_buffers) {
		if (memcmp(entry.biases, wanted.biases, sizeof(wanted.biases)) == 0) {
			return entry.buffer;
		}
	}
	WGPUBufferDescriptor desc = WGPU_BUFFER_DESCRIPTOR_INIT;
	desc.usage = WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst;
	desc.size = sizeof(wanted.biases);
	wanted.buffer = wgpuDeviceCreateBuffer(device, &desc);
	ERR_FAIL_NULL_V(wanted.buffer, nullptr);
	_counted_write_buffer(wanted.buffer, 0, wanted.biases, sizeof(wanted.biases));
	sampler_bias_buffers.push_back(wanted);
	return wanted.buffer;
}

void RenderingDeviceDriverWebGPU::_free_sampler_bias_buffers() {
	for (const SamplerBiasBuffer &entry : sampler_bias_buffers) {
		wgpuBufferRelease(entry.buffer);
	}
	sampler_bias_buffers.clear();
}

void RenderingDeviceDriverWebGPU::_release_group(WGPUBindGroup p_group) {
	if (dependency_cache) {
		group_dependencies.erase(p_group);
		dependency_journal.retire(++resource_epoch, Dependencies::GROUP, uintptr_t(p_group));
	}
	wgpuBindGroupRelease(p_group);
}

void RenderingDeviceDriverWebGPU::_uniform_set_cache_group(UniformSetInfo *p_set, WGPUBindGroupLayout p_layout, WGPUBindGroup p_group) {
	DEV_ASSERT(!p_set->layout_groups.has(p_layout));
	p_set->layout_groups.insert(p_layout, p_group);
	layout_uniform_sets[p_layout].insert(p_set);
}

void RenderingDeviceDriverWebGPU::_uniform_set_clear_groups(UniformSetInfo *p_set) {
	for (const KeyValue<WGPUBindGroupLayout, WGPUBindGroup> &kv : p_set->layout_groups) {
		_release_group(kv.value);
		HashSet<UniformSetInfo *> &users = layout_uniform_sets[kv.key];
		users.erase(p_set);
		if (users.is_empty()) {
			layout_uniform_sets.erase(kv.key);
		}
	}
	p_set->layout_groups.clear();
	p_set->last_layout = nullptr;
	p_set->last_group = nullptr;
	p_set->last_offset_keep_mask = 0;
}

void RenderingDeviceDriverWebGPU::_uniform_sets_drop_layout(WGPUBindGroupLayout p_layout) {
	HashSet<UniformSetInfo *> *users = layout_uniform_sets.getptr(p_layout);
	if (users == nullptr) {
		return;
	}
	for (UniformSetInfo *set : *users) {
		_release_group(set->layout_groups[p_layout]);
		set->layout_groups.erase(p_layout);
		if (set->last_layout == p_layout) {
			set->last_layout = nullptr;
			set->last_group = nullptr;
			set->last_offset_keep_mask = 0;
		}
	}
	layout_uniform_sets.erase(p_layout);
}

WGPUBindGroup RenderingDeviceDriverWebGPU::_uniform_set_build(VectorView<BoundUniform> p_uniforms, const ShaderInfo *p_shader_info, uint32_t p_set_index, UniformSetInfo *p_bookkeeping) {
	WEBGPU_MAIN_THREAD_GUARD(_uniform_set_build(p_uniforms, p_shader_info, p_set_index, p_bookkeeping));
	const ShaderInfo *shader = p_shader_info;
	ERR_FAIL_COND_V(p_set_index >= shader->bind_group_layouts.size(), nullptr);

	LocalVector<WGPUBindGroupEntry> entries;
	LocalVector<uint64_t> inputs;
	bool track = dependency_cache && group_dependencies.size() < Dependencies::MAX_GROUPS;
	const auto texture_input = [&](const TextureInfo *p_texture) {
		if (track) {
			if (p_texture->borrowed || !p_texture->texture || inputs.size() >= Dependencies::MAX_BINDINGS) {
				track = false;
			} else {
				inputs.push_back(Dependencies::key(Dependencies::TEXTURE, uintptr_t(p_texture->texture)));
			}
		}
		return p_texture;
	};
	uint32_t combined_before = 0;
	for (uint32_t i = 0; i < p_uniforms.size(); i++) {
		const BoundUniform &uniform = p_uniforms[i];
		const uint32_t remapped_binding = uniform.binding + combined_before;
		if (p_set_index < shader->layout_bindings.size() && !shader->layout_bindings[p_set_index].has(remapped_binding) && !(uniform.ids.size() > 1 && shader->layout_bindings[p_set_index].has(RenderingShaderContainerWebGPU::ARRAY_BINDING_BASE + uniform.binding * RenderingShaderContainerWebGPU::ARRAY_BINDING_STRIDE))) {
			// The engine binds uniforms this shader variant's layout never
			// reflected (dead-stripped by variant defines); a bind group may
			// only contain the layout's entries.
			continue;
		}
		WGPUBindGroupEntry entry = WGPU_BIND_GROUP_ENTRY_INIT;
		entry.binding = remapped_binding;
		switch (uniform.type) {
			case UNIFORM_TYPE_SAMPLER:
			case UNIFORM_TYPE_TEXTURE:
			case UNIFORM_TYPE_IMAGE:
			case UNIFORM_TYPE_INPUT_ATTACHMENT: {
				if (uniform.type == UNIFORM_TYPE_IMAGE && shader->dead_storage_bindings.has(((uint64_t)p_set_index << 32) | remapped_binding)) {
					// Dead-eliminated storage binding: match the layout's
					// r32float placeholder.
					entry.textureView = _get_placeholder_storage_view();
					entries.push_back(entry);
					continue;
				}
				if (uniform.ids.size() > 1 && shader->flattened_array_bindings.has(((uint64_t)p_set_index << 32) | remapped_binding)) {
					// Flattened array: the shader sees a single handle at the
					// original binding; bind the first element.
					if (uniform.type == UNIFORM_TYPE_SAMPLER) {
						entry.sampler = (WGPUSampler)uniform.ids[0].id;
					} else {
						entry.textureView = _texture_view_for_slot(shader, p_set_index, remapped_binding, texture_input((const TextureInfo *)uniform.ids[0].id));
					}
					entries.push_back(entry);
					continue;
				}
				if (uniform.ids.size() > 1) {
					// Arrayed handles: one entry per element in the reserved
					// range, mirroring the bind group layout fan-out.
					if (uniform.ids.size() > RenderingShaderContainerWebGPU::ARRAY_BINDING_STRIDE) {
						ERR_FAIL_V(nullptr);
					}
					for (uint32_t element = 0; element < uniform.ids.size(); element++) {
						WGPUBindGroupEntry element_entry = WGPU_BIND_GROUP_ENTRY_INIT;
						element_entry.binding = RenderingShaderContainerWebGPU::ARRAY_BINDING_BASE + uniform.binding * RenderingShaderContainerWebGPU::ARRAY_BINDING_STRIDE + element;
						if (p_set_index < shader->layout_bindings.size() && !shader->layout_bindings[p_set_index].has(element_entry.binding)) {
							// This variant declares a shorter array than the engine
							// supplies (a shader whose array length follows a device
							// budget); a bind group may only carry the layout's entries.
							continue;
						}
						if (uniform.type == UNIFORM_TYPE_SAMPLER) {
							element_entry.sampler = shader->nonfiltering_samplers.has(((uint64_t)p_set_index << 32) | element_entry.binding) ? _get_nonfiltering_sampler() : (WGPUSampler)uniform.ids[element].id;
						} else {
							element_entry.textureView = _texture_view_for_slot(shader, p_set_index, element_entry.binding, texture_input((const TextureInfo *)uniform.ids[element].id));
						}
						entries.push_back(element_entry);
					}
					continue;
				}
				if (uniform.type == UNIFORM_TYPE_SAMPLER) {
					const uint64_t slot_key = ((uint64_t)p_set_index << 32) | remapped_binding;
					if (shader->nonfiltering_samplers.has(slot_key)) {
						entry.sampler = _get_nonfiltering_sampler();
					} else if (comparison_samplers.has((uint64_t)uniform.ids[0].id) && !shader->comparison_declared_bindings.has(slot_key)) {
						// A comparison sampler bound where this variant's WGSL
						// has a plain sampler (the declaration was pruned):
						// substitute a plain sampler.
						entry.sampler = _get_nonfiltering_sampler();
					} else {
						entry.sampler = (WGPUSampler)uniform.ids[0].id;
					}
				} else {
					const TextureInfo *bound_texture = texture_input((const TextureInfo *)uniform.ids[0].id);
					const bool bound_depth = bound_texture->wgpu_format == WGPUTextureFormat_Depth16Unorm || bound_texture->wgpu_format == WGPUTextureFormat_Depth24Plus || bound_texture->wgpu_format == WGPUTextureFormat_Depth32Float || bound_texture->wgpu_format == WGPUTextureFormat_Depth24PlusStencil8 || bound_texture->wgpu_format == WGPUTextureFormat_Depth32FloatStencil8;
					if (bound_depth && !shader->depth_declared_bindings.has(((uint64_t)p_set_index << 32) | remapped_binding) && !shader->load_only_float_bindings.has(((uint64_t)p_set_index << 32) | remapped_binding)) {
						// A depth texture bound where the shader samples float
						// with filtering (typically the engine's default-texture
						// substitution): WebGPU rejects the sample-type
						// mismatch, so bind a placeholder instead.
						// textureLoad-only slots are UnfilterableFloat, which
						// depth-aspect views satisfy — they fall through to the
						// real view below.
						entry.textureView = _get_placeholder_float_view();
					} else if (bound_depth && (bound_texture->wgpu_format == WGPUTextureFormat_Depth24PlusStencil8 || bound_texture->wgpu_format == WGPUTextureFormat_Depth32FloatStencil8)) {
						// Combined depth/stencil: sampled bindings need a
						// DepthOnly-aspect view (the default view selects
						// both aspects, which WebGPU rejects here).
						TextureInfo *mutable_texture = (TextureInfo *)uniform.ids[0].id;
						if (mutable_texture->depth_only_view == nullptr) {
							WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
							view_desc.dimension = mutable_texture->view_dimension;
							view_desc.aspect = WGPUTextureAspect_DepthOnly;
							mutable_texture->depth_only_view = wgpuTextureCreateView(mutable_texture->texture, &view_desc);
						}
						entry.textureView = mutable_texture->depth_only_view != nullptr ? mutable_texture->depth_only_view : mutable_texture->view;
					} else {
						entry.textureView = _texture_view_for_slot(shader, p_set_index, remapped_binding, bound_texture);
					}
				}
			} break;
			case UNIFORM_TYPE_UNIFORM_BUFFER:
			case UNIFORM_TYPE_STORAGE_BUFFER: {
				entry.buffer = ((BufferInfo *)uniform.ids[0].id)->buffer;
				entry.size = WGPU_WHOLE_SIZE;
			} break;
			case UNIFORM_TYPE_TEXTURE_BUFFER:
			case UNIFORM_TYPE_IMAGE_BUFFER: {
				entry.buffer = ((BufferInfo *)uniform.ids[0].id)->buffer;
				entry.size = WGPU_WHOLE_SIZE;
			} break;
			case UNIFORM_TYPE_SAMPLER_WITH_TEXTURE_BUFFER: {
				// ids are [sampler, buffer] pairs; only the buffer exists in
				// the placeholder binding.
				entry.buffer = ((BufferInfo *)uniform.ids[1].id)->buffer;
				entry.size = WGPU_WHOLE_SIZE;
			} break;
			case UNIFORM_TYPE_UNIFORM_BUFFER_DYNAMIC:
			case UNIFORM_TYPE_STORAGE_BUFFER_DYNAMIC: {
				BufferInfo *buffer = (BufferInfo *)uniform.ids[0].id;
				ERR_FAIL_COND_V_MSG(!buffer->dynamic, nullptr, "Dynamic uniforms require buffers created with BUFFER_USAGE_DYNAMIC_PERSISTENT_BIT.");
				entry.buffer = buffer->buffer;
				entry.size = buffer->requested_size;
				if (p_bookkeeping != nullptr) {
					p_bookkeeping->dynamic_bindings.push_back(remapped_binding);
				}
			} break;
			case UNIFORM_TYPE_SAMPLER_WITH_TEXTURE: {
				ERR_FAIL_COND_V_MSG(uniform.ids.size() != 2, nullptr, "Combined sampler arrays are not supported by WebGPU.");
				// ids are [sampler, texture] pairs; the split remap places the
				// texture at the remapped binding and the sampler right after.
				TextureInfo *combined_texture = (TextureInfo *)uniform.ids[1].id;
				texture_input(combined_texture);
				if (combined_texture->wgpu_format == WGPUTextureFormat_Depth24PlusStencil8 || combined_texture->wgpu_format == WGPUTextureFormat_Depth32FloatStencil8) {
					// Combined depth/stencil needs a DepthOnly-aspect view in
					// sampled bindings (the default view has both aspects).
					if (combined_texture->depth_only_view == nullptr) {
						WGPUTextureViewDescriptor view_desc = WGPU_TEXTURE_VIEW_DESCRIPTOR_INIT;
						view_desc.dimension = combined_texture->view_dimension;
						view_desc.aspect = WGPUTextureAspect_DepthOnly;
						combined_texture->depth_only_view = wgpuTextureCreateView(combined_texture->texture, &view_desc);
					}
					entry.textureView = combined_texture->depth_only_view != nullptr ? combined_texture->depth_only_view : combined_texture->view;
				} else {
					entry.textureView = combined_texture->view;
				}
				entries.push_back(entry);
				WGPUBindGroupEntry sampler_entry = WGPU_BIND_GROUP_ENTRY_INIT;
				sampler_entry.binding = remapped_binding + 1;
				sampler_entry.sampler = shader->combined_slot_reads_depth(p_set_index, remapped_binding) ? _get_nonfiltering_sampler() : (WGPUSampler)uniform.ids[0].id;
				entries.push_back(sampler_entry);
				combined_before++;
				continue;
			} break;
			default:
				ERR_FAIL_V_MSG(nullptr, vformat("Unsupported uniform type %d on the WebGPU driver.", uniform.type));
		}
		if (entry.buffer != nullptr) {
			// A cached bundle can reach this buffer through the group, without
			// any vertex/index/indirect record naming it. Keep invalidation
			// conservative even if this particular group is only used by compute.
			bundle_buffer_references.insert(entry.buffer);
		}
		entries.push_back(entry);
	}

	if (shader->push_constant_size > 0 && p_set_index == RenderingShaderContainerWebGPU::PUSH_CONSTANT_GROUP) {
		WGPUBindGroupEntry pc_entry = WGPU_BIND_GROUP_ENTRY_INIT;
		pc_entry.binding = RenderingShaderContainerWebGPU::PUSH_CONSTANT_BINDING;
		pc_entry.buffer = push_constant_buffer;
		pc_entry.size = PUSH_CONSTANT_SLOT_SIZE;
		entries.push_back(pc_entry);
		if (p_bookkeeping != nullptr) {
			p_bookkeeping->has_push_constant_offset = true;
		}
	}

	if (p_set_index == RenderingShaderContainerWebGPU::SAMPLER_BIAS_GROUP && shader->layout_bindings[p_set_index].has(uint32_t(RenderingShaderContainerWebGPU::SAMPLER_BIAS_BINDING))) {
		WGPUBindGroupEntry bias_entry = WGPU_BIND_GROUP_ENTRY_INIT;
		bias_entry.binding = RenderingShaderContainerWebGPU::SAMPLER_BIAS_BINDING;
		bias_entry.buffer = _get_sampler_bias_buffer(p_uniforms);
		bias_entry.size = WGPU_WHOLE_SIZE;
		ERR_FAIL_NULL_V(bias_entry.buffer, nullptr);
		entries.push_back(bias_entry);
	}

	WGPUBindGroupDescriptor bind_group_desc = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
	bind_group_desc.layout = shader->bind_group_layouts[p_set_index];
	bind_group_desc.entryCount = entries.size();
	bind_group_desc.entries = entries.ptr();
	perf.bind_groups_created++;
	WGPUBindGroup bind_group = wgpuDeviceCreateBindGroup(device, &bind_group_desc);
	ERR_FAIL_NULL_V_MSG(bind_group, nullptr, vformat("Failed to create a bind group for set %d.", p_set_index));
	if (track && entries.size() <= Dependencies::MAX_BINDINGS) {
		for (const WGPUBindGroupEntry &binding : entries) {
			if (binding.buffer) {
				inputs.push_back(Dependencies::key(Dependencies::BUFFER, uintptr_t(binding.buffer)));
			}
		}
		if (inputs.size() <= Dependencies::MAX_BINDINGS) {
			group_dependencies.insert(bind_group, inputs);
		}
	}
	return bind_group;
}

RenderingDeviceDriver::UniformSetID RenderingDeviceDriverWebGPU::uniform_set_create(VectorView<BoundUniform> p_uniforms, ShaderID p_shader, uint32_t p_set_index, int p_linear_pool_index) {
	WEBGPU_MAIN_THREAD_GUARD(uniform_set_create(p_uniforms, p_shader, p_set_index, p_linear_pool_index));
	const ShaderInfo *shader = (const ShaderInfo *)p_shader.id;
	ERR_FAIL_COND_V(p_set_index >= shader->bind_group_layouts.size(), UniformSetID());

	UniformSetInfo *uniform_set = memnew(UniformSetInfo);
	uniform_set->set_index = p_set_index;
	uniform_set->uniforms.reserve(p_uniforms.size());
	for (uint32_t i = 0; i < p_uniforms.size(); i++) {
		uniform_set->uniforms.push_back(p_uniforms[i]);
	}
	WGPUBindGroup bind_group = _uniform_set_build(p_uniforms, shader, p_set_index, uniform_set);
	if (bind_group == nullptr) {
		memdelete(uniform_set);
		ERR_FAIL_V(UniformSetID());
	}
	_uniform_set_cache_group(uniform_set, shader->bind_group_layouts[p_set_index], bind_group);
	uniform_set->push_constant_epoch = push_constant_epoch;
	return UniformSetID(uniform_set);
}

void RenderingDeviceDriverWebGPU::uniform_set_free(UniformSetID p_uniform_set) {
	WEBGPU_MAIN_THREAD_GUARD(uniform_set_free(p_uniform_set));
	perf.bundle_uniform_invalidations++;
	if (!dependency_cache) {
		resource_epoch++;
	} // Otherwise _uniform_set_clear_groups retires the actual handles.
	UniformSetInfo *uniform_set = (UniformSetInfo *)p_uniform_set.id;
	_uniform_set_clear_groups(uniform_set);
	memdelete(uniform_set);
}

void RenderingDeviceDriverWebGPU::command_bind_push_constants(CommandBufferID p_cmd_buffer, ShaderID p_shader, uint32_t p_first_index, VectorView<uint32_t> p_data) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	const uint32_t data_size = p_data.size() * sizeof(uint32_t);
	ERR_FAIL_COND(data_size > PUSH_CONSTANT_SLOT_SIZE);
	if (perf_counters_enabled) {
		perf.push_calls++;
	}
	cb_info->push_constant_dirty = true;
	if (cb_info->render_pass_encoder != nullptr && cb_info->render_bundleable) {
		LocalVector<uint32_t> &words = cb_info->render_push_words;
		LocalVector<uint32_t> &starts = cb_info->render_push_starts;
		if (starts.is_empty() || cb_info->render_push_recorded) {
			starts.push_back(words.size());
			cb_info->render_push_recorded = false;
		} else {
			// Nothing drew with the last one. Its index would only move the
			// others, and a bundle would not be recognized.
			words.resize(starts[starts.size() - 1]);
		}
		const uint32_t start = words.size();
		words.resize(start + p_data.size());
		memcpy(words.ptr() + start, p_data.ptr(), data_size);
		cb_info->push_constant_lost = false;
		return;
	}
	const uint32_t offset = push_constant_slots.push(p_data.ptr(), p_data.size());
	// Taking a slot of this frame would corrupt earlier draws; skip the draws that
	// need these constants instead (see _push_constants_lost).
	cb_info->push_constant_lost = offset == PushConstantSlotsWebGPU::NO_SLOT;
	if (unlikely(cb_info->push_constant_lost)) {
		_push_constants_overflowed();
		return;
	}
	cb_info->push_constant_offset = offset;
}

void RenderingDeviceDriverWebGPU::_push_constants_overflowed() {
	// begin_segment grows the ring for the next frame. Reported once per frame
	// (a big scene can overflow by hundreds of draws - per-draw spam would bury
	// the console) and only at the cap: below it the next frame simply has room.
	push_constant_grow_pending = true;
	if (!push_constant_overflow_reported && push_constant_slots.get_slot_count() * PUSH_CONSTANT_SLOT_SIZE >= PUSH_CONSTANT_RING_MAX_SIZE) {
		push_constant_overflow_reported = true;
		ERR_PRINT(vformat("Push constant ring buffer exhausted for this frame (%d slots, the maximum); draws beyond the ring are dropped.", push_constant_slots.get_slot_count()));
	}
}

void RenderingDeviceDriverWebGPU::_push_constants_clear_capture(CommandBufferInfo *p_cb_info) {
	p_cb_info->render_push_words.clear();
	p_cb_info->render_push_starts.clear();
	p_cb_info->render_push_offsets.clear();
	p_cb_info->render_push_recorded = false;
}

void RenderingDeviceDriverWebGPU::_push_constants_share(CommandBufferInfo *p_cb_info) {
	const LocalVector<uint32_t> &starts = p_cb_info->render_push_starts;
	p_cb_info->render_push_offsets.resize(starts.size());
	for (uint32_t i = 0; i < starts.size(); i++) {
		const uint32_t end = i + 1 < starts.size() ? starts[i + 1] : p_cb_info->render_push_words.size();
		const uint32_t offset = push_constant_slots.push(p_cb_info->render_push_words.ptr() + starts[i], end - starts[i]);
		p_cb_info->render_push_offsets[i] = offset;
		// A capture can end between a push and its draw.
		p_cb_info->push_constant_offset = offset;
		p_cb_info->push_constant_lost = offset == PushConstantSlotsWebGPU::NO_SLOT;
		if (unlikely(p_cb_info->push_constant_lost)) {
			_push_constants_overflowed();
		}
	}
}

bool RenderingDeviceDriverWebGPU::_push_constants_give_to_bundle(CommandBufferInfo *p_cb_info, uint32_t p_owner) {
	const LocalVector<uint32_t> &starts = p_cb_info->render_push_starts;
	p_cb_info->render_push_offsets.clear();
	const uint32_t count = starts.size() - (starts.is_empty() || p_cb_info->render_push_recorded ? 0 : 1);
	for (uint32_t i = 0; i < count; i++) {
		const uint32_t end = i + 1 < starts.size() ? starts[i + 1] : p_cb_info->render_push_words.size();
		const uint32_t *words = p_cb_info->render_push_words.ptr() + starts[i];
		const uint32_t offset = p_owner == 0 ? push_constant_slots.push(words, end - starts[i]) : push_constant_slots.push_owned(p_owner, words, end - starts[i]);
		if (unlikely(offset == PushConstantSlotsWebGPU::NO_SLOT)) {
			return false;
		}
		p_cb_info->render_push_offsets.push_back(offset);
	}
	return true;
}

PushConstantSlotsWebGPU::Reuse RenderingDeviceDriverWebGPU::_push_constants_reuse_bundle(const CommandBufferInfo *p_cb_info, const BundleCacheEntry &p_entry) {
	// Equal records name the same pushes, so there are as many as offsets.
	const LocalVector<uint32_t> &starts = p_cb_info->render_push_starts;
	for (uint32_t i = 0; i < p_entry.push_offsets.size(); i++) {
		const uint32_t end = i + 1 < starts.size() ? starts[i + 1] : p_cb_info->render_push_words.size();
		const PushConstantSlotsWebGPU::Reuse reuse = push_constant_slots.reuse(p_entry.push_owner, p_entry.push_offsets[i], p_cb_info->render_push_words.ptr() + starts[i], end - starts[i]);
		if (reuse != PushConstantSlotsWebGPU::REUSE_OK) {
			return reuse;
		}
	}
	if (perf_counters_enabled) {
		perf.push_reuses += p_entry.push_offsets.size();
	}
	return PushConstantSlotsWebGPU::REUSE_OK;
}

void RenderingDeviceDriverWebGPU::_flush_bind_groups(CommandBufferInfo *p_cb_info) {
	if (p_cb_info->current_shader == nullptr || (p_cb_info->bind_group_dirty_mask == 0 && !p_cb_info->push_constant_dirty)) {
		return;
	}
	const ShaderInfo *shader = p_cb_info->current_shader;
	for (uint32_t i = 0; i < shader->bind_group_layouts.size() && i < MAX_BIND_GROUPS; i++) {
		UniformSetInfo *set = p_cb_info->pending_bind_groups[i];
		// The shader's layout decides what the group needs, not the set: a set
		// left pending by an earlier draw list may have been bound for another
		// shader, and the engine never rebinds an index this layout leaves
		// empty. Skip clean sets: a moved push-constant offset only re-binds
		// sets whose layout actually carries the ring entry.
		const bool layout_known = i < shader->layout_bindings.size();
		const bool wants_push_constant = layout_known ? ((shader->push_constant_set_mask >> i) & 1u) != 0 : (set == nullptr);
		if ((p_cb_info->bind_group_dirty_mask & (1u << i)) == 0 && !(p_cb_info->push_constant_dirty && wants_push_constant)) {
			continue;
		}
		WGPUBindGroup bind_group = nullptr;
		if (set != nullptr) {
			if (wants_push_constant) {
				// A group built for this layout carries the ring entry, so the
				// set must follow ring replacements from now on.
				set->has_push_constant_offset = true;
			}
			if (unlikely(set->has_push_constant_offset && set->push_constant_epoch != push_constant_epoch)) {
				// Built against a ring buffer that has since been replaced.
				_uniform_set_clear_groups(set);
				set->push_constant_epoch = push_constant_epoch;
			}
			WGPUBindGroupLayout layout = shader->bind_group_layouts[i];
			if (set->last_layout == layout) {
				bind_group = set->last_group;
			} else {
				WGPUBindGroup *cached = set->layout_groups.getptr(layout);
				if (cached != nullptr) {
					bind_group = *cached;
				} else {
					bind_group = _uniform_set_build(VectorView<BoundUniform>(set->uniforms.ptr(), set->uniforms.size()), shader, i, nullptr);
					if (bind_group != nullptr) {
						_uniform_set_cache_group(set, layout, bind_group);
					}
				}
				if (bind_group != nullptr) {
					uint32_t keep_mask = 0;
					for (uint32_t j = 0; j < set->dynamic_bindings.size() && j < 32; j++) {
						if (!layout_known || shader->layout_bindings[i].has(set->dynamic_bindings[j])) {
							keep_mask |= 1u << j;
						}
					}
					set->last_layout = layout;
					set->last_group = bind_group;
					set->last_offset_keep_mask = keep_mask;
				}
			}
		} else if (i == 0) {
			if (unlikely(shader->push_constant_bind_group != nullptr && shader->push_constant_bind_group_epoch != push_constant_epoch)) {
				ShaderInfo *mutable_shader = const_cast<ShaderInfo *>(shader);
				_release_group(mutable_shader->push_constant_bind_group);
				mutable_shader->push_constant_bind_group = _shader_build_push_constant_bind_group(shader);
				mutable_shader->push_constant_bind_group_epoch = push_constant_epoch;
			}
			bind_group = shader->push_constant_bind_group;
		}
		if (bind_group == nullptr) {
			continue;
		}
		// WebGPU wants dynamic offsets ordered by binding number: dynamic
		// buffers sit at their (low) shader bindings, the push-constant ring
		// entry at the reserved high binding, so it goes last. Fixed stack
		// storage: a set carries at most 8 dynamic buffers (4-bit frame
		// indices packed into the caller's 32-bit mask) plus the ring entry.
		uint32_t offsets[9];
		uint32_t offset_count = 0;
		// A buffer with no entry in this layout gets no offset either
		// (dead-stripped by the variant, or a leftover set). The pending
		// offsets follow the set's dynamic buffers in order, so the set's
		// cached mask answers per index.
		const LocalVector<CommandBufferInfo::DynamicOffset> &pending_offsets = p_cb_info->pending_dynamic_offsets[i];
		for (uint32_t j = 0; j < pending_offsets.size(); j++) {
			const bool keep = set != nullptr ? ((set->last_offset_keep_mask >> j) & 1u) != 0 : (!layout_known || shader->layout_bindings[i].has(pending_offsets[j].binding));
			if (!keep) {
				continue;
			}
			DEV_ASSERT(offset_count < 8);
			offsets[offset_count++] = pending_offsets[j].offset;
		}
		if (wants_push_constant) {
			offsets[offset_count++] = p_cb_info->push_constant_offset;
		}
		if (p_cb_info->render_pass_encoder != nullptr) {
			if (p_cb_info->render_bundleable) {
				RenderCommandRecord rec;
				memset(&rec, 0, sizeof(rec));
				rec.type = RenderCommandRecord::TYPE_SET_BIND_GROUP;
				rec.set_bind_group.index = i;
				rec.set_bind_group.group = bind_group;
				rec.set_bind_group.offset_count = offset_count;
				if (wants_push_constant && !p_cb_info->render_push_starts.is_empty()) {
					offsets[offset_count - 1] = p_cb_info->render_push_starts.size() - 1;
					rec.set_bind_group.has_push_index = 1;
					p_cb_info->render_push_recorded = true;
				}
				for (uint32_t j = 0; j < offset_count; j++) {
					rec.set_bind_group.offsets[j] = offsets[j];
				}
				_record_render_command(p_cb_info, rec);
			} else {
				_pass_set_bind_group(p_cb_info, p_cb_info->render_pass_encoder, i, bind_group, offset_count, offset_count == 0 ? nullptr : offsets);
			}
		} else if (p_cb_info->compute_pass_encoder != nullptr) {
			wgpuComputePassEncoderSetBindGroup(p_cb_info->compute_pass_encoder, i, bind_group, offset_count, offset_count == 0 ? nullptr : offsets);
		}
	}
	p_cb_info->bind_group_dirty_mask = 0;
	p_cb_info->push_constant_dirty = false;
}

void RenderingDeviceDriverWebGPU::_close_held_depth_pass(CommandBufferInfo *p_cb_info) {
	if (p_cb_info->held_depth_pass != nullptr) {
		wgpuRenderPassEncoderEnd(p_cb_info->held_depth_pass);
		wgpuRenderPassEncoderRelease(p_cb_info->held_depth_pass);
		p_cb_info->held_depth_pass = nullptr;
		p_cb_info->held_depth_view = nullptr;
	}
}

void RenderingDeviceDriverWebGPU::_end_compute_pass(CommandBufferInfo *p_cb_info, bool p_preserve_depth_pass) {
	if (!p_preserve_depth_pass) {
		_close_held_depth_pass(p_cb_info);
	}
	if (p_cb_info->compute_pass_encoder != nullptr) {
		wgpuComputePassEncoderEnd(p_cb_info->compute_pass_encoder);
		wgpuComputePassEncoderRelease(p_cb_info->compute_pass_encoder);
		p_cb_info->compute_pass_encoder = nullptr;
		p_cb_info->current_shader = nullptr;
		p_cb_info->bind_group_dirty_mask = 0;
	}
}

void RenderingDeviceDriverWebGPU::command_bind_render_pipeline(CommandBufferID p_cmd_buffer, PipelineID p_pipeline) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	PipelineInfo *pipeline = (PipelineInfo *)p_pipeline.id;
	// The screen copy and the tonemapper also draw every frame, but a frame
	// without them shows nothing new. That is acceptable only while the
	// loading screen covers the canvas, so they wait like scene materials
	// during start-up alone. Both are created and bound in the first frame
	// that shows the scene; compiling them there synchronously ran next to
	// the start-up compiles (and a second time when the recorded list had
	// already started them).
	const bool skippable = pipeline->shader != nullptr && (pipeline->shader->draws_skippable_while_compiling || (pipeline->shader->draws_skippable_during_startup && !_past_startup()));
	if (pipeline->render_pipeline == nullptr) {
		bool compiling = false;
		if (!_share_identical_pipeline(pipeline, compiling) && compiling && g_compile_skip_enabled && skippable) {
			cb_info->render_skip_draws = true; // As below, for the identical one.
			return;
		}
	}
	if (g_compile_skip_enabled && pipeline->render_pipeline == nullptr && !pipeline->render_failed && !pipeline->async_failed) {
		PipelineInfo *relative = _ready_relative(pipeline);
		if (relative != nullptr && _request_background_compile(pipeline)) {
			pipeline = relative;
		}
	}
	if (pipeline->render_pipeline == nullptr && pipeline->async_ticket == nullptr && !pipeline->compile_queued && pipeline->fallback_skips < FALLBACK_SKIP_BINDS && _defers_fallbacks() && _is_scene_fallback(pipeline->shader)) {
		// The renderer has just asked for the pipeline this stands in for;
		// the next frame draws with that one. Bounded, because a pipeline
		// whose shader happens to use no setting looks the same and has
		// nothing to replace it.
		pipeline->fallback_skips++;
		cb_info->render_skip_draws = true;
		return;
	}
	if (g_compile_skip_enabled && pipeline->render_pipeline == nullptr && (pipeline->async_ticket != nullptr || pipeline->compile_queued || pipeline->kick_deferred) && skippable) {
		// Its background compile has not finished. Creating it here would
		// compile it a second time, synchronously, and the browser's GPU
		// thread would stall the frame until done (130-150 ms when an item
		// first appeared mid-race in Glowline). A scene material's draws come
		// back every frame, so the object appears a few frames late instead.
		if (g_compile_skip_enabled && !_past_startup() && pipeline->async_ticket != nullptr && !pipeline->async_ticket->engine_wait) {
			// Started by the warm: the start-up hold waits for it too.
			pipeline->async_ticket->engine_wait = true;
			g_engine_inflight++;
		}
		cb_info->render_skip_draws = true;
		return;
	}
	if (g_compile_skip_enabled && !_past_startup() && pipeline->render_pipeline == nullptr && !pipeline->render_failed && !pipeline->async_failed && skippable && _start_engine_compile(pipeline, true)) {
		// During start-up a scene pipeline the recorded list did not have
		// (a game without a list, or with a stale one) compiles in the
		// background with the others and the frame hold waits for it.
		// Compiling it here synchronously while those run took about 25 s
		// per pipeline on a Galaxy S25 Ultra (Adreno 830, Chrome 158):
		// Glowline's first visit with a list missing its menu pipelines
		// drew one frame every 25 s. It starts once the frame is submitted,
		// after the effects this frame compiles synchronously, and the hold
		// keeps the next frame from compiling anything while it runs.
		if (!pipeline_replay_keys.is_empty()) {
			startup_unlisted_compiles++;
		}
		cb_info->render_skip_draws = true;
		return;
	}
	if (g_compile_skip_enabled && _past_startup() && pipeline->render_pipeline == nullptr && !pipeline->render_failed && !pipeline->async_failed && pipeline->shader != nullptr && pipeline->shader->draws_skippable_while_compiling && _request_background_compile(pipeline)) {
		// After start-up, a scene pipeline nothing has compiled yet (a
		// settings change switches every scene material to a new render
		// target format) compiles in the background too. Compiling it here
		// synchronously while background compiles of the same shaders run
		// gets Chrome's GPU process killed as hung on a Galaxy S25 Ultra
		// (Adreno 830, Chrome 158): reproduced with a plain WebGPU page and
		// Glowline's own shaders, msaa_repro/pipes. The objects reappear
		// once their pipelines are ready.
		cb_info->render_skip_draws = true;
		return;
	}
	cb_info->render_skip_draws = false;
	if (!_ensure_render_pipeline(pipeline)) {
		cb_info->render_skip_draws = true; // Not with whatever is still bound.
		return;
	}
	if ((!fallback_queue.is_empty() || !fallbacks_held.is_empty()) && pipeline->shader->draws_skippable_while_compiling && !_is_scene_fallback(pipeline->shader) && _pipeline_family(pipeline)) {
		pipelines_by_family.insert(pipeline->family, pipeline);
		const uint64_t surface = fallback_queue.is_empty() ? 0 : _pipeline_surface(pipeline);
		if (surface != 0) {
			pipelines_by_surface.insert(surface, pipeline);
		}
	}
	// Depth-only passes (shadows) never use MSAA: only pipelines that draw
	// colour get a twin.
	// Listed whether or not twins run right now: a game that pauses them
	// (window.__godotWebGPUPrecompileOtherMsaa = false) from start-up still
	// gets the twins of everything it drew once it resumes them.
	if (!pipeline->msaa_twin_listed && pipeline->shader->draws_skippable_while_compiling && !pipeline->render_color_attachments.is_empty()) {
		pipeline->msaa_twin_listed = true;
		msaa_twin_queue.push_back(pipeline);
	}
	if (record_pipelines && !pipeline->key_recorded) {
		_record_pipeline_key(pipeline);
		if (pipeline->shader->draws_skippable_while_compiling && !_is_scene_fallback(pipeline->shader)) {
			_record_material(pipeline);
		}
	}
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	if (pipeline->render_depth_stencil.enable_stencil && cb_info->bound_stencil_reference != pipeline->render_depth_stencil.front_op.reference) {
		// The reference belongs to the pipeline in RenderingDevice and to the
		// pass encoder in WebGPU, with one value for front and back faces.
		if (cb_info->render_bundleable && cb_info->render_records.size() > 0) {
			// A bundle cannot set it.
			_render_pass_flush_records(cb_info);
		}
		cb_info->bound_stencil_reference = pipeline->render_depth_stencil.front_op.reference;
		_pass_set_stencil_reference(cb_info, cb_info->render_pass_encoder, cb_info->bound_stencil_reference);
	}
	cb_info->bound_vertex_format = (const void *)pipeline->render_vertex_format.id;
	if (use_state_skip && cb_info->bound_pipeline == (const void *)pipeline->render_pipeline) {
		// Same pipeline, same layout: the bound groups all still apply, so
		// only sets the engine has changed since need binding again.
		return;
	}
	cb_info->bound_pipeline = pipeline->render_pipeline;
	if (cb_info->render_bundleable) {
		RenderCommandRecord rec;
		memset(&rec, 0, sizeof(rec));
		rec.type = RenderCommandRecord::TYPE_SET_PIPELINE;
		rec.set_pipeline.pipeline = pipeline->render_pipeline;
		_record_render_command(cb_info, rec);
	} else {
		_pass_set_pipeline(cb_info, cb_info->render_pass_encoder, pipeline->render_pipeline);
	}
	cb_info->current_shader = pipeline->shader;
	cb_info->bind_group_dirty_mask = (1u << MAX_BIND_GROUPS) - 1;
}

void RenderingDeviceDriverWebGPU::command_bind_render_uniform_sets(CommandBufferID p_cmd_buffer, VectorView<UniformSetID> p_uniform_sets, ShaderID p_shader, uint32_t p_first_set_index, uint32_t p_set_count, uint32_t p_dynamic_offsets) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	for (uint32_t i = 0; i < p_set_count; i++) {
		const uint32_t set_index = p_first_set_index + i;
		ERR_FAIL_COND(set_index >= MAX_BIND_GROUPS);
		UniformSetInfo *uniform_set = (UniformSetInfo *)p_uniform_sets[i].id;
		cb_info->pending_bind_groups[set_index] = uniform_set;
		cb_info->bind_group_dirty_mask |= uint8_t(1u << set_index);
		cb_info->pending_dynamic_offsets[set_index].clear();
		for (uint32_t j = 0; j < uniform_set->dynamic_bindings.size(); j++) {
			CommandBufferInfo::DynamicOffset dynamic_offset;
			dynamic_offset.binding = uniform_set->dynamic_bindings[j];
			dynamic_offset.offset = 0;
			cb_info->pending_dynamic_offsets[set_index].push_back(dynamic_offset);
		}
	}
}

void RenderingDeviceDriverWebGPU::command_render_draw(CommandBufferID p_cmd_buffer, uint32_t p_vertex_count, uint32_t p_instance_count, uint32_t p_base_vertex, uint32_t p_first_instance) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	if (cb_info->render_skip_draws || _push_constants_lost(cb_info)) {
		return;
	}
	cb_info->render_pass_has_work = true;
	_flush_bind_groups(cb_info);
	const uint32_t first_vertex = p_base_vertex + (uint32_t)_bind_arena_vertex_buffers(cb_info, true);
	if (cb_info->render_bundleable) {
		RenderCommandRecord rec;
		memset(&rec, 0, sizeof(rec));
		rec.type = RenderCommandRecord::TYPE_DRAW;
		rec.draw.param_index = cb_info->render_draw_params.size();
		DrawParams params;
		params.args[0] = p_vertex_count;
		params.args[1] = p_instance_count;
		params.args[2] = first_vertex;
		params.args[3] = p_first_instance;
		cb_info->render_draw_params.push_back(params);
		_record_render_command(cb_info, rec);
		return;
	}
	_pass_draw(cb_info, cb_info->render_pass_encoder, p_vertex_count, p_instance_count, first_vertex, p_first_instance);
}

void RenderingDeviceDriverWebGPU::command_render_draw_indexed(CommandBufferID p_cmd_buffer, uint32_t p_index_count, uint32_t p_instance_count, uint32_t p_first_index, int32_t p_vertex_offset, uint32_t p_first_instance) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	if (cb_info->render_skip_draws || _push_constants_lost(cb_info)) {
		return;
	}
	cb_info->render_pass_has_work = true;
	_flush_bind_groups(cb_info);
	const int32_t vertex_offset = p_vertex_offset + _bind_arena_vertex_buffers(cb_info, true);
	if (cb_info->render_bundleable) {
		RenderCommandRecord rec;
		memset(&rec, 0, sizeof(rec));
		rec.type = RenderCommandRecord::TYPE_DRAW_INDEXED;
		rec.draw_indexed.param_index = cb_info->render_draw_params.size();
		DrawParams params;
		params.args[0] = p_index_count;
		params.args[1] = p_instance_count;
		params.args[2] = p_first_index + cb_info->bound_index_first;
		params.args[3] = (uint32_t)vertex_offset;
		params.args[4] = p_first_instance;
		cb_info->render_draw_params.push_back(params);
		_record_render_command(cb_info, rec);
		return;
	}
	_pass_draw_indexed(cb_info, cb_info->render_pass_encoder, p_index_count, p_instance_count, p_first_index + cb_info->bound_index_first, vertex_offset, p_first_instance);
}

uint64_t RenderingDeviceDriverWebGPU::get_resource_native_handle(DriverResource p_type, ID p_driver_id) {
	// Expose standalone buffers to the module's WebGPU bridge. An arena
	// allocation has no independently bindable handle at offset zero.
	if (p_type == DRIVER_RESOURCE_BUFFER && p_driver_id.id) {
		const BufferInfo *buffer = (const BufferInfo *)p_driver_id.id;
		return buffer->arena_chunk < 0 ? uintptr_t(buffer->buffer) : 0;
	}
	return 0;
}

void RenderingDeviceDriverWebGPU::command_render_draw_indexed_indirect(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset, uint32_t p_draw_count, uint32_t p_stride) {
	CommandBufferInfo *cb = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb->render_pass_encoder);
	if (cb->render_skip_draws || _push_constants_lost(cb)) {
		return;
	}
	const BufferInfo *args = (const BufferInfo *)p_indirect_buffer.id;
	const uint64_t stride = p_stride ? p_stride : 20;
	ERR_FAIL_COND(p_draw_count && (p_offset > args->size || (p_draw_count - 1) * stride + 20 > args->size - p_offset));
	cb->render_pass_has_work = true;
	_flush_bind_groups(cb);
	_bind_arena_vertex_buffers(cb, false);
	// A GPU-produced firstIndex is relative to the allocation. Temporarily
	// bind at its real offset, then restore the arena's direct-draw state.
	auto bind_index = [&](uint64_t p_at) {
		if (cb->render_bundleable) {
			RenderCommandRecord rec = {};
			rec.type = RenderCommandRecord::TYPE_SET_INDEX_BUFFER;
			rec.set_index_buffer.buffer = cb->bound_index_buffer;
			rec.set_index_buffer.format = cb->bound_index_format;
			rec.set_index_buffer.offset = p_at;
			_record_render_command(cb, rec);
		} else {
			_pass_set_index_buffer(cb, cb->render_pass_encoder, cb->bound_index_buffer, cb->bound_index_format, p_at, WGPU_WHOLE_SIZE);
		}
	};
	if (cb->bound_index_first) {
		bind_index(uint64_t(cb->bound_index_first) * (cb->bound_index_format == WGPUIndexFormat_Uint16 ? 2 : 4));
	}
	for (uint32_t i = 0; i < p_draw_count; i++) {
		const uint64_t at = args->base + p_offset + i * stride;
		if (cb->render_bundleable) {
			RenderCommandRecord rec = {};
			rec.type = RenderCommandRecord::TYPE_DRAW_INDEXED_INDIRECT;
			rec.draw_indirect.buffer = args->buffer;
			rec.draw_indirect.offset = at;
			_record_render_command(cb, rec);
		} else {
			_pass_draw_indexed_indirect(cb, cb->render_pass_encoder, args->buffer, at);
		}
	}
	if (cb->bound_index_first) {
		bind_index(cb->bound_index_offset);
	}
}

void RenderingDeviceDriverWebGPU::command_render_draw_indirect(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset, uint32_t p_draw_count, uint32_t p_stride) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	if (cb_info->render_skip_draws || _push_constants_lost(cb_info)) {
		return;
	}
	cb_info->render_pass_has_work = true;
	_flush_bind_groups(cb_info);
	// The vertex offset sits in the indirect buffer, so arena vertex buffers
	// keep ordinary offset binds here.
	_bind_arena_vertex_buffers(cb_info, false);
	for (uint32_t i = 0; i < p_draw_count; i++) {
		if (cb_info->render_bundleable) {
			RenderCommandRecord rec;
			memset(&rec, 0, sizeof(rec));
			rec.type = RenderCommandRecord::TYPE_DRAW_INDIRECT;
			rec.draw_indirect.buffer = ((BufferInfo *)p_indirect_buffer.id)->buffer;
			rec.draw_indirect.offset = p_offset + i * p_stride;
			_record_render_command(cb_info, rec);
		} else {
			_pass_draw_indirect(cb_info, cb_info->render_pass_encoder, ((BufferInfo *)p_indirect_buffer.id)->buffer, p_offset + i * p_stride);
		}
	}
}

void RenderingDeviceDriverWebGPU::command_render_bind_vertex_buffers(CommandBufferID p_cmd_buffer, uint32_t p_binding_count, const BufferID *p_buffers, const uint64_t *p_offsets, uint64_t p_dynamic_offsets) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	for (uint32_t i = 0; i < p_binding_count; i++) {
		const BufferInfo *buffer = (const BufferInfo *)p_buffers[i].id;
		const uint64_t offset = p_offsets[i];
		if (i < CommandBufferInfo::TRACKED_VERTEX_SLOTS) {
			if (buffer->arena_chunk >= 0) {
				// Bound at the next draw, when the pipeline's vertex format
				// says whether the offset can move into baseVertex.
				cb_info->arena_vertex[i].info = buffer;
				cb_info->arena_vertex[i].offset = offset;
				cb_info->arena_vertex_mask |= 1u << i;
				continue;
			}
			cb_info->arena_vertex_mask &= ~(1u << i);
		}
		_set_vertex_buffer_tracked(cb_info, i, buffer->buffer, offset);
	}
}

void RenderingDeviceDriverWebGPU::_set_vertex_buffer_tracked(CommandBufferInfo *p_cb, uint32_t p_slot, WGPUBuffer p_buffer, uint64_t p_offset) {
	if (p_slot < CommandBufferInfo::TRACKED_VERTEX_SLOTS) {
		CommandBufferInfo::BoundVertexBuffer &bound = p_cb->bound_vertex_buffers[p_slot];
		if (use_state_skip && bound.buffer == p_buffer && bound.offset == p_offset) {
			return;
		}
		bound.buffer = p_buffer;
		bound.offset = p_offset;
	}
	if (p_cb->render_bundleable) {
		RenderCommandRecord rec;
		memset(&rec, 0, sizeof(rec));
		rec.type = RenderCommandRecord::TYPE_SET_VERTEX_BUFFER;
		rec.set_vertex_buffer.slot = p_slot;
		rec.set_vertex_buffer.buffer = p_buffer;
		rec.set_vertex_buffer.offset = p_offset;
		_record_render_command(p_cb, rec);
	} else {
		_pass_set_vertex_buffer(p_cb, p_cb->render_pass_encoder, p_slot, p_buffer, p_offset, WGPU_WHOLE_SIZE);
	}
}

int32_t RenderingDeviceDriverWebGPU::_bind_arena_vertex_buffers(CommandBufferInfo *p_cb, bool p_allow_rebase) {
	if (p_cb->arena_vertex_mask == 0) {
		return 0;
	}
	// When the pipeline reads a single per-vertex stream and it lives in the
	// arena, bind the chunk at 0 and return the buffer's start in vertices for
	// baseVertex: consecutive draws of different meshes then keep one bind.
	// Arena starts are multiples of VERTEX_ARENA_ALIGNMENT; a stride that
	// does not divide the start keeps an ordinary offset bind.
	const VertexFormatInfo *format = (const VertexFormatInfo *)p_cb->bound_vertex_format;
	int32_t rebased_slot = -1;
	int32_t vertex_add = 0;
	if (p_allow_rebase && format != nullptr && format->single_vertex_slot >= 0 && (p_cb->arena_vertex_mask & (1u << format->single_vertex_slot))) {
		const CommandBufferInfo::ArenaVertexBinding &binding = p_cb->arena_vertex[format->single_vertex_slot];
		const uint64_t start = binding.info->base + binding.offset;
		if (start % format->single_vertex_stride == 0 && start / format->single_vertex_stride <= (uint64_t)INT32_MAX) {
			rebased_slot = format->single_vertex_slot;
			vertex_add = (int32_t)(start / format->single_vertex_stride);
		}
	}
	uint32_t mask = p_cb->arena_vertex_mask;
	while (mask != 0) {
		const uint32_t slot = __builtin_ctz(mask);
		mask &= mask - 1;
		const CommandBufferInfo::ArenaVertexBinding &binding = p_cb->arena_vertex[slot];
		_set_vertex_buffer_tracked(p_cb, slot, binding.info->buffer, (int32_t)slot == rebased_slot ? 0 : binding.info->base + binding.offset);
	}
	return vertex_add;
}

void RenderingDeviceDriverWebGPU::command_render_bind_index_buffer(CommandBufferID p_cmd_buffer, BufferID p_buffer, IndexBufferFormat p_format, uint64_t p_offset) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	const WGPUIndexFormat format = p_format == INDEX_BUFFER_FORMAT_UINT16 ? WGPUIndexFormat_Uint16 : WGPUIndexFormat_Uint32;
	const BufferInfo *buffer_info = (const BufferInfo *)p_buffer.id;
	const WGPUBuffer index_buffer = buffer_info->buffer;
	uint64_t offset = p_offset;
	uint32_t first = 0;
	if (buffer_info->arena_chunk >= 0) {
		// Bind the chunk at 0 and move the buffer's start into firstIndex.
		// Arena offsets are 16-byte aligned and bind offsets are multiples
		// of the index size, so the division is exact.
		const uint64_t index_size = format == WGPUIndexFormat_Uint16 ? 2 : 4;
		first = (uint32_t)((buffer_info->base + p_offset) / index_size);
		offset = 0;
	}
	cb_info->bound_index_first = first;
	if (use_state_skip && cb_info->bound_index_buffer == index_buffer && cb_info->bound_index_format == format && cb_info->bound_index_offset == offset) {
		return;
	}
	cb_info->bound_index_buffer = index_buffer;
	cb_info->bound_index_format = format;
	cb_info->bound_index_offset = offset;
	if (cb_info->render_bundleable) {
		RenderCommandRecord rec;
		memset(&rec, 0, sizeof(rec));
		rec.type = RenderCommandRecord::TYPE_SET_INDEX_BUFFER;
		rec.set_index_buffer.buffer = index_buffer;
		rec.set_index_buffer.format = format;
		rec.set_index_buffer.offset = offset;
		_record_render_command(cb_info, rec);
		return;
	}
	_pass_set_index_buffer(cb_info, cb_info->render_pass_encoder, index_buffer, format, offset, WGPU_WHOLE_SIZE);
}

void RenderingDeviceDriverWebGPU::command_render_set_viewport(CommandBufferID p_cmd_buffer, VectorView<Rect2i> p_viewports) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	ERR_FAIL_COND(p_viewports.size() == 0);
	if (cb_info->render_bundleable && cb_info->render_records.size() > 0) {
		// Mid-pass viewport changes cannot live inside a bundle.
		_render_pass_flush_records(cb_info);
	}
	const Rect2i &viewport = p_viewports[0];
	_pass_set_viewport(cb_info, cb_info->render_pass_encoder, viewport.position.x, viewport.position.y, viewport.size.width, viewport.size.height, 0.0f, 1.0f);
}

void RenderingDeviceDriverWebGPU::command_render_set_scissor(CommandBufferID p_cmd_buffer, VectorView<Rect2i> p_scissors) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	ERR_FAIL_COND(p_scissors.size() == 0);
	if (cb_info->render_bundleable && cb_info->render_records.size() > 0) {
		// Mid-pass scissor changes (2D canvas clips) cannot live in a bundle.
		_render_pass_flush_records(cb_info);
	}
	const Rect2i &scissor = p_scissors[0];
	_pass_set_scissor_rect(cb_info, cb_info->render_pass_encoder, scissor.position.x, scissor.position.y, scissor.size.width, scissor.size.height);
}

void RenderingDeviceDriverWebGPU::command_render_set_blend_constants(CommandBufferID p_cmd_buffer, const Color &p_constants) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->render_pass_encoder);
	if (cb_info->render_bundleable && cb_info->render_records.size() > 0) {
		// Blend constants are pass-encoder state; a bundle cannot set them.
		_render_pass_flush_records(cb_info);
	}
	WGPUColor color = { p_constants.r, p_constants.g, p_constants.b, p_constants.a };
	_pass_set_blend_constant(cb_info, cb_info->render_pass_encoder, &color);
}

// Specialization constants become override values keyed by @id. Only ids
// present in the shader's reflection are supplied: WebGPU rejects constants
// that do not exist in the module.
static void _specialization_constants_to_wgpu(const HashSet<uint32_t> &p_module_ids, VectorView<RenderingDeviceCommons::PipelineSpecializationConstant> p_constants, LocalVector<CharString> &r_keys, LocalVector<WGPUConstantEntry> &r_entries) {
	for (uint32_t i = 0; i < p_constants.size(); i++) {
		const RenderingDeviceCommons::PipelineSpecializationConstant &constant = p_constants[i];
		if (!p_module_ids.has(constant.constant_id)) {
			continue;
		}
		r_keys.push_back(String::num_uint64(constant.constant_id).utf8());
		WGPUConstantEntry entry = WGPU_CONSTANT_ENTRY_INIT;
		entry.key = { r_keys[r_keys.size() - 1].get_data(), WGPU_STRLEN };
		switch (constant.type) {
			case RenderingDeviceCommons::PIPELINE_SPECIALIZATION_CONSTANT_TYPE_FLOAT:
				entry.value = constant.float_value;
				break;
			case RenderingDeviceCommons::PIPELINE_SPECIALIZATION_CONSTANT_TYPE_INT:
				entry.value = constant.int_value;
				break;
			default:
				entry.value = constant.bool_value ? 1.0 : 0.0;
				break;
		}
		r_entries.push_back(entry);
	}
}

// Builds the pipeline object. Split out from render_pipeline_create so the
// work can happen at first bind instead of at creation.
WGPURenderPipeline RenderingDeviceDriverWebGPU::_build_render_pipeline(const ShaderInfo *shader, VertexFormatID p_vertex_format, RenderPrimitive p_render_primitive, PipelineRasterizationState p_rasterization_state, PipelineMultisampleState p_multisample_state, PipelineDepthStencilState p_depth_stencil_state, PipelineColorBlendState p_blend_state, VectorView<int32_t> p_color_attachments, BitField<PipelineDynamicStateFlags> p_dynamic_state, RenderPassID p_render_pass, uint32_t p_render_subpass, VectorView<PipelineSpecializationConstant> p_specialization_constants, PipelineAsyncTicket *p_async_ticket, uint64_t *r_key, LocalVector<uint32_t> *r_description, uint64_t *r_targets, bool p_ready_only) {
	const RenderPassInfo *pass = (const RenderPassInfo *)p_render_pass.id;

	WGPUPrimitiveTopology topology;
	switch (p_render_primitive) {
		case RENDER_PRIMITIVE_POINTS:
			topology = WGPUPrimitiveTopology_PointList;
			break;
		case RENDER_PRIMITIVE_LINES:
			topology = WGPUPrimitiveTopology_LineList;
			break;
		case RENDER_PRIMITIVE_LINESTRIPS:
			topology = WGPUPrimitiveTopology_LineStrip;
			break;
		case RENDER_PRIMITIVE_TRIANGLES:
			topology = WGPUPrimitiveTopology_TriangleList;
			break;
		case RENDER_PRIMITIVE_TRIANGLE_STRIPS:
		case RENDER_PRIMITIVE_TRIANGLE_STRIPS_WITH_RESTART_INDEX:
			topology = WGPUPrimitiveTopology_TriangleStrip;
			break;
		default:
			ERR_FAIL_V_MSG(nullptr, vformat("Unsupported render primitive %d on WebGPU.", p_render_primitive));
	}

	LocalVector<CharString> vertex_constant_keys;
	LocalVector<WGPUConstantEntry> vertex_constants;
	LocalVector<CharString> fragment_constant_keys;
	LocalVector<WGPUConstantEntry> fragment_constants;

	WGPUVertexState vertex_state = WGPU_VERTEX_STATE_INIT;
	WGPUFragmentState fragment_state = WGPU_FRAGMENT_STATE_INIT;
	bool has_fragment = false;
	bool has_vertex = false;
	for (uint32_t i = 0; i < shader->module_stages.size(); i++) {
		if (shader->module_stages[i] == SHADER_STAGE_VERTEX) {
			has_vertex = true;
			vertex_state.module = shader->modules[i];
			if (i < shader->module_override_ids.size()) {
				_specialization_constants_to_wgpu(shader->module_override_ids[i], p_specialization_constants, vertex_constant_keys, vertex_constants);
			}
		} else if (shader->module_stages[i] == SHADER_STAGE_FRAGMENT) {
			fragment_state.module = shader->modules[i];
			if (i < shader->module_override_ids.size()) {
				_specialization_constants_to_wgpu(shader->module_override_ids[i], p_specialization_constants, fragment_constant_keys, fragment_constants);
			}
			has_fragment = true;
		}
	}
	// The modules may not exist yet (see _ensure_shader_modules).
	ERR_FAIL_COND_V_MSG(!has_vertex, nullptr, "Render pipelines require a vertex stage.");
	vertex_state.entryPoint = { SHADER_ENTRY_POINT, WGPU_STRLEN };
	vertex_state.constantCount = vertex_constants.size();
	vertex_state.constants = vertex_constants.ptr();
	const VertexFormatInfo *vertex_format = (const VertexFormatInfo *)p_vertex_format.id;
	if (vertex_format != nullptr) {
		vertex_state.bufferCount = vertex_format->buffer_layouts.size();
		vertex_state.buffers = vertex_format->buffer_layouts.ptr();
	}

	// Fragment targets come from the render pass's color attachments, blend
	// state from the pipeline description.
	LocalVector<WGPUColorTargetState> targets;
	LocalVector<WGPUBlendState> blend_states;
	blend_states.resize(p_blend_state.attachments.size());
	const WGPUDepthStencilState *depth_stencil_ptr = nullptr;
	WGPUDepthStencilState depth_stencil = WGPU_DEPTH_STENCIL_STATE_INIT;
	for (uint32_t i = 0; i < pass->attachments.size(); i++) {
		if (pass->attachments[i].is_resolve_target) {
			continue;
		}
		if (pass->attachments[i].is_depth_stencil) {
			depth_stencil.format = pass->attachments[i].format;
			depth_stencil.depthWriteEnabled = p_depth_stencil_state.enable_depth_write ? WGPUOptionalBool_True : WGPUOptionalBool_False;
			depth_stencil.depthCompare = p_depth_stencil_state.enable_depth_test ? _compare_op_to_wgpu(p_depth_stencil_state.depth_compare_operator) : WGPUCompareFunction_Always;
			if (p_depth_stencil_state.enable_stencil) {
				depth_stencil.stencilFront.compare = _compare_op_to_wgpu(p_depth_stencil_state.front_op.compare);
				depth_stencil.stencilFront.failOp = _stencil_op_to_wgpu(p_depth_stencil_state.front_op.fail);
				depth_stencil.stencilFront.depthFailOp = _stencil_op_to_wgpu(p_depth_stencil_state.front_op.depth_fail);
				depth_stencil.stencilFront.passOp = _stencil_op_to_wgpu(p_depth_stencil_state.front_op.pass);
				depth_stencil.stencilBack.compare = _compare_op_to_wgpu(p_depth_stencil_state.back_op.compare);
				depth_stencil.stencilBack.failOp = _stencil_op_to_wgpu(p_depth_stencil_state.back_op.fail);
				depth_stencil.stencilBack.depthFailOp = _stencil_op_to_wgpu(p_depth_stencil_state.back_op.depth_fail);
				depth_stencil.stencilBack.passOp = _stencil_op_to_wgpu(p_depth_stencil_state.back_op.pass);
				depth_stencil.stencilReadMask = p_depth_stencil_state.front_op.compare_mask;
				depth_stencil.stencilWriteMask = p_depth_stencil_state.front_op.write_mask;
			}
			if (p_rasterization_state.depth_bias_enabled) {
				depth_stencil.depthBias = (int32_t)p_rasterization_state.depth_bias_constant_factor;
				depth_stencil.depthBiasSlopeScale = p_rasterization_state.depth_bias_slope_factor;
				depth_stencil.depthBiasClamp = p_rasterization_state.depth_bias_clamp;
			}
			depth_stencil_ptr = &depth_stencil;
			continue;
		}
		WGPUColorTargetState target = WGPU_COLOR_TARGET_STATE_INIT;
		target.format = pass->attachments[i].format;
		const uint32_t blend_index = targets.size();
		if (blend_index < p_blend_state.attachments.size()) {
			const PipelineColorBlendState::Attachment &blend = p_blend_state.attachments[blend_index];
			target.writeMask = (blend.write_r ? WGPUColorWriteMask_Red : WGPUColorWriteMask_None) | (blend.write_g ? WGPUColorWriteMask_Green : WGPUColorWriteMask_None) | (blend.write_b ? WGPUColorWriteMask_Blue : WGPUColorWriteMask_None) | (blend.write_a ? WGPUColorWriteMask_Alpha : WGPUColorWriteMask_None);
			if (blend.enable_blend) {
				WGPUBlendState &blend_state = blend_states[blend_index];
				blend_state.color.srcFactor = _blend_factor_to_wgpu(blend.src_color_blend_factor);
				blend_state.color.dstFactor = _blend_factor_to_wgpu(blend.dst_color_blend_factor);
				blend_state.color.operation = _blend_op_to_wgpu(blend.color_blend_op);
				blend_state.alpha.srcFactor = _blend_factor_to_wgpu(blend.src_alpha_blend_factor);
				blend_state.alpha.dstFactor = _blend_factor_to_wgpu(blend.dst_alpha_blend_factor);
				blend_state.alpha.operation = _blend_op_to_wgpu(blend.alpha_blend_op);
				target.blend = &blend_state;
			}
		}
		if ((shader->fragment_output_mask & (1u << blend_index)) == 0 || pass->attachment_less) {
			// No fragment output feeds this target (or the target is the
			// synthetic one of an attachment-less pass); a nonzero write mask
			// is a validation error on WebGPU.
			target.writeMask = WGPUColorWriteMask_None;
		}
		targets.push_back(target);
	}

	WGPURenderPipelineDescriptor pipeline_desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
	pipeline_desc.layout = shader->pipeline_layout;
	pipeline_desc.vertex = vertex_state;
	pipeline_desc.primitive.topology = topology;
	pipeline_desc.primitive.frontFace = p_rasterization_state.front_face == POLYGON_FRONT_FACE_CLOCKWISE ? WGPUFrontFace_CW : WGPUFrontFace_CCW;
	pipeline_desc.primitive.cullMode = p_rasterization_state.cull_mode == POLYGON_CULL_FRONT ? WGPUCullMode_Front : (p_rasterization_state.cull_mode == POLYGON_CULL_BACK ? WGPUCullMode_Back : WGPUCullMode_None);
	// Depth clamping keeps geometry that crosses the near or far plane
	// rasterizing over its full screen extent instead of being clipped
	// against it. The clustered builder rasterizes light, decal and probe
	// proxy volumes and depends on it: without clamping, every proxy the
	// camera sits inside loses the part in front of the near plane, so those
	// elements go unrecorded in the clusters that plane crosses and their
	// contribution ends at a straight line on screen.
	pipeline_desc.primitive.unclippedDepth = p_rasterization_state.enable_depth_clamp && device_has_depth_clip_control;
	pipeline_desc.multisample.count = _wgpu_sample_count(p_multisample_state.sample_count);
	pipeline_desc.multisample.mask = p_multisample_state.sample_mask.is_empty() ? 0xFFFFFFFF : p_multisample_state.sample_mask[0];
	pipeline_desc.multisample.alphaToCoverageEnabled = p_multisample_state.enable_alpha_to_coverage;
	pipeline_desc.depthStencil = depth_stencil_ptr;
	if (has_fragment) {
		fragment_state.entryPoint = { SHADER_ENTRY_POINT, WGPU_STRLEN };
		fragment_state.constantCount = fragment_constants.size();
		fragment_state.constants = fragment_constants.ptr();
		fragment_state.targetCount = targets.size();
		fragment_state.targets = targets.ptr();
		pipeline_desc.fragment = &fragment_state;
	}

	if (r_key != nullptr) {
		uint64_t h = _fnv64_value(shader->source_hash, (uint32_t)1);
		h = _hash_constants(h, pipeline_desc.vertex.constantCount, pipeline_desc.vertex.constants);
		h = _fnv64_value(h, (uint32_t)pipeline_desc.vertex.bufferCount);
		for (size_t b = 0; b < pipeline_desc.vertex.bufferCount; b++) {
			const WGPUVertexBufferLayout &buffer = pipeline_desc.vertex.buffers[b];
			h = _fnv64_value(h, buffer.arrayStride);
			h = _fnv64_value(h, buffer.stepMode);
			h = _fnv64_value(h, (uint32_t)buffer.attributeCount);
			for (size_t a = 0; a < buffer.attributeCount; a++) {
				h = _fnv64_value(h, buffer.attributes[a].format);
				h = _fnv64_value(h, buffer.attributes[a].offset);
				h = _fnv64_value(h, buffer.attributes[a].shaderLocation);
			}
		}
		h = _fnv64_value(h, pipeline_desc.primitive.topology);
		h = _fnv64_value(h, pipeline_desc.primitive.stripIndexFormat);
		h = _fnv64_value(h, pipeline_desc.primitive.frontFace);
		h = _fnv64_value(h, pipeline_desc.primitive.cullMode);
		h = _fnv64_value(h, (uint32_t)pipeline_desc.primitive.unclippedDepth);
		h = _fnv64_value(h, pipeline_desc.multisample.count);
		h = _fnv64_value(h, pipeline_desc.multisample.mask);
		h = _fnv64_value(h, (uint32_t)pipeline_desc.multisample.alphaToCoverageEnabled);
		h = _fnv64_value(h, (uint32_t)(depth_stencil_ptr != nullptr));
		if (depth_stencil_ptr != nullptr) {
			// Field by field: the struct has padding and a chain pointer.
			h = _fnv64_value(h, depth_stencil.format);
			h = _fnv64_value(h, depth_stencil.depthWriteEnabled);
			h = _fnv64_value(h, depth_stencil.depthCompare);
			for (const WGPUStencilFaceState *face : { &depth_stencil.stencilFront, &depth_stencil.stencilBack }) {
				h = _fnv64_value(h, face->compare);
				h = _fnv64_value(h, face->failOp);
				h = _fnv64_value(h, face->depthFailOp);
				h = _fnv64_value(h, face->passOp);
			}
			h = _fnv64_value(h, depth_stencil.stencilReadMask);
			h = _fnv64_value(h, depth_stencil.stencilWriteMask);
			h = _fnv64_value(h, depth_stencil.depthBias);
			h = _fnv64_value(h, depth_stencil.depthBiasSlopeScale);
			h = _fnv64_value(h, depth_stencil.depthBiasClamp);
		}
		h = _fnv64_value(h, (uint32_t)has_fragment);
		if (has_fragment) {
			h = _hash_constants(h, fragment_state.constantCount, fragment_state.constants);
			h = _fnv64_value(h, (uint32_t)targets.size());
			for (const WGPUColorTargetState &target : targets) {
				h = _fnv64_value(h, target.format);
				h = _fnv64_value(h, target.writeMask);
				h = _fnv64_value(h, (uint32_t)(target.blend != nullptr));
				if (target.blend != nullptr) {
					h = _fnv64_value(h, target.blend->color.operation);
					h = _fnv64_value(h, target.blend->color.srcFactor);
					h = _fnv64_value(h, target.blend->color.dstFactor);
					h = _fnv64_value(h, target.blend->alpha.operation);
					h = _fnv64_value(h, target.blend->alpha.srcFactor);
					h = _fnv64_value(h, target.blend->alpha.dstFactor);
				}
			}
		}
		*r_key = h;
		if (r_targets != nullptr) {
			h = _fnv64_value(14695981039346656037ULL, pipeline_desc.multisample.count);
			h = _fnv64_value(h, depth_stencil_ptr != nullptr ? (uint32_t)depth_stencil.format : 0u);
			for (const WGPUColorTargetState &target : targets) {
				h = _fnv64_value(h, target.format);
			}
			*r_targets = h;
		}
		if (r_description != nullptr) {
			_describe_render_pipeline(pipeline_desc, *r_description);
		}
		return nullptr;
	}
	if (!_ensure_shader_modules(shader)) {
		return nullptr;
	}
	for (uint32_t i = 0; i < shader->module_stages.size(); i++) {
		if (shader->module_stages[i] == SHADER_STAGE_VERTEX) {
			pipeline_desc.vertex.module = shader->modules[i];
		} else if (shader->module_stages[i] == SHADER_STAGE_FRAGMENT) {
			fragment_state.module = shader->modules[i];
		}
	}
	// Set after the key: names the shader in browser errors and traces.
	pipeline_desc.label = { shader->name.get_data(), WGPU_STRLEN };

	if (p_ready_only) {
		return godot_js_webgpu_try_ready_pipeline(device, &pipeline_desc);
	}
	if (p_async_ticket != nullptr) {
		// Background warm: the descriptor is fully serialized during the
		// call, so the stack-owned state above needs no extended lifetime.
		WGPUCreateRenderPipelineAsyncCallbackInfo callback_info = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
		callback_info.mode = WGPUCallbackMode_AllowSpontaneous;
		callback_info.callback = _on_render_pipeline_async;
		callback_info.userdata1 = p_async_ticket;
		p_async_ticket->kicked = true;
		wgpuDeviceCreateRenderPipelineAsync(device, &pipeline_desc, callback_info);
		return nullptr;
	}

	perf.pipelines_created++;
	if (WebGPUFrameTrace::enabled) {
		WebGPUFrameTrace::sample[WebGPUFrameTrace::PIPELINES]++;
	}
	WGPURenderPipeline render_pipeline = wgpuDeviceCreateRenderPipeline(device, &pipeline_desc);
	ERR_FAIL_NULL_V_MSG(render_pipeline, nullptr, "Failed to create a WebGPU render pipeline.");

	return render_pipeline;
}

bool RenderingDeviceDriverWebGPU::_pipeline_draws_scene_view(const PipelineInfo *p_pipeline) const {
	// A pass that draws the camera's view writes a color target, or (a
	// depth-only pre-pass) the scene's depth-stencil buffer; shadow maps are
	// depth-only and have no stencil.
	const RenderPassInfo *render_pass = (const RenderPassInfo *)p_pipeline->render_pass.id;
	if (render_pass == nullptr) {
		return true;
	}
	for (const RenderPassAttachment &attachment : render_pass->attachments) {
		if (!attachment.is_depth_stencil || attachment.format == WGPUTextureFormat_Depth24PlusStencil8 || attachment.format == WGPUTextureFormat_Depth32FloatStencil8) {
			return true;
		}
	}
	return false;
}

bool RenderingDeviceDriverWebGPU::_is_scene_fallback(const ShaderInfo *p_shader) const {
	// The renderer compiles a scene's settings into its pipelines
	// (specialization constants 0 and 1) and has one more per material that
	// reads them at run time instead, to draw with while the right one still
	// compiles. That one holds every branch, so it takes the longest.
	if (p_shader == nullptr || !p_shader->draws_skippable_while_compiling) {
		return false;
	}
	for (const HashSet<uint32_t> &ids : p_shader->module_override_ids) {
		if (ids.has(0) || ids.has(1)) {
			return false;
		}
	}
	return true;
}

bool RenderingDeviceDriverWebGPU::_pipeline_family(PipelineInfo *p_pipeline) {
	if (!p_pipeline->family_valid) {
		if (p_pipeline->shader == nullptr || !_pipeline_key(p_pipeline)) {
			return false;
		}
		_build_render_pipeline(p_pipeline->shader, p_pipeline->render_vertex_format,
				p_pipeline->render_primitive, p_pipeline->render_rasterization, p_pipeline->render_multisample,
				p_pipeline->render_depth_stencil, p_pipeline->render_blend,
				VectorView<int32_t>(p_pipeline->render_color_attachments.ptr(), p_pipeline->render_color_attachments.size()),
				p_pipeline->render_dynamic_state, p_pipeline->render_pass, p_pipeline->render_subpass,
				VectorView<PipelineSpecializationConstant>((const PipelineSpecializationConstant *)nullptr, 0), nullptr, &p_pipeline->family, nullptr, &p_pipeline->targets);
		p_pipeline->family = _fnv64_value(p_pipeline->family, p_pipeline->instance_layout.load());
		p_pipeline->family_valid = true;
	}
	return true;
}

RenderingDeviceDriverWebGPU::PipelineInfo *RenderingDeviceDriverWebGPU::_ready_relative(PipelineInfo *p_pipeline) {
	if ((fallback_queue.is_empty() && fallbacks_held.is_empty()) || !_past_startup() || pipelines_by_family.is_empty() || p_pipeline->shader == nullptr || !p_pipeline->shader->draws_skippable_while_compiling || _is_scene_fallback(p_pipeline->shader) || !_pipeline_family(p_pipeline)) {
		return nullptr;
	}
	PipelineInfo **found = pipelines_by_family.getptr(p_pipeline->family);
	if (found != nullptr && (*found)->render_pipeline != nullptr) {
		return *found;
	}
	_release_held_fallback(p_pipeline);
	return nullptr;
}

uint64_t RenderingDeviceDriverWebGPU::_pipeline_surface(PipelineInfo *p_pipeline) {
	const uint64_t key = p_pipeline->surface_key;
	return key == 0 || !_pipeline_family(p_pipeline) ? 0 : _fnv64_value(p_pipeline->targets, key);
}

void RenderingDeviceDriverWebGPU::_release_held_fallback(PipelineInfo *p_wanted) {
	const uint64_t surface = fallbacks_held.is_empty() ? 0 : _pipeline_surface(p_wanted);
	for (uint32_t i = 0; surface != 0 && i < fallbacks_held.size(); i++) {
		if (_pipeline_surface(fallbacks_held[i]) == surface) {
			fallbacks_held[i]->fallback_released = true;
			if (fallbacks_held[i]->fallback_standby && !fallback_standby_reported) {
				fallback_standby_reported = true;
				print_line("WebGPU: something is drawn in a way res://webgpu_pipelines.keys does not have (a recorded material without its lightmap, for example) and stays invisible until its shaders are compiled. Record a session that shows it (?recordpipelines).");
			}
			fallback_queue.push_back(fallbacks_held[i]);
			fallbacks_held.remove_at(i--);
		}
	}
}

void RenderingDeviceDriverWebGPU::one_time_work_done() {
	if (!g_hold_startup_done) {
		godot_js_webgpu_report_one_time_work();
	}
}

bool RenderingDeviceDriverWebGPU::render_pipeline_try_exact(PipelineID p_pipeline) {
	WEBGPU_MAIN_THREAD_GUARD(render_pipeline_try_exact(p_pipeline));
	PipelineInfo *pipeline = (PipelineInfo *)p_pipeline.id;
	if (!pipeline || pipeline->render_failed) {
		return false;
	}
	if (pipeline->render_pipeline != nullptr) {
		return true;
	}
	if (pipeline->render_pending && !pipeline->async_failed && !pipeline->async_ticket && !pipeline->kick_deferred && !pipeline->compile_queued) {
		bool compiling = false;
		if (_share_identical_pipeline(pipeline, compiling)) {
			return true;
		}
		if (!compiling) {
			_request_background_compile(pipeline);
		}
	}
	return false;
}

bool RenderingDeviceDriverWebGPU::render_pipeline_is_ready(PipelineID p_pipeline) {
	const PipelineInfo *pipeline = (const PipelineInfo *)p_pipeline.id;
	return !g_compile_skip_enabled || pipeline->render_pipeline != nullptr || pipeline->render_failed || !pipeline->render_pending;
}

void RenderingDeviceDriverWebGPU::render_pipeline_set_surface_key(PipelineID p_pipeline, uint64_t p_key, uint32_t p_instance_layout) {
	PipelineInfo *pipeline = (PipelineInfo *)p_pipeline.id;
	pipeline->surface_key = p_key;
	pipeline->instance_layout = p_instance_layout;
	if (record_pipelines && _is_scene_fallback(pipeline->shader)) {
		_record_material(pipeline);
	}
}

void RenderingDeviceDriverWebGPU::scene_material_noted(uint32_t p_material, bool p_used) {
	WEBGPU_MAIN_THREAD_GUARD(scene_material_noted(p_material, p_used));
	if (record_pipelines) {
		(p_used ? materials_used : materials_covered).insert(p_material);
		pipeline_recorded_keys_dirty = true;
	}
}

void RenderingDeviceDriverWebGPU::_record_material(PipelineInfo *p_pipeline) {
	WEBGPU_MAIN_THREAD_GUARD(_record_material(p_pipeline));
	const uint32_t material = uint32_t(p_pipeline->surface_key >> 32);
	if (material == 0) {
		return;
	}
	if (_is_scene_fallback(p_pipeline->shader)) {
		if (!_pipeline_key(p_pipeline)) {
			return;
		}
		if (recorded_materials.has(material)) {
			recorded_standby_keys.insert(p_pipeline->key);
			pipeline_recorded_keys_dirty = true;
		} else {
			recorded_fallbacks[material].push_back(p_pipeline->key);
			pipeline_recorded_keys_dirty = true;
		}
		return;
	}
	recorded_materials.insert(material);
	const LocalVector<uint64_t> *fallbacks = recorded_fallbacks.getptr(material);
	if (fallbacks != nullptr) {
		for (const uint64_t key : *fallbacks) {
			recorded_standby_keys.insert(key);
		}
		recorded_fallbacks.erase(material);
		pipeline_recorded_keys_dirty = true;
	}
}

bool RenderingDeviceDriverWebGPU::_defers_fallbacks() const {
	// Behind the loading screen nothing is seen, so the first frames wait
	// for the pipelines the scene is drawn with and skip the fallbacks.
	return use_late_fallbacks && g_compile_skip_enabled && g_pipeline_hold_enabled && !_past_startup();
}

RenderingDeviceDriver::PipelineID RenderingDeviceDriverWebGPU::render_pipeline_create(ShaderID p_shader, VertexFormatID p_vertex_format, RenderPrimitive p_render_primitive, PipelineRasterizationState p_rasterization_state, PipelineMultisampleState p_multisample_state, PipelineDepthStencilState p_depth_stencil_state, PipelineColorBlendState p_blend_state, VectorView<int32_t> p_color_attachments, BitField<PipelineDynamicStateFlags> p_dynamic_state, RenderPassID p_render_pass, uint32_t p_render_subpass, VectorView<PipelineSpecializationConstant> p_specialization_constants) {
	WEBGPU_MAIN_THREAD_GUARD(render_pipeline_create(p_shader, p_vertex_format, p_render_primitive, p_rasterization_state, p_multisample_state, p_depth_stencil_state, p_blend_state, p_color_attachments, p_dynamic_state, p_render_pass, p_render_subpass, p_specialization_constants));

	// Deferred to first bind, like compute pipelines: creating one is what
	// makes the browser compile the shader, and about a third of the render
	// pipelines a scene builds are never drawn with. The render pass and
	// vertex format are referenced by id, which the rendering device keeps
	// for the lifetime of the device in its format caches.
	PipelineInfo *pipeline = memnew(PipelineInfo);
	pipeline->shader = (const ShaderInfo *)p_shader.id;
	pipeline->render_pending = true;
	pipeline->render_vertex_format = p_vertex_format;
	pipeline->render_primitive = p_render_primitive;
	pipeline->render_rasterization = p_rasterization_state;
	pipeline->render_multisample = p_multisample_state;
	pipeline->render_depth_stencil = p_depth_stencil_state;
	pipeline->render_blend = p_blend_state;
	pipeline->render_dynamic_state = p_dynamic_state;
	pipeline->render_pass = p_render_pass;
	pipeline->render_subpass = p_render_subpass;
	pipeline->render_color_attachments.resize(p_color_attachments.size());
	for (uint32_t i = 0; i < p_color_attachments.size(); i++) {
		pipeline->render_color_attachments[i] = p_color_attachments[i];
	}
	pipeline->render_constants.resize(p_specialization_constants.size());
	for (uint32_t i = 0; i < p_specialization_constants.size(); i++) {
		pipeline->render_constants[i] = p_specialization_constants[i];
	}
	if (pipeline->shader->over_inter_stage_limit) {
		pipeline->render_failed = true;
		ERR_PRINT_ONCE(vformat("A material of shader '%s' passes more values from vertex() to fragment() than this device allows (%d) and is not drawn.", String::utf8(pipeline->shader->name.get_data()), device_limits.maxInterStageShaderVariables));
		return PipelineID(pipeline);
	}
	bool compiling = false;
	if (_share_identical_pipeline(pipeline, compiling) || compiling) {
		return PipelineID(pipeline); // Nothing to compile (see pipelines_by_key).
	}
	const bool late_fallback = _defers_fallbacks() && _is_scene_fallback(pipeline->shader);
	if (late_fallback) {
		fallback_queue.push_back(pipeline);
	} else {
		pipeline_warm_queue.push_back(pipeline);
		_replay_if_recorded(pipeline);
	}
	if (!late_fallback && g_compile_skip_enabled && !_past_startup() && pipeline->shader->draws_skippable_while_compiling && pipeline->render_pipeline == nullptr && pipeline->async_ticket == nullptr && _pipeline_draws_scene_view(pipeline)) {
		// A scene material pipeline created during start-up: the renderer
		// creates these when an object is added (the ubershader variants it
		// can always draw the object with). Compile it now and let the
		// start-up hold wait for it, so objects that come into view later
		// (karts beside Glowline's menu camera, at the race start) are drawn
		// with their materials straight away instead of being skipped. Only
		// the passes that draw the view wait (color, and the depth
		// pre-pass, whose depth alone would leave a black hole); shadow
		// variants compile in the background, where a late one only delays
		// a shadow. On a return visit the browser's shader cache makes these
		// quick.
		_start_engine_compile(pipeline, false);
	}
	// Listed at creation as well as at bind: the renderer's ubershader
	// pipelines come from the recorded list but are rarely drawn with, and
	// without their twins an MSAA switch compiles each one fresh.
	if (pipeline->shader->draws_skippable_while_compiling && !pipeline->render_color_attachments.is_empty()) {
		pipeline->msaa_twin_listed = true;
		msaa_twin_queue.push_back(pipeline);
	}
	return PipelineID(pipeline);
}

void RenderingDeviceDriverWebGPU::_on_render_pipeline_async(WGPUCreatePipelineAsyncStatus p_status, WGPURenderPipeline p_pipeline, WGPUStringView p_message, void *p_userdata1, void *p_userdata2) {
	if (g_warm_inflight > 0) {
		g_warm_inflight--;
	}
	PipelineAsyncTicket *ticket = (PipelineAsyncTicket *)p_userdata1;
	if (ticket->uses_slot && ticket->driver != nullptr && ticket->driver->precompiles_in_flight > 0) {
		ticket->driver->precompiles_in_flight--;
		ticket->driver->_pump_precompiles();
	}
	if (ticket->msaa_twin && ticket->driver != nullptr && ticket->driver->msaa_twins_in_flight > 0) {
		ticket->driver->msaa_twins_in_flight--;
	}
	if (ticket->engine_wait && g_engine_inflight > 0) {
		g_engine_inflight--;
	}
	if (ticket->replay && g_replay_inflight > 0) {
		g_replay_inflight--;
	}
	PipelineInfo *pipeline = ticket->pipeline;
	const bool succeeded = p_status == WGPUCreatePipelineAsyncStatus_Success && p_pipeline != nullptr;
	if (pipeline == nullptr && ticket->precompile_key != 0) {
		// Compiled from a recorded description before the engine created
		// the pipeline: keep the result for it.
		PrecompiledPipeline *precompiled = ticket->driver->pipeline_precompiled.getptr(ticket->precompile_key);
		if (precompiled != nullptr && precompiled->ticket == ticket && succeeded) {
			precompiled->ticket = nullptr;
			precompiled->render = p_pipeline;
		} else {
			if (precompiled != nullptr && precompiled->ticket == ticket) {
				ticket->driver->pipeline_precompiled.erase(ticket->precompile_key);
			}
			if (succeeded) {
				wgpuRenderPipelineRelease(p_pipeline);
			}
		}
		memdelete(ticket);
		return;
	}
	if (pipeline == nullptr || pipeline->render_pipeline != nullptr || pipeline->render_failed) {
		// The owner was freed, or the bind-time sync path resolved it first.
		if (succeeded) {
			wgpuRenderPipelineRelease(p_pipeline);
		}
	} else if (succeeded) {
		pipeline->render_pipeline = p_pipeline;
		pipeline->render_pending = false;
	} else {
		pipeline->async_failed = true;
	}
	// An async failure is deliberately not latched: if anything ever binds
	// this pipeline, the sync path reports the error once with full context.
	if (pipeline != nullptr) {
		pipeline->async_ticket = nullptr;
	}
	memdelete(ticket);
}

void RenderingDeviceDriverWebGPU::_on_compute_pipeline_async(WGPUCreatePipelineAsyncStatus p_status, WGPUComputePipeline p_pipeline, WGPUStringView p_message, void *p_userdata1, void *p_userdata2) {
	if (g_warm_inflight > 0) {
		g_warm_inflight--;
	}
	PipelineAsyncTicket *ticket = (PipelineAsyncTicket *)p_userdata1;
	if (ticket->uses_slot && ticket->driver != nullptr && ticket->driver->precompiles_in_flight > 0) {
		ticket->driver->precompiles_in_flight--;
		ticket->driver->_pump_precompiles();
	}
	if (ticket->engine_wait && g_engine_inflight > 0) {
		g_engine_inflight--;
	}
	if (ticket->replay && g_replay_inflight > 0) {
		g_replay_inflight--;
	}
	PipelineInfo *pipeline = ticket->pipeline;
	const bool succeeded = p_status == WGPUCreatePipelineAsyncStatus_Success && p_pipeline != nullptr;
	if (pipeline == nullptr && ticket->precompile_key != 0) {
		PrecompiledPipeline *precompiled = ticket->driver->pipeline_precompiled.getptr(ticket->precompile_key);
		if (precompiled != nullptr && precompiled->ticket == ticket && succeeded) {
			precompiled->ticket = nullptr;
			precompiled->compute = p_pipeline;
		} else {
			if (precompiled != nullptr && precompiled->ticket == ticket) {
				ticket->driver->pipeline_precompiled.erase(ticket->precompile_key);
			}
			if (succeeded) {
				wgpuComputePipelineRelease(p_pipeline);
			}
		}
		memdelete(ticket);
		return;
	}
	if (pipeline == nullptr || pipeline->compute_pipeline != nullptr || pipeline->compute_failed) {
		if (succeeded) {
			wgpuComputePipelineRelease(p_pipeline);
		}
	} else if (succeeded) {
		pipeline->compute_pipeline = p_pipeline;
		pipeline->compute_pending = false;
	}
	if (pipeline != nullptr) {
		pipeline->async_ticket = nullptr;
	}
	memdelete(ticket);
}

// A verified loading screen can end just before the application's final
// queue fence. Leave a short window for that fence and the first input.
// Only defer the opportunistic fallback pop. Keep actual binds, pending
// counters, required shader compiles and the renderer's holds unchanged.
bool RenderingDeviceDriverWebGPU::_yield_speculative_fallbacks() {
	if (!fallback_handoff_checked) {
		fallback_handoff_checked = true;
		if (focus_browser_pack && g_end_on_clean_reveal && use_late_fallbacks &&
				g_compile_skip_enabled && g_pipeline_hold_enabled && godot_js_webgpu_clean_reveal()) {
			fallback_resume_frame = present_count + 12;
			fallback_resume_usec = OS::get_singleton()->get_ticks_usec() + 240000;
		}
	}
	return present_count < fallback_resume_frame && OS::get_singleton()->get_ticks_usec() < fallback_resume_usec;
}

void RenderingDeviceDriverWebGPU::_pump_pipeline_warm_queue() {
	if (!fallback_queue.is_empty() && !_defers_fallbacks() && !godot_js_webgpu_loading_shown() && !_yield_speculative_fallbacks() && g_warm_inflight == 0 && frame_end_compiles.is_empty() && precompile_queue.is_empty() && engine_compile_queue.is_empty()) {
		// One at a time: on a phone the browser compiles them one after the
		// other, and anything the game asks for meanwhile waits its turn.
		// It leaves the queue once compiled: until the queue is empty, a
		// ready relative is preferred over a missing fallback.
		PipelineInfo *pipeline = fallback_queue[0];
		bool compiling = false;
		PipelineInfo **own = use_held_fallbacks && pipeline->render_pipeline == nullptr && !pipeline->fallback_released ? pipelines_by_surface.getptr(_pipeline_surface(pipeline)) : nullptr;
		const bool standby = use_held_fallbacks && pipeline->render_pipeline == nullptr && !pipeline->fallback_released && !fallback_standby_keys.is_empty() && _pipeline_key(pipeline) && fallback_standby_keys.has(pipeline->key);
		if (own != nullptr || standby) {
			if (standby && !own && !standby_hint_applied) {
				standby_hint_applied = true;
				print_line("WebGPU: held a recorded fallback until first demand.");
			}
			pipeline->fallback_standby = own == nullptr;
			fallbacks_held.push_back(pipeline);
			fallback_queue.remove_at(0);
		} else if (pipeline->render_pipeline != nullptr || _share_identical_pipeline(pipeline, compiling) || (!compiling && !_request_background_compile(pipeline))) {
			fallback_queue.remove_at(0);
			if (fallback_queue.is_empty() && fallbacks_held.is_empty()) {
				pipelines_by_family.clear();
			}
		}
		if (fallback_queue.is_empty()) {
			pipelines_by_surface.clear(); // Only read above.
		}
	}
	// Deferred pipelines (see render/compute_pipeline_create) are handed to
	// the browser for BACKGROUND compilation a few per presented frame: the
	// bind-time sync create stays the correctness fence, and by then the
	// browser's pipeline cache has usually already done the work. Throttling
	// keeps the warm from re-creating the create-burst that saturates the
	// Dawn wire, which is what the deferral fixed in the first place.
	if (!use_pipeline_warm) {
		godot_js_webgpu_report_warm_pending(0);
		return;
	}
	// Drain hard while the app is young - the load/overlay window, where a
	// stall-free first interaction matters more than main-thread headroom
	// (async creates do not block the Dawn wire the way the old eager sync
	// creation burst did) - then drop to a trickle.
	// Only the initial frozen desktop cover can return mode 2. This
	// budget applies to speculative work inside this pump, never to
	// synchronous demand, later scenes or the user precompilemax setting.
	const bool covered_boot = boot_slots && focus_browser_pack && g_compile_skip_enabled &&
			g_pipeline_hold_enabled && present_count < 900 && godot_js_webgpu_loading_shown() == 2;
	const uint32_t warm_limit = covered_boot ? 48u : precompile_max;
	const uint32_t warm_per_frame = covered_boot ? 32u : (present_count < 900 ? 16u : 2u);
	uint32_t kicked = 0;
	// Recorded pipelines compile first: the general warm would otherwise
	// fill the browser's compile workers with pipelines this game may never
	// bind while the ones its first frames need wait behind them.
	// After start-up nothing is warmed speculatively: a background compile
	// running when the engine compiles a pipeline synchronously can lose
	// the device (see _request_background_compile).
	const bool past_startup = g_compile_skip_enabled && _past_startup();
	if (past_startup && !startup_report_done) {
		startup_report_done = true;
		if (startup_unlisted_compiles > 0) {
			// A plain line, not a warning: a settings change made during
			// start-up binds pipelines no list has either.
			print_line(vformat("WebGPU: %d scene pipeline(s) bound during start-up were not in res://webgpu_pipelines.keys, so the first frames waited for them. If the game has not just changed graphics settings, re-record the list with ?recordpipelines.", startup_unlisted_compiles));
		}
	}
	// A game that ships a recorded pipeline list already compiles what its
	// sessions use. Warming every pipeline the renderer creates on top of
	// that compiled 284 pipelines instead of 121 at a Glowline cold start
	// (GI, SDFGI, VoxelGI and depth-of-field variants it never uses) and
	// saved no synchronous compile; on a phone each one costs about a
	// second of a compile worker.
	// It also waits for a few frames that compile nothing synchronously: a
	// game without a list compiles each effect synchronously the first time
	// it runs, and a background compile running then is the start-up
	// version of the hazard above (53 such overlaps at a Glowline cold
	// start without its list).
	// With a list, the warm still compiles the scene material pipelines the
	// renderer creates when objects are added (their ubershader variants),
	// and nothing else: those are what an object needs to be drawn when it
	// first comes into view, and a session's list only has the ones it drew.
	// Karts kept beside Glowline's menu camera came into view at the race
	// start without one and were skipped (drawn as black depth holes) for
	// seconds on a phone.
	const bool warm = !past_startup && present_count - last_sync_compile_frame >= BACKGROUND_COMPILE_QUIET_FRAMES;
	// The browser pack can cover the startup effects without a native key
	// list. Require actual usage of every recorded entry on this device.
	// Only narrow speculation. Scene fallbacks and all real binds keep
	// their ordinary paths, including effects first encountered later.
	const bool warm_scene_only = !pipeline_replay_keys.is_empty() ||
			(warm && focus_browser_pack && boot_slots && g_compile_skip_enabled && g_pipeline_hold_enabled && godot_js_webgpu_pack_covers_warm());
	// At most as many in flight as the recorded list allows, and effect
	// pipelines first: an effect still compiling when its pass first runs
	// is compiled again synchronously alongside everything else in flight
	// (239 warm compiles were pending when Glowline's first 3D frame,
	// without its list, compiled 38 effects synchronously).
	while (warm && g_replay_inflight == 0 && kicked < warm_per_frame && pipeline_warm_queue.size() > 0 && (warm_limit == 0 || g_warm_inflight - MIN(g_warm_inflight, msaa_twins_in_flight) < warm_limit)) {
		int64_t pick = warm_scene_only ? -1 : 0;
		for (uint32_t i = 0; i < pipeline_warm_queue.size(); i++) {
			const ShaderInfo *shader = pipeline_warm_queue[i]->shader;
			if (shader != nullptr && shader->draws_skippable_while_compiling == warm_scene_only) {
				pick = i;
				break;
			}
		}
		if (pick < 0) {
			break;
		}
		PipelineInfo *pipeline = pipeline_warm_queue[pick];
		pipeline_warm_queue.remove_at(pick);
		if (_kick_pipeline_async(pipeline)) {
			kicked++;
		}
	}
	if (pipeline_recorded_keys_dirty) {
		_publish_pipeline_keys();
	}
	// Publish the backlog only when it changes (one boundary crossing).
	static int last_reported_pending = -1;
	uint32_t queued = 0;
	if (warm) {
		for (uint32_t i = 0; i < pipeline_warm_queue.size(); i++) {
			const ShaderInfo *shader = pipeline_warm_queue[i]->shader;
			queued += (!warm_scene_only || (shader != nullptr && shader->draws_skippable_while_compiling)) ? 1 : 0;
		}
	}
	const int pending = (int)(queued + g_warm_inflight - MIN(g_warm_inflight, msaa_twins_in_flight));
	if (pending != last_reported_pending) {
		last_reported_pending = pending;
		godot_js_webgpu_report_warm_pending(pending);
	}
}

bool RenderingDeviceDriverWebGPU::has_background_compiles() {
	return g_has_background_compiles;
}

void RenderingDeviceDriverWebGPU::announce_sync_compile() {
	g_sync_compile_announced = true;
}

bool RenderingDeviceDriverWebGPU::compiles_in_background(const String &p_shader_name) {
	return p_shader_name.begins_with("SceneForward");
}

bool RenderingDeviceDriverWebGPU::wants_frame_hold() {
	// Recorded pipelines start compiling in the background as soon as their
	// shader exists, but the engine creates some of them only in the frame
	// that first draws with them. One still compiling when bound has to be
	// created again synchronously, and the browser's GPU thread then waits
	// for that compile, stalling presentation. Skipping main loop
	// iterations while any recorded compile is in flight returns to the
	// event loop instead, so the compiles finish in parallel and their
	// results arrive before anything binds them. A skipped iteration
	// consumes nothing: one-shot work (lookup tables, sky radiance, probes
	// updated once) simply runs a little later.
	if (!g_pipeline_hold_enabled) {
		return false;
	}
	// Mid-game, holding stops the whole game for as long as a compile takes
	// (1.2-1.5 s when an item first appeared mid-race in Glowline); the
	// draws of a material still compiling are skipped instead (see
	// command_bind_render_pipeline), so only start-up is held. Start-up can
	// load more than one scene (Glowline's menu, then its track), so each
	// one is held until the first PIPELINE_HOLD_STARTUP_FRAMES frames have
	// been presented.
	// Start-up also ends when the loading screen goes: a hold after that
	// stops a game the player is watching (Glowline's countdown froze for
	// three frames of 130-150 ms on a phone while effects it creates there
	// compiled), and a skipped draw does not.
	// A full pack can finish without ever needing a hold. In that case
	// requiring g_hold_seen would let a later gameplay compile freeze the
	// main loop, despite an already completed, clean presentation. Never
	// interrupt an active hold or relax the initial loading criteria.
	if (g_end_on_clean_reveal && g_compile_skip_enabled && !g_hold_startup_done && !g_hold_seen && !g_hold_started_usec && g_engine_inflight == 0 && g_present_count > 0 && godot_js_webgpu_clean_reveal()) {
		g_hold_startup_done = true;
		print_line("WebGPU: completed startup after a clean reveal without a frame hold.");
	}
	if (g_compile_skip_enabled && !g_hold_started_usec && (g_hold_startup_done || g_present_count > PIPELINE_HOLD_STARTUP_FRAMES || (g_hold_seen && !godot_js_webgpu_loading_shown()))) {
		g_hold_startup_done = true;
		return false;
	}
	bool hold = false;
	// With draws of still-compiling pipelines skipped, start-up waits only
	// for the pipelines the engine has created; the rest of the recorded
	// list keeps compiling in the background while the game runs.
	const uint32_t pending = g_compile_skip_enabled ? g_engine_inflight : g_replay_inflight + g_precompiles_queued;
	if (pending > 0) {
		const uint64_t now = OS::get_singleton()->get_ticks_usec();
		const uint64_t episode = g_hold_started_usec ? now - g_hold_started_usec : 0;
		// Bounded, so a compile that never reports back cannot stop the game.
		hold = g_hold_spent_usec + episode < PIPELINE_HOLD_BUDGET_USEC;
		if (hold && !g_hold_started_usec) {
			g_hold_started_usec = now;
			g_hold_seen = true;
		}
	}
	if (hold) {
		g_hold_frames++;
		godot_js_webgpu_report_frame_hold((int)pending);
	} else if (g_hold_started_usec) {
		godot_js_webgpu_report_frame_hold(0);
		const uint64_t spent = OS::get_singleton()->get_ticks_usec() - g_hold_started_usec;
		g_hold_spent_usec += spent;
		g_hold_started_usec = 0;
		print_verbose(vformat("WebGPU: held %d frame(s), %d ms, while recorded pipelines compiled.", g_hold_frames, spent / 1000));
		g_hold_frames = 0;
		if (!g_compile_skip_enabled) {
			g_hold_startup_done = true;
		}
	}
	return hold;
}

bool RenderingDeviceDriverWebGPU::_get_wgsl(const ShaderInfo::StageCode &p_code, Vector<uint8_t> &r_wgsl) {
	if (p_code.compression_flags == 0) {
		r_wgsl = p_code.bytes; // As exports store it.
		return (uint32_t)r_wgsl.size() == p_code.size;
	}
	r_wgsl.resize(p_code.size);
	return _decompress_wgsl(p_code.bytes.ptr(), p_code.bytes.size(), p_code.compression_flags, r_wgsl.ptrw(), p_code.size);
}

bool RenderingDeviceDriverWebGPU::_ensure_shader_modules(const ShaderInfo *p_shader) {
	if (p_shader->modules_created) {
		return true;
	}
	if (p_shader->modules_failed) {
		return false;
	}
	for (uint32_t i = 0; i < p_shader->stage_code.size(); i++) {
		if (p_shader->modules[i] != nullptr) {
			continue;
		}
		Vector<uint8_t> wgsl;
		if (!_get_wgsl(p_shader->stage_code[i], wgsl)) {
			p_shader->modules_failed = true;
			ERR_FAIL_V_MSG(false, vformat("Failed to decompress the WGSL of %s stage #%d.", p_shader->name.get_data(), i));
		}
		WGPUShaderSourceWGSL wgsl_source = WGPU_SHADER_SOURCE_WGSL_INIT;
		wgsl_source.code = { (const char *)wgsl.ptr(), (size_t)wgsl.size() };
		WGPUShaderModuleDescriptor module_desc = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
		module_desc.nextInChain = &wgsl_source.chain;
		p_shader->modules[i] = wgpuDeviceCreateShaderModule(device, &module_desc);
		if (p_shader->modules[i] == nullptr) {
			p_shader->modules_failed = true;
			ERR_FAIL_V_MSG(false, vformat("Failed to create a WebGPU shader module for %s stage #%d.", p_shader->name.get_data(), i));
		}
	}
	p_shader->modules_created = true;
	return true;
}

static constexpr uint64_t MSAA_TWIN_IDLE_FRAMES = 180;
static constexpr uint32_t MSAA_TWIN_MAX_IN_FLIGHT = 2;

void RenderingDeviceDriverWebGPU::_pump_msaa_twins() {
	// Read every frame while twins wait, so a game that clears the flag
	// before a settings change stops new twins at once (see
	// docs/webgpu-game-authors.md).
	if (!msaa_twin_queue.is_empty() || (present_count & 63) == 0) {
		msaa_twins_enabled = godot_js_webgpu_precompile_other_msaa() != 0;
	}
	// Only once nothing else has compiled, in the background or synchronously,
	// for MSAA_TWIN_IDLE_FRAMES: a synchronous compile alongside background
	// ones can lose the device on some phones (see _request_background_compile),
	// and twins started the moment other work ends would delay what the game
	// waits for next. At most MSAA_TWIN_MAX_IN_FLIGHT at a time, so a settings
	// change finds few of them ahead of its own compiles.
	const uint32_t others = g_warm_inflight - MIN(g_warm_inflight, msaa_twins_in_flight);
	if (others > 0 || !frame_end_compiles.is_empty() || !precompile_queue.is_empty() || !engine_compile_queue.is_empty() || last_sync_compile_frame > msaa_twins_busy_frame) {
		msaa_twins_busy_frame = present_count;
	}
	if (!msaa_twins_enabled || msaa_twin_queue.is_empty() || !_past_startup() || present_count - msaa_twins_busy_frame < MSAA_TWIN_IDLE_FRAMES) {
		return;
	}
	const uint32_t limit = MSAA_TWIN_MAX_IN_FLIGHT;
	while (msaa_twins_in_flight < limit && !msaa_twin_queue.is_empty()) {
		PipelineInfo *pipeline = msaa_twin_queue[0];
		msaa_twin_queue.remove_at(0);
		if (pipeline->shader == nullptr) {
			continue;
		}
		if (pipeline->render_pipeline == nullptr) {
			// Never compiled, so never drawn with or recorded: no twin. Binding
			// it later lists it again.
			pipeline->msaa_twin_listed = false;
			continue;
		}
		// The same pipeline for the other sample count: MSAA 2x and 8x map to
		// 4x (see _wgpu_sample_count), so the twins are 1x and 4x. Alpha to
		// coverage only applies with MSAA.
		PipelineMultisampleState twin = pipeline->render_multisample;
		if (twin.sample_count == TEXTURE_SAMPLES_1) {
			twin.sample_count = TEXTURE_SAMPLES_4;
		} else {
			twin.sample_count = TEXTURE_SAMPLES_1;
			twin.enable_alpha_to_coverage = false;
		}
		const VectorView<int32_t> attachments(pipeline->render_color_attachments.ptr(), pipeline->render_color_attachments.size());
		const VectorView<PipelineSpecializationConstant> constants(pipeline->render_constants.ptr(), pipeline->render_constants.size());
		uint64_t key = 0;
		_build_render_pipeline(pipeline->shader, pipeline->render_vertex_format, pipeline->render_primitive, pipeline->render_rasterization, twin,
				pipeline->render_depth_stencil, pipeline->render_blend, attachments, pipeline->render_dynamic_state, pipeline->render_pass, pipeline->render_subpass, constants, nullptr, &key);
		if (key == 0 || pipeline_precompiled.has(key) || pipeline_claimed_keys.has(key)) {
			continue;
		}
		PipelineAsyncTicket *ticket = memnew(PipelineAsyncTicket);
		ticket->precompile_key = key;
		ticket->driver = this;
		ticket->msaa_twin = true;
		PrecompiledPipeline entry;
		entry.ticket = ticket;
		pipeline_precompiled.insert(key, entry);
		// Lets the engine's pipeline for that sample count adopt the result
		// when it creates it (see _replay_if_recorded).
		pipeline_replay_keys.insert(key);
		_build_render_pipeline(pipeline->shader, pipeline->render_vertex_format, pipeline->render_primitive, pipeline->render_rasterization, twin,
				pipeline->render_depth_stencil, pipeline->render_blend, attachments, pipeline->render_dynamic_state, pipeline->render_pass, pipeline->render_subpass, constants, ticket);
		if (!ticket->kicked) {
			pipeline_precompiled.erase(key);
			memdelete(ticket);
			continue;
		}
		msaa_twins_in_flight++;
		g_warm_inflight++;
	}
}

bool RenderingDeviceDriverWebGPU::_past_startup() const {
	// The first hold can end within a few frames, while the scene is still
	// loading; start-up also spans the warm's first frames.
	return (present_count > PIPELINE_HOLD_STARTUP_FRAMES || (g_compile_skip_enabled && g_hold_startup_done)) && !g_hold_started_usec;
}

bool RenderingDeviceDriverWebGPU::_request_background_compile(PipelineInfo *p_pipeline) {
	if (!g_compile_skip_enabled || !_past_startup()) {
		return _kick_pipeline_async(p_pipeline);
	}
	if (p_pipeline->async_ticket != nullptr || p_pipeline->kick_deferred) {
		return true;
	}
	if (p_pipeline->shader == nullptr || p_pipeline->shader->modules.is_empty() || p_pipeline->async_failed) {
		return false;
	}
	if (!(p_pipeline->render_pending && p_pipeline->render_pipeline == nullptr && !p_pipeline->render_failed) &&
			!(p_pipeline->compute_pending && p_pipeline->compute_pipeline == nullptr && !p_pipeline->compute_failed)) {
		return false;
	}
	// On a Galaxy S25 Ultra (Adreno 830, Chrome 158) a large synchronous
	// compile made while background compiles run gets the browser's GPU
	// process killed as hung, whether or not they compile the same shaders
	// (testbed msaa_repro/pipes). A frame can still compile something
	// synchronously (an effect pipeline, first used at a settings change),
	// so background compiles requested while it is recorded start once it
	// has been submitted, and only after a few frames without one: at a
	// settings change the sky and its lighting filters compile synchronously
	// a frame or two after the scene materials ask for theirs.
	if (frame_end_compiles.is_empty()) {
		frame_end_compiles_since = present_count;
	}
	p_pipeline->kick_deferred = true;
	frame_end_compiles.push_back(p_pipeline);
	return true;
}

void RenderingDeviceDriverWebGPU::_flush_frame_end_compiles() {
	if (g_sync_compile_announced.exchange(false)) {
		last_sync_compile_frame = present_count;
	}
	if (frame_end_compiles.is_empty()) {
		return;
	}
	// Capped, so something compiling synchronously every frame cannot keep
	// the scene from ever appearing.
	if (present_count - last_sync_compile_frame < BACKGROUND_COMPILE_QUIET_FRAMES && present_count - frame_end_compiles_since < BACKGROUND_COMPILE_MAX_WAIT_FRAMES) {
		return;
	}
	for (PipelineInfo *pipeline : frame_end_compiles) {
		pipeline->kick_deferred = false;
		if (pipeline->render_pipeline != nullptr || pipeline->compute_pipeline != nullptr) {
			continue;
		}
		if (!_kick_pipeline_async(pipeline)) {
			// Never retried in the background: the next bind compiles it
			// synchronously, which reports any error once.
			pipeline->async_failed = true;
		}
	}
	frame_end_compiles.clear();
}

void RenderingDeviceDriverWebGPU::_note_sync_compile(const ShaderInfo *p_shader, uint32_t p_cache_reuses_before) {
	// The synchronous binding API may return an already prepared JS pipeline.
	// Only a cache miss actually compiles, and needs the quiet-frame accounting.
	if ((uint32_t)godot_js_webgpu_sync_pipeline_reuse_count() != p_cache_reuses_before) {
		return;
	}
	last_sync_compile_frame = present_count;
	if (!_past_startup()) {
		return;
	}
	if (g_warm_inflight == 0) {
		return;
	}
	perf.sync_compiles_during_background++;
	sync_compiles_during_background_total++;
	if (!p_shader->warned_sync_compile) {
		p_shader->warned_sync_compile = true;
		WARN_PRINT(vformat("WebGPU: %s compiled synchronously while %d background compile(s) ran. On some Android phones (Adreno 830, Chrome 158) this loses the device; wait for window.__godotWebGPUCompilesPending to reach 0 before changing graphics settings.", p_shader->name.get_data(), (int)g_warm_inflight));
	}
}

bool RenderingDeviceDriverWebGPU::_kick_pipeline_async(PipelineInfo *p_pipeline) {
	PipelineInfo *pipeline = p_pipeline;
	if (pipeline->async_ticket != nullptr || pipeline->shader == nullptr || pipeline->shader->modules.is_empty()) {
		return false;
	}
	const bool warm_render = pipeline->render_pending && pipeline->render_pipeline == nullptr && !pipeline->render_failed;
	const bool warm_compute = !warm_render && pipeline->compute_pending && pipeline->compute_pipeline == nullptr && !pipeline->compute_failed;
	if (warm_render) {
		// The engine also creates render pipelines around null shader
		// variants and never binds them; warming those would surface the
		// vertex-stage error the deferral keeps silent. The warm stays
		// quiet - the bind-time path is the designated reporter.
		bool has_vertex = false;
		for (uint32_t i = 0; i < pipeline->shader->module_stages.size(); i++) {
			if (pipeline->shader->module_stages[i] == SHADER_STAGE_VERTEX) {
				has_vertex = true;
				break;
			}
		}
		if (!has_vertex) {
			return false;
		}
	} else if (!warm_compute) {
		return false;
	}
	PipelineAsyncTicket *ticket = memnew(PipelineAsyncTicket);
	ticket->pipeline = pipeline;
	pipeline->async_ticket = ticket;
	if (warm_render) {
		_build_render_pipeline(pipeline->shader, pipeline->render_vertex_format,
				pipeline->render_primitive, pipeline->render_rasterization, pipeline->render_multisample,
				pipeline->render_depth_stencil, pipeline->render_blend,
				VectorView<int32_t>(pipeline->render_color_attachments.ptr(), pipeline->render_color_attachments.size()),
				pipeline->render_dynamic_state, pipeline->render_pass, pipeline->render_subpass,
				VectorView<PipelineSpecializationConstant>(pipeline->render_constants.ptr(), pipeline->render_constants.size()), ticket);
	} else {
		_create_compute_pipeline(pipeline->shader, VectorView<PipelineSpecializationConstant>(pipeline->compute_constants.ptr(), pipeline->compute_constants.size()), ticket);
	}
	if (!ticket->kicked) {
		// The build bailed before reaching the API; reclaim the ticket.
		pipeline->async_ticket = nullptr;
		memdelete(ticket);
		return false;
	}
	g_warm_inflight++;
	return true;
}

bool RenderingDeviceDriverWebGPU::_kick_recorded_pipeline(const ShaderInfo *p_shader, const LocalVector<uint32_t> &p_description, PipelineAsyncTicket *p_ticket) {
	if (!_ensure_shader_modules(p_shader)) {
		return false;
	}
	PipelineDescriptionReader reader{ p_description };
	const uint32_t kind = reader.u32();
	if (kind == PIPELINE_DESCRIPTION_COMPUTE) {
		if (p_shader->modules.is_empty()) {
			return false;
		}
		LocalVector<CharString> keys;
		LocalVector<WGPUConstantEntry> constants;
		reader.constants(keys, constants);
		if (!reader.valid) {
			return false;
		}
		WGPUComputePipelineDescriptor desc = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
		desc.label = { p_shader->name.get_data(), WGPU_STRLEN };
		desc.layout = p_shader->pipeline_layout;
		desc.compute.module = p_shader->modules[0];
		desc.compute.entryPoint = { SHADER_ENTRY_POINT, WGPU_STRLEN };
		desc.compute.constantCount = constants.size();
		desc.compute.constants = constants.ptr();
		WGPUCreateComputePipelineAsyncCallbackInfo callback_info = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
		callback_info.mode = WGPUCallbackMode_AllowSpontaneous;
		callback_info.callback = _on_compute_pipeline_async;
		callback_info.userdata1 = p_ticket;
		p_ticket->kicked = true;
		wgpuDeviceCreateComputePipelineAsync(device, &desc, callback_info);
		return true;
	}
	if (kind != PIPELINE_DESCRIPTION_RENDER) {
		return false;
	}

	WGPUShaderModule vertex_module = nullptr;
	WGPUShaderModule fragment_module = nullptr;
	for (uint32_t i = 0; i < p_shader->module_stages.size(); i++) {
		if (p_shader->module_stages[i] == SHADER_STAGE_VERTEX) {
			vertex_module = p_shader->modules[i];
		} else if (p_shader->module_stages[i] == SHADER_STAGE_FRAGMENT) {
			fragment_module = p_shader->modules[i];
		}
	}
	if (vertex_module == nullptr) {
		return false;
	}

	LocalVector<CharString> vertex_keys;
	LocalVector<WGPUConstantEntry> vertex_constants;
	reader.constants(vertex_keys, vertex_constants);
	LocalVector<WGPUVertexBufferLayout> buffers;
	LocalVector<WGPUVertexAttribute> attributes;
	const uint32_t buffer_count = reader.u32();
	for (uint32_t b = 0; b < buffer_count && reader.valid; b++) {
		WGPUVertexBufferLayout buffer = WGPU_VERTEX_BUFFER_LAYOUT_INIT;
		buffer.arrayStride = reader.u64();
		buffer.stepMode = (WGPUVertexStepMode)reader.u32();
		buffer.attributeCount = reader.u32();
		for (size_t a = 0; a < buffer.attributeCount && reader.valid; a++) {
			WGPUVertexAttribute attribute = WGPU_VERTEX_ATTRIBUTE_INIT;
			attribute.format = (WGPUVertexFormat)reader.u32();
			attribute.offset = reader.u64();
			attribute.shaderLocation = reader.u32();
			attributes.push_back(attribute);
		}
		buffers.push_back(buffer);
	}
	// Point each buffer at its attributes once both vectors are complete.
	size_t first_attribute = 0;
	for (WGPUVertexBufferLayout &buffer : buffers) {
		buffer.attributes = buffer.attributeCount > 0 ? &attributes[first_attribute] : nullptr;
		first_attribute += buffer.attributeCount;
	}
	if (!reader.valid || first_attribute != attributes.size()) {
		return false;
	}

	WGPURenderPipelineDescriptor desc = WGPU_RENDER_PIPELINE_DESCRIPTOR_INIT;
	desc.label = { p_shader->name.get_data(), WGPU_STRLEN };
	desc.layout = p_shader->pipeline_layout;
	desc.vertex.module = vertex_module;
	desc.vertex.entryPoint = { SHADER_ENTRY_POINT, WGPU_STRLEN };
	desc.vertex.constantCount = vertex_constants.size();
	desc.vertex.constants = vertex_constants.ptr();
	desc.vertex.bufferCount = buffers.size();
	desc.vertex.buffers = buffers.ptr();
	desc.primitive.topology = (WGPUPrimitiveTopology)reader.u32();
	desc.primitive.stripIndexFormat = (WGPUIndexFormat)reader.u32();
	desc.primitive.frontFace = (WGPUFrontFace)reader.u32();
	desc.primitive.cullMode = (WGPUCullMode)reader.u32();
	desc.primitive.unclippedDepth = reader.u32();
	desc.multisample.count = reader.u32();
	desc.multisample.mask = reader.u32();
	desc.multisample.alphaToCoverageEnabled = reader.u32();

	WGPUDepthStencilState depth_stencil = WGPU_DEPTH_STENCIL_STATE_INIT;
	if (reader.u32() != 0) {
		depth_stencil.format = (WGPUTextureFormat)reader.u32();
		depth_stencil.depthWriteEnabled = (WGPUOptionalBool)reader.u32();
		depth_stencil.depthCompare = (WGPUCompareFunction)reader.u32();
		for (WGPUStencilFaceState *face : { &depth_stencil.stencilFront, &depth_stencil.stencilBack }) {
			face->compare = (WGPUCompareFunction)reader.u32();
			face->failOp = (WGPUStencilOperation)reader.u32();
			face->depthFailOp = (WGPUStencilOperation)reader.u32();
			face->passOp = (WGPUStencilOperation)reader.u32();
		}
		depth_stencil.stencilReadMask = reader.u32();
		depth_stencil.stencilWriteMask = reader.u32();
		depth_stencil.depthBias = int32_t(reader.u32());
		depth_stencil.depthBiasSlopeScale = reader.f32();
		depth_stencil.depthBiasClamp = reader.f32();
		desc.depthStencil = &depth_stencil;
	}

	WGPUFragmentState fragment = WGPU_FRAGMENT_STATE_INIT;
	LocalVector<CharString> fragment_keys;
	LocalVector<WGPUConstantEntry> fragment_constants;
	LocalVector<WGPUColorTargetState> targets;
	LocalVector<WGPUBlendState> blends;
	LocalVector<bool> blended;
	if (reader.u32() != 0) {
		if (fragment_module == nullptr) {
			return false;
		}
		reader.constants(fragment_keys, fragment_constants);
		const uint32_t target_count = reader.u32();
		for (uint32_t t = 0; t < target_count && reader.valid; t++) {
			WGPUColorTargetState target = WGPU_COLOR_TARGET_STATE_INIT;
			target.format = (WGPUTextureFormat)reader.u32();
			target.writeMask = reader.u64();
			WGPUBlendState blend = WGPU_BLEND_STATE_INIT;
			const bool has_blend = reader.u32() != 0;
			if (has_blend) {
				blend.color.operation = (WGPUBlendOperation)reader.u32();
				blend.color.srcFactor = (WGPUBlendFactor)reader.u32();
				blend.color.dstFactor = (WGPUBlendFactor)reader.u32();
				blend.alpha.operation = (WGPUBlendOperation)reader.u32();
				blend.alpha.srcFactor = (WGPUBlendFactor)reader.u32();
				blend.alpha.dstFactor = (WGPUBlendFactor)reader.u32();
			}
			targets.push_back(target);
			blends.push_back(blend);
			blended.push_back(has_blend);
		}
		for (uint32_t t = 0; t < targets.size(); t++) {
			targets[t].blend = blended[t] ? &blends[t] : nullptr;
		}
		fragment.module = fragment_module;
		fragment.entryPoint = { SHADER_ENTRY_POINT, WGPU_STRLEN };
		fragment.constantCount = fragment_constants.size();
		fragment.constants = fragment_constants.ptr();
		fragment.targetCount = targets.size();
		fragment.targets = targets.ptr();
		desc.fragment = &fragment;
	}
	if (!reader.valid || reader.position != p_description.size()) {
		return false;
	}

	WGPUCreateRenderPipelineAsyncCallbackInfo callback_info = WGPU_CREATE_RENDER_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
	callback_info.mode = WGPUCallbackMode_AllowSpontaneous;
	callback_info.callback = _on_render_pipeline_async;
	callback_info.userdata1 = p_ticket;
	p_ticket->kicked = true;
	wgpuDeviceCreateRenderPipelineAsync(device, &desc, callback_info);
	return true;
}

void RenderingDeviceDriverWebGPU::_precompile_recorded(const ShaderInfo *p_shader) {
	const LocalVector<RecordedPipeline> *recorded = pipeline_recorded_by_shader.getptr(p_shader->source_hash);
	if (recorded == nullptr) {
		return;
	}
	if (_defers_fallbacks() && _is_scene_fallback(p_shader)) {
		return; // Listed by a recording from before these waited.
	}
	// The browser parses a module on the thread that also shows frames
	// (0.6-1.2 ms per KB of WGSL on a Galaxy S25 Ultra, 3-6 s for Glowline's
	// 5 MB). Created when the shader loads, behind the loading screen, rather
	// than when a queued compile starts, the parsing is over by the time the
	// game is shown: the loading screen, which waits for steady frames, went
	// 2.4 s sooner on a first visit (3.0 s from the end of the shader wait to
	// the game instead of 5.2 s). The cost is the modules of pipelines a
	// session never compiles (a few MB each in the GPU process).
	if (eager_modules) {
		_ensure_shader_modules(p_shader);
	}
	// The engine creates most pipelines 0.5 to 2.5 seconds after the shader
	// they use; compiling from the recorded description now gives the
	// browser that time, across its worker threads.
	// Pipelines whose draws or dispatches cannot be skipped while they
	// compile (effects, sky, tonemap) go ahead of scene pipelines: if one is
	// still waiting when the engine first uses it, it compiles synchronously
	// while the others run in the background, which loses the device on
	// some phones (see _request_background_compile).
	uint32_t insert_at = precompile_queue.size();
	if (!p_shader->draws_skippable_while_compiling) {
		for (uint32_t i = 0; i < precompile_queue.size(); i++) {
			if (precompile_queue[i].shader->draws_skippable_while_compiling) {
				insert_at = i;
				break;
			}
		}
	}
	for (const RecordedPipeline &pipeline : *recorded) {
		QueuedPrecompile queued;
		queued.shader = p_shader;
		queued.recorded = &pipeline;
		precompile_queue.insert(insert_at++, queued);
	}
	g_precompiles_queued = precompile_queue.size();
	_pump_precompiles();
}

uint32_t RenderingDeviceDriverWebGPU::_demand_limit() const {
	// A shared slot count still accounts for in-flight replay. Never expand
	// speculation or the limit after startup. Existing tickets drain normally.
	if (boot_slots && g_compile_skip_enabled && g_pipeline_hold_enabled && !_past_startup() && godot_js_webgpu_loading_shown()) {
		return boot_slots;
	}
	return precompile_max;
}

void RenderingDeviceDriverWebGPU::_pump_precompiles() {
	// The engine's own pipelines first: something is waiting to draw them.
	uint32_t served = 0;
	const uint32_t demand_limit = engine_compile_queue.is_empty() ? precompile_max : _demand_limit();
	while (served < engine_compile_queue.size() && (demand_limit == 0 || precompiles_in_flight < demand_limit)) {
		PipelineInfo *pipeline = engine_compile_queue[served++];
		pipeline->compile_queued = false;
		if (!_kick_engine_compile(pipeline)) {
			// Built synchronously meanwhile (a shader whose draws cannot
			// be skipped), or it cannot be built in the background: the
			// next bind then builds it synchronously instead of waiting.
			pipeline->async_failed = true;
			if (g_engine_inflight > 0) {
				g_engine_inflight--;
			}
		}
	}
	if (served > 0) {
		LocalVector<PipelineInfo *> rest;
		for (uint32_t i = served; i < engine_compile_queue.size(); i++) {
			rest.push_back(engine_compile_queue[i]);
		}
		engine_compile_queue = rest;
	}
	uint32_t next = 0;
	while (next < precompile_queue.size() && (precompile_max == 0 || precompiles_in_flight < precompile_max)) {
		const QueuedPrecompile queued = precompile_queue[next++];
		const uint64_t key = queued.recorded->key;
		if (pipeline_precompiled.has(key) || pipeline_claimed_keys.has(key)) {
			continue; // Already compiled, compiling, or taken by the engine.
		}
		PipelineAsyncTicket *ticket = memnew(PipelineAsyncTicket);
		ticket->replay = true;
		ticket->precompile_key = key;
		ticket->driver = this;
		if (!_kick_recorded_pipeline(queued.shader, queued.recorded->description, ticket)) {
			memdelete(ticket);
			continue;
		}
		PrecompiledPipeline precompiled;
		precompiled.ticket = ticket;
		pipeline_precompiled.insert(key, precompiled);
		ticket->uses_slot = true;
		precompiles_in_flight++;
		g_warm_inflight++;
		g_replay_inflight++;
	}
	if (next > 0) {
		LocalVector<QueuedPrecompile> rest;
		for (uint32_t i = next; i < precompile_queue.size(); i++) {
			rest.push_back(precompile_queue[i]);
		}
		precompile_queue = rest;
	}
	g_precompiles_queued = precompile_queue.size();
}

bool RenderingDeviceDriverWebGPU::_pipeline_key(PipelineInfo *p_pipeline, LocalVector<uint32_t> *r_description) {
	if (p_pipeline->key_valid && r_description == nullptr) {
		return true;
	}
	const ShaderInfo *shader = p_pipeline->shader;
	if (shader == nullptr || shader->modules.is_empty()) {
		return false;
	}
	if (p_pipeline->render_pending || p_pipeline->render_pipeline != nullptr) {
		// The build reports a missing vertex stage as an error; the engine
		// creates such pipelines around null variants and never binds them.
		bool has_vertex = false;
		for (uint32_t i = 0; i < shader->module_stages.size(); i++) {
			has_vertex = has_vertex || shader->module_stages[i] == SHADER_STAGE_VERTEX;
		}
		if (!has_vertex) {
			return false;
		}
		_build_render_pipeline(shader, p_pipeline->render_vertex_format,
				p_pipeline->render_primitive, p_pipeline->render_rasterization, p_pipeline->render_multisample,
				p_pipeline->render_depth_stencil, p_pipeline->render_blend,
				VectorView<int32_t>(p_pipeline->render_color_attachments.ptr(), p_pipeline->render_color_attachments.size()),
				p_pipeline->render_dynamic_state, p_pipeline->render_pass, p_pipeline->render_subpass,
				VectorView<PipelineSpecializationConstant>(p_pipeline->render_constants.ptr(), p_pipeline->render_constants.size()), nullptr, &p_pipeline->key, r_description);
	} else {
		_create_compute_pipeline(shader, VectorView<PipelineSpecializationConstant>(p_pipeline->compute_constants.ptr(), p_pipeline->compute_constants.size()), nullptr, &p_pipeline->key, r_description);
	}
	p_pipeline->key_valid = true;
	return true;
}

void RenderingDeviceDriverWebGPU::_replay_if_recorded(PipelineInfo *p_pipeline) {
	if (pipeline_replay_keys.is_empty() || !_pipeline_key(p_pipeline) || !pipeline_replay_keys.has(p_pipeline->key)) {
		return;
	}
	PrecompiledPipeline *precompiled = pipeline_precompiled.getptr(p_pipeline->key);
	if (precompiled != nullptr) {
		// Compiled, or compiling, from the recorded description since the
		// shader was created: take it over instead of starting again.
		if (precompiled->ticket != nullptr) {
			precompiled->ticket->pipeline = p_pipeline;
			p_pipeline->async_ticket = precompiled->ticket;
			if (!precompiled->ticket->engine_wait) {
				precompiled->ticket->engine_wait = true;
				g_engine_inflight++;
			}
		} else if (precompiled->render != nullptr) {
			p_pipeline->render_pipeline = precompiled->render;
			p_pipeline->render_pending = false;
		} else if (precompiled->compute != nullptr) {
			p_pipeline->compute_pipeline = precompiled->compute;
			p_pipeline->compute_pending = false;
		}
		pipeline_precompiled.erase(p_pipeline->key);
		return;
	}
	if (g_compile_skip_enabled && _past_startup()) {
		// Mid-game the engine binds a new pipeline right after creating it,
		// often synchronously; a background compile started now would run
		// alongside that (see _request_background_compile).
		return;
	}
	_start_engine_compile(p_pipeline);
}

bool RenderingDeviceDriverWebGPU::_start_engine_compile(PipelineInfo *p_pipeline, bool p_defer) {
	if (p_pipeline->key_valid || _pipeline_key(p_pipeline)) {
		pipeline_claimed_keys.insert(p_pipeline->key);
	}
	g_engine_inflight++; // Until its compile finishes (or it is resolved otherwise).
	const uint32_t demand_limit = p_defer ? precompile_max : _demand_limit();
	if (p_defer || (demand_limit != 0 && precompiles_in_flight >= demand_limit)) {
		p_pipeline->compile_queued = true;
		engine_compile_queue.push_back(p_pipeline);
		return true;
	}
	if (!_kick_engine_compile(p_pipeline)) {
		g_engine_inflight--;
		return false;
	}
	return true;
}

bool RenderingDeviceDriverWebGPU::_kick_engine_compile(PipelineInfo *p_pipeline) {
	if (!_kick_pipeline_async(p_pipeline)) {
		return false;
	}
	PipelineAsyncTicket *ticket = p_pipeline->async_ticket;
	ticket->replay = true;
	ticket->engine_wait = true;
	ticket->uses_slot = true;
	ticket->driver = this;
	precompiles_in_flight++;
	g_replay_inflight++;
	return true;
}

void RenderingDeviceDriverWebGPU::_record_pipeline_key(PipelineInfo *p_pipeline) {
	p_pipeline->key_recorded = true;
	RecordedPipeline recorded;
	if (_pipeline_key(p_pipeline, &recorded.description) && !pipeline_recorded_keys.has(p_pipeline->key)) {
		recorded.key = p_pipeline->key;
		recorded.shader_source_hash = p_pipeline->shader->source_hash;
		pipeline_recorded_descriptions.insert(recorded.key, recorded);
		pipeline_recorded_keys.insert(p_pipeline->key);
		pipeline_recorded_keys_dirty = true;
	}
}

static const char *PIPELINE_KEYS_PATH = "res://webgpu_pipelines.keys";
static const char *PIPELINE_KEYS_HEADER = "# Godot WebGPU pipeline keys v2";
// Version 1 files list keys only; their pipelines start compiling when the
// engine creates them rather than when their shader is created.
static const char *PIPELINE_KEYS_HEADER_V1 = "# Godot WebGPU pipeline keys v1";
// Comment line naming the engine build that recorded the list. Keys hash each
// pipeline's WGSL, so a list from another build misses changed shaders.
static const char *PIPELINE_KEYS_ENGINE = "# engine ";
// Prefix of the key of a fallback the recording had no use for.
static const char *PIPELINE_KEYS_STANDBY = "standby:";

void RenderingDeviceDriverWebGPU::_load_pipeline_keys(bool p_allow_standby) {
	WebGPURecordedShaders::clear();
	// The startup probe initializes a driver before the engine has set up
	// file access or the project path.
	if (ProjectSettings::get_singleton() == nullptr || FileAccess::get_create_func(FileAccess::ACCESS_RESOURCES) == nullptr) {
		return;
	}
	// A browser pack without a native queue can still carry the recorder's
	// unused-fallback hints. Never enable any other replay from this sidecar.
	const bool standby_only = !FileAccess::exists(PIPELINE_KEYS_PATH);
	if (standby_only && !p_allow_standby) {
		return;
	}
	const char *path = standby_only ? "res://webgpu_pipelines.standby" : PIPELINE_KEYS_PATH;
	if (standby_only && !FileAccess::exists(path)) {
		return;
	}
	const Vector<String> lines = FileAccess::get_file_as_string(path).split("\n", false);
	if (lines.is_empty() || (lines[0].strip_edges() != PIPELINE_KEYS_HEADER && lines[0].strip_edges() != PIPELINE_KEYS_HEADER_V1)) {
		WARN_PRINT(vformat("WebGPU: ignoring %s: it does not start with \"%s\" (written by another engine version?).", path, PIPELINE_KEYS_HEADER));
		return;
	}
	// A recording adds to the list it started from, so one play-through that
	// skips a scene cannot drop that scene's keys. A list from another engine
	// build is not carried over: its changed shaders hash to dead keys.
	// ?recordpipelines=fresh starts from nothing.
	bool same_build = false;
	for (int i = 1; i < lines.size() && lines[i].begins_with("#"); i++) {
		if (lines[i].begins_with(PIPELINE_KEYS_ENGINE)) {
			same_build = lines[i].substr(String(PIPELINE_KEYS_ENGINE).length()).strip_edges() == GODOT_VERSION_HASH;
		}
	}
	if (standby_only && (!same_build || String(GODOT_VERSION_HASH).is_empty())) {
		return;
	}
	const bool seed_recording = record_pipelines && same_build && godot_js_webgpu_record_pipelines() != 2;
	for (int i = 1; i < lines.size(); i++) {
		const String line = lines[i].strip_edges();
		if (line.is_empty() || line.begins_with("#")) {
			continue;
		}
		const Vector<String> fields = line.split(" ", false);
		uint64_t key = 0;
		if (fields[0].begins_with(PIPELINE_KEYS_STANDBY)) {
			if (_parse_hex64(fields[0].trim_prefix(PIPELINE_KEYS_STANDBY), key)) {
				fallback_standby_keys.insert(key);
				if (seed_recording) {
					recorded_standby_keys.insert(key);
				}
			}
			continue;
		}
		if (standby_only || !_parse_hex64(fields[0], key)) {
			continue;
		}
		pipeline_replay_keys.insert(key);
		if (seed_recording && !pipeline_recorded_keys.has(key)) {
			pipeline_recorded_keys.insert(key);
		}
		RecordedPipeline recorded;
		recorded.key = key;
		if (fields.size() == 3 && _parse_hex64(fields[1], recorded.shader_source_hash) && fields[2].length() % 8 == 0) {
			bool valid = true;
			for (int w = 0; w < fields[2].length() && valid; w += 8) {
				uint64_t word = 0;
				valid = _parse_hex64(fields[2].substr(w, 8), word);
				recorded.description.push_back(uint32_t(word));
			}
			if (valid) {
				if (!pipeline_recorded_by_shader.has(recorded.shader_source_hash)) {
					pipeline_recorded_by_shader.insert(recorded.shader_source_hash, LocalVector<RecordedPipeline>());
					WebGPURecordedShaders::add(recorded.shader_source_hash);
				}
				pipeline_recorded_by_shader[recorded.shader_source_hash].push_back(recorded);
				if (seed_recording) {
					pipeline_recorded_descriptions.insert(key, recorded);
				}
			}
		}
	}
	print_line(vformat("WebGPU: %d recorded pipelines compile in the background as soon as their shader exists (?nopipelinekeys to disable).", pipeline_replay_keys.size()));
	if (seed_recording) {
		pipeline_recorded_keys_dirty = true;
		print_line(vformat("WebGPU: this recording adds to the %d pipelines already listed (?recordpipelines=fresh to start over).", pipeline_recorded_keys.size()));
	} else if (record_pipelines && !same_build) {
		print_line("WebGPU: this recording starts over: the listed pipelines were recorded on another engine build.");
	}
}

void RenderingDeviceDriverWebGPU::_publish_pipeline_keys() {
	pipeline_recorded_keys_dirty = false;
	String text = String(PIPELINE_KEYS_HEADER) + "\n" + PIPELINE_KEYS_ENGINE + GODOT_VERSION_HASH + "\n";
	for (const uint64_t key : pipeline_recorded_keys) {
		// Key, shader source hash, description words; all hexadecimal.
		text += String::num_uint64(key, 16);
		const RecordedPipeline *recorded = pipeline_recorded_descriptions.getptr(key);
		if (recorded != nullptr) {
			text += " " + String::num_uint64(recorded->shader_source_hash, 16) + " ";
			for (const uint32_t word : recorded->description) {
				text += String::num_uint64(word, 16).lpad(8, "0");
			}
		}
		text += "\n";
	}
	for (const uint64_t key : recorded_standby_keys) {
		text += PIPELINE_KEYS_STANDBY + String::num_uint64(key, 16) + "\n";
	}
	// Fallbacks of materials the recorded session only had covered.
	for (const KeyValue<uint32_t, LocalVector<uint64_t>> &kv : recorded_fallbacks) {
		if (materials_covered.has(kv.key) && !materials_used.has(kv.key)) {
			for (const uint64_t key : kv.value) {
				if (!recorded_standby_keys.has(key)) {
					text += PIPELINE_KEYS_STANDBY + String::num_uint64(key, 16) + "\n";
				}
			}
		}
	}
	godot_js_webgpu_publish_pipeline_keys(text.utf8().get_data());
}

RenderingDeviceDriverWebGPU::PipelineInfo *RenderingDeviceDriverWebGPU::_find_identical_pipeline(PipelineInfo *p_pipeline) {
	if (!p_pipeline->shader->draws_skippable_while_compiling || !_pipeline_key(p_pipeline)) {
		return nullptr;
	}
	PipelineInfo **found = pipelines_by_key.getptr(p_pipeline->key);
	if (found != nullptr && *found != p_pipeline && (*found)->shader == p_pipeline->shader) {
		PipelineInfo *other = *found;
		if (other->render_pipeline != nullptr || other->async_ticket != nullptr || other->compile_queued || other->kick_deferred) {
			return other;
		}
	}
	pipelines_by_key.insert(p_pipeline->key, p_pipeline);
	return nullptr;
}

// Takes over the compiled pipeline of an identical one. Returns false when
// there is none yet; r_compiling then tells whether one is on its way.
bool RenderingDeviceDriverWebGPU::_share_identical_pipeline(PipelineInfo *p_pipeline, bool &r_compiling) {
	r_compiling = false;
	if (p_pipeline->shader == nullptr || !p_pipeline->render_pending || p_pipeline->render_failed || p_pipeline->async_ticket != nullptr || p_pipeline->compile_queued || p_pipeline->kick_deferred) {
		return false;
	}
	PipelineInfo *other = _find_identical_pipeline(p_pipeline);
	if (other == nullptr) {
		return false;
	}
	if (other->render_pipeline == nullptr) {
		r_compiling = true;
		if (!_past_startup() && other->async_ticket != nullptr && !other->async_ticket->engine_wait) {
			// Something is waiting for it now: count it in the start-up hold.
			other->async_ticket->engine_wait = true;
			g_engine_inflight++;
		}
		return false;
	}
	wgpuRenderPipelineAddRef(other->render_pipeline);
	p_pipeline->render_pipeline = other->render_pipeline;
	p_pipeline->render_pending = false;
	return true;
}

bool RenderingDeviceDriverWebGPU::render_pipeline_is_compiled(PipelineID p_pipeline) {
	WEBGPU_MAIN_THREAD_GUARD(render_pipeline_is_compiled(p_pipeline));
	PipelineInfo *pipeline = (PipelineInfo *)p_pipeline.id;
	if (!use_pipeline_gate || pipeline == nullptr || pipeline->render_pipeline != nullptr || pipeline->render_failed || !pipeline->render_pending) {
		return true;
	}
	if (pipeline->shader != nullptr && pipeline->shader->draws_skippable_while_compiling && _defers_fallbacks()) {
		return true; // Behind the loading screen the bind compiles it in the background and frames wait for it.
	}
	// Binding it now would compile it synchronously on the browser's GPU
	// thread, one pipeline at a time, stalling presentation. Compile it in
	// the background instead (the browser spreads those across worker
	// threads) and let the caller draw with its fallback until it is ready.
	// While the fallbacks still wait for their own compile, a relative that
	// is ready stands in for it at the bind.
	if (pipeline->async_ticket != nullptr || pipeline->kick_deferred) {
		return _ready_relative(pipeline) != nullptr;
	}
	bool compiling = false;
	if (_share_identical_pipeline(pipeline, compiling)) {
		return true;
	}
	if (compiling) {
		return _ready_relative(pipeline) != nullptr;
	}
	// The renderer is about to request a fallback. A completed specialized
	// pipeline may already belong to this device. A promise here would take
	// another frame to retire, needlessly starting the fallback's compile.
	// Leave existing tickets, queued work, and failure recovery alone.
	if (adopt_ready_pipelines && !pipeline->compile_queued && !pipeline->async_failed && pipeline->shader && pipeline->shader->draws_skippable_while_compiling) {
		WGPURenderPipeline ready = _build_render_pipeline(pipeline->shader, pipeline->render_vertex_format,
				pipeline->render_primitive, pipeline->render_rasterization, pipeline->render_multisample,
				pipeline->render_depth_stencil, pipeline->render_blend,
				VectorView<int32_t>(pipeline->render_color_attachments.ptr(), pipeline->render_color_attachments.size()),
				pipeline->render_dynamic_state, pipeline->render_pass, pipeline->render_subpass,
				VectorView<PipelineSpecializationConstant>(pipeline->render_constants.ptr(), pipeline->render_constants.size()), nullptr, nullptr, nullptr, nullptr, true);
		if (ready != nullptr) {
			pipeline->render_pipeline = ready;
			pipeline->render_pending = false;
			return true;
		}
	}
	// A pipeline that cannot be compiled in the background (no vertex
	// stage, or the build failed before reaching the API) keeps the bind-time
	// path, which reports the error once.
	return !_request_background_compile(pipeline) || _ready_relative(pipeline) != nullptr;
}

bool RenderingDeviceDriverWebGPU::_ensure_render_pipeline(PipelineInfo *p_pipeline) {
	if (p_pipeline->render_pipeline != nullptr) {
		return true;
	}
	if (p_pipeline->render_failed) {
		return false; // Reported once already; do not retry every bind.
	}
	ERR_FAIL_NULL_V(p_pipeline->shader, false);

	const uint32_t cache_reuses_before = godot_js_webgpu_sync_pipeline_reuse_count();
	p_pipeline->render_pipeline = _build_render_pipeline(p_pipeline->shader, p_pipeline->render_vertex_format,
			p_pipeline->render_primitive, p_pipeline->render_rasterization, p_pipeline->render_multisample,
			p_pipeline->render_depth_stencil, p_pipeline->render_blend,
			VectorView<int32_t>(p_pipeline->render_color_attachments.ptr(), p_pipeline->render_color_attachments.size()),
			p_pipeline->render_dynamic_state, p_pipeline->render_pass, p_pipeline->render_subpass,
			VectorView<PipelineSpecializationConstant>(p_pipeline->render_constants.ptr(), p_pipeline->render_constants.size()));
	_note_sync_compile(p_pipeline->shader, cache_reuses_before);
	if (p_pipeline->render_pipeline == nullptr) {
		p_pipeline->render_failed = true;
		return false;
	}
	p_pipeline->render_pending = false;
	return true;
}

RenderingDeviceDriver::PipelineID RenderingDeviceDriverWebGPU::compute_pipeline_create(ShaderID p_shader, VectorView<PipelineSpecializationConstant> p_specialization_constants) {
	WEBGPU_MAIN_THREAD_GUARD(compute_pipeline_create(p_shader, p_specialization_constants));
	const ShaderInfo *shader = (const ShaderInfo *)p_shader.id;
	ERR_FAIL_COND_V(shader->modules.is_empty(), PipelineID());

	// Deferred until the pipeline is first bound: creating it is what makes
	// the browser compile the shader for the native backend, and the renderer
	// builds a pipeline for every effect it supports whether or not the scene
	// dispatches it. Nothing is given up - the pipeline is built the moment
	// something actually uses it.
	PipelineInfo *pipeline = memnew(PipelineInfo);
	pipeline->shader = shader;
	pipeline->compute_pending = true;
	pipeline->compute_constants.resize(p_specialization_constants.size());
	for (uint32_t i = 0; i < p_specialization_constants.size(); i++) {
		pipeline->compute_constants[i] = p_specialization_constants[i];
	}
	pipeline_warm_queue.push_back(pipeline);
	_replay_if_recorded(pipeline);
	return PipelineID(pipeline);
}

WGPUComputePipeline RenderingDeviceDriverWebGPU::_create_compute_pipeline(const ShaderInfo *p_shader, VectorView<PipelineSpecializationConstant> p_specialization_constants, PipelineAsyncTicket *p_async_ticket, uint64_t *r_key, LocalVector<uint32_t> *r_description) {
	LocalVector<CharString> constant_keys;
	LocalVector<WGPUConstantEntry> constants;
	if (p_shader->module_override_ids.size() > 0) {
		_specialization_constants_to_wgpu(p_shader->module_override_ids[0], p_specialization_constants, constant_keys, constants);
	}

	WGPUComputePipelineDescriptor pipeline_desc = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
	pipeline_desc.label = { p_shader->name.get_data(), WGPU_STRLEN };
	pipeline_desc.layout = p_shader->pipeline_layout;
	pipeline_desc.compute.module = p_shader->modules[0];
	pipeline_desc.compute.entryPoint = { SHADER_ENTRY_POINT, WGPU_STRLEN };
	pipeline_desc.compute.constantCount = constants.size();
	pipeline_desc.compute.constants = constants.ptr();

	if (r_key != nullptr) {
		*r_key = _hash_constants(_fnv64_value(p_shader->source_hash, (uint32_t)2), constants.size(), constants.ptr());
		if (r_description != nullptr) {
			r_description->clear();
			r_description->push_back(PIPELINE_DESCRIPTION_COMPUTE);
			_describe_constants(*r_description, constants.size(), constants.ptr());
		}
		return nullptr;
	}
	if (!_ensure_shader_modules(p_shader)) {
		return nullptr;
	}
	pipeline_desc.compute.module = p_shader->modules[0];

	if (p_async_ticket != nullptr) {
		// Background warm: the descriptor is serialized during the call.
		WGPUCreateComputePipelineAsyncCallbackInfo callback_info = WGPU_CREATE_COMPUTE_PIPELINE_ASYNC_CALLBACK_INFO_INIT;
		callback_info.mode = WGPUCallbackMode_AllowSpontaneous;
		callback_info.callback = _on_compute_pipeline_async;
		callback_info.userdata1 = p_async_ticket;
		p_async_ticket->kicked = true;
		wgpuDeviceCreateComputePipelineAsync(device, &pipeline_desc, callback_info);
		return nullptr;
	}

	perf.pipelines_created++;
	if (WebGPUFrameTrace::enabled) {
		WebGPUFrameTrace::sample[WebGPUFrameTrace::PIPELINES]++;
	}
	return wgpuDeviceCreateComputePipeline(device, &pipeline_desc);
}

bool RenderingDeviceDriverWebGPU::_ensure_compute_pipeline(PipelineInfo *p_pipeline) {
	if (p_pipeline->compute_pipeline != nullptr) {
		return true;
	}
	if (p_pipeline->compute_failed) {
		return false; // Reported once already; do not retry every bind.
	}

	const ShaderInfo *shader = p_pipeline->shader;
	ERR_FAIL_NULL_V(shader, false);
	if (shader->modules.is_empty()) {
		p_pipeline->compute_failed = true;
		ERR_FAIL_V_MSG(false, "Compute pipeline has no shader modules.");
	}

	const uint32_t cache_reuses_before = godot_js_webgpu_sync_pipeline_reuse_count();
	p_pipeline->compute_pipeline = _create_compute_pipeline(shader, VectorView<PipelineSpecializationConstant>(p_pipeline->compute_constants.ptr(), p_pipeline->compute_constants.size()));
	_note_sync_compile(shader, cache_reuses_before);
	if (p_pipeline->compute_pipeline == nullptr) {
		p_pipeline->compute_failed = true;
		ERR_FAIL_V_MSG(false, "Failed to create a WebGPU compute pipeline.");
	}
	p_pipeline->compute_pending = false;
	return true;
}

void RenderingDeviceDriverWebGPU::pipeline_free(PipelineID p_pipeline) {
	WEBGPU_MAIN_THREAD_GUARD(pipeline_free(p_pipeline));
	perf.bundle_pipeline_invalidations++;
	resource_epoch++; // Invalidates cached render bundles (see BundleCacheEntry).
	PipelineInfo *pipeline = (PipelineInfo *)p_pipeline.id;
	if (pipeline->async_ticket != nullptr) {
		// A background compile is in flight: orphan the ticket so its
		// callback releases the result instead of touching freed memory.
		pipeline->async_ticket->pipeline = nullptr;
		pipeline->async_ticket = nullptr;
	}
	// Freed before it was warmed: the pump validates entries, but removing
	// here keeps the queue from holding a dangling pointer.
	pipeline_warm_queue.erase(pipeline);
	fallback_queue.erase(pipeline);
	fallbacks_held.erase(pipeline);
	const uint64_t surface = pipelines_by_surface.is_empty() || !pipeline->family_valid ? 0 : _pipeline_surface(pipeline);
	PipelineInfo **of_surface = pipelines_by_surface.getptr(surface);
	if (of_surface != nullptr && *of_surface == pipeline) {
		pipelines_by_surface.erase(surface);
	}
	if (pipeline->family_valid) {
		PipelineInfo **relative = pipelines_by_family.getptr(pipeline->family);
		if (relative != nullptr && *relative == pipeline) {
			pipelines_by_family.erase(pipeline->family);
		}
	}
	if (pipeline->key_valid) {
		PipelineInfo **found = pipelines_by_key.getptr(pipeline->key);
		if (found != nullptr && *found == pipeline) {
			pipelines_by_key.erase(pipeline->key);
		}
	}
	if (pipeline->kick_deferred) {
		frame_end_compiles.erase(pipeline);
	}
	if (pipeline->msaa_twin_listed) {
		msaa_twin_queue.erase(pipeline);
	}
	if (pipeline->compile_queued) {
		engine_compile_queue.erase(pipeline);
		if (g_engine_inflight > 0) {
			g_engine_inflight--;
		}
	}
	if (pipeline->render_pipeline != nullptr) {
		wgpuRenderPipelineRelease(pipeline->render_pipeline);
	}
	if (pipeline->compute_pipeline != nullptr) {
		wgpuComputePipelineRelease(pipeline->compute_pipeline);
	}
	memdelete(pipeline);
}

void RenderingDeviceDriverWebGPU::command_bind_compute_pipeline(CommandBufferID p_cmd_buffer, PipelineID p_pipeline) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	PipelineInfo *pipeline = (PipelineInfo *)p_pipeline.id;
	ERR_FAIL_NULL(cb_info->encoder);
	_close_held_depth_pass(cb_info);
	if (cb_info->compute_pass_encoder == nullptr) {
		// The engine has no compute pass begin/end; open one lazily and close
		// it before any encoder-level command (copies, render passes, end).
		cb_info->compute_pass_encoder = wgpuCommandEncoderBeginComputePass(cb_info->encoder, nullptr);
		ERR_FAIL_NULL(cb_info->compute_pass_encoder);
		cb_info->reset_bound_state();
	}
	if (!_ensure_compute_pipeline(pipeline)) {
		return;
	}
	if (record_pipelines && !pipeline->key_recorded) {
		_record_pipeline_key(pipeline);
	}
	if (use_state_skip && cb_info->bound_pipeline == (const void *)pipeline->compute_pipeline) {
		// The engine rebinds a pipeline between dispatches of one effect; the
		// groups bound for it still apply.
		return;
	}
	cb_info->bound_pipeline = pipeline->compute_pipeline;
	wgpuComputePassEncoderSetPipeline(cb_info->compute_pass_encoder, pipeline->compute_pipeline);
	cb_info->current_shader = pipeline->shader;
	cb_info->bind_group_dirty_mask = (1u << MAX_BIND_GROUPS) - 1;
}

void RenderingDeviceDriverWebGPU::command_bind_compute_uniform_sets(CommandBufferID p_cmd_buffer, VectorView<UniformSetID> p_uniform_sets, ShaderID p_shader, uint32_t p_first_set_index, uint32_t p_set_count, uint32_t p_dynamic_offsets) {
	command_bind_render_uniform_sets(p_cmd_buffer, p_uniform_sets, p_shader, p_first_set_index, p_set_count, p_dynamic_offsets);
}

void RenderingDeviceDriverWebGPU::command_compute_dispatch(CommandBufferID p_cmd_buffer, uint32_t p_x_groups, uint32_t p_y_groups, uint32_t p_z_groups) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->compute_pass_encoder);
	if (_push_constants_lost(cb_info)) {
		return;
	}
	_flush_bind_groups(cb_info);
	wgpuComputePassEncoderDispatchWorkgroups(cb_info->compute_pass_encoder, p_x_groups, p_y_groups, p_z_groups);
}

void RenderingDeviceDriverWebGPU::command_compute_dispatch_indirect(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset) {
	CommandBufferInfo *cb_info = (CommandBufferInfo *)p_cmd_buffer.id;
	ERR_FAIL_NULL(cb_info->compute_pass_encoder);
	if (_push_constants_lost(cb_info)) {
		return;
	}
	_flush_bind_groups(cb_info);
	wgpuComputePassEncoderDispatchWorkgroupsIndirect(cb_info->compute_pass_encoder, ((BufferInfo *)p_indirect_buffer.id)->buffer, p_offset);
}

uint64_t RenderingDeviceDriverWebGPU::api_trait_get(ApiTrait p_trait) {
	switch (p_trait) {
		case API_TRAIT_HONORS_PIPELINE_BARRIERS:
			// WebGPU tracks resource hazards internally.
			return 0;
		case API_TRAIT_TEXTURE_DATA_ROW_PITCH_STEP:
			// WebGPU requires bytesPerRow % 256 for multi-row copies; asking
			// the engine to pack staging at that stride makes every upload a
			// single direct copy (no per-row repack) - the D3D12 pattern.
			return 256;
		case API_TRAIT_TEXTURE_TRANSFER_ALIGNMENT:
			// Copy offsets must be a multiple of the texel block byte size
			// (16 for the widest BC blocks); 256 keeps them row-aligned too.
			return 256;
		default:
			return RenderingDeviceDriver::api_trait_get(p_trait);
	}
}

/**********************/
/**** SYNCHRONIZATION */
/**********************/

RenderingDeviceDriver::FenceID RenderingDeviceDriverWebGPU::fence_create() {
	return FenceID(TOKEN_ID);
}

Error RenderingDeviceDriverWebGPU::fence_wait(FenceID p_fence) {
	// Blocking on the browser's main thread can never make progress; WebGPU
	// submission order provides the ordering the engine needs so far.
	return OK;
}

void RenderingDeviceDriverWebGPU::fence_free(FenceID p_fence) {
}

RenderingDeviceDriver::SemaphoreID RenderingDeviceDriverWebGPU::semaphore_create() {
	return SemaphoreID(TOKEN_ID);
}

void RenderingDeviceDriverWebGPU::semaphore_free(SemaphoreID p_semaphore) {
}

/**************/
/**** MISC ****/
/**************/

bool RenderingDeviceDriverWebGPU::_push_constant_ring_allocate(uint32_t p_capacity) {
	WGPUBufferDescriptor pc_desc = WGPU_BUFFER_DESCRIPTOR_INIT;
	pc_desc.usage = WGPUBufferUsage_Storage | WGPUBufferUsage_CopyDst;
	pc_desc.size = p_capacity;
	WGPUBuffer buffer = wgpuDeviceCreateBuffer(device, &pc_desc);
	ERR_FAIL_NULL_V(buffer, false);
	if (push_constant_buffer != nullptr) {
		// Frames already submitted keep the browser-side object alive; only
		// our handle goes.
		wgpuBufferRelease(push_constant_buffer);
	}
	push_constant_buffer = buffer;
	push_constant_slots.reset(p_capacity);
	return true;
}

WGPUBindGroup RenderingDeviceDriverWebGPU::_shader_build_push_constant_bind_group(const ShaderInfo *p_shader) {
	WGPUBindGroupEntry pc_group_entry = WGPU_BIND_GROUP_ENTRY_INIT;
	pc_group_entry.binding = RenderingShaderContainerWebGPU::PUSH_CONSTANT_BINDING;
	pc_group_entry.buffer = push_constant_buffer;
	pc_group_entry.size = PUSH_CONSTANT_SLOT_SIZE;
	WGPUBindGroupDescriptor pc_group_desc = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
	pc_group_desc.layout = p_shader->bind_group_layouts[0];
	pc_group_desc.entryCount = 1;
	pc_group_desc.entries = &pc_group_entry;
	WGPUBindGroup group = wgpuDeviceCreateBindGroup(device, &pc_group_desc);
	if (dependency_cache && group && group_dependencies.size() < Dependencies::MAX_GROUPS) {
		group_dependencies[group].push_back(Dependencies::key(Dependencies::BUFFER, uintptr_t(push_constant_buffer)));
	}
	return group;
}

bool RenderingDeviceDriverWebGPU::_push_constants_lost(const CommandBufferInfo *p_cb_info) const {
	if (likely(!p_cb_info->push_constant_lost)) {
		return false;
	}
	// Only shaders that read push constants are affected.
	return p_cb_info->current_shader == nullptr || p_cb_info->current_shader->push_constant_size > 0;
}

void RenderingDeviceDriverWebGPU::begin_segment(uint32_t p_frame_index, uint32_t p_frames_drawn) {
	// Grow before a frame can overflow: a sudden jump in draws (SDFGI's first
	// full update re-renders every object into its cascades) would otherwise
	// skip that frame's draws. Half full is the signal to double, and so is a
	// bundle that had to give up slots it may still need.
	if (push_constant_slots.is_crowded()) {
		push_constant_grow_pending = true;
	}
	// Safe to recycle every frame: wgpuQueueWriteBuffer copies the data at
	// call time, so previously submitted frames keep the values they saw.
	push_constant_slots.begin_frame();
	push_constant_overflow_reported = false;
	segment_count++;
	{
		// Recorded pipelines still compiling in the background or waiting for
		// a slot. A game can wait for 0 before changing graphics settings: on
		// a Galaxy S25 Ultra a settings change made while these compiles were
		// running lost the device, and the same change made after they had
		// finished (or with no recorded list) never did.
		// Every background compile counts (recorded, scene materials, the
		// pipeline gate), plus those waiting for a slot or the frame end.
		// Twins in flight count too: a settings change made while they run
		// compiles effects synchronously next to them. A game pauses new
		// twins by clearing window.__godotWebGPUPrecompileOtherMsaa (see
		// _pump_msaa_twins), so the wait is at most the twins in flight.
		const int32_t pending = (int32_t)(g_warm_inflight + precompile_queue.size() + engine_compile_queue.size() + frame_end_compiles.size());
		// A shader that is compiled at run time counts from its request on: its
		// pipelines come next. Those are requested when it is first drawn, so
		// one more is reported until that must have happened.
		int32_t late_shaders = WebGPUShaderFallback::get_pending_count();
		if (late_shaders > 0) {
			late_shader_settle_frames = LATE_SHADER_SETTLE_FRAMES;
		} else if (late_shader_settle_frames > 0) {
			late_shader_settle_frames--;
			late_shaders = 1;
		}
		if (pending + late_shaders > 0 || compiles_pending_reported + late_shaders_reported > 0) {
			// The queues move, and what waited for a pipeline is drawn, only
			// in a frame. In low processor mode nothing else may ask for one,
			// not even for the one after the last compile.
			RenderingServerDefault::redraw_request();
		}
		if (pending != compiles_pending_reported || late_shaders != late_shaders_reported) {
			compiles_pending_reported = pending;
			late_shaders_reported = late_shaders;
			godot_js_webgpu_report_compiles_pending(pending, late_shaders);
		}
	}
	_destroy_freed_resources();
	_resolve_timestamp_pools();
	if (unlikely(push_constant_grow_pending)) {
		push_constant_grow_pending = false;
		const uint32_t push_constant_capacity = push_constant_slots.get_slot_count() * PUSH_CONSTANT_SLOT_SIZE;
		if (push_constant_capacity < PUSH_CONSTANT_RING_MAX_SIZE) {
			// Between frames nothing is bound, so the ring can be replaced
			// wholesale: a new generation retires every bind group and render
			// bundle that references the old buffer.
			const uint32_t capacity = MIN(push_constant_capacity * 2u, PUSH_CONSTANT_RING_MAX_SIZE);
			if (_push_constant_ring_allocate(capacity)) {
				push_constant_epoch++;
				resource_epoch++;
				print_verbose(vformat("WebGPU: push constant ring grown to %d slots.", capacity / PUSH_CONSTANT_SLOT_SIZE));
			}
		}
	}
}

void RenderingDeviceDriverWebGPU::end_segment() {
	// Finished command buffers retain the sources they reference. Release
	// our handles, without destroy(), so queued copies keep their contents.
	for (const KeyValue<uint32_t, WGPUBuffer> &tile : constant_tile_buffers) {
		wgpuBufferRelease(tile.value);
	}
	constant_tile_buffers.clear();
}

RenderingDeviceDriverWebGPU::RenderingDeviceDriverWebGPU(RenderingContextDriverWebGPU *p_context) :
		context(p_context) {
}
