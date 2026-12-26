/**************************************************************************/
/*  shader_interface_webgpu.h                                             */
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

// What the driver has to know about a stage's WGSL to create its layouts.
// Reading it takes several passes over the text, so the exporter does it once
// and stores the result with the shader. Like the shader container this has no
// webgpu.h dependency.
struct WebGPUShaderInterface {
	enum BindingFlags : uint32_t {
		BINDING_STORAGE_BUFFER = 1 << 0,
		BINDING_STORAGE_TEXTURE = 1 << 1,
		// Access of the two above; neither flag means read.
		BINDING_READ_WRITE = 1 << 2,
		BINDING_WRITE_ONLY = 1 << 3,
		BINDING_MULTISAMPLED = 1 << 4,
		BINDING_DEPTH_TEXTURE = 1 << 5,
		BINDING_UINT_TEXTURE = 1 << 6,
		BINDING_SINT_TEXTURE = 1 << 7,
		BINDING_FLOAT_TEXTURE = 1 << 8,
		BINDING_COMPARISON_SAMPLER = 1 << 9,
		// A texture used other than directly inside textureLoad().
		BINDING_NOT_ONLY_LOADED = 1 << 10,
		// A sampler used with a depth texture that is a function parameter.
		BINDING_SAMPLES_DEPTH = 1 << 11,
		// Textures that can hold depth without the WGSL saying so.
		BINDING_SOURCE_DEPTH = 1 << 12,
		BINDING_SHADOW_ATLAS = 1 << 13,
	};
	struct Binding {
		uint32_t group = 0;
		uint32_t binding = 0;
		uint32_t flags = 0;
		char storage_format[16] = {}; // The WGSL name.
	};
	struct SampledPair {
		uint32_t texture = 0; // Indices into bindings.
		uint32_t sampler = 0;
	};

	bool valid = false;
	bool uses_f16 = false;
	// How many values the stage passes to or takes from the other stage, as
	// WebGPU counts them for maxInterStageShaderVariables.
	uint32_t inter_stage_values = 0;
	// Of this stage and the ones before it: the last stage's value identifies
	// the shader across page loads, which recorded pipelines rely on.
	uint64_t source_hash = 0;
	LocalVector<Binding> bindings;
	LocalVector<SampledPair> sampled_pairs;
	// Tint keeps an override only in the stages that use it.
	LocalVector<uint32_t> override_ids;

	static WebGPUShaderInterface read(const uint8_t *p_wgsl, uint32_t p_size, uint32_t p_stage, uint64_t p_previous_hash);

	// Both return the size; writing accepts nullptr.
	uint32_t write(uint8_t *p_bytes) const;
	uint32_t load(const uint8_t *p_bytes);
};
