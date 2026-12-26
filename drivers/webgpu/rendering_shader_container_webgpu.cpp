/**************************************************************************/
/*  rendering_shader_container_webgpu.cpp                                 */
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

#include "rendering_shader_container_webgpu.h"

#include "bake_passes_webgpu.h"
#include "spirv_preprocess.h"

#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/marshalls.h"
#include "core/os/mutex.h"
#include "core/os/os.h"
#include "core/templates/hash_set.h"
#include "core/templates/local_vector.h"
#include "core/templates/safe_refcount.h"

bool RenderingShaderContainerWebGPU::_compress_wgsl(const uint8_t *p_code, uint32_t p_size, uint8_t *r_bytes, uint32_t *r_size, uint32_t *r_flags) const {
	// Stored as it is: the exporter compresses the whole cache file, which holds
	// many variants of nearly the same text (see shader_cache_pack_webgpu.h).
	memcpy(r_bytes, p_code, p_size);
	*r_size = p_size;
	*r_flags = 0;
	return true;
}

const uint32_t RenderingShaderContainerWebGPU::FORMAT_VERSION = 3;

// Runs the Tint binary. Shaders bake on many worker threads at once, and a
// process occasionally fails to spawn under that load ("Could not create
// child process"). That is not a translation failure: retry it, and say so
// loudly if it keeps failing, since the variant is otherwise excluded with
// an empty error and only shows up at runtime as a missing baked shader.
static Error _execute_tint(const String &p_path, const List<String> &p_args, String *r_output, int *r_exit_code) {
	Error err = ERR_CANT_FORK;
	for (int attempt = 0; attempt < 4; attempt++) {
		if (attempt > 0) {
			OS::get_singleton()->delay_usec(50000 * attempt);
		}
		r_output->clear();
		err = OS::get_singleton()->execute(p_path, p_args, r_output, r_exit_code, true);
		if (err == OK) {
			return OK;
		}
	}
	ERR_PRINT(vformat("WebGPU bake: could not start the Tint translator (%s) after 4 attempts; this shader variant will be missing from the export.", p_path));
	return err;
}

// Tint's SPIR-V reader turns OpUnreachable at the end of a function into a
// zero-value `return T();`, which browsers then report as "code is
// unreachable" for every shader module they compile. WGSL has no diagnostic
// filter for it, so drop the lines Tint itself flags. Only text with that
// tail pays the extra Tint runs; the edited text must validate cleanly, or
// the original is kept.
static bool _is_zero_value_return(const String &p_line) {
	const String line = p_line.strip_edges();
	return line.begins_with("return ") && line.ends_with("();");
}

static void _drop_unreachable_returns(PackedByteArray &r_wgsl, const String &p_tint_path, const String &p_temp_base) {
	String text;
	text.append_utf8((const char *)r_wgsl.ptr(), r_wgsl.size());
	Vector<String> lines = text.split("\n");
	bool candidate = false;
	for (int i = 0; i + 1 < lines.size() && !candidate; i++) {
		candidate = _is_zero_value_return(lines[i]) && lines[i + 1].strip_edges() == "}";
	}
	if (!candidate) {
		return;
	}

	const String check_path = p_temp_base + ".unreachable.wgsl";
	const String out_path = check_path + ".out.wgsl";
	auto run_tint = [&](const String &p_text, String &r_output) -> bool {
		{
			Ref<FileAccess> file = FileAccess::open(check_path, FileAccess::WRITE);
			if (file.is_null()) {
				return false;
			}
			const CharString utf8 = p_text.utf8();
			file->store_buffer((const uint8_t *)utf8.get_data(), utf8.length());
		}
		List<String> args;
		args.push_back(check_path);
		args.push_back("--format");
		args.push_back("wgsl");
		args.push_back("--allow-non-uniform-derivatives");
		args.push_back("-o");
		args.push_back(out_path);
		int exit_code = -1;
		const Error err = _execute_tint(p_tint_path, args, &r_output, &exit_code);
		return err == OK && exit_code == 0;
	};

	String output;
	bool dropped = false;
	if (run_tint(text, output)) {
		HashSet<int> flagged;
		for (const String &message : output.split("\n")) {
			const int at = message.find(" warning: code is unreachable");
			if (at < 0) {
				continue;
			}
			// "<path>:<line>:<column>"; the path may itself contain ':'.
			const String location = message.substr(0, at);
			const int count = location.get_slice_count(":");
			if (count >= 3) {
				flagged.insert(location.get_slice(":", count - 2).to_int() - 1);
			}
		}
		Vector<String> kept;
		for (int i = 0; i < lines.size(); i++) {
			if (flagged.has(i) && _is_zero_value_return(lines[i])) {
				dropped = true;
				continue;
			}
			kept.push_back(lines[i]);
		}
		if (dropped) {
			const String edited = String("\n").join(kept);
			String recheck;
			if (run_tint(edited, recheck) && !recheck.contains("warning: code is unreachable")) {
				const CharString utf8 = edited.utf8();
				r_wgsl.resize(utf8.length());
				memcpy(r_wgsl.ptrw(), utf8.get_data(), utf8.length());
			}
		}
	}
	DirAccess::remove_absolute(check_path);
	DirAccess::remove_absolute(out_path);
}

