/**************************************************************************/
/*  shader_interface_webgpu.cpp                                           */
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

#include "shader_interface_webgpu.h"

#include "core/io/marshalls.h"
#include "core/string/char_utils.h"
#include "core/string/ustring.h"
#include "core/templates/hash_map.h"

#include <cstdlib>
#include <cstring>

static constexpr uint64_t FNV_START = 14695981039346656037ULL;

static uint64_t _fnv64(uint64_t p_hash, const uint8_t *p_bytes, size_t p_size) {
	for (size_t i = 0; i < p_size; i++) {
		p_hash = (p_hash ^ p_bytes[i]) * 1099511628211ULL;
	}
	return p_hash;
}

static const char *memmem_compat(const char *p_haystack, size_t p_len, const char *p_needle, size_t p_needle_len) {
	if (p_needle_len > p_len) {
		return nullptr;
	}
	for (size_t i = 0; i + p_needle_len <= p_len; i++) {
		if (memcmp(p_haystack + i, p_needle, p_needle_len) == 0) {
			return p_haystack + i;
		}
	}
	return nullptr;
}

static int _count_inter_stage_values(const char *p_wgsl) {
	const auto count_locations = [](const char *p_from, const char *p_to) {
		int count = 0;
		for (const char *at = strstr(p_from, "@location("); at != nullptr && at < p_to; at = strstr(at + 1, "@location(")) {
			count = MAX(count, atoi(at + 10) + 1); // Holes count, too.
		}
		return count;
	};
	const char *vertex = strstr(p_wgsl, "@vertex");
	if (vertex != nullptr) {
		const char *arrow = strstr(vertex, "->");
		const char *body = arrow != nullptr ? strchr(arrow, '{') : nullptr;
		if (body == nullptr) {
			return 0;
		}
		const CharString result = ("struct " + String::utf8(arrow + 2, body - arrow - 2).strip_edges() + " {").utf8();
		const char *members = strstr(p_wgsl, result.get_data());
		const char *end = members != nullptr ? strchr(members, '}') : nullptr;
		return end != nullptr ? count_locations(members, end) : 0;
	}
	const char *fragment = strstr(p_wgsl, "@fragment");
	const char *body = fragment != nullptr ? strchr(fragment, '{') : nullptr;
	if (body == nullptr) {
		return 0;
	}
	const char *arrow = strstr(fragment, "->");
	const char *end = arrow != nullptr && arrow < body ? arrow : body;
	int count = count_locations(fragment, end);
	for (const char *builtin : { "@builtin(front_facing)", "@builtin(sample_index)", "@builtin(sample_mask)" }) {
		const char *at = strstr(fragment, builtin);
		count += at != nullptr && at < end ? 1 : 0;
	}
	return count;
}

