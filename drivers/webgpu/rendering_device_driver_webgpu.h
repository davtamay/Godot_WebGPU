/**************************************************************************/
/*  rendering_device_driver_webgpu.h                                      */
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

#include "push_constant_slots_webgpu.h"
#include "bundle_dependencies_webgpu.h"
#include "rendering_context_driver_webgpu.h"
#include "rendering_shader_container_webgpu.h"

#include "core/os/rw_lock.h"
#include "core/templates/local_vector.h"
#include "servers/rendering/rendering_device_driver.h"

#include <webgpu/webgpu.h>

struct ZSTD_DDict_s;

// WebGPU rendering device driver. The command recording, swap chain, and
// presentation paths are implemented; everything else still fails with
// ERR_UNAVAILABLE-style errors (inline stubs below) and is implemented patch
// by patch (see docs/webgpu-patch-stack.md).
class RenderingDeviceDriverWebGPU : public RenderingDeviceDriver {
private:
	static constexpr const char *UNIMPLEMENTED = "The WebGPU rendering device driver is not implemented yet.";

	struct BufferInfo {
		WGPUBuffer buffer = nullptr;
		uint64_t size = 0; // Allocated size, rounded up to 4 bytes.
		uint64_t requested_size = 0; // Size the engine asked for.
		// Only copies read it on the GPU (a staging buffer): no binding usage.
		bool copy_only = false;
		bool geometry = false;
		// CPU copy of a vertex or index buffer's contents, kept as copies and
		// clears write it, so a download can be answered without a
		// synchronous map (WebGPU only maps asynchronously). See
		// _mirror_buffer_copy.
		uint8_t *mirror = nullptr;
		// Dynamic (persistently mapped) buffers need no copy for each frame in
		// flight: the GPU never reads the shadow, and the queue writes that
		// update the buffer land after the frames submitted before. Their
		// dynamic offsets are always 0.
		bool dynamic = false;
		// Set by buffer_persistent_map_advance; the CPU writes that follow
		// have no flush call on coherent-memory platforms, so the driver
		// flushes dirty buffers itself at submission.
		bool dirty = false;
#ifdef DEBUG_ENABLED
		uint64_t last_frame_mapped = UINT64_MAX;
#endif
		// CPU-visible buffers keep a malloc'd shadow: WebGPU has no
		// synchronous map, so buffer_map() returns the shadow and
		// buffer_unmap() flushes it with wgpuQueueWriteBuffer (which executes
		// before any subsequently submitted command buffer, matching the
		// engine's staging semantics). Async downloads use owned GPU snapshots.
		uint8_t *shadow = nullptr;
		// What the GPU buffer of a dynamic one holds. The engine writes through
		// the persistent map, so the driver cannot see which bytes changed: a
		// flush compares, and uploads only those. Allocated at the first flush.
		uint8_t *last_upload = nullptr;
		// xr_import_epoch at creation time. Only buffers created while XR
		// layer textures have been imported (epoch > 0, the class whose
		// encoded copies never land on Galaxy XR's Chrome) take the
		// direct-write upload shortcut; earlier buffers keep ordered
		// encoded copies, which buffers updated several times per frame
		// with draws in between (the canvas state UBO) depend on.
		uint32_t creation_epoch = 0;
		// Plain index and vertex buffers can live in a shared arena chunk:
		// buffer is then the chunk's WGPUBuffer and base this buffer's byte
		// offset inside it. Copies, clears and readbacks add base; binds turn
		// it into a firstIndex (index) or baseVertex (single vertex stream)
		// offset so draws of different meshes keep one bind. arena_chunk is
		// -1 for a buffer of its own.
		uint64_t base = 0;
		int32_t arena_chunk = -1;
	};

	struct TextureInfo {
		bool borrowed = false;
		// WebGPU has no view component swizzle; the driver emulates the
		// patterns the engine uses (LA8/L8/A8 images) by promoting the
		// texture to RGBA8 and expanding texels at upload time.
		enum SwizzleExpand : uint8_t {
			SWIZZLE_EXPAND_NONE,
			SWIZZLE_EXPAND_RG_TO_RRRG,
			SWIZZLE_EXPAND_R_TO_RRR1,
			SWIZZLE_EXPAND_R_TO_000R,
		};
		WGPUTexture texture = nullptr;
		WGPUTextureView view = nullptr;
		WGPUTextureViewDimension view_dimension = WGPUTextureViewDimension_2D;
		WGPUTextureUsage usage = WGPUTextureUsage_None;
		WGPUTextureFormat wgpu_format = WGPUTextureFormat_Undefined;
		DataFormat format = DATA_FORMAT_MAX;
		uint64_t allocation_size = 0;
		bool owned = true; // False for textures wrapped from external handles.
		SwizzleExpand swizzle_expand = SWIZZLE_EXPAND_NONE;
		// Lazily-created DepthOnly-aspect view for sampling combined
		// depth/stencil textures (the default view selects both aspects,
		// which WebGPU rejects in sampled bindings).
		WGPUTextureView depth_only_view = nullptr;
		// Whether the sRGB sibling was declared in viewFormats at creation
		// (storage textures skip it; sibling views then degrade to the
		// texture's own format).
		bool srgb_sibling_declared = false;
	};

	struct ShaderInfo {
		// Shader class name, used as the Dawn object label so validation
		// messages identify the offender.
		CharString name;
		// Scene material shader (SceneForward*): its draws are redrawn every
		// frame, so one may be skipped while its pipeline compiles (see
		// command_bind_render_pipeline).
		bool draws_skippable_while_compiling = false;
		// Also the screen copy (Blit*) and the tonemapper (Tonemap*), whose
		// draws may be skipped only during start-up, behind the loading screen.
		bool draws_skippable_during_startup = false;
		// Warned once that it compiled synchronously while background
		// compiles ran (see _note_sync_compile).
		mutable bool warned_sync_compile = false;
		// Hash of every stage's WGSL source: identifies the shader across
		// page loads, which a recorded pipeline list keys on.
		uint64_t source_hash = 0;
		// One entry per stage; created on first use (see
		// _ensure_shader_modules), so these stay null until a pipeline needs
		// them.
		mutable LocalVector<WGPUShaderModule> modules;
		// The WGSL of each stage, kept to create the modules from.
		struct StageCode {
			Vector<uint8_t> bytes;
			uint32_t size = 0;
			uint32_t compression_flags = 0;
		};
		LocalVector<StageCode> stage_code;
		mutable bool modules_created = false;
		mutable bool modules_failed = false;
		LocalVector<ShaderStage> module_stages;
		LocalVector<WGPUBindGroupLayout> bind_group_layouts;
		WGPUPipelineLayout pipeline_layout = nullptr;
		// Constant IDs for WGSL `override` expressions, in reflection order;
		// pipeline creation keys WGPUConstantEntry by their decimal strings.
		LocalVector<uint32_t> specialization_constant_ids;
		// Override ids each module actually declares (Tint drops unused
		// ones per stage); pipeline constants are filtered per module.
		LocalVector<HashSet<uint32_t>> module_override_ids;
		uint32_t push_constant_size = 0;
		// Created for shaders whose set 0 holds nothing but the reserved
		// push-constant binding, so draws can still bind the ring buffer.
		WGPUBindGroup push_constant_bind_group = nullptr;
		uint32_t push_constant_bind_group_epoch = 0; // Ring generation it was built against.
		// Sampler bindings (set << 32 | binding) the WGSL statically pairs
		// with depth textures outside comparison sampling: WebGPU forbids
		// filtering depth textures, so these slots are declared NonFiltering
		// and bound with a substitute nearest sampler.
		HashSet<uint64_t> nonfiltering_samplers;
		// Texture bindings the shader types as depth (WGSL texture_depth_* or
		// depth reflection formats); depth textures bound OUTSIDE these slots
		// get a placeholder float texture (WebGPU validates sample types).
		HashSet<uint64_t> depth_declared_bindings;
		// Float texture bindings the WGSL only reads via textureLoad (no
		// textureSample*/textureGather pairing). Their layout entries are
		// UnfilterableFloat, which additionally admits depth-aspect views —
		// e.g. the GI pass texelFetches the raw depth buffer through a plain
		// texture2D, which tint types texture_2d<f32>.
		HashSet<uint64_t> load_only_float_bindings;
		// Combined float slots that can receive a depth texture (cube shadow
		// conversion and screen-space depth downsampling). These need an
		// unfilterable texture binding and a non-filtering sampler.
		bool combined_slots_read_depth = false;
		// Single slots of that kind, in shaders whose other textures filter.
		HashSet<uint64_t> combined_depth_bindings;
		bool combined_slot_reads_depth(uint32_t p_set, uint32_t p_binding) const {
			return combined_slots_read_depth || combined_depth_bindings.has(((uint64_t)p_set << 32) | p_binding);
		}
		// Every sampled-texture layout entry's declared sample type and view
		// dimension (set << 32 | binding). A bound texture of another class
		// (an integer texture in a float slot or the reverse - typically a
		// binding this variant never reads, typed from reflection) gets a
		// placeholder of the declared class instead of an invalid bind group.
		struct TextureSlotType {
			WGPUTextureSampleType sample_type = WGPUTextureSampleType_Float;
			WGPUTextureViewDimension dimension = WGPUTextureViewDimension_2D;
		};
		HashMap<uint64_t, TextureSlotType> texture_slot_types;
		// Arrayed uniforms whose WGSL was flattened to a single binding by
		// the bake-time SPIR-V pass: the layout and bind groups use one
		// entry at the original binding instead of the fan-out range.
		HashSet<uint64_t> flattened_array_bindings;
		// Bindings present in each set's layout (variants can reflect fewer
		// bindings than the engine binds; extras must be skipped at build).
		LocalVector<HashSet<uint32_t>> layout_bindings;
		// Bit per set whose layout carries the push-constant ring entry, so
		// the per-draw flush need not search layout_bindings for it.
		uint32_t push_constant_set_mask = 0;
		// Color targets without a matching fragment output must have an empty
		// write mask (Vulkan tolerates the mismatch, WebGPU validates it).
		uint32_t fragment_output_mask = 0;
		// Passes more from vertex to fragment than this device allows; never
		// drawn, because one invalid pipeline loses the whole frame.
		bool over_inter_stage_limit = false;
		// Sampler bindings the WGSL declares as sampler_comparison; binding a
		// comparison sampler anywhere else needs a plain substitute.
		HashSet<uint64_t> comparison_declared_bindings;
		// Storage image bindings absent from every stage's WGSL
		// (dead-eliminated) whose reflected format WebGPU cannot use for
		// storage: the layout uses a valid placeholder (r32float read) and
		// bind groups substitute a driver-owned placeholder texture.
		HashSet<uint64_t> dead_storage_bindings;
	};

	static const uint32_t MAX_BIND_GROUPS = 4;
	static const uint32_t PUSH_CONSTANT_SLOT_SIZE = PushConstantSlotsWebGPU::SLOT_SIZE;
	// One slot for each different set of push constants, so the ring bounds how
	// many a frame can use. It starts at 1 MiB = 4096 slots and doubles on the frame
	// after an overflow (see begin_segment) up to the maximum below.
	static const uint32_t PUSH_CONSTANT_RING_SIZE = 1024 * 1024;
	static const uint32_t PUSH_CONSTANT_RING_MAX_SIZE = 32 * 1024 * 1024; // 131072 slots.

	struct UniformSetInfo;