uint32_t RenderingShaderContainerWebGPU::_format() const {
	return 0x4C534757; // "WGSL"
}

uint32_t RenderingShaderContainerWebGPU::_format_version() const {
	return FORMAT_VERSION;
}

// Newer WGSL reserves words Tint's pinned version still emits as identifiers
// (e.g. struct members named 'target' or 'type'); rename them at identifier
// boundaries. The list covers WGSL-reserved words that are legal GLSL
// identifiers (GLSL's own reserved words can never reach the WGSL text). None
// of them collide with WGSL builtin function names, so a blind whole-word
// rename is safe: declarations and uses move together.
//
// A game also does this for every shader it compiles at run time, in the middle
// of a frame, so it reads the text once instead of searching it for each word.
static bool _rename_reserved_words(PackedByteArray &r_wgsl) {
	static const char *reserved_words[] = { "target", "unorm", "snorm", "filter", "type", "from", "get", "set", "pass", "self", "active", "common", "meta", "final", "new", "ref", "use", "of", "std", "with", "mod", "match", "move", "impl", "where" };
	static constexpr int64_t MIN_LENGTH = 2;
	static constexpr int64_t MAX_LENGTH = 6;
	static const char SUFFIX[] = "_gd";
	static constexpr int64_t SUFFIX_LENGTH = sizeof(SUFFIX) - 1;

	const uint8_t *text = r_wgsl.ptr();
	const int64_t size = r_wgsl.size();
	LocalVector<int64_t> renamed_ends;
	for (int64_t end = 0; end < size;) {
		const int64_t start = end;
		while (end < size && is_ascii_identifier_char(text[end])) {
			end++;
		}
		const int64_t length = end - start;
		if (length >= MIN_LENGTH && length <= MAX_LENGTH) {
			for (const char *word : reserved_words) {
				if (word[0] == (char)text[start] && strlen(word) == (size_t)length && memcmp(word, text + start, length) == 0) {
					renamed_ends.push_back(end);
					break;
				}
			}
		}
		if (length == 0) {
			end++;
		}
	}
	if (renamed_ends.is_empty()) {
		return false;
	}

	PackedByteArray renamed;
	renamed.resize(size + renamed_ends.size() * SUFFIX_LENGTH);
	uint8_t *write = renamed.ptrw();
	int64_t copied = 0;
	for (const int64_t end : renamed_ends) {
		memcpy(write, text + copied, end - copied);
		write += end - copied;
		memcpy(write, SUFFIX, SUFFIX_LENGTH);
		write += SUFFIX_LENGTH;
		copied = end;
	}
	memcpy(write, text + copied, size - copied);
	r_wgsl = renamed;
	return true;
}

// Tint's SPIR-V reader taints every load through a buffer variable that has
// any atomic member access, wrapping plain reads (even of vectors and matrix
// columns) in atomicLoad calls that cannot type-check (Godot's particles
// shader trips this: one atomicAdd on particle_count poisons all reads of the
// emission data array). Unwrap the wrappers whose target member is not
// actually atomic-typed in the WGSL struct definitions; the result is
// revalidated by round-tripping through Tint before use.
static bool _unwrap_reader_atomic_taint(String &r_text) {
	HashSet<String> atomic_members;
	{
		int pos = 0;
		while ((pos = r_text.find(": atomic<", pos)) != -1) {
			int name_end = pos;
			while (name_end > 0 && r_text[name_end - 1] == ' ') {
				name_end--;
			}
			int name_start = name_end;
			while (name_start > 0 && is_ascii_identifier_char(r_text[name_start - 1])) {
				name_start--;
			}
			if (name_end > name_start) {
				atomic_members.insert(r_text.substr(name_start, name_end - name_start));
			}
			pos += 9;
		}
	}

	bool changed = false;
	const String needle = "atomicLoad(&(";
	int pos = 0;
	while ((pos = r_text.find(needle, pos)) != -1) {
		const int expr_start = pos + needle.length();
		int depth = 1;
		int p = expr_start;
		while (p < r_text.length() && depth > 0) {
			const char32_t c = r_text[p];
			if (c == '(') {
				depth++;
			} else if (c == ')') {
				depth--;
			}
			p++;
		}
		if (depth != 0 || p >= r_text.length() || r_text[p] != ')') {
			pos = expr_start;
			continue;
		}
		const String expr = r_text.substr(expr_start, p - 1 - expr_start);
		// Terminal member name: strip trailing index chains like `[3i]`, then
		// take the identifier suffix.
		String core = expr;
		while (core.length() > 0 && core[core.length() - 1] == ']') {
			int d = 1;
			int q = core.length() - 2;
			while (q >= 0 && d > 0) {
				if (core[q] == ']') {
					d++;
				} else if (core[q] == '[') {
					d--;
				}
				q--;
			}
			core = core.substr(0, q + 1);
		}
		int name_start = core.length();
		while (name_start > 0 && is_ascii_identifier_char(core[name_start - 1])) {
			name_start--;
		}
		if (atomic_members.has(core.substr(name_start))) {
			pos = p + 1;
			continue;
		}
		r_text = r_text.substr(0, pos) + "(" + expr + ")" + r_text.substr(p + 1);
		changed = true;
	}
	return changed;
}