static void _read_declarations(const char *text, WebGPUShaderInterface &r_interface, HashMap<String, uint32_t> &r_textures, HashMap<String, uint32_t> &r_samplers) {
	// Attribute order varies (@group @binding or @binding @group);
	// pair each @binding with the nearest @group either side.
	const char *cursor = text;
	while ((cursor = strstr(cursor, "@binding(")) != nullptr) {
		const uint32_t binding = (uint32_t)atoi(cursor + 9);
		const char *group_str = nullptr;
		for (const char *back = cursor - 1; back >= text && cursor - back < 40; back--) {
			if (strncmp(back, "@group(", 7) == 0) {
				group_str = back;
				break;
			}
		}
		if (group_str == nullptr) {
			const char *forward = strstr(cursor, "@group(");
			if (forward != nullptr && forward - cursor < 40) {
				group_str = forward;
			}
		}
		if (group_str != nullptr) {
			const uint32_t group = (uint32_t)atoi(group_str + 7);
			const uint32_t index = r_interface.bindings.size();
			r_interface.bindings.push_back(WebGPUShaderInterface::Binding());
			WebGPUShaderInterface::Binding &declared = r_interface.bindings[index];
			declared.group = group;
			declared.binding = binding;
			const char *decl_end = strchr(cursor, ';');
			if (decl_end != nullptr && decl_end - cursor < 200) {
				const size_t decl_len = decl_end - cursor;
				String var_name;
				// Search only this declaration. A missing storage qualifier
				// must not scan the rest of a large scene shader per binding.
				const char *var_kw = memmem_compat(cursor, decl_len, "var", 3);
				if (var_kw != nullptr && var_kw < decl_end) {
					const char *name_start = var_kw + 3;
					if (*name_start == '<') { // var<...> qualifier.
						while (name_start < decl_end && *name_start != '>') {
							name_start++;
						}
						name_start = name_start < decl_end ? name_start + 1 : decl_end;
					}
					while (name_start < decl_end && (*name_start == ' ' || *name_start == 9)) {
						name_start++;
					}
					const char *name_end = name_start;
					while (name_end < decl_end && (is_ascii_alphanumeric_char(*name_end) || *name_end == '_')) {
						name_end++;
					}
					if (name_end > name_start) {
						var_name = String::utf8(name_start, name_end - name_start);
					}
				}
				if (memmem_compat(cursor, decl_len, "_multisampled_", 14)) {
					declared.flags |= WebGPUShaderInterface::BINDING_MULTISAMPLED;
				}
				const char *buffer_kw = memmem_compat(cursor, decl_len, "var<storage", 11);
				if (buffer_kw != nullptr && buffer_kw < decl_end) {
					declared.flags |= WebGPUShaderInterface::BINDING_STORAGE_BUFFER;
					if (memmem_compat(buffer_kw, decl_end - buffer_kw, "read_write", 10)) {
						declared.flags |= WebGPUShaderInterface::BINDING_READ_WRITE;
					}
				}
				const char *storage_kw = memmem_compat(cursor, decl_len, "texture_storage_", 16);
				if (storage_kw != nullptr && storage_kw < decl_end) {
					const char *lt = strchr(storage_kw, '<');
					const char *gt = lt != nullptr ? strchr(lt, '>') : nullptr;
					if (gt != nullptr && gt < decl_end) {
						const Vector<String> params = String::utf8(lt + 1, gt - lt - 1).split(",");
						if (params.size() == 2) {
							const CharString format = params[0].strip_edges().utf8();
							const String access = params[1].strip_edges();
							declared.flags |= WebGPUShaderInterface::BINDING_STORAGE_TEXTURE;
							if (access == "write") {
								declared.flags |= WebGPUShaderInterface::BINDING_WRITE_ONLY;
							} else if (access == "read_write") {
								declared.flags |= WebGPUShaderInterface::BINDING_READ_WRITE;
							}
							memcpy(declared.storage_format, format.get_data(), MIN(format.length(), (int)sizeof(declared.storage_format) - 1));
						}
					}
				}
				if (var_name == "source_depth_image") {
					declared.flags |= WebGPUShaderInterface::BINDING_SOURCE_DEPTH;
				} else if (var_name == "shadow_atlas" || var_name == "directional_shadow_atlas") {
					declared.flags |= WebGPUShaderInterface::BINDING_SHADOW_ATLAS;
				}
				if (memmem_compat(cursor, decl_len, "sampler_comparison", 18)) {
					declared.flags |= WebGPUShaderInterface::BINDING_COMPARISON_SAMPLER;
				} else if (memmem_compat(cursor, decl_len, "texture_depth_", 14)) {
					declared.flags |= WebGPUShaderInterface::BINDING_DEPTH_TEXTURE;
					if (!var_name.is_empty()) {
						r_textures.insert(var_name, index);
					}
				} else if (memmem_compat(cursor, decl_len, ": texture_", 10) && (storage_kw == nullptr || storage_kw >= decl_end)) {
					if (!var_name.is_empty()) {
						r_textures.insert(var_name, index);
					}
					// Component type: texture_2d<f32|u32|i32> etc.
					const char *lt = (const char *)memchr(cursor, '<', decl_len);
					if (lt != nullptr) {
						if (strncmp(lt + 1, "u32", 3) == 0) {
							declared.flags |= WebGPUShaderInterface::BINDING_UINT_TEXTURE;
						} else if (strncmp(lt + 1, "i32", 3) == 0) {
							declared.flags |= WebGPUShaderInterface::BINDING_SINT_TEXTURE;
						} else if (strncmp(lt + 1, "f32", 3) == 0) {
							declared.flags |= WebGPUShaderInterface::BINDING_FLOAT_TEXTURE;
						}
					}
				} else if (memmem_compat(cursor, decl_len, ": sampler", 9)) {
					if (!var_name.is_empty()) {
						r_samplers.insert(var_name, index);
					}
				}
			}
		}
		cursor += 9;
	}
}