	// One buffered draw-side command inside a render pass. Commands are
	// captured instead of encoded so an unchanged pass can replay a cached
	// GPURenderBundle with a single call (see command_end_render_pass);
	// plain data only - records are hashed and compared by their raw bytes.
	// Draw PARAMETERS deliberately live outside the record (render_draw_params,
	// referenced by index): the record stream then describes the pass's
	// STRUCTURE only, so a pass whose counts change every frame (particles,
	// batched canvas items) still matches its cached bundle, and the bundle
	// reads the fresh parameters through an indirect-args buffer.
	// Push constants are left out the same way: their dynamic offset, the last
	// one of a bind group, is the index of the push (see render_push_starts).
	struct RenderCommandRecord {
		enum Type : uint32_t {
			TYPE_SET_PIPELINE,
			TYPE_SET_BIND_GROUP,
			TYPE_SET_VERTEX_BUFFER,
			TYPE_SET_INDEX_BUFFER,
			TYPE_DRAW,
			TYPE_DRAW_INDEXED,
			TYPE_DRAW_INDIRECT,
			TYPE_DRAW_INDEXED_INDIRECT,
		};
		Type type = TYPE_DRAW;
		union {
			struct {
				WGPURenderPipeline pipeline;
			} set_pipeline;
			struct {
				uint32_t index;
				uint16_t offset_count;
				uint16_t has_push_index; // The last offset is one.
				WGPUBindGroup group;
				uint32_t offsets[9];
			} set_bind_group;
			struct {
				uint32_t slot;
				WGPUBuffer buffer;
				uint64_t offset;
			} set_vertex_buffer;
			struct {
				WGPUBuffer buffer;
				WGPUIndexFormat format;
				uint64_t offset;
			} set_index_buffer;
			struct {
				uint32_t param_index; // Into render_draw_params.
			} draw;
			struct {
				uint32_t param_index; // Into render_draw_params.
			} draw_indexed;
			struct {
				WGPUBuffer buffer;
				uint64_t offset;
			} draw_indirect;
		};
	};

	// Draw parameters in WebGPU's indirect-args layouts: for TYPE_DRAW_INDEXED
	// {indexCount, instanceCount, firstIndex, baseVertex (int32 bit-cast),
	// firstInstance}; for TYPE_DRAW {vertexCount, instanceCount, firstVertex,
	// firstInstance, 0}. One 20-byte slot per draw either way.
	struct DrawParams {
		uint32_t args[5] = {};
	};

	struct RenderPassInfo;
	struct FramebufferInfo;

	struct CommandBufferInfo {
		WGPUCommandEncoder encoder = nullptr;
		WGPUCommandBuffer command_buffer = nullptr;
		WGPURenderPassEncoder render_pass_encoder = nullptr;
		WGPUComputePassEncoder compute_pass_encoder = nullptr;
		// Hold only a completed, persistent depth-atlas pass. Reuse is confined
		// to one render-graph dependency group; other commands flush it.
		WGPURenderPassEncoder held_depth_pass = nullptr;
		WGPUTextureView held_depth_view = nullptr;
		uint64_t held_depth_epoch = 0;
		bool command_group_active = false;
		bool depth_pass_mergeable = false;
		WGPUTextureView depth_pass_view = nullptr;
		// Render-bundle capture. While render_bundleable, draw-side commands
		// buffer into render_records (no encoding); pass-encoder-only state
		// (viewport/scissor/blend constant) arriving after the first record
		// flushes the capture onto the pass encoder and disables bundling
		// for the rest of the pass - bundles cannot carry those commands.
		bool render_bundleable = false;
		LocalVector<RenderCommandRecord> render_records;
		LocalVector<DrawParams> render_draw_params;
		// The push constants of the capture, one after the other, and where each
		// begins. They get their slots when it ends: only then is it known
		// whether a bundle wants them in its own.
		LocalVector<uint32_t> render_push_words;
		LocalVector<uint32_t> render_push_starts;
		LocalVector<uint32_t> render_push_offsets; // The slots, once they have them.
		bool render_push_recorded = false; // A record names the last one.
		RenderPassInfo *render_pass_info = nullptr;
		FramebufferInfo *render_framebuffer = nullptr;
		uint32_t render_capture_position = 0;
		// Render-pass commands bound for the encoder, packed as u32 ops (see
		// _pass_flush_ops): one call into JavaScript per pass instead of one
		// per command, each of which converted 64-bit offsets to BigInt and
		// looked its objects up again. Mutable: record replay is const.
		mutable LocalVector<uint32_t> js_ops;
		// A pass whose attachments are only loaded and stored (no clear, no
		// resolve) does nothing unless it draws, so it opens on its first
		// encoded command instead of at begin: the engine ends draw lists that
		// drew nothing (an empty transparent phase), and each was a full load
		// and store of its targets. Until then render_pass_encoder holds
		// RENDER_PASS_DEFERRED and the descriptor waits here.
		bool render_pass_deferred = false;
		bool render_pass_has_work = false;
		// The bound pipeline is still compiling in the background: its draws
		// are skipped until the next pipeline bind.
		bool render_skip_draws = false;
		WGPURenderPassDescriptor deferred_pass_desc = WGPU_RENDER_PASS_DESCRIPTOR_INIT;
		WGPURenderPassColorAttachment deferred_colors[8] = {};
		WGPURenderPassDepthStencilAttachment deferred_depth = WGPU_RENDER_PASS_DEPTH_STENCIL_ATTACHMENT_INIT;
		// Bind groups are deferred to draw/dispatch time: the group that
		// carries the push-constant ring entry needs a dynamic offset that
		// only arrives with command_bind_push_constants, which the engine
		// records after binding uniform sets.
		const ShaderInfo *current_shader = nullptr;
		UniformSetInfo *pending_bind_groups[MAX_BIND_GROUPS] = {};
		// Each dynamic offset remembers the (remapped) binding it belongs to:
		// a pending set can outlive the shader it was bound for (nothing
		// rebinds a set index the next shader's layout leaves empty), and only
		// the offsets that layout declares may reach the encoder.
		struct DynamicOffset {
			uint32_t binding = 0;
			uint32_t offset = 0;
		};
		LocalVector<DynamicOffset> pending_dynamic_offsets[MAX_BIND_GROUPS];
		uint32_t push_constant_offset = 0;
		// The ring was full when this command buffer last set push constants:
		// push_constant_offset still names an earlier slot, so a draw or
		// dispatch whose shader reads push constants must not run (it would
		// read another draw's data; for the SDFGI trace that meant NaN rays
		// and a GPU hang).
		bool push_constant_lost = false;
		// Per-set dirty bits plus a push-constant flag: at flush time only
		// dirty sets (and, when the flag is up, sets whose layout carries the
		// push-constant ring entry) are re-bound instead of all of them.
		uint8_t bind_group_dirty_mask = 0;
		bool push_constant_dirty = false;
		// What the open pass already has bound. WebGPU keeps the pipeline and
		// the vertex and index buffers across draws and pipeline changes, so
		// setting the same one again is a wasted call (and, inside a bundle,
		// a wasted record). Cleared whenever a pass begins.
		static constexpr uint32_t TRACKED_VERTEX_SLOTS = 16;
		struct BoundVertexBuffer {
			WGPUBuffer buffer = nullptr;
			uint64_t offset = 0;
		};
		const void *bound_pipeline = nullptr;
		uint32_t bound_stencil_reference = 0;
		BoundVertexBuffer bound_vertex_buffers[TRACKED_VERTEX_SLOTS];
		WGPUBuffer bound_index_buffer = nullptr;
		WGPUIndexFormat bound_index_format = WGPUIndexFormat_Undefined;
		uint64_t bound_index_offset = 0;
		// Index-arena buffers are bound at offset 0 of their chunk; draws add
		// this many indices to firstIndex.
		uint32_t bound_index_first = 0;
		// Vertex-arena buffers are bound when a draw needs them, once the
		// pipeline's vertex format is known (see _bind_arena_vertex_buffers).
		// bound_vertex_format is the bound render pipeline's VertexFormatInfo.
		struct ArenaVertexBinding {
			const BufferInfo *info = nullptr;
			uint64_t offset = 0;
		};
		const void *bound_vertex_format = nullptr;
		ArenaVertexBinding arena_vertex[TRACKED_VERTEX_SLOTS];
		uint32_t arena_vertex_mask = 0;

		void reset_bound_state() {
			bound_pipeline = nullptr;
			bound_stencil_reference = 0;
			for (BoundVertexBuffer &slot : bound_vertex_buffers) {
				slot = BoundVertexBuffer();
			}
			bound_index_buffer = nullptr;
			bound_index_format = WGPUIndexFormat_Undefined;
			bound_index_offset = 0;
			bound_index_first = 0;
			bound_vertex_format = nullptr;
			arena_vertex_mask = 0;
		}
	};

	struct CommandPoolInfo {
		CommandBufferType buffer_type = COMMAND_BUFFER_TYPE_PRIMARY;
		LocalVector<CommandBufferInfo *> command_buffers;
	};

	struct RenderPassAttachment {
		WGPUTextureFormat format = WGPUTextureFormat_Undefined;
		WGPULoadOp load_op = WGPULoadOp_Clear;
		WGPUStoreOp store_op = WGPUStoreOp_Store;
		WGPULoadOp stencil_load_op = WGPULoadOp_Clear;
		WGPUStoreOp stencil_store_op = WGPUStoreOp_Store;
		bool is_depth_stencil = false;
		// MSAA: index of this color attachment's resolve target, mapped to
		// WGPURenderPassColorAttachment::resolveTarget (Vulkan models it as a
		// separate attachment reference).
		int32_t resolve_attachment = -1;
		// Resolve targets are consumed via resolveTarget, never emitted as
		// standalone attachments.
		bool is_resolve_target = false;
		// Bundle encoders must declare the pass's sample count.
		uint32_t texture_samples = 1;
	};

public:
	// A shadow atlas tile clear pipeline compiled in the background when the
	// device starts (see initialize).
	struct RegionalDepthClearWarm {
		WGPUTextureFormat format = WGPUTextureFormat_Undefined;
		WGPURenderPipeline pipeline = nullptr;
		bool pending = false;
		// The driver was destroyed while it compiled; the callback frees it.
		bool orphaned = false;
	};

private:
	RegionalDepthClearWarm *regional_depth_clear_warm[2] = {};
	void _free_regional_depth_clear_warm();

	struct RenderPassInfo {
		WGPURenderPipeline regional_depth_clear = nullptr;
		LocalVector<RenderPassAttachment> attachments;
		bool from_swap_chain = false;
		// The engine's attachment-less passes (SDFGI voxelization renders
		// geometry only for its fragment side effects) carry one synthetic
		// R8 color target here: WebGPU requires at least one attachment, and
		// pipelines write nothing to it.
		bool attachment_less = false;
	};

	// A cached GPURenderBundle for one previously seen command stream on a
	// framebuffer. Entries are valid only while no referenced-resource class
	// has been freed since recording (epoch check): the bundle itself keeps
	// its GPU objects alive, so a stale replay would not crash - it would
	// silently draw with resources the engine already replaced.
	struct BundleCacheEntry {
		uint64_t hash = 0;
		uint64_t epoch = 0;
		WGPURenderBundle bundle = nullptr;
		// The record stream that built the bundle: an exact (vectorized)
		// memcmp against the frame's capture replaces hashing entirely on the
		// steady state (see command_end_render_pass's fast path).
		LocalVector<RenderCommandRecord> records;
		// The draw parameters last written to params_buffer, in draw order.
		// On a cache hit with different parameters, the delta is a single
		// small queue write - not a bundle rebuild.
		LocalVector<DrawParams> params;
		WGPUBuffer params_buffer = nullptr;
		// Bundle recorded literal draws (indirect unavailable for it):
		// parameters cannot be updated, a mismatch falls back to direct replay.
		bool params_baked = false;
		// Guards the same entry executing twice in one frame with different
		// parameters: queue writes land before the whole submit, so the second
		// execution must not retarget the first's arguments.
		uint64_t last_param_frame = 0;
		// The slots the bundle reads its push constants from. They are shared
		// (owner 0) unless the constants are known to change.
		uint32_t push_owner = 0;
		LocalVector<uint32_t> push_offsets;
	};