// WebGPU storage texture rules: the write access mode works for the full
// storage format list, but read and read_write are restricted to 32-bit
// single-channel formats. Tint emits whatever access the SPIR-V used and
// Dawn only rejects it at pipeline creation (which poisons the frame), so
// gate the generated WGSL here at bake time, where a failure is a benign
// runtime cache miss instead.
static bool _wgsl_storage_textures_supported(const String &p_text) {
	static const char *supported_formats[] = { "rgba8unorm", "rgba8snorm", "rgba8uint", "rgba8sint", "rgba16uint", "rgba16sint", "rgba16float", "r32uint", "r32sint", "r32float", "rg32uint", "rg32sint", "rg32float", "rgba32uint", "rgba32sint", "rgba32float", "rgb10a2unorm" };
	int pos = 0;
	while ((pos = p_text.find("texture_storage_", pos)) != -1) {
		const int open = p_text.find("<", pos);
		if (open == -1) {
			return false;
		}
		const int close = p_text.find(">", open);
		if (close == -1) {
			return false;
		}
		const Vector<String> params = p_text.substr(open + 1, close - open - 1).split(",");
		if (params.size() == 2) {
			const String format = params[0].strip_edges();
			const String access = params[1].strip_edges();
			bool format_ok = false;
			for (const char *supported : supported_formats) {
				if (format == supported) {
					format_ok = true;
					break;
				}
			}
			if (!format_ok) {
				return false;
			}
			// read_write beyond the 32-bit single-channel formats needs the
			// texture-formats-tier2 device feature (Dawn's tier2 read-write
			// set); the variants bake for every target - the driver leaves
			// them empty on devices without the tier, exactly like a bake
			// hole, and the renderer's capability probes pick the fallback
			// path there. Plain read is legal for every storage format via
			// the shipped readonly_and_readwrite_storage_textures feature.
			// rgb10a2unorm is read/write-only under tier1, never read_write.
			if (access == "read_write" && !format.begins_with("r32")) {
				static const char *tier2_read_write[] = { "rgba8unorm", "rgba8uint", "rgba8sint", "rgba16uint", "rgba16sint", "rgba16float", "rgba32uint", "rgba32sint", "rgba32float" };
				bool tier2_ok = false;
				for (const char *rw : tier2_read_write) {
					if (format == rw) {
						tier2_ok = true;
						break;
					}
				}
				if (!tier2_ok) {
					return false;
				}
			}
		}
		pos = close;
	}
	return true;
}

// Where a vertex stage's WGSL declares what it returns, or a fragment stage's
// what it takes. False for a stage that passes nothing between the two.
static bool _find_stage_interface(const char *p_wgsl, const char *&r_begin, const char *&r_end) {
	const char *vertex = strstr(p_wgsl, "@vertex");
	if (vertex != nullptr) {
		const char *arrow = strstr(vertex, "->");
		const char *body = arrow != nullptr ? strchr(arrow, '{') : nullptr;
		if (body == nullptr) {
			return false;
		}
		const CharString result = ("struct " + String::utf8(arrow + 2, body - arrow - 2).strip_edges() + " {").utf8();
		r_begin = strstr(p_wgsl, result.get_data());
		r_end = r_begin != nullptr ? strchr(r_begin, '}') : nullptr;
		return r_end != nullptr;
	}
	r_begin = strstr(p_wgsl, "@fragment");
	const char *body = r_begin != nullptr ? strchr(r_begin, '{') : nullptr;
	if (body == nullptr) {
		return false;
	}
	const char *arrow = strstr(r_begin, "->");
	r_end = arrow != nullptr && arrow < body ? arrow : body;
	return true;
}

