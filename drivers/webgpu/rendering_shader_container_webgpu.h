/**************************************************************************/
/*  rendering_shader_container_webgpu.h                                   */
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

#include "shader_interface_webgpu.h"
#include "shader_passes_webgpu.h"

#include "servers/rendering/rendering_shader_container.h"

// Serializes shaders as WGSL translated from SPIR-V by an external Tint
// binary at bake time (see docs/webgpu-testing.md). No webgpu.h dependency:
// this compiles into editor builds on every platform so any editor can bake
// web exports, mirroring the Metal/D3D12 shader containers. At runtime only
// the deserialization path is used, except for shaders the export lacks, whose
// WGSL the page's shader module supplies.
class RenderingShaderContainerWebGPU : public RenderingShaderContainer {
	GDSOFTCLASS(RenderingShaderContainerWebGPU, RenderingShaderContainer);

public:
	static const uint32_t FORMAT_VERSION;

	// The bindings the passes give a shader (see WebGPUShaderPasses).
	static const uint32_t PUSH_CONSTANT_GROUP = WebGPUShaderPasses::PUSH_CONSTANT_GROUP;
	static const uint32_t PUSH_CONSTANT_BINDING = WebGPUShaderPasses::PUSH_CONSTANT_BINDING;
	static const uint32_t SAMPLER_BIAS_GROUP = WebGPUShaderPasses::SAMPLER_BIAS_GROUP;
	static const uint32_t SAMPLER_BIAS_BINDING = WebGPUShaderPasses::SAMPLER_BIAS_BINDING;
	static const uint32_t SAMPLER_BIAS_COUNT = WebGPUShaderPasses::SAMPLER_BIAS_COUNT;
	static const uint32_t ARRAY_BINDING_BASE = WebGPUShaderPasses::ARRAY_BINDING_BASE;
	static const uint32_t ARRAY_BINDING_STRIDE = WebGPUShaderPasses::ARRAY_BINDING_STRIDE;
	static const uint32_t MAX_FANNED_BINDING = WebGPUShaderPasses::MAX_FANNED_BINDING;

	// Bake-time only; when empty (runtime), only from_bytes() works.
	String tint_path;
	String tint_fallback_path;
	// Optional second translator that understands subgroup operations (a
	// newer Tint with --allow-non-uniform-subgroup-operations). When set,
	// stages using subgroup ops also get a native translation.
	String tint_subgroups_path;

	// WGSL of each stage in place of translating its SPIR-V here: at run time
	// that comes from the shader module (see WebGPUShaderFallback).
	Vector<PackedByteArray> translated_wgsl;

	// Native-subgroup WGSL per stage (WGSL `enable subgroups`); size 0 when
	// the stage has no subgroup ops, no second translator was configured, or
	// that translation failed. The driver selects it only on devices with
	// the feature; the baseline blob in `shaders` serves everything else.
	struct NativeShader {
		PackedByteArray code_compressed_bytes;
		uint32_t code_decompressed_size = 0;
		uint32_t code_compression_flags = 0;
	};
	Vector<NativeShader> native_shaders;

	// What the driver needs to know about each stage's WGSL in `shaders`, read
	// when it was made. Not valid for shaders that came another way.
	Vector<WebGPUShaderInterface> interfaces;

	// Of a shader in to_bytes() form, without reading the rest of it; 0 if it
	// is unknown (see WebGPUShaderInterface::source_hash).
	static uint64_t read_source_hash(const PackedByteArray &p_bytes);

protected:
	virtual uint32_t _format() const override;
	virtual uint32_t _format_version() const override;
	virtual uint32_t _from_bytes_header_extra_data(const uint8_t *p_bytes) override;
	virtual uint32_t _to_bytes_header_extra_data(uint8_t *p_bytes) const override;
	virtual bool _set_code_from_spirv(const ReflectShader &p_shader) override;
	virtual uint32_t _from_bytes_shader_extra_data_start(const uint8_t *p_bytes) override;
	virtual uint32_t _from_bytes_shader_extra_data(const uint8_t *p_bytes, uint32_t p_index) override;
	virtual uint32_t _to_bytes_shader_extra_data(uint8_t *p_bytes, uint32_t p_index) const override;

private:
	bool _compress_wgsl(const uint8_t *p_code, uint32_t p_size, uint8_t *r_bytes, uint32_t *r_size, uint32_t *r_flags) const;
	bool _set_translated_wgsl(const LocalVector<ReflectShaderStage> &p_stages);
	bool _finalize_wgsl(PackedByteArray &r_wgsl) const;
	bool _bake_native_subgroups(const Vector<uint8_t> &p_spirv, uint32_t p_stage, NativeShader &r_native) const;
};

class RenderingShaderContainerFormatWebGPU : public RenderingShaderContainerFormat {
	String tint_path;
	String tint_fallback_path;
	String tint_subgroups_path;

public:
	void set_tint_path(const String &p_tint_path);
	void set_tint_fallback_path(const String &p_tint_path);
	void set_tint_subgroups_path(const String &p_tint_path);

	virtual Ref<RenderingShaderContainer> create_container() const override;
	virtual ShaderLanguageVersion get_shader_language_version() const override;
	virtual ShaderSpirvVersion get_shader_spirv_version(ShaderStage p_stage) const override;
};