	struct FramebufferInfo {
		bool borrowed = false;
		LocalVector<WGPUTextureView> views;
		// Per attachment: the texture was created as a transient attachment,
		// whose contents may not outlive the pass (see command_begin_render_pass).
		LocalVector<bool> transient;
		uint32_t width = 0;
		uint32_t height = 0;
		// Owned dummy color target of an attachment-less framebuffer (see
		// RenderPassInfo::attachment_less).
		WGPUTexture dummy_texture = nullptr;
		WGPUTextureView dummy_view = nullptr;
		// Scenes alternate a few stream shapes, and a framebuffer can repeat
		// many passes a frame: an atlas with 4 cascades per eye is 8 streams,
		// and a ring smaller than the cycle evicts each one before it returns,
		// so nothing is ever cached.
		static constexpr uint32_t BUNDLE_SLOTS = 32;
		BundleCacheEntry bundle_cache[BUNDLE_SLOTS];
		// Bundles are only built for streams seen twice: a pass whose stream
		// changes every frame (sorted transparents under a moving camera)
		// must not pay bundle creation for replays that never happen.
		uint64_t recent_hashes[BUNDLE_SLOTS] = {};
		uint32_t recent_push_hashes[BUNDLE_SLOTS] = {}; // Of their push constants.
		uint32_t recent_hash_next = 0;
		// Whether capturing pays, per pass position within a frame (the
		// framebuffer's first pass this frame, its second, ...): a position
		// whose captures rarely hit the cache stops capturing for a while and
		// encodes directly, while the framebuffer's other positions - a static
		// shadow cascade beside a churning one - keep their bundles.
		static constexpr uint32_t CAPTURE_POSITIONS = 16;
		struct CapturePosition {
			uint32_t captures = 0;
			uint32_t hits = 0;
			uint64_t skip_until = 0;
		};
		CapturePosition capture_positions[CAPTURE_POSITIONS];
		uint64_t position_frame = UINT64_MAX;
		uint32_t next_position = 0;
	};

	struct VertexFormatInfo {
		LocalVector<LocalVector<WGPUVertexAttribute>> attributes;
		LocalVector<WGPUVertexBufferLayout> buffer_layouts;
		// The slot of the only per-vertex buffer layout and its stride, or -1
		// when the format has none or several (depth-only passes read just
		// the position stream). A draw whose single per-vertex stream lives
		// in the vertex arena binds the chunk at 0 and offsets baseVertex.
		int32_t single_vertex_slot = -1;
		uint64_t single_vertex_stride = 0;
	};

	struct UniformSetInfo {
		// Godot shares uniform sets across shader variants whose bind group
		// layouts can differ structurally (per-variant visibility); bind
		// groups are built lazily per encountered layout and cached here.
		LocalVector<BoundUniform> uniforms;
		uint32_t set_index = 0;
		HashMap<WGPUBindGroupLayout, WGPUBindGroup> layout_groups;
		// The bindings of dynamic buffers, in order. Lets the flush drop the
		// offsets a different shader's layout does not declare.
		LocalVector<uint32_t> dynamic_bindings;
		// True when the group carries the push-constant ring buffer entry and
		// therefore needs the current dynamic offset when bound.
		bool has_push_constant_offset = false;
		// Ring generation the cached groups were built against; a grown ring
		// is a new buffer, so stale groups are dropped and rebuilt lazily.
		uint32_t push_constant_epoch = 0;
		// The layout this set was last flushed for, its group, and which of
		// its dynamic offsets that layout declares (bit per dynamic buffer):
		// consecutive draws with one shader skip the hash lookups entirely.
		WGPUBindGroupLayout last_layout = nullptr;
		WGPUBindGroup last_group = nullptr;
		uint32_t last_offset_keep_mask = 0;
	};
	// Uniform sets may outlive the shader variants whose layouts they cached.
	// Remove those entries before releasing a layout: emdawnwebgpu can recycle
	// its native handle while a cached JS bind group still refers to the old one.
	HashMap<WGPUBindGroupLayout, HashSet<UniformSetInfo *>> layout_uniform_sets;

	struct PipelineInfo;

	// A deferred pipeline handed to the browser for background compilation.
	// The ticket outlives its PipelineInfo when the pipeline is freed while
	// the compile is still in flight: the callback then releases the result
	// and the ticket instead of touching freed memory.
	struct PipelineAsyncTicket {
		PipelineInfo *pipeline = nullptr; // Null once the owner was freed.
		// Set when an async creation was actually issued; a creation that
		// bails before reaching the API leaves it false so the caller can
		// reclaim the ticket.
		bool kicked = false;
		// Started because the pipeline is on the recorded list (see
		// pipeline_replay_keys); counted apart from the general warm.
		bool replay = false;
		// Nonzero for a compile started from a recorded description before
		// the engine created the pipeline (see _precompile_recorded). Until
		// the engine creates it, the result waits in pipeline_precompiled
		// under this key.
		uint64_t precompile_key = 0;
		RenderingDeviceDriverWebGPU *driver = nullptr;
		// The engine has created the pipeline this compile is for (counted in
		// the start-up frame hold, see wants_frame_hold).
		bool engine_wait = false;
		// Holds one of the precompile_max compile slots (see _pump_precompiles).
		bool uses_slot = false;
		// A pipeline's twin for the other MSAA sample count (see
		// _pump_msaa_twins).
		bool msaa_twin = false;
	};

	struct PipelineInfo {
		WGPURenderPipeline render_pipeline = nullptr;
		WGPUComputePipeline compute_pipeline = nullptr;
		const ShaderInfo *shader = nullptr;
		// Non-null while a background creation is in flight for this
		// pipeline. All pipeline work happens on the main thread (creation
		// is proxied there and spontaneous callbacks run there), so no
		// synchronization is needed.
		PipelineAsyncTicket *async_ticket = nullptr;
		// Compute pipelines are built on first bind. Creating one is where the
		// browser compiles the shader for the native backend, and the renderer
		// eagerly creates far more of them than a given scene ever dispatches.
		bool compute_pending = false;
		bool compute_failed = false;
		LocalVector<PipelineSpecializationConstant> compute_constants;
		// Render pipelines are deferred for the same reason, keeping the state
		// needed to build one. The render pass and vertex format are held by
		// id: the rendering device caches both for the device's lifetime.
		bool render_pending = false;
		bool render_failed = false;
		// A background compile of it failed: the next bind compiles it
		// synchronously, which reports the error once.
		bool async_failed = false;
		// Its background compile starts at the end of the frame (see
		// _request_background_compile).
		bool kick_deferred = false;
		uint32_t fallback_skips = 0; // Binds skipped behind the loading screen (see _is_scene_fallback).
		// Queued for, or done with, its other-MSAA twin (see _pump_msaa_twins).
		bool msaa_twin_listed = false;
		VertexFormatID render_vertex_format;
		RenderPrimitive render_primitive = RENDER_PRIMITIVE_TRIANGLES;
		PipelineRasterizationState render_rasterization;
		PipelineMultisampleState render_multisample;
		PipelineDepthStencilState render_depth_stencil;
		PipelineColorBlendState render_blend;
		LocalVector<int32_t> render_color_attachments;
		BitField<PipelineDynamicStateFlags> render_dynamic_state;
		RenderPassID render_pass;
		uint32_t render_subpass = 0;
		LocalVector<PipelineSpecializationConstant> render_constants;
		// Hash of the shader source and the pipeline description (see
		// _pipeline_key), computed when first needed.
		uint64_t key = 0;
		bool key_valid = false;
		bool key_recorded = false;
		// Waiting in engine_compile_queue for a compile slot.
		bool compile_queued = false;
		// As key, without the scene settings (see pipelines_by_family).
		uint64_t family = 0;
		bool family_valid = false;
		// Set by the renderer from its own thread (see
		// render_pipeline_set_surface_key).
		std::atomic<uint64_t> surface_key = 0;
		std::atomic<uint32_t> instance_layout = 0;
		uint64_t targets = 0; // Hash of the attachment formats, with family.
		bool fallback_released = false; // Was in fallbacks_held; not to be held again.
		bool fallback_standby = false; // Held because of the recorded list.
	};

	struct SwapChainInfo {
		RenderingContextDriver::SurfaceID surface = 0;
		WGPUTextureFormat wgpu_format = WGPUTextureFormat_BGRA8Unorm;
		DataFormat data_format = DATA_FORMAT_B8G8R8A8_UNORM;
		RenderPassInfo render_pass;
		FramebufferInfo framebuffer;
		WGPUTexture current_texture = nullptr;
		bool configured = false;
	};

	RenderingContextDriverWebGPU *context = nullptr;
	WGPUDevice device = nullptr;
	WGPUQueue queue = nullptr;
	WGPULimits device_limits = {};
	// Whether the loader obtained the device with the shader-f16 feature;
	// gates SUPPORTS_HALF_FLOAT and acceptance of `enable f16` modules.
	bool device_has_shader_f16 = false;
	bool device_has_subgroups = false;
	bool device_has_depth_clip_control = false;
	bool device_has_timestamp_query = false;
	bool device_has_texture_swizzle = false;
	bool device_has_texture_compression_bc = false;
	bool device_has_texture_compression_etc2 = false;
	bool device_has_texture_compression_astc = false;
	bool device_has_transient_attachments = false;
	bool device_has_texture_formats_tier1 = false;
	bool device_has_texture_formats_tier2 = false;

	// Whether this device can create a shader module declaring the given
	// storage texture format/access (core set + the texture-formats tiers).
	bool _wgpu_storage_decl_supported_by_device(WGPUTextureFormat p_format, WGPUStorageTextureAccess p_access) const {
		switch (p_format) {
			case WGPUTextureFormat_R32Float:
			case WGPUTextureFormat_R32Uint:
			case WGPUTextureFormat_R32Sint:
				return true; // Core, every access.
			case WGPUTextureFormat_RGBA8Unorm:
			case WGPUTextureFormat_RGBA8Uint:
			case WGPUTextureFormat_RGBA8Sint:
			case WGPUTextureFormat_RGBA16Uint:
			case WGPUTextureFormat_RGBA16Sint:
			case WGPUTextureFormat_RGBA16Float:
			case WGPUTextureFormat_RGBA32Uint:
			case WGPUTextureFormat_RGBA32Sint:
			case WGPUTextureFormat_RGBA32Float:
				// Core for read/write-only; read_write needs tier2.
				return p_access != WGPUStorageTextureAccess_ReadWrite || device_has_texture_formats_tier2;
			case WGPUTextureFormat_RGBA8Snorm:
				return p_access != WGPUStorageTextureAccess_ReadWrite; // Not in tier2's read-write set.
			case WGPUTextureFormat_RGB10A2Unorm:
				return p_access != WGPUStorageTextureAccess_ReadWrite && device_has_texture_formats_tier1;
			default:
				// Everything else in baked WGSL went through the bake-time
				// substitution and is core-legal; be permissive so a new
				// class surfaces as a loud Dawn error rather than a silent
				// missing variant.
				return true;
		}
	}