static void _read_texture_uses(const char *text, const HashMap<String, uint32_t> &p_textures, const HashMap<String, uint32_t> &p_samplers, WebGPUShaderInterface &r_interface) {
	// WebGPU cannot pair depth textures with filtering samplers.
	// Find textureSample*/textureGather calls that statically pair a
	// depth texture with a plain sampler; those sampler slots become
	// NonFiltering and get a substitute nearest sampler at bind time.
	// The texture can also be a parameter of the function around the
	// call: its declared type tells then.
	const char *function = nullptr;
	const char *next_function = strstr(text, "\nfn ");
	const char *call = strstr(text, "textureSample");
	while (call != nullptr) {
		while (next_function != nullptr && next_function < call) {
			function = next_function;
			next_function = strstr(next_function + 4, "\nfn ");
		}
		const char *p = call + 13;
		const bool is_compare = strncmp(p, "Compare", 7) == 0;
		while (*p != 0 && *p != '(') {
			p++;
		}
		if (*p != '(' || is_compare) {
			call = strstr(p, "textureSample");
			continue;
		}
		p++;
		const char *a1_start = p;
		while (*p != 0 && *p != ',' && *p != ')') {
			p++;
		}
		if (*p != ',') {
			call = strstr(p, "textureSample");
			continue;
		}
		String a1 = String::utf8(a1_start, p - a1_start).strip_edges();
		p++;
		const char *a2_start = p;
		while (*p != 0 && *p != ',' && *p != ')') {
			p++;
		}
		String a2 = String::utf8(a2_start, p - a2_start).strip_edges();
		if (p_textures.has(a1) && p_samplers.has(a2)) {
			r_interface.sampled_pairs.push_back({ p_textures[a1], p_samplers[a2] });
		} else if (function != nullptr && p_samplers.has(a2)) {
			const char *body = strchr(function, '{');
			const CharString parameter = (a1 + " : texture_depth").utf8();
			const char *declared = body != nullptr ? memmem_compat(function, body - function, parameter.get_data(), parameter.length()) : nullptr;
			if (declared != nullptr && (declared[-1] == '(' || declared[-1] == ' ')) {
				r_interface.bindings[p_samplers[a2]].flags |= WebGPUShaderInterface::BINDING_SAMPLES_DEPTH;
			}
		}
		call = strstr(p, "textureSample");
	}
	// A texture slot is load-only when every occurrence of its
	// identifier is either the declaration or directly inside
	// textureLoad(...). Anything else — a sample call, or being
	// passed to a helper function that may sample it — disqualifies
	// the slot (Dawn validates texture/sampler pairings statically
	// through calls).
	// One pass over the identifiers: a scene shader is hundreds of
	// kilobytes with dozens of textures, and searching it once per
	// name was a good part of the time to load a shader.
	{
		struct TextureName {
			const char *name;
			uint32_t length;
			uint32_t index;
		};
		LocalVector<CharString> name_storage;
		LocalVector<TextureName> names;
		name_storage.resize(p_textures.size());
		// Which lengths a name starting with this character can have
		// (bit 63: 63 or longer).
		uint64_t lengths_by_first[128] = {};
		for (const KeyValue<String, uint32_t> &tn : p_textures) {
			CharString &name = name_storage[names.size()];
			name = tn.key.utf8();
			const uint32_t length = name.length();
			names.push_back({ name.get_data(), length, tn.value });
			lengths_by_first[(uint8_t)name[0] & 127] |= uint64_t(1) << MIN(length, 63u);
		}
		const char *p = text;
		while (*p != 0 && !names.is_empty()) {
			if (!is_ascii_alphanumeric_char(*p) && *p != '_') {
				p++;
				continue;
			}
			const char *start = p;
			while (is_ascii_alphanumeric_char(*p) || *p == '_') {
				p++;
			}
			const uint32_t length = p - start;
			if (!(lengths_by_first[(uint8_t)*start & 127] & (uint64_t(1) << MIN(length, 63u)))) {
				continue;
			}
			for (uint32_t n = 0; n < names.size(); n++) {
				if (names[n].length != length || memcmp(names[n].name, start, length) != 0) {
					continue;
				}
				const char *colon = p;
				while (*colon == ' ') {
					colon++;
				}
				if (*colon == ':') {
					break; // Declaration site.
				}
				const char *lp = start;
				while (lp > text && lp[-1] == ' ') {
					lp--;
				}
				if (lp > text && lp[-1] == '(') {
					lp--;
					while (lp > text && lp[-1] == ' ') {
						lp--;
					}
					if (lp - text >= 11 && strncmp(lp - 11, "textureLoad", 11) == 0) {
						break;
					}
				}
				r_interface.bindings[names[n].index].flags |= WebGPUShaderInterface::BINDING_NOT_ONLY_LOADED;
				names.remove_at_unordered(n);
				break;
			}
		}
	}
}