int RenderingShaderContainerWebGPU::count_inter_stage_values(const char *p_wgsl) {
	const char *begin = nullptr;
	const char *end = nullptr;
	if (!_find_stage_interface(p_wgsl, begin, end)) {
		return 0;
	}
	int count = 0;
	for (const char *at = strstr(begin, "@location("); at != nullptr && at < end; at = strstr(at + 1, "@location(")) {
		count = MAX(count, atoi(at + 10) + 1); // Holes count, too.
	}
	if (*begin == '@') { // The fragment stage.
		for (const char *builtin : { "@builtin(front_facing)", "@builtin(sample_index)", "@builtin(sample_mask)" }) {
			const char *at = strstr(begin, builtin);
			count += at != nullptr && at < end ? 1 : 0;
		}
	}
	return count;
}

// What spirv_preprocess::pack_stage_interface() does to SPIR-V, for the WGSL of
// a stage that was translated without knowing the other one.
static void _renumber_stage_interface(PackedByteArray &r_wgsl, const Vector<uint32_t> &p_packed) {
	PackedByteArray text = r_wgsl;
	text.push_back(0);
	const char *from = (const char *)text.ptr();
	const char *begin = nullptr;
	const char *end = nullptr;
	if (!_find_stage_interface(from, begin, end)) {
		return;
	}
	PackedByteArray renumbered;
	const auto append = [&renumbered](const char *p_from, const char *p_to) {
		const int64_t size = renumbered.size();
		renumbered.resize(size + (p_to - p_from));
		memcpy(renumbered.ptrw() + size, p_from, p_to - p_from);
	};
	for (const char *at = strstr(begin, "@location("); at != nullptr && at < end; at = strstr(at, "@location(")) {
		at += 10;
		const int location = atoi(at);
		ERR_FAIL_INDEX(location, p_packed.size());
		append(from, at);
		const CharString number = itos(p_packed[location]).utf8();
		append(number.get_data(), number.get_data() + number.length());
		while (is_digit(*at)) {
			at++;
		}
		from = at;
	}
	append(from, (const char *)text.ptr() + r_wgsl.size());
	r_wgsl = renumbered;
}

// Takes the WGSL that the run-time compiler made of the same SPIR-V.
bool RenderingShaderContainerWebGPU::_set_code_from_wgsl(const ReflectShader &p_shader) {
	const LocalVector<ReflectShaderStage> &spirv_stages = p_shader.shader_stages;
	shaders.resize(spirv_stages.size());
	native_shaders.resize(spirv_stages.size());
	// The compiler sees one stage at a time, so that it can share and store
	// them one by one. What needs both stages is done here.
	const ReflectShaderStage *vertex = nullptr;
	const ReflectShaderStage *fragment = nullptr;
	for (const ReflectShaderStage &stage : spirv_stages) {
		if (stage.shader_stage == RDC::SHADER_STAGE_VERTEX) {
			vertex = &stage;
		} else if (stage.shader_stage == RDC::SHADER_STAGE_FRAGMENT) {
			fragment = &stage;
		}
	}
	Vector<uint32_t> packed_locations;
	if (vertex != nullptr && fragment != nullptr) {
		packed_locations = spirv_preprocess::get_packed_stage_locations(vertex->spirv_data(), fragment->spirv_data());
	}
	for (uint32_t i = 0; i < spirv_stages.size(); i++) {
		PackedByteArray wgsl = translated_wgsl[spirv_stages[i].shader_stage];
		ERR_FAIL_COND_V_MSG(wgsl.is_empty(), false,
				"WebGPU shaders can only be compiled at export time with the Tint translator configured; the web platform has no compiler for shaders made directly on the RenderingDevice.");
		shaders.write[i].shader_stage = spirv_stages[i].shader_stage;
		if (!_finalize_wgsl(wgsl)) {
			return false;
		}
		if (!packed_locations.is_empty()) {
			_renumber_stage_interface(wgsl, packed_locations);
		}
		// The exporter removes the lines that browsers report as "code is
		// unreachable" (see _drop_unreachable_returns), for which it needs Tint
		// again. Chromium's own rule silences the report here; a browser
		// ignores the rules of another one.
		String text = "diagnostic(off, chromium.unreachable_code);\n";
		text.append_utf8((const char *)wgsl.ptr(), wgsl.size());
		if (!_store_wgsl(text.to_utf8_buffer(), shaders.write[i])) {
			return false;
		}
	}
	return true;
}