	struct TimestampPoolInfo {
		WGPUQuerySet query_set = nullptr;
		WGPUBuffer resolve = nullptr; // QueryResolve | CopySrc
		uint32_t count = 0;
		// Highest index written since the engine last reset the pool: only
		// that prefix is resolved, and only it is meaningful in the results.
		uint32_t written = 0;
		// Writes not yet resolved (resolved once, at the next frame's start).
		bool resolve_pending = false;
		// Readbacks rotate through a few buffers so a map still in flight
		// does not force a frame's results to be dropped.
		static constexpr uint32_t READBACK_COUNT = 3;
		struct Readback {
			WGPUBuffer buffer = nullptr; // MapRead | CopyDst
			uint32_t count = 0;
			bool in_flight = false;
		};
		Readback readbacks[READBACK_COUNT];
		// The driver and every outstanding map callback own one reference
		// each. Browser-thread only, including cancellation on device loss.
		uint32_t references = 1;
		uint32_t next_readback = 0;
		// Newest completed readback and how many timestamps it holds. The
		// engine reads a pool a few frames after writing it; if that frame's
		// map has not landed yet it gets the newest complete frame with the
		// same number of timestamps (the same passes in steady state) rather
		// than a mix of frames, and zeros when there is none.
		LocalVector<uint64_t> values;
		uint32_t values_count = 0;
	};
	LocalVector<TimestampPoolInfo *> timestamp_pools;
	static void _release_timestamp_pool(TimestampPoolInfo *pool);
	void _resolve_timestamp_pools();
	WGPUSampler nonfiltering_substitute_sampler = nullptr;
	HashSet<uint64_t> comparison_samplers;
	WGPUSampler _get_nonfiltering_sampler();
	// Mip biases of the samplers that have one, and the uniform buffers that
	// carry them to the shaders (SAMPLER_BIAS_BINDING). Contents never change
	// and few combinations exist, so uniform sets share the buffers.
	HashMap<uint64_t, float> sampler_lod_biases;
	struct SamplerBiasBuffer {
		float biases[RenderingShaderContainerWebGPU::SAMPLER_BIAS_COUNT] = {};
		WGPUBuffer buffer = nullptr;
	};
	LocalVector<SamplerBiasBuffer> sampler_bias_buffers;
	void _free_sampler_bias_buffers();
	WGPUBuffer _get_sampler_bias_buffer(VectorView<BoundUniform> p_uniforms);
	WGPUTexture placeholder_float_texture = nullptr;
	WGPUTextureView placeholder_float_view = nullptr;
	WGPUTextureView _get_placeholder_float_view();
	// Sample-class placeholders per (sample type, view dimension), bound
	// where a texture's class disagrees with the layout's declaration.
	HashMap<uint32_t, WGPUTextureView> placeholder_class_views;
	LocalVector<WGPUTexture> placeholder_class_textures;
	WGPUTextureView _get_placeholder_class_view(WGPUTextureSampleType p_sample_type, WGPUTextureViewDimension p_dimension);
	WGPUTextureView _texture_view_for_slot(const ShaderInfo *p_shader, uint32_t p_set, uint32_t p_binding, const TextureInfo *p_texture);
	WGPUTexture placeholder_storage_texture = nullptr;
	WGPUTextureView placeholder_storage_view = nullptr;
	WGPUTextureView _get_placeholder_storage_view();
	WGPUBindGroup _uniform_set_build(VectorView<BoundUniform> p_uniforms, const ShaderInfo *p_shader_info, uint32_t p_set_index, UniformSetInfo *p_bookkeeping);
	void _uniform_set_cache_group(UniformSetInfo *p_set, WGPUBindGroupLayout p_layout, WGPUBindGroup p_group);
	void _uniform_set_clear_groups(UniformSetInfo *p_set);
	void _uniform_sets_drop_layout(WGPUBindGroupLayout p_layout);
	LocalVector<BufferInfo *> dynamic_buffers_all;
	// Bumped whenever an external (XR layer) texture is imported; stamps
	// BufferInfo::creation_epoch so uploads can tell in-session buffers
	// (which need the direct-write workaround) from boot-time ones (which
	// need ordered encoded copies).
	uint32_t xr_import_epoch = 0;

	// Push constants live in the slots of this buffer. What changed is
	// uploaded before submission; bind groups reference the buffer with a
	// dynamic offset.
	WGPUBuffer push_constant_buffer = nullptr;
	PushConstantSlotsWebGPU push_constant_slots;
	bool push_constant_overflow_reported = false;
	// One-shot: a transient attachment asked to be stored by a pass that
	// does not resolve it (see command_begin_render_pass).
	bool transient_store_reported = false;
	// Bumped whenever the ring is reallocated; bind groups built against an
	// older generation reference the released buffer and are rebuilt.
	uint32_t push_constant_epoch = 1;
	bool push_constant_grow_pending = false;
	bool _push_constant_ring_allocate(uint32_t p_capacity);
	void _push_constants_overflowed();
	void _push_constants_clear_capture(CommandBufferInfo *p_cb_info);
	void _push_constants_share(CommandBufferInfo *p_cb_info);
	bool _push_constants_give_to_bundle(CommandBufferInfo *p_cb_info, uint32_t p_owner);
	PushConstantSlotsWebGPU::Reuse _push_constants_reuse_bundle(const CommandBufferInfo *p_cb_info, const BundleCacheEntry &p_entry);
	WGPUBindGroup _shader_build_push_constant_bind_group(const ShaderInfo *p_shader);

	void _flush_bind_groups(CommandBufferInfo *p_cb_info);
	void _encode_buffer_copy(WGPUCommandEncoder p_encoder, const BufferInfo *p_src, uint64_t p_src_offset, const BufferInfo *p_dst, uint64_t p_dst_offset, uint64_t p_size);
	bool unaligned_copy_reported = false;
	void _close_held_depth_pass(CommandBufferInfo *p_cb_info);
	void _end_compute_pass(CommandBufferInfo *p_cb_info, bool p_preserve_depth_pass = false);

	MultiviewCapabilities multiview_capabilities;
	FragmentShadingRateCapabilities fragment_shading_rate_capabilities;
	FragmentDensityMapCapabilities fragment_density_map_capabilities;
	Capabilities capabilities;
	RenderingShaderContainerFormatWebGPU shader_container_format;

public:
	// Upper bound on the total time frames may be held (see wants_frame_hold).
	static constexpr uint64_t PIPELINE_HOLD_BUDGET_USEC = 15000000;
	// Frames are held only while the game starts (until the first hold ends,
	// or this many iterations pass without one); later compiles skip their
	// draws instead (?nocompileskip holds for any, as before).
	static constexpr uint32_t PIPELINE_HOLD_STARTUP_FRAMES = 600;
	// True when the web main loop should skip this iteration because the
	// recorded pipelines its next frames bind are still compiling.
	static bool wants_frame_hold();
	// Whether pipelines were compiling in the background, or about to, when the
	// last frame ended. Can be called from the render thread.
	static bool has_background_compiles();
	// Says that something which compiles synchronously is drawn from now on. The
	// first time can be a frame later, so requested background compiles wait as
	// they do after a synchronous one. Can be called from the render thread.
	static void announce_sync_compile();
	// Whether the pipelines of a shader with this name compile in the background
	// when they are first drawn with, and their draws are left out until then.
	// All others compile synchronously when they are first bound.
	static bool compiles_in_background(const String &p_shader_name);

	virtual Error initialize(uint32_t p_device_index, uint32_t p_frame_count) override;
	virtual BufferID buffer_create(uint64_t p_size, BitField<BufferUsageBits> p_usage, MemoryAllocationType p_allocation_type, uint64_t p_frames_drawn) override;
	// Texel buffers have no WGSL equivalent; they exist only as placeholder
	// storage bindings (shaders never reference them: the transform removes
	// the unused declarations), so the texel format is irrelevant.
	virtual bool buffer_set_texel_format(BufferID p_buffer, DataFormat p_format) override { return true; }
	virtual void buffer_free(BufferID p_buffer) override;
	virtual uint64_t buffer_get_allocation_size(BufferID p_buffer) override;
	virtual uint8_t *buffer_map(BufferID p_buffer) override;
	virtual void buffer_unmap(BufferID p_buffer) override;
	virtual bool buffer_readback_is_async() const override { return true; }
	virtual uint32_t buffer_readback_alignment() const override { return 4; }
	virtual void buffer_readback_async(VectorView<BufferReadbackRegion> p_regions, uint64_t p_size, const Callable &p_callback) override;

