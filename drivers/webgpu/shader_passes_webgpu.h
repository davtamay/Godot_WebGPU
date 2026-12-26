/**************************************************************************/
/*  shader_passes_webgpu.h                                                */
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

// Everything done to a shader's SPIR-V between glslang and Tint, in order. The
// exporter and the run-time shader module (misc/webgpu_scripts/shader_module)
// both compile this file, so that a shader compiled in the browser gets the code
// and the bindings of its baked twin. The module has no engine around it: this
// uses the containers of core/templates and the error macros, and no String.
namespace WebGPUShaderPasses {

// Fixed binding remaps agreed between the passes and the runtime driver's
// bind group layouts:
// - Push constants become a read-only storage buffer at this group and
//   binding (Tint rejects the PushConstant storage class, and their std430
//   packing is not legal in a uniform buffer).
// - Combined image samplers are split by Tint: within each group, a
//   binding moves up by the number of combined samplers at lower
//   bindings, and each synthesized sampler lands right after its texture.
static constexpr uint32_t PUSH_CONSTANT_GROUP = 0;
static constexpr uint32_t PUSH_CONSTANT_BINDING = 510;
// WebGPU samplers have no mip bias. Fragment stages that sample through a
// standalone sampler of this set (the scene renderers' material, decal and
// projector samplers, the only ones the engine biases) read it from a
// uniform buffer at this binding: one float per sampler binding below
// SAMPLER_BIAS_COUNT. The driver fills it from the samplers it binds.
static constexpr uint32_t SAMPLER_BIAS_GROUP = 1;
static constexpr uint32_t SAMPLER_BIAS_BINDING = 511;
static constexpr uint32_t SAMPLER_BIAS_COUNT = 64;
// Arrays of textures/samplers cannot be expressed in WGSL; each element
// becomes its own binding in a reserved high range (Godot's binding
// numbering is dense, so consecutive slots after the array's binding
// would collide with its neighbors). The stride bounds the largest
// supported array; the scene shader's lightmap_textures spans
// MAX_LIGHTMAP_TEXTURES * 2 = 32 elements.
static constexpr uint32_t ARRAY_BINDING_BASE = 512;
static constexpr uint32_t ARRAY_BINDING_STRIDE = 32;
// WebGPU's default maxBindingsPerBindGroup; fan-outs that would land a
// binding number at or above this stay on the truncation fallback.
static constexpr uint32_t MAX_FANNED_BINDING = 1000;

// Comes before run(), for the two stages of a raster shader: what they do to
// one of them depends on the other.
void link(Vector<uint8_t> &r_vertex, Vector<uint8_t> &r_fragment);

// Returns false for a malformed module. With r_native, a stage that uses
// subgroup operations is also returned with those kept, for a translator that
// reads them; for any other stage it is left as it is.
bool run(Vector<uint8_t> &r_spirv, Vector<uint8_t> *r_native = nullptr);

} // namespace WebGPUShaderPasses