bool RenderingShaderContainerWebGPU::_store_wgsl(const PackedByteArray &p_wgsl, Shader &r_shader) const {
	r_shader.code_decompressed_size = p_wgsl.size();
	r_shader.code_compressed_bytes.resize(p_wgsl.size());
	uint32_t compressed_size = 0;
	const bool compressed = _compress_wgsl(p_wgsl.ptr(), p_wgsl.size(), r_shader.code_compressed_bytes.ptrw(), &compressed_size, &r_shader.code_compression_flags);
	ERR_FAIL_COND_V_MSG(!compressed, false, "Failed to compress WGSL.");
	r_shader.code_compressed_bytes.resize(compressed_size);
	return true;
}

bool RenderingShaderContainerWebGPU::_set_code_from_spirv(const ReflectShader &p_shader) {
	if (tint_path.is_empty()) {
		return _set_code_from_wgsl(p_shader);
	}

	const LocalVector<ReflectShaderStage> &spirv_stages = p_shader.shader_stages;
	shaders.resize(spirv_stages.size());
	native_shaders.resize(spirv_stages.size());
	LocalVector<Vector<uint8_t>> modules;
	int vertex_stage = -1;
	int fragment_stage = -1;
	for (uint32_t i = 0; i < spirv_stages.size(); i++) {
		modules.push_back(spirv_stages[i].spirv_data());
		if (spirv_stages[i].shader_stage == RDC::SHADER_STAGE_VERTEX) {
			vertex_stage = i;
		} else if (spirv_stages[i].shader_stage == RDC::SHADER_STAGE_FRAGMENT) {
			fragment_stage = i;
		}
	}
	if (vertex_stage >= 0 && fragment_stage >= 0) {
		spirv_preprocess::pack_stage_interface(modules[vertex_stage], modules[fragment_stage]);
	}
	for (uint32_t i = 0; i < spirv_stages.size(); i++) {
		Vector<uint8_t> spirv = modules[i];
		// Stages that use subgroup ops can additionally be translated
		// natively (WGSL `enable subgroups`) when a translator that reads
		// them is configured.
		Vector<uint8_t> spirv_native;
		ERR_FAIL_COND_V_MSG(!WebGPUBakePasses::run(spirv, tint_subgroups_path.is_empty() ? nullptr : &spirv_native), false, "Malformed SPIR-V module.");

		// Translate through the external Tint binary via temporary files.
		// Shaders bake on many worker threads at once, so temporary names use
		// a process-wide counter (FileAccess::create_temp's timestamp-based
		// names collide under this load).
		static SafeNumeric<uint32_t> temp_counter;
		const String spirv_path = OS::get_singleton()->get_temp_path().path_join(vformat("godot_webgpu_%d_%d.spv", OS::get_singleton()->get_process_id(), temp_counter.increment()));
		const String wgsl_path = spirv_path + ".wgsl";
		{
			Ref<FileAccess> spirv_file = FileAccess::open(spirv_path, FileAccess::WRITE);
			ERR_FAIL_COND_V(spirv_file.is_null(), false);
			spirv_file->store_buffer(spirv.ptr(), spirv.size());
		}
		if (OS::get_singleton()->has_environment("GODOT_WEBGPU_DUMP_SPV")) {
			// Keep a copy of every module exactly as handed to tint (the
			// translator-adoption corpus harness works on these).
			const String dump_dir = OS::get_singleton()->get_environment("GODOT_WEBGPU_DUMP_SPV");
			Ref<FileAccess> dump = FileAccess::open(dump_dir.path_join(spirv_path.get_file()), FileAccess::WRITE);
			if (dump.is_valid()) {
				dump->store_buffer(spirv.ptr(), spirv.size());
			}
		}

		List<String> args;
		args.push_back(spirv_path);
		args.push_back("--format");
		args.push_back("wgsl");
		args.push_back("--allow-non-uniform-derivatives");
		args.push_back("-o");
		args.push_back(wgsl_path);
		String output;
		int exit_code = -1;
		Error err = _execute_tint(tint_path, args, &output, &exit_code);
		if (err != OK || exit_code != 0) {
			// Retry once with specialization-constant EXPRESSIONS frozen to
			// their default values: Tint reads plain OpSpecConstant (WGSL
			// overrides) but rejects OpSpecConstantOp. Shaders that translate
			// without freezing keep live specialization; this fallback trades
			// it for coverage only where translation would otherwise fail.
			const Vector<uint8_t> frozen = spirv_preprocess::freeze_spec_constant_ops(spirv);
			{
				Ref<FileAccess> spirv_file = FileAccess::open(spirv_path, FileAccess::WRITE);
				ERR_FAIL_COND_V(spirv_file.is_null(), false);
				spirv_file->store_buffer(frozen.ptr(), frozen.size());
			}
			output = String();
			err = _execute_tint(tint_path, args, &output, &exit_code);
			if (err == OK && exit_code == 0) {
				print_verbose(vformat("WebGPU bake: shader '%s' stage #%d translated with frozen specialization constants.", String::utf8(shader_name.get_data()), i));
			}
		}
		if ((err != OK || exit_code != 0) && !tint_fallback_path.is_empty()) {
			Ref<FileAccess> file = FileAccess::open(spirv_path, FileAccess::WRITE);
			ERR_FAIL_COND_V(file.is_null(), false);
			file->store_buffer(spirv.ptr(), spirv.size());
			file.unref();
			String fallback_output;
			int fallback_exit = -1;
			Error fallback_error = _execute_tint(tint_fallback_path, args, &fallback_output, &fallback_exit);
			if (fallback_error == OK && fallback_exit == 0) {
				err = OK;
				exit_code = 0;
				output = fallback_output;
				print_verbose(vformat("WebGPU bake: shader '%s' stage #%d translated with extended Tint.", String::utf8(shader_name.get_data()), i));
			}
		}
		if ((err != OK || exit_code != 0) && output.find("no matching call to 'atomicLoad") != -1) {
			// Recover from the reader's atomic-load taint (see
			// _unwrap_reader_atomic_taint): Tint still emits the WGSL text to
			// stdout despite the resolver error, so capture it, unwrap the
			// invalid wrappers, and revalidate the fixed text through Tint.
			{
				// The freeze retry overwrote the file; restore the original.
				Ref<FileAccess> spirv_file = FileAccess::open(spirv_path, FileAccess::WRITE);
				ERR_FAIL_COND_V(spirv_file.is_null(), false);
				spirv_file->store_buffer(spirv.ptr(), spirv.size());
			}
			String wgsl_text;
			{
				List<String> text_args;
				text_args.push_back(spirv_path);
				text_args.push_back("--format");
				text_args.push_back("wgsl");
				text_args.push_back("--allow-non-uniform-derivatives");
				int text_exit = -1;
				OS::get_singleton()->execute(tint_path, text_args, &wgsl_text, &text_exit, false);
			}
			if (_unwrap_reader_atomic_taint(wgsl_text)) {
				// The fixed text must survive Tint's own WGSL parser, which
				// rejects two things its SPIR-V reader emits: internal stride
				// annotations (redundant; the marker itself means validation
				// would compute the same layout) and reserved words used as
				// identifiers.
				wgsl_text = wgsl_text.replace("@stride(16) @internal(disable_validation__ignore_stride)", "");
				PackedByteArray fixed_wgsl = wgsl_text.to_utf8_buffer();
				_rename_reserved_words(fixed_wgsl);
				const String fixed_path = spirv_path + ".fix.wgsl";
				{
					Ref<FileAccess> fixed_file = FileAccess::open(fixed_path, FileAccess::WRITE);
					ERR_FAIL_COND_V(fixed_file.is_null(), false);
					fixed_file->store_buffer(fixed_wgsl.ptr(), fixed_wgsl.size());
				}
				List<String> revalidate_args;
				revalidate_args.push_back(fixed_path);
				revalidate_args.push_back("--format");
				revalidate_args.push_back("wgsl");
				revalidate_args.push_back("--allow-non-uniform-derivatives");
				revalidate_args.push_back("-o");
				revalidate_args.push_back(wgsl_path);
				output = String();
				err = _execute_tint(tint_path, revalidate_args, &output, &exit_code);
				DirAccess::remove_absolute(fixed_path);
				if (err == OK && exit_code == 0) {
					print_verbose(vformat("WebGPU bake: shader '%s' stage #%d recovered from Tint's atomic-load taint.", String::utf8(shader_name.get_data()), i));
				}
			}
		}
		if (err != OK || exit_code != 0) {
			DirAccess::remove_absolute(wgsl_path);
			// Variants Tint cannot translate (e.g. multiview's ViewIndex,
			// which WebGPU has no equivalent for) are excluded from the
			// bake; the renderer must not select them on this driver.
			String tint_error;
			const int error_pos = output.find("error:");
			if (error_pos >= 0) {
				tint_error = output.substr(error_pos, MIN(500, output.length() - error_pos)).replace("\n", " | ");
			}
			print_verbose(vformat("WebGPU bake: excluding shader '%s' stage #%d (tint exit code %d) [%s]: %s", String::utf8(shader_name.get_data()), i, exit_code, spirv_path, tint_error));
			return false;
		}

		PackedByteArray wgsl = FileAccess::get_file_as_bytes(wgsl_path);
		DirAccess::remove_absolute(spirv_path);
		DirAccess::remove_absolute(wgsl_path);
		ERR_FAIL_COND_V_MSG(wgsl.is_empty(), false, "Tint produced no WGSL output.");

		RenderingShaderContainer::Shader &shader = shaders.ptrw()[i];
		shader.shader_stage = spirv_stages[i].shader_stage;
		if (!_finalize_wgsl(wgsl)) {
			print_verbose(vformat("WebGPU bake: excluding shader '%s' stage #%d: storage texture format/access combination not supported by WebGPU.", String::utf8(shader_name.get_data()), i));
			return false;
		}
		_drop_unreachable_returns(wgsl, tint_path, spirv_path);
		{
			// Phones allow 16, desktops up to 28. A pipeline over the limit is
			// invalid, and the material is then drawn blank white.
			constexpr int PHONE_LIMIT = 16;
			PackedByteArray text = wgsl;
			text.push_back(0);
			const int values = count_inter_stage_values((const char *)text.ptr());
			if (values > PHONE_LIMIT) {
				static Mutex reported_mutex;
				static HashSet<String> reported;
				const String name = String::utf8(shader_name.get_data()).get_slicec(':', 0);
				MutexLock lock(reported_mutex);
				if (!reported.has(name)) {
					reported.insert(name);
					WARN_PRINT(vformat("Phones cannot draw a material of shader '%s': it passes %d values from vertex() to fragment(), and they allow %d, which include the normal, UV and color the engine passes itself. Compute them in fragment() or pack several into one varying.", name, values, PHONE_LIMIT));
				}
			}
		}
		if (!_store_wgsl(wgsl, shader)) {
			return false;
		}

		if (!spirv_native.is_empty()) {
			if (_bake_native_subgroups(spirv_native, i, native_shaders.ptrw()[i])) {
				print_verbose(vformat("WebGPU bake: shader '%s' stage #%d also translated with native subgroup operations.", String::utf8(shader_name.get_data()), i));
			}
		}
	}
	return true;
}