	virtual uint8_t *buffer_persistent_map_advance(BufferID p_buffer, uint64_t p_frames_drawn) override;
	virtual void buffer_flush(BufferID p_buffer) override;
	virtual void buffer_flush_range(BufferID p_buffer, uint64_t p_offset, uint64_t p_size) override;
	virtual uint64_t buffer_get_dynamic_offsets(Span<BufferID> p_buffers) override;
	virtual uint64_t buffer_get_device_address(BufferID p_buffer) override { ERR_FAIL_V_MSG(0, UNIMPLEMENTED); }
	static void _apply_srgb_view_usage(WGPUTextureViewDescriptor &r_view_desc, const TextureInfo *p_original);
	virtual TextureSamples texture_get_nearest_supported_samples(const TextureFormat &p_format) override { return p_format.samples == TEXTURE_SAMPLES_1 ? TEXTURE_SAMPLES_1 : TEXTURE_SAMPLES_4; }
	virtual bool texture_write_initial(TextureID p_id, const TextureFormat &p_format, const Vector<Vector<uint8_t>> &p_data) override;
	virtual TextureID texture_create(const TextureFormat &p_format, const TextureView &p_view) override;
	virtual TextureID texture_create_from_extension(uint64_t p_native_texture, TextureType p_type, DataFormat p_format, uint32_t p_array_layers, bool p_depth_stencil, uint32_t p_mipmaps) override;
	virtual TextureID texture_create_shared(TextureID p_original_texture, const TextureView &p_view) override;
	virtual TextureID texture_create_shared_from_slice(TextureID p_original_texture, const TextureView &p_view, TextureSliceType p_slice_type, uint32_t p_layer, uint32_t p_layers, uint32_t p_mipmap, uint32_t p_mipmaps) override;
	virtual void texture_free(TextureID p_texture) override;
	virtual uint64_t texture_get_allocation_size(TextureID p_texture) override;
	virtual void texture_get_copyable_layout(TextureID p_texture, const TextureSubresource &p_subresource, TextureCopyableLayout *r_layout) override;
	virtual Vector<uint8_t> texture_get_data(TextureID p_texture, uint32_t p_layer) override { ERR_FAIL_V_MSG((Vector<uint8_t>()), UNIMPLEMENTED); }
	virtual BitField<TextureUsageBits> texture_get_usages_supported_by_format(DataFormat p_format, bool p_cpu_readable) override;
	virtual bool texture_can_make_shared_with_format(TextureID p_texture, DataFormat p_format, bool &r_raw_reinterpretation) override {
		r_raw_reinterpretation = false;
		return true; // Views are created directly from the texture; formats resolve at view creation.
	}
	virtual SamplerID sampler_create(const SamplerState &p_state) override;
	virtual void sampler_free(SamplerID p_sampler) override;
	virtual bool sampler_is_format_supported_for_filter(DataFormat p_format, SamplerFilter p_filter) override;
	virtual VertexFormatID vertex_format_create(Span<VertexAttribute> p_vertex_attribs, const VertexAttributeBindingsMap &p_vertex_bindings) override;
	virtual void vertex_format_free(VertexFormatID p_vertex_format) override;
	virtual void command_pipeline_barrier(CommandBufferID p_cmd_buffer, BitField<PipelineStageBits> p_src_stages, BitField<PipelineStageBits> p_dst_stages, VectorView<MemoryAccessBarrier> p_memory_barriers, VectorView<BufferBarrier> p_buffer_barriers, VectorView<TextureBarrier> p_texture_barriers, VectorView<AccelerationStructureBarrier> p_acceleration_structure_barriers) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual FenceID fence_create() override;
	virtual Error fence_wait(FenceID p_fence) override;
	virtual void fence_free(FenceID p_fence) override;
	virtual SemaphoreID semaphore_create() override;
	virtual void semaphore_free(SemaphoreID p_semaphore) override;
	virtual CommandQueueFamilyID command_queue_family_get(BitField<CommandQueueFamilyBits> p_cmd_queue_family_bits, RenderingContextDriver::SurfaceID p_surface = 0) override;
	virtual CommandQueueID command_queue_create(CommandQueueFamilyID p_cmd_queue_family, bool p_identify_as_main_queue = false) override;
	virtual Error command_queue_execute_and_present(CommandQueueID p_cmd_queue, VectorView<SemaphoreID> p_wait_semaphores, VectorView<CommandBufferID> p_cmd_buffers, VectorView<SemaphoreID> p_cmd_semaphores, FenceID p_cmd_fence, VectorView<SwapChainID> p_swap_chains) override;
	virtual void command_queue_free(CommandQueueID p_cmd_queue) override;
	virtual CommandPoolID command_pool_create(CommandQueueFamilyID p_cmd_queue_family, CommandBufferType p_cmd_buffer_type) override;
	// Encoders are transient in WebGPU; returning false makes the engine skip
	// pool reuse and simply create new command buffers.
	// Encoders and command buffers are released at submission; nothing
	// lingers, so a reset only has to succeed (returning false aborts the
	// engine's frame setup before begin_segment runs).
	virtual bool command_pool_reset(CommandPoolID p_cmd_pool) override { return true; }
	virtual void command_pool_free(CommandPoolID p_cmd_pool) override;
	virtual void command_group_begin(CommandBufferID p_cmd_buffer) override;
	virtual void command_group_end(CommandBufferID p_cmd_buffer) override;
	virtual CommandBufferID command_buffer_create(CommandPoolID p_cmd_pool) override;
	virtual bool command_buffer_begin(CommandBufferID p_cmd_buffer) override;
	virtual bool command_buffer_begin_secondary(CommandBufferID p_cmd_buffer, RenderPassID p_render_pass, uint32_t p_subpass, FramebufferID p_framebuffer) override { ERR_FAIL_V_MSG(false, UNIMPLEMENTED); }
	virtual void command_buffer_end(CommandBufferID p_cmd_buffer) override;
	virtual void command_buffer_execute_secondary(CommandBufferID p_cmd_buffer, VectorView<CommandBufferID> p_secondary_cmd_buffers) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual SwapChainID swap_chain_create(RenderingContextDriver::SurfaceID p_surface) override;
	virtual Error swap_chain_resize(CommandQueueID p_cmd_queue, SwapChainID p_swap_chain, uint32_t p_desired_framebuffer_count) override;
	virtual FramebufferID swap_chain_acquire_framebuffer(CommandQueueID p_cmd_queue, SwapChainID p_swap_chain, bool &r_resize_required) override;
	virtual RenderPassID swap_chain_get_render_pass(SwapChainID p_swap_chain) override;
	virtual DataFormat swap_chain_get_format(SwapChainID p_swap_chain) override;
	virtual ColorSpace swap_chain_get_color_space(SwapChainID p_swap_chain) override { return COLOR_SPACE_REC709_NONLINEAR_SRGB; }
	virtual bool swap_chain_get_hdr_output_supported(SwapChainID p_swap_chain) override { ERR_FAIL_V_MSG(false, UNIMPLEMENTED); }
	virtual void swap_chain_free(SwapChainID p_swap_chain) override;
	virtual FramebufferID framebuffer_create(RenderPassID p_render_pass, VectorView<TextureID> p_attachments, uint32_t p_width, uint32_t p_height) override;
	virtual void framebuffer_free(FramebufferID p_framebuffer) override;
	virtual ShaderID shader_create_from_container(const Ref<RenderingShaderContainer> &p_shader_container, const Vector<ImmutableSampler> &p_immutable_samplers) override;
	virtual void shader_free(ShaderID p_shader) override;
	virtual void shader_destroy_modules(ShaderID p_shader) override;
	virtual UniformSetID uniform_set_create(VectorView<BoundUniform> p_uniforms, ShaderID p_shader, uint32_t p_set_index, int p_linear_pool_index) override;
	virtual void uniform_set_free(UniformSetID p_uniform_set) override;
	virtual uint32_t uniform_sets_get_dynamic_offsets(VectorView<UniformSetID> p_uniform_sets, ShaderID p_shader, uint32_t p_first_set_index, uint32_t p_set_count) const override;
	virtual void command_uniform_set_prepare_for_use(CommandBufferID p_cmd_buffer, UniformSetID p_uniform_set, ShaderID p_shader, uint32_t p_set_index) override {}
	virtual void command_clear_buffer(CommandBufferID p_cmd_buffer, BufferID p_buffer, uint64_t p_offset, uint64_t p_size) override;
	virtual void command_copy_buffer(CommandBufferID p_cmd_buffer, BufferID p_src_buffer, BufferID p_dst_buffer, VectorView<BufferCopyRegion> p_regions) override;
	virtual void command_copy_texture(CommandBufferID p_cmd_buffer, TextureID p_src_texture, TextureLayout p_src_texture_layout, TextureID p_dst_texture, TextureLayout p_dst_texture_layout, VectorView<TextureCopyRegion> p_regions) override;
	virtual void command_resolve_texture(CommandBufferID p_cmd_buffer, TextureID p_src_texture, TextureLayout p_src_texture_layout, uint32_t p_src_layer, uint32_t p_src_mipmap, TextureID p_dst_texture, TextureLayout p_dst_texture_layout, uint32_t p_dst_layer, uint32_t p_dst_mipmap) override;
	virtual void command_clear_color_texture(CommandBufferID p_cmd_buffer, TextureID p_texture, TextureLayout p_texture_layout, const Color &p_color, const TextureSubresourceRange &p_subresources) override;
	virtual void command_clear_depth_stencil_texture(CommandBufferID p_cmd_buffer, TextureID p_texture, TextureLayout p_texture_layout, float p_depth, uint8_t p_stencil, const TextureSubresourceRange &p_subresources) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_copy_buffer_to_texture(CommandBufferID p_cmd_buffer, BufferID p_src_buffer, TextureID p_dst_texture, TextureLayout p_dst_texture_layout, VectorView<BufferTextureCopyRegion> p_regions) override;
	virtual void command_copy_texture_to_buffer(CommandBufferID p_cmd_buffer, TextureID p_src_texture, TextureLayout p_src_texture_layout, BufferID p_dst_buffer, VectorView<BufferTextureCopyRegion> p_regions) override;
	// With r_key set, these compute the pipeline's key instead of creating it.
	WGPURenderPipeline _build_render_pipeline(const ShaderInfo *shader, VertexFormatID p_vertex_format, RenderPrimitive p_render_primitive, PipelineRasterizationState p_rasterization_state, PipelineMultisampleState p_multisample_state, PipelineDepthStencilState p_depth_stencil_state, PipelineColorBlendState p_blend_state, VectorView<int32_t> p_color_attachments, BitField<PipelineDynamicStateFlags> p_dynamic_state, RenderPassID p_render_pass, uint32_t p_render_subpass, VectorView<PipelineSpecializationConstant> p_specialization_constants, PipelineAsyncTicket *p_async_ticket = nullptr, uint64_t *r_key = nullptr, LocalVector<uint32_t> *r_description = nullptr, uint64_t *r_targets = nullptr, bool p_ready_only = false);
	WGPUComputePipeline _create_compute_pipeline(const ShaderInfo *p_shader, VectorView<PipelineSpecializationConstant> p_specialization_constants, PipelineAsyncTicket *p_async_ticket = nullptr, uint64_t *r_key = nullptr, LocalVector<uint32_t> *r_description = nullptr);
	bool _pipeline_key(PipelineInfo *p_pipeline, LocalVector<uint32_t> *r_description = nullptr);
	PipelineInfo *_find_identical_pipeline(PipelineInfo *p_pipeline);
	bool _share_identical_pipeline(PipelineInfo *p_pipeline, bool &r_compiling);
	bool _kick_recorded_pipeline(const ShaderInfo *p_shader, const LocalVector<uint32_t> &p_description, PipelineAsyncTicket *p_ticket);
	void _precompile_recorded(const ShaderInfo *p_shader);
	void _pump_precompiles();
	void _replay_if_recorded(PipelineInfo *p_pipeline);
	void _record_pipeline_key(PipelineInfo *p_pipeline);
	bool standby_hint_applied = false;
	void _load_pipeline_keys(bool p_allow_standby);
	void _publish_pipeline_keys();
	bool _ensure_render_pipeline(PipelineInfo *p_pipeline);
	bool _kick_pipeline_async(PipelineInfo *p_pipeline);
	bool _pipeline_draws_scene_view(const PipelineInfo *p_pipeline) const;
	bool _ensure_compute_pipeline(PipelineInfo *p_pipeline);
	void _pump_pipeline_warm_queue();
	static void _on_render_pipeline_async(WGPUCreatePipelineAsyncStatus p_status, WGPURenderPipeline p_pipeline, WGPUStringView p_message, void *p_userdata1, void *p_userdata2);
	static void _on_compute_pipeline_async(WGPUCreatePipelineAsyncStatus p_status, WGPUComputePipeline p_pipeline, WGPUStringView p_message, void *p_userdata1, void *p_userdata2);
	// Deferred pipelines waiting for a background warm; a few are handed to
	// the browser per presented frame (see _pump_pipeline_warm_queue).
	LocalVector<PipelineInfo *> pipeline_warm_queue;
	// Scene pipelines without compiled-in settings (the renderer's fallbacks)
	// created behind the loading screen; compiled one at a time once it has
	// gone (see _is_scene_fallback).
	LocalVector<PipelineInfo *> fallback_queue;
	bool use_late_fallbacks = true;
	// Fallbacks whose surfaces are already drawn with a pipeline of their own
	// are kept here uncompiled: each is among the largest shaders there are,
	// and compiling them holds up frames on a phone. One goes back to the
	// queue when a new pipeline of its surfaces has nothing to stand in for it.
	LocalVector<PipelineInfo *> fallbacks_held;
	HashMap<uint64_t, PipelineInfo *> pipelines_by_surface;
	bool use_held_fallbacks = true;
	uint64_t _pipeline_surface(PipelineInfo *p_pipeline); // 0 when not known.
	void _release_held_fallback(PipelineInfo *p_wanted);
	static constexpr uint32_t FALLBACK_SKIP_BINDS = 4;
	bool _is_scene_fallback(const ShaderInfo *p_shader) const;
	bool _defers_fallbacks() const;
	// The scene pipeline last drawn with for each shader, state and instance
	// layout, whatever other settings it has compiled in. While the fallbacks
	// are not ready yet it stands in for a new one of its family: a light added
	// meanwhile shows up late instead of the objects going missing until the
	// compile ends.
	HashMap<uint64_t, PipelineInfo *> pipelines_by_family;
	bool _pipeline_family(PipelineInfo *p_pipeline);
	PipelineInfo *_ready_relative(PipelineInfo *p_pipeline);
	// Pipelines a previous run of this game bound, by _pipeline_key, read
	// from res://webgpu_pipelines.keys. One created with a listed key starts
	// compiling in the background at once, ahead of the warm queue: the
	// engine creates most pipelines well before their first use, but the
	// queue's order has nothing to do with use.
	HashSet<uint64_t> pipeline_replay_keys;
	// The description recorded with a key: everything the pipeline is built
	// from except the shader, which is named by its source hash.
	struct RecordedPipeline {
		uint64_t key = 0;
		uint64_t shader_source_hash = 0;
		LocalVector<uint32_t> description;
	};
	// Recorded descriptions by shader source hash. Each starts compiling as
	// soon as a shader with that source is created - typically 0.5 to 2.5
	// seconds before the engine creates the pipeline itself.
	HashMap<uint64_t, LocalVector<RecordedPipeline>> pipeline_recorded_by_shader;
	// Pipelines compiled from a recorded description, by key, waiting for
	// the engine to create them: either the finished object or the compile
	// still in flight, which the engine's pipeline then takes over.
	struct PrecompiledPipeline {
		WGPURenderPipeline render = nullptr;
		WGPUComputePipeline compute = nullptr;
		PipelineAsyncTicket *ticket = nullptr;
	};
	HashMap<uint64_t, PrecompiledPipeline> pipeline_precompiled;
	// One scene pipeline per _pipeline_key that is compiled, compiling or was
	// asked for first. The engine keys pipelines by framebuffer format, which
	// includes details WebGPU has no use for (a resolve target, usage flags),
	// so it can create the same WebGPU pipeline several times.
	HashMap<uint64_t, PipelineInfo *> pipelines_by_key;
	// Recorded pipelines waiting for a compile slot: starting every one at
	// once (125 in one game) made a phone's GPU process fail. At most
	// precompile_max compile at a time (?precompilemax=N, 0 = no limit).
	struct QueuedPrecompile {
		const ShaderInfo *shader = nullptr;
		const RecordedPipeline *recorded = nullptr;
	};
	LocalVector<QueuedPrecompile> precompile_queue;
	uint32_t precompiles_in_flight = 0;
	uint32_t precompile_max = 8;
	uint32_t boot_slots = 0;
	uint32_t _demand_limit() const;
	// Create the shader modules of recorded pipelines when their shader loads
	// (see _precompile_recorded; ?noeagermodules turns it off).
	bool eager_modules = true;
	// Keys the engine created a pipeline for before their queued compile
	// started; that compile is then skipped.
	HashSet<uint64_t> pipeline_claimed_keys;
	// Recorded pipelines the engine has created whose compile waits for a
	// slot; served before the rest of the recorded list. Starting them all at
	// once when a settings change replaced a whole set (MSAA to FXAA) lost a
	// phone's device, as the uncapped start-up list did before patch 262.
	LocalVector<PipelineInfo *> engine_compile_queue;
	bool _kick_engine_compile(PipelineInfo *p_pipeline);
	// Starts the background compile of a pipeline the engine has created,
	// counted by the start-up hold; queued when every slot is busy, or
	// always when deferred (started after the frame is submitted).
	bool _start_engine_compile(PipelineInfo *p_pipeline, bool p_defer = false);
	// Scene pipelines bound during start-up that the recorded list did not
	// have, reported once when start-up ends.
	uint32_t startup_unlisted_compiles = 0;
	bool startup_report_done = false;
	// Start-up is over: 600 frames presented and no frame hold in progress.
	bool _past_startup() const;
	// Creates the shader's modules if nothing has yet. False if that failed.
	bool _ensure_shader_modules(const ShaderInfo *p_shader);
	bool _get_wgsl(const ShaderInfo::StageCode &p_code, Vector<uint8_t> &r_wgsl);

