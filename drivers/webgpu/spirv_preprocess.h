/**************************************************************************/
/*  spirv_preprocess.h                                                    */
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

#include "core/templates/vector.h"

#include <cstdint>

namespace spirv_preprocess {

// Evaluate OpSpecConstantOp instructions with default values and replace
// them with regular OpConstant instructions. Also converts OpSpecConstant*
// to their non-specialization equivalents and strips SpecId decorations.
Vector<uint8_t> freeze_spec_constant_ops(const Vector<uint8_t> &p_bytes);

// Negate the Y component of gl_Position in vertex shaders.
// Compensates for the difference between Vulkan's Y-down NDC (which
// Godot's GLSL shaders target) and WebGPU's Y-up NDC.
// Without this, all rendered content appears flipped vertically.
// Tint has no built-in coordinate space adjustment option, so this
// is done as a SPIR-V preprocessing pass instead.
Vector<uint8_t> negate_position_y(const Vector<uint8_t> &p_bytes);

// Lower gl_ViewIndex to constant zero. WebGPU multiview is not supported by
// this backend yet, but generic shader variant baking can still produce
// multiview variants. Tint rejects the SPIR-V ViewIndex builtin, so bake those
// variants as single-view equivalents instead.
Vector<uint8_t> lower_view_index_to_zero(const Vector<uint8_t> &p_bytes);

// Unwrap arrays of handle types (images, samplers, sampled images)
// into single variables. Tint does not support arrays of handle types.
// Rewrites pointer types, removes access chains, and updates loads.
Vector<uint8_t> flatten_binding_arrays(const Vector<uint8_t> &p_bytes);

// Replace OpCopyLogical (SPIR-V 1.4, rejected by Tint) with OpCopyObject,
// which has the identical word layout. Emitted by glslang for copies between
// structurally-identical struct types (clustered scene shader vertex stages).
Vector<uint8_t> rewrite_copy_logical(const Vector<uint8_t> &p_bytes);

// Drop NonWritable decorations targeting Function-storage variables
// (a SPIR-V 1.4-legal glslang hint that Tint's 1.3-era reader rejects).
Vector<uint8_t> strip_nonwritable_on_function_vars(const Vector<uint8_t> &p_bytes);

// Lower subgroup (GroupNonUniform) operations to exact single-invocation
// semantics: reductions/broadcasts become the value itself, ballots become
// a one-lane mask. Correct for the clustered renderer's use of subgroups as
// a wave-coherence optimization over idempotent merges. Unsupported subgroup
// instructions bail the pass, leaving the variant for bake exclusion.
Vector<uint8_t> lower_subgroup_ops_to_single_invocation(const Vector<uint8_t> &p_bytes);

// Replace the HelperInvocation builtin input with a Private variable
// initialized to false (reproduces upstream's sc_use_helper_check-off mode).
Vector<uint8_t> lower_helper_invocation_to_false(const Vector<uint8_t> &p_bytes);

// Drop Restrict/Aliased/Volatile/Coherent decorations (aliasing and
// coherence hints WGSL cannot express; newer Tint readers fault on
// member-level Restrict instead of ignoring it).
Vector<uint8_t> strip_hint_decorations(const Vector<uint8_t> &p_bytes);

// Substitute storage image formats WGSL cannot express (r16f/r8/rg8-class)
// with value-compatible legal ones (r32f/rgba8/...); the driver applies the
// same substitution at texture creation.
Vector<uint8_t> substitute_storage_image_formats(const Vector<uint8_t> &p_bytes);

// Fan arrays of handle types out into one standalone variable per element at
// binding p_binding_base + original_binding * p_binding_stride + element,
// matching the layout the WebGPU driver builds for arrayed uniforms.
// Constant indices rewrite to the element variable directly; dynamic indices
// lower to a structured OpSwitch cloning the consuming instructions per
// element. Arrays whose uses do not match a supported shape are left intact
// for the flatten_binding_arrays fallback.
Vector<uint8_t> fan_out_binding_arrays(const Vector<uint8_t> &p_bytes, uint32_t p_binding_base, uint32_t p_binding_stride, uint32_t p_max_binding);

// Convert OpSpecConstantOp expressions into regular instructions cloned into
// each using function, keeping plain OpSpecConstant as live WGSL overrides.
Vector<uint8_t> lower_spec_constant_ops_to_runtime(const Vector<uint8_t> &p_bytes);

// True when the module declares any GroupNonUniform capability, i.e. it uses
// subgroup operations.
bool uses_subgroup_ops(const Vector<uint8_t> &p_bytes);

// Makes every OpSampledImage result type agree with its image operand. glslang
// types the result as a DEPTH sampled image when a non-depth texture is paired
// with a shadow sampler; newer Tint readers reject the mismatch in their IR
// validator and convert Dref-sampled textures to depth textures themselves.
Vector<uint8_t> retype_sampled_image_results(const Vector<uint8_t> &p_bytes);

// Drop NonReadable from storage buffers (write-only buffers are not WGSL;
// newer Tint readers reject them). Storage images keep it.
Vector<uint8_t> strip_nonreadable_buffer_decorations(const Vector<uint8_t> &p_bytes);

// Retype sampler2DMS variables to the multisampled image they wrap (newer
// Tint readers assert on multisampled sampled-image types).
Vector<uint8_t> unwrap_multisampled_sampled_images(const Vector<uint8_t> &p_bytes);

// Turn storage images the shader only reads into sampled images read at
// mip 0, as Tint's original SPIR-V reader did (WGSL can read storage
// textures in only a few formats).
Vector<uint8_t> sample_read_only_storage_images(const Vector<uint8_t> &p_bytes);

// Apply the mip bias of the standalone samplers of set p_set in fragment
// stages, since WebGPU samplers have none. The biases come from a uniform
// buffer of p_max_binding floats at (p_set, p_buffer_binding), indexed by the
// sampler's own binding, which the driver fills from the samplers it binds.
// Like a sampler bias in Vulkan it reaches implicit, explicit and gradient
// lookups. Left alone: samplers at or above p_max_binding, the engine's
// samplers without mipmaps, comparison lookups and handles that arrive as
// function parameters.
Vector<uint8_t> apply_sampler_lod_bias(const Vector<uint8_t> &p_bytes, uint32_t p_set, uint32_t p_buffer_binding, uint32_t p_max_binding);

// Number the values a vertex stage hands to its fragment stage without gaps.
// The engine's shaders reserve a fixed location for everything any variant may
// pass, but WebGPU limits the highest location, and phones allow only 16:
// a material could add a single varying of its own. Both stages change
// together or, when a type cannot be measured, not at all.
void pack_stage_interface(Vector<uint8_t> &r_vertex, Vector<uint8_t> &r_fragment);

// The numbers pack_stage_interface() would give, by the number each location
// has now; empty where it would change nothing. For stages that were
// translated apart, whose WGSL is numbered afterwards.
Vector<uint32_t> get_packed_stage_locations(const Vector<uint8_t> &p_vertex, const Vector<uint8_t> &p_fragment);

} // namespace spirv_preprocess