bool RenderingShaderContainerWebGPU::_finalize_wgsl(PackedByteArray &r_wgsl) const {
	String text;
	text.append_utf8((const char *)r_wgsl.ptr(), r_wgsl.size());
	if (!_wgsl_storage_textures_supported(text)) {
		return false;
	}
	// Tint stamps its output with a Chromium-internal extension that
	// browsers only accept behind --enable-unsafe-webgpu; the
	// standards-track diagnostic filter expresses the same intent
	// (non-uniform derivatives are deliberate in Godot's shaders).
	if (text.contains("enable chromium_disable_uniformity_analysis;")) {
		r_wgsl = text.replace("enable chromium_disable_uniformity_analysis;", "diagnostic(off, derivative_uniformity);").to_utf8_buffer();
	}
	// Newer WGSL reserves words Tint's pinned version still emits as
	// identifiers (e.g. struct members named 'target'); rename them.
	_rename_reserved_words(r_wgsl);
	return true;
}

bool RenderingShaderContainerWebGPU::_bake_native_subgroups(const Vector<uint8_t> &p_spirv, uint32_t p_stage, NativeShader &r_native) const {
	static SafeNumeric<uint32_t> native_counter;
	const String spirv_path = OS::get_singleton()->get_temp_path().path_join(vformat("godot_webgpu_%d_%d.native.spv", OS::get_singleton()->get_process_id(), native_counter.increment()));
	const String wgsl_path = spirv_path + ".wgsl";
	{
		Ref<FileAccess> spirv_file = FileAccess::open(spirv_path, FileAccess::WRITE);
		ERR_FAIL_COND_V(spirv_file.is_null(), false);
		spirv_file->store_buffer(p_spirv.ptr(), p_spirv.size());
	}
	if (OS::get_singleton()->has_environment("GODOT_WEBGPU_DUMP_SPV")) {
		const String dump_dir = OS::get_singleton()->get_environment("GODOT_WEBGPU_DUMP_SPV");
		Ref<FileAccess> dump = FileAccess::open(dump_dir.path_join(spirv_path.get_file()), FileAccess::WRITE);
		if (dump.is_valid()) {
			dump->store_buffer(p_spirv.ptr(), p_spirv.size());
		}
	}
	List<String> args;
	args.push_back(spirv_path);
	args.push_back("--format");
	args.push_back("wgsl");
	args.push_back("--allow-non-uniform-derivatives");
	// Godot issues wave ops inside cluster-dependent control flow (legal in
	// Vulkan); this inserts WGSL's diagnostic(off, subgroup_uniformity).
	args.push_back("--allow-non-uniform-subgroup-operations");
	args.push_back("-o");
	args.push_back(wgsl_path);
	String output;
	int exit_code = -1;
	Error err = FAILED;
	// The newer reader's texture lowering carries an order-dependent assert
	// (lower/texture.cc:581) that fires nondeterministically on some scene
	// variants: a few attempts recover the flaky ones, the deterministic ones
	// simply keep the baseline translation.
	for (int attempt = 0; attempt < 4; attempt++) {
		output = String();
		err = OS::get_singleton()->execute(tint_subgroups_path, args, &output, &exit_code, true);
		if ((err == OK && exit_code == 0) || output.find("internal compiler error") == -1) {
			break;
		}
	}
	DirAccess::remove_absolute(spirv_path);
	if (err != OK || exit_code != 0) {
		DirAccess::remove_absolute(wgsl_path);
		return false;
	}
	PackedByteArray wgsl = FileAccess::get_file_as_bytes(wgsl_path);
	DirAccess::remove_absolute(wgsl_path);
	if (wgsl.is_empty() || !_finalize_wgsl(wgsl)) {
		return false;
	}
	r_native.code_decompressed_size = wgsl.size();
	r_native.code_compressed_bytes.resize(wgsl.size());
	uint32_t compressed_size = 0;
	if (!_compress_wgsl(wgsl.ptr(), wgsl.size(), r_native.code_compressed_bytes.ptrw(), &compressed_size, &r_native.code_compression_flags)) {
		r_native = NativeShader();
		return false;
	}
	r_native.code_compressed_bytes.resize(compressed_size);
	return true;
}