	// Layouts that several shaders use, with the number of uses. Only touched
	// on the main thread.
	struct LayoutKey {
		LocalVector<uint32_t> words;
		bool operator==(const LayoutKey &p_other) const { return words.size() == p_other.words.size() && memcmp(words.ptr(), p_other.words.ptr(), words.size() * sizeof(uint32_t)) == 0; }
		static uint32_t hash(const LayoutKey &p_key) { return hash_murmur3_buffer(p_key.words.ptr(), p_key.words.size() * sizeof(uint32_t)); }
	};
	template <typename T>
	struct LayoutCache {
		struct Entry {
			LayoutKey key;
			uint32_t uses = 0;
		};
		HashMap<LayoutKey, T, LayoutKey> by_key;
		HashMap<T, Entry> entries;

		T acquire(const LayoutKey &p_key) {
			T *layout = by_key.getptr(p_key);
			if (layout == nullptr) {
				return nullptr;
			}
			entries[*layout].uses++;
			return *layout;
		}
		void add(const LayoutKey &p_key, T p_layout) {
			by_key.insert(p_key, p_layout);
			entries.insert(p_layout, Entry{ p_key, 1 });
		}
		// Returns whether that was the last use.
		bool release(T p_layout) {
			Entry &entry = entries[p_layout];
			if (--entry.uses > 0) {
				return false;
			}
			by_key.erase(entry.key);
			entries.erase(p_layout);
			return true;
		}
	};
	LayoutCache<WGPUBindGroupLayout> bind_group_layout_cache;
	LayoutCache<WGPUPipelineLayout> pipeline_layout_cache;
	WGPUBindGroupLayout _acquire_bind_group_layout(const ShaderInfo *p_shader, uint32_t p_set_index, const LocalVector<WGPUBindGroupLayoutEntry> &p_entries);
	WGPUPipelineLayout _acquire_pipeline_layout(const LocalVector<WGPUBindGroupLayout> &p_layouts);
	bool use_lazy_modules = true;
	// Opt-in: compile each scene pipeline's twin for the other MSAA sample
	// count in the background once the game is idle, so a settings change
	// that switches MSAA finds its pipelines ready.
	void _pump_msaa_twins();
	LocalVector<PipelineInfo *> msaa_twin_queue;
	uint32_t msaa_twins_in_flight = 0;
	// Last frame that had other compile work (see _pump_msaa_twins).
	uint64_t msaa_twins_busy_frame = 0;
	bool msaa_twins_enabled = false;
	// Starts a background compile, or after start-up queues it for the end of
	// the frame. False when the pipeline cannot be compiled in the background.
	bool _request_background_compile(PipelineInfo *p_pipeline);
	void _flush_frame_end_compiles();
	void _note_sync_compile(const ShaderInfo *p_shader, uint32_t p_cache_reuses_before);
	LocalVector<PipelineInfo *> frame_end_compiles;
	// Frame of the last synchronous compile after start-up, and of the oldest
	// background compile still waiting in frame_end_compiles.
	uint64_t last_sync_compile_frame = 0;
	uint64_t frame_end_compiles_since = 0;
	static constexpr uint32_t BACKGROUND_COMPILE_QUIET_FRAMES = 3;
	static constexpr uint32_t BACKGROUND_COMPILE_MAX_WAIT_FRAMES = 60;
	// Total since start: a synchronous compile after start-up while
	// background compiles ran (published to the page).
	uint32_t sync_compiles_during_background_total = 0;
	// After the last late shader was handed out: it is set up in the next frame,
	// drawn in that one or the one after, and what it compiles counts from the
	// end of that frame.
	static constexpr uint32_t LATE_SHADER_SETTLE_FRAMES = 4;
	uint32_t late_shader_settle_frames = 0;
	bool fallback_handoff_checked = false;
	uint64_t fallback_resume_frame = 0;
	uint64_t fallback_resume_usec = 0;
	bool _yield_speculative_fallbacks();
	int32_t late_shaders_reported = 0;
	// Last count published in window.__godotWebGPUCompilesPending, without the
	// late shaders.
	int32_t compiles_pending_reported = -1;
	// ?recordpipelines: keys of every pipeline bound this session,
	// published to the page as the text of a keys file.
	bool record_pipelines = false;
	// ?classicmsaa: resolve multisampled color in a pass of its own, as before.
	bool use_in_pass_msaa_resolve = true;
	// The GPU renders in tiles (see prefers_render_pass_effects).
	bool use_render_pass_effects = false;
	HashSet<uint64_t> pipeline_recorded_keys;
	HashMap<uint64_t, RecordedPipeline> pipeline_recorded_descriptions;
	bool pipeline_recorded_keys_dirty = false;
	// Fallback scene pipelines of the materials the recording drew, with
	// pipelines of their own that are in the list too. From the list: held
	// back like those in fallbacks_held. The renderer makes fallbacks for
	// every way a material could be drawn (with and without a lightmap, out
	// of view at first), and most games need few of them. A material the
	// recording did not draw keeps its early fallbacks.
	HashSet<uint64_t> fallback_standby_keys;
	bool fallback_standby_reported = false;
	HashSet<uint64_t> recorded_standby_keys;
	HashSet<uint32_t> recorded_materials;
	HashMap<uint32_t, LocalVector<uint64_t>> recorded_fallbacks; // By material, until it is drawn.
	void _record_material(PipelineInfo *p_pipeline);
	// Meshes often come with materials that every object using them covers
	// with another. The renderer makes fallbacks for those as well. If nothing
	// used the material in the whole recording, they are in the list as above.
	HashSet<uint32_t> materials_used;
	HashSet<uint32_t> materials_covered;

	// Render-bundle caching (see command_end_render_pass).
	void _record_render_command(CommandBufferInfo *p_cb_info, const RenderCommandRecord &p_record);
	void _render_pass_flush_records(CommandBufferInfo *p_cb_info);
	void _replay_render_records(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass_encoder, WGPURenderBundleEncoder p_bundle_encoder, WGPUBuffer p_indirect_params = nullptr);
	// Render-pass encoder commands: appended to the command buffer's op
	// stream, or encoded at once under ?nojsops.
	void _pass_set_pipeline(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPURenderPipeline p_pipeline);
	void _pass_set_bind_group(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_index, WGPUBindGroup p_group, size_t p_offset_count, const uint32_t *p_offsets);
	void _pass_set_vertex_buffer(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_slot, WGPUBuffer p_buffer, uint64_t p_offset, uint64_t p_size);
	void _pass_set_index_buffer(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPUBuffer p_buffer, WGPUIndexFormat p_format, uint64_t p_offset, uint64_t p_size);
	void _pass_draw(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_vertex_count, uint32_t p_instance_count, uint32_t p_first_vertex, uint32_t p_first_instance);
	void _pass_draw_indexed(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_index_count, uint32_t p_instance_count, uint32_t p_first_index, int32_t p_base_vertex, uint32_t p_first_instance);
	void _pass_draw_indirect(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPUBuffer p_buffer, uint64_t p_offset);
	bool _push_constants_lost(const CommandBufferInfo *p_cb_info) const;
	void _pass_draw_indexed_indirect(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, WGPUBuffer p_buffer, uint64_t p_offset);
	void _pass_set_viewport(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, float p_x, float p_y, float p_width, float p_height, float p_min_depth, float p_max_depth);
	void _pass_set_scissor_rect(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_x, uint32_t p_y, uint32_t p_width, uint32_t p_height);
	void _pass_set_blend_constant(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, const WGPUColor *p_color);
	void _pass_set_stencil_reference(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass, uint32_t p_reference);
	void _pass_flush_ops(const CommandBufferInfo *p_cb_info, WGPURenderPassEncoder p_pass);
	// The pass encoder, opening a deferred pass first.
	WGPURenderPassEncoder _render_pass_open(const CommandBufferInfo *p_cb_info);
	// Bumped whenever any resource class a bundle can reference is freed;
	// cache entries recorded under an older epoch are treated as misses.
	uint64_t resource_epoch = 0;
	// Direct-only vertex/index buffers (for example, transient canvas geometry)
	// must not invalidate unrelated cached passes when freed. Bind-group buffers
	// are conservatively included at group creation; direct buffer bindings are
	// included only when encoded into a bundle. Entries survive bundle eviction
	// and are removed at buffer_free, before the handle can be reused.
	HashSet<WGPUBuffer> bundle_buffer_references;
	void _invalidate_buffer_bundles(WGPUBuffer p_buffer);
	bool use_render_bundles = true;
	using Dependencies = BundleDependenciesWebGPU;
	bool dependency_cache = false;
	Dependencies dependency_journal;
	HashMap<WGPUBindGroup, LocalVector<uint64_t>> group_dependencies;
	HashMap<WGPURenderBundle, Dependencies::Filter> bundle_dependencies;
	void _remember_bundle(WGPURenderBundle p_bundle, const CommandBufferInfo *p_cb);
	void _release_group(WGPUBindGroup p_group);
	bool use_pipeline_warm = true;
	bool focus_browser_pack = false;
	bool use_pipeline_gate = true;
	bool adopt_ready_pipelines = false;
	bool use_bundle_fastpath = true;
	bool use_indirect_params = true;
	bool use_diff_flush = true;
	// Skip uploading zeros into buffers WebGPU already zeroed (?nozeroskip: off).
	bool use_zero_skip = true;
	bool use_initial_upload = false;
	bool use_array_upload = false;
	bool use_write_batching = true;
	bool use_state_skip = true;
	bool use_capture_gate = true;
	uint32_t bundle_slot_count = FramebufferInfo::BUNDLE_SLOTS;
	bool use_js_ops = true;
	bool use_flush_range = true;
	bool use_pass_elide = true;
	bool use_shadow_pass_merge = false;
	bool use_lazy_unmap = true;
	bool use_readback_mirror = true;
	void _mirror_buffer_copy(const BufferInfo *p_src, BufferInfo *p_dst, VectorView<BufferCopyRegion> p_regions);
	bool device_has_indirect_first_instance = false;
	uint64_t present_count = 0;

