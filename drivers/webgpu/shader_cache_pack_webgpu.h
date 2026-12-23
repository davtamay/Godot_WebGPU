/**************************************************************************/
/*  shader_cache_pack_webgpu.h                                        */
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

#include "core/io/marshalls.h"
#include "core/variant/variant.h"

#include <zstd.h>

// Baked shader cache files, compressed as a whole. The variants of a shader are
// nearly the same text, so one frame for all of them is several times smaller
// than one per variant, and ShaderRD reads them all together anyway.
// Layout: magic, size of the plain file, zstd frame.
namespace WebGPUShaderCachePack {

static constexpr char MAGIC[5] = "GDSZ";
static constexpr uint32_t HEADER_SIZE = 8;
static constexpr uint32_t MAX_PLAIN_SIZE = 1u << 28;

inline bool is_packed(const uint8_t *p_bytes, uint64_t p_size) {
	return p_size > HEADER_SIZE && memcmp(p_bytes, MAGIC, 4) == 0;
}

inline PackedByteArray pack(const PackedByteArray &p_plain) {
	if (p_plain.is_empty() || p_plain.size() > MAX_PLAIN_SIZE) {
		return p_plain;
	}
	PackedByteArray packed;
	packed.resize(HEADER_SIZE + ZSTD_compressBound(p_plain.size()));
	uint8_t *bytes = packed.ptrw();
	const size_t size = ZSTD_compress(bytes + HEADER_SIZE, packed.size() - HEADER_SIZE, p_plain.ptr(), p_plain.size(), 19);
	ERR_FAIL_COND_V(ZSTD_isError(size), p_plain);
	memcpy(bytes, MAGIC, 4);
	encode_uint32(uint32_t(p_plain.size()), bytes + 4);
	packed.resize(HEADER_SIZE + size);
	return packed;
}

// Returns an empty array if the bytes are damaged.
inline PackedByteArray unpack(const uint8_t *p_bytes, uint64_t p_size) {
	PackedByteArray plain;
	ERR_FAIL_COND_V(!is_packed(p_bytes, p_size), plain);
	const uint32_t plain_size = decode_uint32(p_bytes + 4);
	ERR_FAIL_COND_V(plain_size == 0 || plain_size > MAX_PLAIN_SIZE, plain);
	plain.resize(plain_size);
	const size_t size = ZSTD_decompress(plain.ptrw(), plain_size, p_bytes + HEADER_SIZE, p_size - HEADER_SIZE);
	ERR_FAIL_COND_V_MSG(ZSTD_isError(size) || size != plain_size, PackedByteArray(), "Damaged WebGPU shader cache file.");
	return plain;
}

} // namespace WebGPUShaderCachePack