WebGPUShaderInterface WebGPUShaderInterface::read(const uint8_t *p_wgsl, uint32_t p_size, uint32_t p_stage, uint64_t p_previous_hash) {
	WebGPUShaderInterface result;
	LocalVector<char> terminated;
	terminated.resize(p_size + 1);
	memcpy(terminated.ptr(), p_wgsl, p_size);
	terminated[p_size] = 0;
	const char *text = terminated.ptr();

	HashMap<String, uint32_t> textures;
	HashMap<String, uint32_t> samplers;
	_read_declarations(text, result, textures, samplers);
	_read_texture_uses(text, textures, samplers, result);
	for (const char *id = strstr(text, "@id("); id != nullptr; id = strstr(id + 4, "@id(")) {
		result.override_ids.push_back((uint32_t)atoi(id + 4));
	}
	result.uses_f16 = strstr(text, "enable f16;") != nullptr;
	result.inter_stage_values = _count_inter_stage_values(text);
	uint8_t stage_bytes[4];
	encode_uint32(p_stage, stage_bytes);
	result.source_hash = _fnv64(p_previous_hash == 0 ? FNV_START : p_previous_hash, stage_bytes, sizeof(stage_bytes));
	result.source_hash = _fnv64(result.source_hash, p_wgsl, p_size);
	result.valid = true;
	return result;
}

static constexpr uint32_t HEADER_SIZE = 32;
static constexpr uint32_t BINDING_SIZE = 12 + sizeof(WebGPUShaderInterface::Binding::storage_format);

uint32_t WebGPUShaderInterface::write(uint8_t *p_bytes) const {
	const uint32_t size = HEADER_SIZE + bindings.size() * BINDING_SIZE + sampled_pairs.size() * 8 + override_ids.size() * 4;
	if (p_bytes == nullptr) {
		return size;
	}
	encode_uint32(valid ? 1 : 0, p_bytes);
	encode_uint32(uses_f16 ? 1 : 0, p_bytes + 4);
	encode_uint32(inter_stage_values, p_bytes + 8);
	encode_uint64(source_hash, p_bytes + 12);
	encode_uint32(bindings.size(), p_bytes + 20);
	encode_uint32(sampled_pairs.size(), p_bytes + 24);
	encode_uint32(override_ids.size(), p_bytes + 28);
	p_bytes += HEADER_SIZE;
	for (const Binding &binding : bindings) {
		encode_uint32(binding.group, p_bytes);
		encode_uint32(binding.binding, p_bytes + 4);
		encode_uint32(binding.flags, p_bytes + 8);
		memcpy(p_bytes + 12, binding.storage_format, sizeof(binding.storage_format));
		p_bytes += BINDING_SIZE;
	}
	for (const SampledPair &pair : sampled_pairs) {
		encode_uint32(pair.texture, p_bytes);
		encode_uint32(pair.sampler, p_bytes + 4);
		p_bytes += 8;
	}
	for (const uint32_t &id : override_ids) {
		encode_uint32(id, p_bytes);
		p_bytes += 4;
	}
	return size;
}

uint32_t WebGPUShaderInterface::load(const uint8_t *p_bytes) {
	valid = decode_uint32(p_bytes) != 0;
	uses_f16 = decode_uint32(p_bytes + 4) != 0;
	inter_stage_values = decode_uint32(p_bytes + 8);
	source_hash = decode_uint64(p_bytes + 12);
	bindings.resize(decode_uint32(p_bytes + 20));
	sampled_pairs.resize(decode_uint32(p_bytes + 24));
	override_ids.resize(decode_uint32(p_bytes + 28));
	p_bytes += HEADER_SIZE;
	for (Binding &binding : bindings) {
		binding.group = decode_uint32(p_bytes);
		binding.binding = decode_uint32(p_bytes + 4);
		binding.flags = decode_uint32(p_bytes + 8);
		memcpy(binding.storage_format, p_bytes + 12, sizeof(binding.storage_format));
		p_bytes += BINDING_SIZE;
	}
	for (SampledPair &pair : sampled_pairs) {
		pair.texture = decode_uint32(p_bytes);
		pair.sampler = decode_uint32(p_bytes + 4);
		p_bytes += 8;
	}
	for (uint32_t &id : override_ids) {
		id = decode_uint32(p_bytes);
		p_bytes += 4;
	}
	return write(nullptr);
}