	// Freed textures and buffers are destroyed a few frames later instead
	// of only released: emdawnwebgpu's release drops the handle without
	// calling destroy(), so the GPU memory stayed allocated until the
	// browser's garbage collector ran (170-270 MB held per render-target
	// reallocation on desktop). The delay keeps anything recorded in the
	// frames still in flight valid. ?nodestroy releases only, as before.
	struct PendingDestroy {
		WGPUTexture texture = nullptr;
		WGPUBuffer buffer = nullptr;
		uint64_t frame = 0;
	};
	// Counted in begin_segment, once per engine frame (several submissions
	// can share a frame).
	uint64_t segment_count = 0;
	static constexpr uint64_t DESTROY_DELAY_FRAMES = 3;
	LocalVector<PendingDestroy> pending_destroys;
	bool use_deferred_destroy = true;

	// Index-buffer arena (?indexarena). Every mesh surface has its own index
	// buffer, so a moving-camera frame rebinds the index buffer for almost
	// every draw (about 1,600 setIndexBuffer calls a frame in a Forward+
	// game), each one a command Chrome's GPU process must decode. Small plain
	// index buffers are carved out of shared chunks instead; a bind becomes
	// "chunk at offset 0" plus a firstIndex offset in the draw, so
	// consecutive draws from the same chunk need no rebind. Freed ranges
	// return after DESTROY_DELAY_FRAMES like destroyed buffers, and reused
	// ranges are zeroed (new WebGPU buffers start zeroed).
	struct IndexArenaRange {
		uint64_t offset = 0;
		uint64_t size = 0;
	};
	struct IndexArenaChunk {
		WGPUBuffer buffer = nullptr;
		uint64_t size = 0;
		uint64_t usage = 0; // Index or Vertex, plus CopyDst | CopySrc.
		uint64_t alignment = 16;
		uint64_t used_high = 0; // Bytes below this have held data before.
		LocalVector<IndexArenaRange> free_ranges; // Sorted by offset.
	};
	struct PendingArenaFree {
		int32_t chunk = -1;
		uint64_t offset = 0;
		uint64_t size = 0;
		uint64_t frame = 0;
	};
	static constexpr uint64_t INDEX_ARENA_CHUNK_SIZE = 8ull * 1024 * 1024;
	static constexpr uint64_t INDEX_ARENA_MAX_ALLOCATION = 1024ull * 1024;
	static constexpr uint64_t INDEX_ARENA_ALIGNMENT = 16;
	// A multiple of every common position stride (8, 12, 16, 24 bytes), so a
	// buffer's start divides into whole vertices and becomes a baseVertex.
	static constexpr uint64_t VERTEX_ARENA_ALIGNMENT = 48;
	LocalVector<IndexArenaChunk> index_arena_chunks;
	LocalVector<PendingArenaFree> pending_arena_frees;
	uint8_t *index_arena_zeros = nullptr; // INDEX_ARENA_MAX_ALLOCATION zero bytes.
	bool use_index_arena = false;
	// The same for plain vertex buffers (?novertexarena turns it off): every
	// mesh surface has its own vertex buffer too, and depth-only shadow and
	// prepass draws rebind it per draw (about 2,500 setVertexBuffer calls a
	// frame in Stormbreak gameplay).
	bool use_vertex_arena = false;
	bool _index_arena_allocate(uint64_t p_size, uint64_t p_usage, uint64_t p_alignment, int32_t &r_chunk, uint64_t &r_offset);
	void _set_vertex_buffer_tracked(CommandBufferInfo *p_cb, uint32_t p_slot, WGPUBuffer p_buffer, uint64_t p_offset);
	int32_t _bind_arena_vertex_buffers(CommandBufferInfo *p_cb, bool p_allow_rebase);
	void _index_arena_release(int32_t p_chunk, uint64_t p_offset, uint64_t p_size);
	// Kept out of the destructor body: test-shader-dictionary-lifetime.py
	// compiles that region of this file against a small stand-in.
	void _free_index_arena();
	void _destroy_freed_resources();
	// Never-written buffer (WebGPU zero-initializes buffers) that clears of
	// non-renderable textures copy from, one slice at a time.
	WGPUBuffer zero_buffer = nullptr;
	uint64_t zero_buffer_size = 0;
	WGPUBuffer _get_zero_buffer(uint64_t p_size);

	// Per-frame-window counters, printed every PERF_WINDOW frames when the
	// page URL carries ?perfcounters. The parseable one-liner is the product
	// surface every A/B switch reads its verdict from.
	struct PerfCounters {
		uint32_t dependency_kept = 0;
		uint32_t dependency_invalidated = 0;
		uint32_t dependency_fallback = 0;
		uint32_t eligible = 0;
		uint32_t epoch_rejects = 0;
		uint32_t param_rejects = 0;
		uint32_t push_rejects = 0;
		uint32_t push_calls = 0;
		uint32_t push_spans = 0;
		uint32_t push_bytes = 0;
		uint32_t push_reuses = 0;
		uint32_t pass_binds = 0;
		uint32_t bundle_binds = 0;
		uint32_t attachment_only_frees = 0;

		uint32_t frames = 0;
		uint32_t write_buffer_calls = 0;
		uint64_t write_buffer_bytes = 0;
		uint32_t bundle_fastpath_hits = 0;
		uint32_t bundle_hash_hits = 0;
		uint32_t bundle_builds = 0;
		uint32_t bundle_direct = 0;
		uint32_t indirect_param_writes = 0;
		uint32_t bind_groups_created = 0;
		uint32_t pipelines_created = 0;
		uint32_t native_subgroup_modules = 0;
		uint32_t sync_compiles_during_background = 0;
		uint32_t bundle_buffer_invalidations = 0;
		uint32_t bundle_buffer_unreferenced_frees = 0;
		uint32_t bundle_texture_invalidations = 0;
		uint32_t bundle_sampler_invalidations = 0;
		uint32_t bundle_shader_invalidations = 0;
		uint32_t bundle_uniform_invalidations = 0;
		uint32_t bundle_pipeline_invalidations = 0;
	};
	PerfCounters perf;
	bool perf_counters_enabled = false;

	// Export-trained dictionaries are content addressed; bound retention across
	// streamed releases. Clearing this cache never invalidates shader modules.
	HashMap<String, ZSTD_DDict_s *> shader_dictionaries;
	RWLock shader_dictionary_lock;
	uint64_t shader_dictionary_bytes = 0;
	void _clear_shader_dictionaries();
	ShaderID _shader_create_objects(ShaderInfo *shader, const LocalVector<LocalVector<WGPUBindGroupLayoutEntry>> &p_layouts, bool p_set0_only_push_constant, uint32_t p_native_modules);
	bool _decompress_wgsl(const uint8_t *p_code, uint32_t p_size, uint32_t p_flags, uint8_t *r_code, uint32_t p_decoded_size);

	_FORCE_INLINE_ void _counted_write_buffer(WGPUBuffer p_buffer, uint64_t p_offset, const void *p_data, uint64_t p_size) {
		perf.write_buffer_calls++;
		perf.write_buffer_bytes += p_size;
		wgpuQueueWriteBuffer(queue, p_buffer, p_offset, p_data, p_size);
	}

	void _flush_dynamic_buffer(BufferInfo *p_buffer, uint64_t p_offset = 0, uint64_t p_size = UINT64_MAX);

	// Staging bytes a recorded copy reads, uploaded at the next submission in
	// as few calls as possible (see _flush_pending_shadow_writes).
	struct PendingShadowWrite {
		BufferInfo *buffer = nullptr;
		uint64_t begin = 0;
		uint64_t end = 0;

		bool merge(const PendingShadowWrite &p_other) {
			// A small gap costs less to re-upload than another queue call. The
			// shadow holds the bytes the GPU already has in the gap.
			constexpr uint64_t MERGE_GAP = 1024;
			if (buffer != p_other.buffer || (p_other.begin > end && p_other.begin - end > MERGE_GAP) || (begin > p_other.end && begin - p_other.end > MERGE_GAP)) {
				return false;
			}
			begin = MIN(begin, p_other.begin);
			end = MAX(end, p_other.end);
			return true;
		}
	};
	struct PendingShadowWriteOrder {
		_FORCE_INLINE_ bool operator()(const PendingShadowWrite &p_a, const PendingShadowWrite &p_b) const {
			return p_a.buffer != p_b.buffer ? (uintptr_t)p_a.buffer < (uintptr_t)p_b.buffer : p_a.begin < p_b.begin;
		}
	};
	LocalVector<PendingShadowWrite> pending_shadow_writes;
	void _upload_shadow_region(BufferInfo *p_buffer, uint64_t p_offset, uint64_t p_size);
	void _flush_pending_shadow_writes();
	HashMap<uint32_t, WGPUBuffer> constant_tile_buffers;
	WGPUBuffer _constant_texture_upload(const uint8_t *p_data, uint32_t p_row_bytes, uint32_t p_row_pitch, uint32_t p_rows);