uint32_t RenderingShaderContainerWebGPU::_from_bytes_shader_extra_data_start(const uint8_t *p_bytes) {
	native_shaders.clear();
	native_shaders.resize(shaders.size());
	return 0;
}

uint32_t RenderingShaderContainerWebGPU::_from_bytes_shader_extra_data(const uint8_t *p_bytes, uint32_t p_index) {
	NativeShader &native = native_shaders.ptrw()[p_index];
	native.code_decompressed_size = decode_uint32(p_bytes);
	native.code_compression_flags = decode_uint32(p_bytes + 4);
	const uint32_t compressed_size = decode_uint32(p_bytes + 8);
	native.code_compressed_bytes.resize(compressed_size);
	if (compressed_size > 0) {
		memcpy(native.code_compressed_bytes.ptrw(), p_bytes + 12, compressed_size);
	}
	return 12 + compressed_size;
}

uint32_t RenderingShaderContainerWebGPU::_to_bytes_shader_extra_data(uint8_t *p_bytes, uint32_t p_index) const {
	const bool present = (int64_t)p_index < native_shaders.size();
	const uint32_t compressed_size = present ? (uint32_t)native_shaders[p_index].code_compressed_bytes.size() : 0;
	if (p_bytes != nullptr) {
		encode_uint32(present ? native_shaders[p_index].code_decompressed_size : 0, p_bytes);
		encode_uint32(present ? native_shaders[p_index].code_compression_flags : 0, p_bytes + 4);
		encode_uint32(compressed_size, p_bytes + 8);
		if (compressed_size > 0) {
			memcpy(p_bytes + 12, native_shaders[p_index].code_compressed_bytes.ptr(), compressed_size);
		}
	}
	return 12 + compressed_size;
}

void RenderingShaderContainerFormatWebGPU::set_tint_path(const String &p_tint_path) {
	tint_path = p_tint_path;
}

void RenderingShaderContainerFormatWebGPU::set_tint_fallback_path(const String &p_tint_path) {
	tint_fallback_path = p_tint_path;
}

void RenderingShaderContainerFormatWebGPU::set_tint_subgroups_path(const String &p_tint_path) {
	tint_subgroups_path = p_tint_path;
}

Ref<RenderingShaderContainer> RenderingShaderContainerFormatWebGPU::create_container() const {
	Ref<RenderingShaderContainerWebGPU> container;
	container.instantiate();
	container->tint_path = tint_path;
	container->tint_fallback_path = tint_fallback_path;
	container->tint_subgroups_path = tint_subgroups_path;
	return container;
}

RenderingShaderContainerFormat::ShaderLanguageVersion RenderingShaderContainerFormatWebGPU::get_shader_language_version() const {
	return SHADER_LANGUAGE_VULKAN_VERSION_1_0;
}

RenderingShaderContainerFormat::ShaderSpirvVersion RenderingShaderContainerFormatWebGPU::get_shader_spirv_version(ShaderStage p_stage) const {
	return SHADER_SPIRV_VERSION_1_0;
}