	virtual void pipeline_free(PipelineID p_pipeline) override;
	virtual void command_bind_push_constants(CommandBufferID p_cmd_buffer, ShaderID p_shader, uint32_t p_first_index, VectorView<uint32_t> p_data) override;
	// The browser manages pipeline caching; declining makes the engine skip it.
	virtual bool pipeline_cache_create(const Vector<uint8_t> &p_data) override { return false; }
	virtual void pipeline_cache_free() override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual size_t pipeline_cache_query_size() override { ERR_FAIL_V_MSG((size_t()), UNIMPLEMENTED); }
	virtual Vector<uint8_t> pipeline_cache_serialize() override { ERR_FAIL_V_MSG((Vector<uint8_t>()), UNIMPLEMENTED); }
	virtual RenderPassID render_pass_create(VectorView<Attachment> p_attachments, VectorView<Subpass> p_subpasses, VectorView<SubpassDependency> p_subpass_dependencies, uint32_t p_view_count, AttachmentReference p_fragment_density_map_attachment) override;
	virtual void render_pass_free(RenderPassID p_render_pass) override;
	virtual void command_begin_render_pass(CommandBufferID p_cmd_buffer, RenderPassID p_render_pass, FramebufferID p_framebuffer, CommandBufferType p_cmd_buffer_type, const Rect2i &p_rect, VectorView<RenderPassClearValue> p_clear_values) override;
	virtual void command_end_render_pass(CommandBufferID p_cmd_buffer) override;
	virtual void command_next_render_subpass(CommandBufferID p_cmd_buffer, CommandBufferType p_cmd_buffer_type) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_render_set_viewport(CommandBufferID p_cmd_buffer, VectorView<Rect2i> p_viewports) override;
	virtual void command_render_set_scissor(CommandBufferID p_cmd_buffer, VectorView<Rect2i> p_scissors) override;
	virtual void command_render_clear_attachments(CommandBufferID p_cmd_buffer, VectorView<AttachmentClear> p_attachment_clears, VectorView<Rect2i> p_rects) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_bind_render_pipeline(CommandBufferID p_cmd_buffer, PipelineID p_pipeline) override;
	virtual void command_bind_render_uniform_sets(CommandBufferID p_cmd_buffer, VectorView<UniformSetID> p_uniform_sets, ShaderID p_shader, uint32_t p_first_set_index, uint32_t p_set_count, uint32_t p_dynamic_offsets) override;
	virtual void command_render_draw(CommandBufferID p_cmd_buffer, uint32_t p_vertex_count, uint32_t p_instance_count, uint32_t p_base_vertex, uint32_t p_first_instance) override;
	virtual void command_render_draw_indexed(CommandBufferID p_cmd_buffer, uint32_t p_index_count, uint32_t p_instance_count, uint32_t p_first_index, int32_t p_vertex_offset, uint32_t p_first_instance) override;
	virtual void command_render_draw_indexed_indirect(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset, uint32_t p_draw_count, uint32_t p_stride) override;
	virtual void command_render_draw_indexed_indirect_count(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset, BufferID p_count_buffer, uint64_t p_count_buffer_offset, uint32_t p_max_draw_count, uint32_t p_stride) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_render_draw_indirect(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset, uint32_t p_draw_count, uint32_t p_stride) override;
	virtual void command_render_draw_indirect_count(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset, BufferID p_count_buffer, uint64_t p_count_buffer_offset, uint32_t p_max_draw_count, uint32_t p_stride) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_render_bind_vertex_buffers(CommandBufferID p_cmd_buffer, uint32_t p_binding_count, const BufferID *p_buffers, const uint64_t *p_offsets, uint64_t p_dynamic_offsets) override;
	virtual void command_render_bind_index_buffer(CommandBufferID p_cmd_buffer, BufferID p_buffer, IndexBufferFormat p_format, uint64_t p_offset) override;
	virtual void command_render_set_blend_constants(CommandBufferID p_cmd_buffer, const Color &p_constants) override;
	virtual void command_render_set_line_width(CommandBufferID p_cmd_buffer, float p_width) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual PipelineID render_pipeline_create(ShaderID p_shader, VertexFormatID p_vertex_format, RenderPrimitive p_render_primitive, PipelineRasterizationState p_rasterization_state, PipelineMultisampleState p_multisample_state, PipelineDepthStencilState p_depth_stencil_state, PipelineColorBlendState p_blend_state, VectorView<int32_t> p_color_attachments, BitField<PipelineDynamicStateFlags> p_dynamic_state, RenderPassID p_render_pass, uint32_t p_render_subpass, VectorView<PipelineSpecializationConstant> p_specialization_constants) override;
	virtual bool render_pipeline_is_compiled(PipelineID p_pipeline) override;
	virtual void one_time_work_done() override;
	virtual bool render_pipeline_try_exact(PipelineID p_pipeline) override;
	virtual bool render_pipeline_is_ready(PipelineID p_pipeline) override;
	virtual void render_pipeline_set_surface_key(PipelineID p_pipeline, uint64_t p_key, uint32_t p_instance_layout) override;
	virtual void scene_material_noted(uint32_t p_material, bool p_used) override final;
	virtual void command_bind_compute_pipeline(CommandBufferID p_cmd_buffer, PipelineID p_pipeline) override;
	virtual void command_bind_compute_uniform_sets(CommandBufferID p_cmd_buffer, VectorView<UniformSetID> p_uniform_sets, ShaderID p_shader, uint32_t p_first_set_index, uint32_t p_set_count, uint32_t p_dynamic_offsets) override;
	virtual void command_compute_dispatch(CommandBufferID p_cmd_buffer, uint32_t p_x_groups, uint32_t p_y_groups, uint32_t p_z_groups) override;
	virtual void command_compute_dispatch_indirect(CommandBufferID p_cmd_buffer, BufferID p_indirect_buffer, uint64_t p_offset) override;
	virtual PipelineID compute_pipeline_create(ShaderID p_shader, VectorView<PipelineSpecializationConstant> p_specialization_constants) override;
	virtual AccelerationStructureID blas_create(VectorView<AccelerationStructureGeometry> p_geometries, BitField<AccelerationStructureFlagBits> p_flags) override { ERR_FAIL_V_MSG((AccelerationStructureID()), UNIMPLEMENTED); }
	virtual AccelerationStructureID tlas_create(uint32_t p_max_instance_count, BitField<AccelerationStructureFlagBits> p_flags) override { ERR_FAIL_V_MSG((AccelerationStructureID()), UNIMPLEMENTED); }
	virtual void acceleration_structure_instance_write(uint8_t *r_driver_instance, const AccelerationStructureInstance &p_instance) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void acceleration_structure_free(AccelerationStructureID p_acceleration_structure) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual uint32_t acceleration_structure_get_scratch_size_bytes(AccelerationStructureID p_acceleration_structure) override { ERR_FAIL_V_MSG(0, UNIMPLEMENTED); }
	virtual RaytracingPipelineID raytracing_pipeline_create(VectorView<PipelineShader> p_shaders, VectorView<uint32_t> p_raygen_shader_indices, VectorView<uint32_t> p_miss_shader_indices, VectorView<HitGroup> p_hit_groups, uint32_t p_max_trace_recursion_depth, ShaderID p_layout_defining_shader) override { ERR_FAIL_V_MSG((RaytracingPipelineID()), UNIMPLEMENTED); }
	virtual void raytracing_pipeline_free(RaytracingPipelineID p_pipeline) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual bool raytracing_pipeline_get_shader_group_handles(RaytracingPipelineID p_pipeline, uint32_t p_group_index_offset, VectorView<uint32_t> p_group_indices, uint8_t *r_data, uint32_t p_data_stride_bytes) override { ERR_FAIL_V_MSG(false, UNIMPLEMENTED); }
	virtual void command_build_blas(CommandBufferID p_cmd_buffer, AccelerationStructureID p_acceleration_structure, BufferID p_scratch_buffer) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_build_tlas(CommandBufferID p_cmd_buffer, AccelerationStructureID p_acceleration_structure, BufferID p_scratch_buffer, BufferID p_instance_buffer, uint32_t p_instance_offset, uint32_t p_instance_count) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_bind_raytracing_pipeline(CommandBufferID p_cmd_buffer, RaytracingPipelineID p_pipeline) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_bind_raytracing_uniform_set(CommandBufferID p_cmd_buffer, UniformSetID p_uniform_set, ShaderID p_shader, uint32_t p_set_index) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	virtual void command_trace_rays(CommandBufferID p_cmd_buffer, const ShaderBindingTable &p_raygen_sbt, const ShaderBindingTable &p_miss_sbt, const ShaderBindingTable &p_hit_sbt, uint32_t p_width, uint32_t p_height, uint32_t p_depth) override { ERR_FAIL_MSG(UNIMPLEMENTED); }
	// Timestamp queries. WebGPU has no encoder-level writeTimestamp: timestamps
	// may only be written at pass boundaries. The engine always captures
	// BETWEEN passes (capture_timestamp refuses to run inside an open list), so
	// each capture rides its own empty compute pass, which costs nothing and
	// lands exactly where the engine asked for it.
	//
	// Results are read back asynchronously (the web has no synchronous buffer
	// map), so get_results serves the most recent completed readback - profiling
	// numbers a frame or two old, which is what they are used for.
	bool supports_timestamp_queries() const { return device_has_timestamp_query; }
	virtual QueryPoolID timestamp_query_pool_create(uint32_t p_query_count) override;
	virtual void timestamp_query_pool_free(QueryPoolID p_pool_id) override;
	virtual void timestamp_query_pool_get_results(QueryPoolID p_pool_id, uint32_t p_query_count, uint64_t *r_results) override;
	// WebGPU timestamps are already nanoseconds, which is the unit the engine
	// expects back (the Vulkan driver scales its ticks by timestampPeriod).
	virtual uint64_t timestamp_query_result_to_time(uint64_t p_result) override { return p_result; }
	// Nothing to reset: a WebGPU query set is overwritten in place.
	virtual void command_timestamp_query_pool_reset(CommandBufferID p_cmd_buffer, QueryPoolID p_pool_id, uint32_t p_query_count) override;
	virtual void command_timestamp_write(CommandBufferID p_cmd_buffer, QueryPoolID p_pool_id, uint32_t p_index) override;
	// Debug labels and breadcrumbs are diagnostics, not functionality:
	// no-ops rather than errors so engine paths that always emit them
	// (object naming, RenderDoc-style regions) run silently.
	virtual void command_begin_label(CommandBufferID p_cmd_buffer, const char *p_label_name, const Color &p_color) override {}
	virtual void command_end_label(CommandBufferID p_cmd_buffer) override {}
	virtual void command_insert_breadcrumb(CommandBufferID p_cmd_buffer, uint32_t p_data) override {}
	virtual void begin_segment(uint32_t p_frame_index, uint32_t p_frames_drawn) override;
	virtual void end_segment() override;
	virtual void set_object_name(ObjectType p_type, ID p_driver_id, const String &p_name) override {}
	virtual uint64_t get_resource_native_handle(DriverResource p_type, ID p_driver_id) override;
	// WebGPU exposes no memory statistics.
	virtual uint64_t get_total_memory_used() override { return 0; }
	virtual uint64_t get_lazily_memory_used() override { return 0; }
	virtual uint64_t limit_get(Limit p_limit) override;
	virtual bool has_feature(Features p_feature) override {
		switch (p_feature) {
			case SUPPORTS_HALF_FLOAT:
				// True only when the loader obtained the device with the
				// shader-f16 feature; the runtime then selects the baked
				// FP16 variant groups (tint emits `enable f16`).
				return device_has_shader_f16;
			case SUPPORTS_READ_WRITE_STORAGE_IMAGES_ANY_FORMAT:
				// texture-formats-tier2 grants read-write storage access to
				// the rgba8/rgba16/rgba32 families - the capability the
				// compute bokeh (and any future rw-storage effect) needs;
				// without it the renderer takes the raster paths (patch 72).
				return device_has_texture_formats_tier2;
			case SUPPORTS_TEXTURE_FORMAT_REINTERPRETATION:
				// viewFormats may only name the sRGB/linear sibling, so a
				// u32 texture cannot be read back as rgb9e5 (SDFGI's RGBE
				// radiance); the renderer decodes those textures itself.
				return false;
			default:
				// SUPPORTS_FRAGMENT_SHADER_WITH_ONLY_SIDE_EFFECTS must stay
				// false: WebGPU render pipelines require at least one
				// attachment, so the cluster builder has to take its
				// USE_ATTACHMENT variant.
				return false;
		}
	}
	virtual const MultiviewCapabilities &get_multiview_capabilities() override { return multiview_capabilities; }
	virtual const FragmentShadingRateCapabilities &get_fragment_shading_rate_capabilities() override { return fragment_shading_rate_capabilities; }
	virtual const FragmentDensityMapCapabilities &get_fragment_density_map_capabilities() override { return fragment_density_map_capabilities; }
	virtual String get_api_name() const override { return "WebGPU"; }
	virtual String get_api_version() const override { return "1.0"; }
	virtual String get_pipeline_cache_uuid() const override { ERR_FAIL_V_MSG((String()), UNIMPLEMENTED); }
	virtual const Capabilities &get_capabilities() const override { return capabilities; }
	virtual const RenderingShaderContainerFormat &get_shader_container_format() const override { return shader_container_format; }
	virtual uint64_t api_trait_get(ApiTrait p_trait) override;
	// The browser manages presentation; there is no native acquire-semaphore
	// wait to postpone. Keep all frame passes in the same command buffer.
	virtual bool prefers_separate_swapchain_command_buffer() const override { return false; }
	// A resolve outside a render pass is emulated as an extra pass that loads
	// every sample (command_resolve_texture); on the tile-based GPUs of phones
	// that is a full read of the multisampled image from memory.
	virtual bool prefers_in_pass_msaa_resolve() const override { return use_in_pass_msaa_resolve; }
	virtual bool keeps_mapped_contents() const override { return use_diff_flush && use_flush_range; }
	virtual bool prefers_render_pass_effects() const override { return use_render_pass_effects; }

	// Driver-internal (non-RDD) helper: the current acquired texture of a swap
	// chain, as a native handle for texture_create_from_extension. Used by the
	// probe (drivers/webgpu/webgpu_probe.cpp) to copy into the presented frame
	// without a render pipeline.
	uint64_t swap_chain_get_current_texture_handle(SwapChainID p_swap_chain) const {
		return (uint64_t)((SwapChainInfo *)p_swap_chain.id)->current_texture;
	}

	explicit RenderingDeviceDriverWebGPU(RenderingContextDriverWebGPU *p_context);
	~RenderingDeviceDriverWebGPU() override;
};
