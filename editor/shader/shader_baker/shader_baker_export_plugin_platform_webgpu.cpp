/**************************************************************************/
/*  shader_baker_export_plugin_platform_webgpu.cpp                        */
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

#include "shader_baker_export_plugin_platform_webgpu.h"

#include "core/config/project_settings.h"
#include "core/crypto/crypto_core.h"
#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/io/marshalls.h"
#include "core/object/worker_thread_pool.h"
#include "core/os/os.h"
#include "core/os/thread.h"
#include "core/templates/hash_set.h"
#include "core/version.h"
#include "drivers/webgpu/rendering_shader_container_webgpu.h"
#include "drivers/webgpu/shader_cache_pack_webgpu.h"
#include "editor/export/editor_export_platform.h"
#include "editor/file_system/editor_paths.h"

static const char *PIPELINE_KEYS_PATH = "res://webgpu_pipelines.keys";
// Written by the page of a development build (WebGPUMissedShaders).
static const char *MISSED_SHADERS_PATH = "res://webgpu_shaders.missed";

RenderingShaderContainerFormat *ShaderBakerExportPluginPlatformWebGPU::create_shader_container_format(const Ref<EditorExportPlatform> &p_platform, const Ref<EditorExportPreset> &p_preset) {
	export_platform = p_platform;
	export_preset = p_preset;
	// Interim external translator until Tint is vendored: GODOT_TINT_PATH
	// wins when set, otherwise a tint executable dropped next to the editor
	// binary is picked up automatically (see docs/webgpu-testing.md for the
	// release assets and the build recipe).
	String tint_path = OS::get_singleton()->get_environment("GODOT_TINT_PATH");
	if (tint_path.is_empty() || !FileAccess::exists(tint_path)) {
		const String editor_dir = OS::get_singleton()->get_executable_path().get_base_dir();
		const char *tint_names[] = { "tint.exe", "tint" };
		for (const char *name : tint_names) {
			const String candidate = editor_dir.path_join(name);
			if (FileAccess::exists(candidate)) {
				tint_path = candidate;
				break;
			}
		}
	}
	ERR_FAIL_COND_V_MSG(tint_path.is_empty() || !FileAccess::exists(tint_path), nullptr,
			"Baking WebGPU shaders requires the Tint translator: set the GODOT_TINT_PATH environment variable to a tint executable, or place one next to the editor binary (prebuilt binaries are on the repository's releases page under the tint-* tag).");

	RenderingShaderContainerFormatWebGPU *format = memnew(RenderingShaderContainerFormatWebGPU);
	format->set_tint_path(tint_path);
	String fallback = OS::get_singleton()->get_environment("GODOT_TINT_PATH_FALLBACK");
	if (fallback.is_empty()) {
		fallback = OS::get_singleton()->get_executable_path().get_base_dir().path_join("tint-extended.exe");
	}
	if (FileAccess::exists(fallback)) {
		format->set_tint_fallback_path(fallback);
	}
	// Optional second translator that reads subgroup operations (a newer
	// Tint built with --allow-non-uniform-subgroup-operations): stages using
	// them then also carry a native WGSL translation for devices with the
	// feature. Without it the bake is identical to a single-translator one.
	const String tint_subgroups_path = OS::get_singleton()->get_environment("GODOT_TINT_PATH_SUBGROUPS");
	if (!tint_subgroups_path.is_empty() && FileAccess::exists(tint_subgroups_path)) {
		format->set_tint_subgroups_path(tint_subgroups_path);
	}
	_open_baked_shader_dir({ tint_path, fallback, tint_subgroups_path });
	return format;
}

// The WebGPU driver keys a recorded pipeline (res://webgpu_pipelines.keys) on
// a hash of its shader's WGSL, computed the same way here (see
// RenderingDeviceDriverWebGPU::shader_create_from_container).
static uint64_t _fnv64(uint64_t p_hash, const uint8_t *p_bytes, size_t p_size) {
	for (size_t i = 0; i < p_size; i++) {
		p_hash = (p_hash ^ p_bytes[i]) * 1099511628211ULL;
	}
	return p_hash;
}

static bool _parse_hex64(const String &p_text, uint64_t &r_value) {
	if (p_text.is_empty() || p_text.length() > 16) {
		return false;
	}
	r_value = 0;
	for (int i = 0; i < p_text.length(); i++) {
		const char32_t c = p_text[i];
		uint64_t digit;
		if (c >= '0' && c <= '9') {
			digit = c - '0';
		} else if (c >= 'a' && c <= 'f') {
			digit = c - 'a' + 10;
		} else if (c >= 'A' && c <= 'F') {
			digit = c - 'A' + 10;
		} else {
			return false;
		}
		r_value = (r_value << 4) | digit;
	}
	return true;
}

static String _find_trim_tool(const String &p_name) {
	String dir = OS::get_singleton()->get_environment("GODOT_WEBGPU_TRIM_TOOLS");
	if (dir.is_empty()) {
		dir = OS::get_singleton()->get_executable_path().get_base_dir();
	}
	for (const String &name : { p_name + ".exe", p_name }) {
		if (FileAccess::exists(dir.path_join(name))) {
			return dir.path_join(name);
		}
	}
	return String();
}

void ShaderBakerExportPluginPlatformWebGPU::TrimBatch::run(uint32_t p_index, void *p_userdata) {
	TrimJob &job = jobs[p_index];
	const String base = OS::get_singleton()->get_temp_path().path_join(vformat("godot_webgpu_trim_%d_%d", OS::get_singleton()->get_process_id(), p_index));
	const String source = base + ".wgsl";
	const String full = base + ".spv";
	const String small = base + ".opt.spv";
	const String result = base + ".opt.wgsl";
	{
		Ref<FileAccess> f = FileAccess::open(source, FileAccess::WRITE);
		ERR_FAIL_COND(f.is_null());
		f->store_string(job.code);
	}

	// The constants go in as values, then what they switch off comes out.
	// Any step that fails leaves the pipeline with its full shader.
	List<String> to_spirv = { "--format", "spirv", "--disable-robustness=true", "--entry-point", job.entry_point };
	if (!job.overrides.is_empty()) {
		to_spirv.push_back("--overrides");
		to_spirv.push_back(job.overrides);
	}
	to_spirv.push_back("-o");
	to_spirv.push_back(full);
	to_spirv.push_back(source);

	LocalVector<List<String>> attempts;
	if (job.fragment) {
		attempts.push_back({ "-O" });
		// Tint cannot read back some loops `-O` leaves behind: sharing a value
		// between blocks removes a loop's own copy of it. The same passes with
		// that sharing kept inside each block.
		attempts.push_back({ "--wrap-opkill", "--eliminate-dead-branches", "--merge-return", "--inline-entry-points-exhaustive", "--eliminate-dead-functions", "--eliminate-dead-code-aggressive", "--private-to-local", "--eliminate-local-single-block", "--eliminate-local-single-store", "--eliminate-dead-code-aggressive", "--scalar-replacement=100", "--convert-local-access-chains", "--eliminate-local-single-block", "--eliminate-local-single-store", "--eliminate-dead-code-aggressive", "--ssa-rewrite", "--eliminate-dead-code-aggressive", "--ccp", "--eliminate-dead-code-aggressive", "--loop-unroll", "--eliminate-dead-branches", "--local-redundancy-elimination", "--combine-access-chains", "--simplify-instructions", "--scalar-replacement=100", "--convert-local-access-chains", "--eliminate-local-single-block", "--eliminate-local-single-store", "--eliminate-dead-code-aggressive", "--ssa-rewrite", "--eliminate-dead-code-aggressive", "--vector-dce", "--eliminate-dead-inserts", "--eliminate-dead-branches", "--simplify-instructions", "--if-conversion", "--copy-propagate-arrays", "--reduce-load-size", "--eliminate-dead-code-aggressive", "--merge-blocks", "--local-redundancy-elimination", "--eliminate-dead-branches", "--merge-blocks", "--simplify-instructions" });
	} else {
		List<String> only_remove;
		// Passes that draw the same geometry must arrive at the same depth
		// to the last bit, whichever of them is trimmed. These only remove
		// code; `-O` also rewrites arithmetic.
		for (const char *pass : { "--eliminate-dead-branches", "--merge-return", "--inline-entry-points-exhaustive", "--eliminate-dead-functions", "--private-to-local", "--eliminate-local-single-block", "--eliminate-local-single-store", "--eliminate-dead-code-aggressive", "--scalar-replacement=100", "--convert-local-access-chains", "--eliminate-local-single-block", "--eliminate-local-single-store", "--eliminate-dead-code-aggressive", "--ssa-rewrite", "--ccp", "--eliminate-dead-branches", "--eliminate-dead-code-aggressive", "--vector-dce", "--eliminate-dead-inserts", "--eliminate-dead-branches", "--merge-blocks", "--eliminate-dead-code-aggressive", "--cfg-cleanup", "--compact-ids" }) {
			only_remove.push_back(pass);
		}
		attempts.push_back(only_remove);
	}

	const List<String> to_wgsl = { "--format", "wgsl", "--allow-non-uniform-derivatives", "-o", result, small };

	String output;
	int exit_code = 0;
	bool ok = OS::get_singleton()->execute(tint_path, to_spirv, &output, &exit_code, true) == OK && exit_code == 0;
	if (ok) {
		for (const List<String> &passes : attempts) {
			List<String> optimize = { "--target-env=vulkan1.1", "--preserve-interface" };
			for (const String &pass : passes) {
				optimize.push_back(pass);
			}
			optimize.push_back(full);
			optimize.push_back("-o");
			optimize.push_back(small);
			ok = OS::get_singleton()->execute(optimizer_path, optimize, &output, &exit_code, true) == OK && exit_code == 0 &&
					OS::get_singleton()->execute(tint_path, to_wgsl, &output, &exit_code, true) == OK && exit_code == 0;
			if (ok) {
				break;
			}
		}
	}
	if (ok) {
		const String code = FileAccess::get_file_as_string(result);
		const int stage = code.find(job.fragment ? "@fragment" : "@vertex");
		const int function = stage < 0 ? -1 : code.find("fn ", stage);
		const int parenthesis = function < 0 ? -1 : code.find_char('(', function);
		if (parenthesis > 0 && code.length() < job.code.length()) {
			job.trimmed_code = code;
			job.trimmed_entry_point = code.substr(function + 3, parenthesis - function - 3).strip_edges();
		}
	} else {
		job.failed = true;
		print_verbose(vformat("WebGPU: a recorded shader keeps its full code (exit code %d): %s", exit_code, output.right(400)));
	}
	for (const String &path : { source, full, small, result }) {
		if (FileAccess::exists(path)) {
			DirAccess::remove_absolute(path);
		}
	}
}

bool ShaderBakerExportPluginPlatformWebGPU::trim_pipeline_pack(const String &p_source, const String &p_target, String &r_report) {
	TrimBatch batch;
	batch.tint_path = _find_trim_tool("tint-trim");
	batch.optimizer_path = _find_trim_tool("spirv-opt");
	if (batch.tint_path.is_empty() || batch.optimizer_path.is_empty()) {
		r_report = TTR("The recorded shaders are exported with all their code, which a phone may take several seconds longer to compile. To trim them, put tint-trim and spirv-opt next to the editor or name their folder in GODOT_WEBGPU_TRIM_TOOLS (see docs/webgpu-testing.md).");
		return false;
	}

	// The recording is a header line and a body line (see pipeline_pack.js),
	// both kept as they are; the trimmed shaders become a third line.
	Ref<FileAccess> f = FileAccess::open(p_source, FileAccess::READ);
	ERR_FAIL_COND_V(f.is_null(), false);
	const String header = f->get_line();
	const String body = f->get_line();
	const Dictionary pack = JSON::parse_string(body);
	const Array modules = pack.get("modules", Array());
	const Array pipelines = pack.get("pipelines", Array());

	struct Use {
		int pipeline = 0;
		const char *stage = nullptr;
		uint32_t job = 0;
	};
	LocalVector<Use> uses;
	HashMap<String, uint32_t> known;
	for (int i = 0; i < pipelines.size(); i++) {
		const Dictionary desc = Dictionary(pipelines[i]).get("desc", Dictionary());
		if (desc.get("layout", Variant()).get_type() != Variant::DICTIONARY) {
			continue; // Its layout comes from the shader, so the shader stays.
		}
		for (const char *stage : { "vertex", "fragment" }) {
			const Dictionary state = desc.get(stage, Dictionary());
			const Dictionary constants = state.get("constants", Dictionary());
			const int module = Dictionary(state.get("module", Dictionary())).get("m", -1);
			if (constants.is_empty() || module < 0 || module >= modules.size()) {
				continue;
			}
			TrimJob job;
			job.code = modules[module];
			job.entry_point = state.get("entryPoint", "main");
			job.fragment = strcmp(stage, "fragment") == 0;
			for (const KeyValue<Variant, Variant> &constant : constants) {
				const double value = constant.value;
				job.overrides += (job.overrides.is_empty() ? "" : ",") + String(constant.key) + "=" + (value == Math::floor(value) && Math::abs(value) < 9007199254740992.0 ? itos(int64_t(value)) : String::num_scientific(value));
			}
			const String key = itos(module) + stage + job.entry_point + job.overrides;
			if (!known.has(key)) {
				known.insert(key, batch.jobs.size());
				batch.jobs.push_back(job);
			}
			Use use;
			use.pipeline = i;
			use.stage = stage;
			use.job = known[key];
			uses.push_back(use);
		}
	}
	if (batch.jobs.is_empty()) {
		return false;
	}
	const WorkerThreadPool::GroupID group = WorkerThreadPool::get_singleton()->add_template_group_task(&batch, &TrimBatch::run, (void *)nullptr, batch.jobs.size(), -1, true, SNAME("WebGPUShaderTrim"));
	WorkerThreadPool::get_singleton()->wait_for_group_task_completion(group);

	Array trimmed_modules;
	LocalVector<int> module_of_job;
	int64_t before = 0;
	int64_t after = 0;
	int failed = 0;
	int64_t failed_size = 0;
	for (const TrimJob &job : batch.jobs) {
		if (job.failed) {
			failed++;
			failed_size += job.code.length();
		}
		module_of_job.push_back(job.trimmed_code.is_empty() ? -1 : trimmed_modules.size());
		if (!job.trimmed_code.is_empty()) {
			trimmed_modules.push_back(job.trimmed_code);
			before += job.code.length();
			after += job.trimmed_code.length();
		}
	}
	if (trimmed_modules.is_empty()) {
		return false;
	}
	Array trimmed_pipelines;
	trimmed_pipelines.resize(pipelines.size());
	for (const Use &use : uses) {
		if (module_of_job[use.job] < 0) {
			continue;
		}
		Dictionary stages = trimmed_pipelines[use.pipeline].get_type() == Variant::DICTIONARY ? Dictionary(trimmed_pipelines[use.pipeline]) : Dictionary();
		Dictionary stage;
		stage["m"] = module_of_job[use.job];
		stage["entryPoint"] = batch.jobs[use.job].trimmed_entry_point;
		stages[use.stage] = stage;
		trimmed_pipelines[use.pipeline] = stages;
	}
	Dictionary trimmed;
	trimmed["modules"] = trimmed_modules;
	trimmed["pipelines"] = trimmed_pipelines;

	Ref<FileAccess> out = FileAccess::open(p_target, FileAccess::WRITE);
	ERR_FAIL_COND_V(out.is_null(), false);
	out->store_string(header + "\n" + body + "\n" + JSON::stringify(trimmed));
	r_report = vformat("WebGPU: trimmed %d of %d recorded shaders to what the game uses, %d to %d KB.", trimmed_modules.size(), batch.jobs.size(), before / 1024, after / 1024);
	if (failed > 0) {
		r_report += vformat(" %d could not be trimmed and keep all their code, %d KB (--verbose says why).", failed, failed_size / 1024);
	}
	return out->get_error() == OK;
}

void ShaderBakerExportPluginPlatformWebGPU::_open_baked_shader_dir(const Vector<String> &p_tools) {
	baked_shader_dir = String();
	if (EditorPaths::get_singleton() == nullptr || OS::get_singleton()->has_environment("GODOT_WEBGPU_NO_BAKE_CACHE") || OS::get_singleton()->has_environment("GODOT_WEBGPU_DUMP_SPV")) {
		return;
	}
	// The editor (its translation passes) and the external translators. A
	// development build keeps its version hash when it is recompiled, so the
	// executable's date counts as well.
	String builder = String(GODOT_VERSION_FULL_BUILD) + "|" + GODOT_VERSION_HASH + "|" + OS::get_singleton()->get_current_rendering_driver_name();
	Vector<String> files = p_tools;
	files.push_back(OS::get_singleton()->get_executable_path());
	for (const String &file : files) {
		builder += "|" + file;
		if (!file.is_empty() && FileAccess::exists(file)) {
			builder += ":" + itos(FileAccess::get_modified_time(file)) + ":" + itos(FileAccess::get_size(file));
		}
	}
	const String root = EditorPaths::get_singleton()->get_cache_dir().path_join("webgpu_baked_shaders");
	const String dir = root.path_join(builder.sha256_text().left(16));
	if (DirAccess::make_dir_recursive_absolute(dir) != OK && !DirAccess::dir_exists_absolute(dir)) {
		return;
	}
	const uint64_t now = OS::get_singleton()->get_unix_time();
	Ref<FileAccess> used = FileAccess::open(dir.path_join("last_used"), FileAccess::WRITE);
	if (used.is_null()) {
		return;
	}
	used->store_string(itos(now));
	used.unref();
	// Results of editors nobody exported with for two weeks.
	for (const String &name : DirAccess::get_directories_at(root)) {
		const String other = root.path_join(name);
		const String marker = other.path_join("last_used");
		if (other != dir && FileAccess::exists(marker) && FileAccess::get_file_as_string(marker).to_int() + 14 * 24 * 60 * 60 < int64_t(now)) {
			for (const String &file : DirAccess::get_files_at(other)) {
				DirAccess::remove_absolute(other.path_join(file));
			}
			DirAccess::remove_absolute(other);
		}
	}
	baked_shader_dir = dir;
}

static PackedByteArray _load_baked(const String &p_path) {
	if (!FileAccess::exists(p_path)) {
		return PackedByteArray();
	}
	// The contents follow their hash, so a file cut short is not used.
	const PackedByteArray file = FileAccess::get_file_as_bytes(p_path);
	if (file.size() <= 32) {
		return PackedByteArray();
	}
	unsigned char hash[32];
	CryptoCore::sha256(file.ptr() + 32, file.size() - 32, hash);
	return memcmp(hash, file.ptr(), 32) == 0 ? file.slice(32) : PackedByteArray();
}

static void _store_baked(const String &p_path, const PackedByteArray &p_bytes) {
	// Another export may be writing the same result.
	const String temporary = p_path + vformat(".%d_%d", OS::get_singleton()->get_process_id(), uint64_t(Thread::get_caller_id()));
	{
		Ref<FileAccess> f = FileAccess::open(temporary, FileAccess::WRITE);
		if (f.is_null()) {
			return;
		}
		unsigned char hash[32];
		CryptoCore::sha256(p_bytes.ptr(), p_bytes.size(), hash);
		f->store_buffer(hash, 32);
		f->store_buffer(p_bytes);
	}
	if (DirAccess::rename_absolute(temporary, p_path) != OK) {
		DirAccess::remove_absolute(temporary);
	}
}

String ShaderBakerExportPluginPlatformWebGPU::_get_baked_shader_path(const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers) const {
	CryptoCore::SHA256Context context;
	context.start();
	const auto add = [&context](const CharString &p_text) {
		const uint64_t length = p_text.length();
		context.update((const uint8_t *)&length, sizeof(length));
		context.update((const uint8_t *)p_text.get_data(), length);
	};
	add(p_name.utf8());
	for (const String &source : p_stage_sources) {
		add(source.utf8());
	}
	context.update((const uint8_t *)p_dynamic_buffers.ptr(), p_dynamic_buffers.size() * sizeof(uint64_t));
	unsigned char hash[32];
	context.finish(hash);
	return baked_shader_dir.path_join(String::hex_encode_buffer(hash, 32));
}

PackedByteArray ShaderBakerExportPluginPlatformWebGPU::load_baked_shader(const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers) const {
	return baked_shader_dir.is_empty() ? PackedByteArray() : _load_baked(_get_baked_shader_path(p_name, p_stage_sources, p_dynamic_buffers));
}

void ShaderBakerExportPluginPlatformWebGPU::store_baked_shader(const String &p_name, const Vector<String> &p_stage_sources, const Vector<uint64_t> &p_dynamic_buffers, const PackedByteArray &p_bytes) const {
	if (!baked_shader_dir.is_empty()) {
		_store_baked(_get_baked_shader_path(p_name, p_stage_sources, p_dynamic_buffers), p_bytes);
	}
}

PackedByteArray ShaderBakerExportPluginPlatformWebGPU::pack_cache_file(const PackedByteArray &p_bytes) const {
	if (baked_shader_dir.is_empty()) {
		return WebGPUShaderCachePack::pack(p_bytes);
	}
	unsigned char hash[32];
	CryptoCore::sha256(p_bytes.ptr(), p_bytes.size(), hash);
	const String path = baked_shader_dir.path_join(String::hex_encode_buffer(hash, 32) + ".pack");
	PackedByteArray packed = _load_baked(path);
	if (packed.is_empty()) {
		packed = WebGPUShaderCachePack::pack(p_bytes);
		_store_baked(path, packed);
	}
	return packed;
}

PackedStringArray ShaderBakerExportPluginPlatformWebGPU::get_extra_files() const {
	// The recorded pipeline list. Without it the engine compiles every effect
	// it has at start-up instead of the ones the game uses, even when the
	// project's pipeline pack ships.
	PackedStringArray candidates = { PIPELINE_KEYS_PATH };
	if (debug_export) {
		// A new list of missed shaders continues this one.
		candidates.push_back(MISSED_SHADERS_PATH);
	}

	Vector<String> patterns;
	if (export_preset.is_valid()) {
		patterns = (export_preset->get_include_filter() + "," + export_preset->get_exclude_filter()).split(",", false);
	}

	PackedStringArray files;
	for (const String &path : candidates) {
		bool filtered = false; // Exported already, or left out on purpose.
		for (const String &filter : patterns) {
			const String pattern = filter.strip_edges();
			filtered = filtered || path.matchn(pattern) || path.trim_prefix("res://").matchn(pattern);
		}
		if (!filtered && FileAccess::exists(path)) {
			files.push_back(path);
		}
	}
	return files;
}

PackedStringArray ShaderBakerExportPluginPlatformWebGPU::get_extra_shader_codes(bool p_debug) {
	debug_export = p_debug;

	PackedStringArray codes;
	if (!FileAccess::exists(MISSED_SHADERS_PATH)) {
		return codes;
	}
	const Dictionary list = JSON::parse_string(FileAccess::get_file_as_string(MISSED_SHADERS_PATH));
	if (int(list.get("version", 0)) != 1) {
		WARN_PRINT(vformat("WebGPU: ignoring %s: it is not a list of missed shaders this engine version can read.", MISSED_SHADERS_PATH));
		return codes;
	}

	const String renderer = OS::get_singleton()->get_current_rendering_method();
	HashSet<String> other_renderers;
	const Array shaders = list.get("shaders", Array());
	for (const Variant &shader : shaders) {
		const Dictionary entry = shader;
		const String code = entry.get("code", String());
		if (!code.is_empty() && !codes.has(code)) {
			codes.push_back(code);
		}
		if (String(entry.get("renderer", renderer)) != renderer) {
			other_renderers.insert(entry["renderer"]);
		}
	}
	print_line(vformat("WebGPU: baking %d shader(s) listed in %s.", codes.size(), MISSED_SHADERS_PATH));
	for (const String &other : other_renderers) {
		WARN_PRINT(vformat("WebGPU: some shaders in %s were missed while the game ran with the \"%s\" renderer, but this export bakes for \"%s\". They will be missing again wherever the game runs with \"%s\".", MISSED_SHADERS_PATH, other, renderer, other));
	}
	return codes;
}

void ShaderBakerExportPluginPlatformWebGPU::finish_bake(const Vector<PackedByteArray> &p_cache_files) {
	// A recorded list goes stale silently: once the engine or a material
	// changes a shader's code, its recorded pipelines match no shader, and on
	// a player's first visit they are compiled when first drawn instead of in
	// the background while the game loads.
	const String keys_path = PIPELINE_KEYS_PATH;
	if (!FileAccess::exists(keys_path) || p_cache_files.is_empty()) {
		return;
	}

	HashSet<uint64_t> baked;
	for (const PackedByteArray &stored : p_cache_files) {
		const PackedByteArray file = WebGPUShaderCachePack::is_packed(stored.ptr(), stored.size()) ? WebGPUShaderCachePack::unpack(stored.ptr(), stored.size()) : stored;
		// ShaderRD cache file: header (4 bytes), version, variant count, then
		// each variant as a size and a serialized container.
		const uint8_t *bytes = file.ptr();
		const int64_t size = file.size();
		if (size < 12) {
			continue;
		}
		const uint32_t variant_count = decode_uint32(bytes + 8);
		int64_t offset = 12;
		for (uint32_t v = 0; v < variant_count && offset + 4 <= size; v++) {
			const uint32_t variant_size = decode_uint32(bytes + offset);
			offset += 4;
			if (variant_size == 0 || offset + variant_size > size) {
				offset += variant_size;
				continue;
			}
			Ref<RenderingShaderContainerWebGPU> container;
			container.instantiate();
			if (container->from_bytes(file.slice(offset, offset + variant_size))) {
				uint64_t hash = 0;
				Vector<uint8_t> wgsl;
				bool ok = true;
				for (const RenderingShaderContainer::Shader &stage : container->shaders) {
					wgsl.resize(stage.code_decompressed_size);
					if (!container->decompress_code(stage.code_compressed_bytes.ptr(), stage.code_compressed_bytes.size(), stage.code_compression_flags, wgsl.ptrw(), stage.code_decompressed_size)) {
						ok = false;
						break;
					}
					const uint32_t stage_value = stage.shader_stage;
					hash = _fnv64(hash == 0 ? 14695981039346656037ULL : hash, (const uint8_t *)&stage_value, sizeof(stage_value));
					hash = _fnv64(hash, wgsl.ptr(), wgsl.size());
				}
				if (ok) {
					baked.insert(hash);
				}
			}
			offset += variant_size;
		}
	}
	if (baked.is_empty()) {
		return;
	}

	Ref<FileAccess> keys = FileAccess::open(keys_path, FileAccess::READ);
	if (keys.is_null()) {
		return;
	}
	int recorded = 0;
	int stale = 0;
	HashSet<uint64_t> stale_shaders;
	while (!keys->eof_reached()) {
		const String line = keys->get_line().strip_edges();
		if (line.is_empty() || line.begins_with("#")) {
			continue;
		}
		const PackedStringArray fields = line.split(" ", false);
		uint64_t shader_hash = 0;
		if (fields.size() != 3 || !_parse_hex64(fields[1], shader_hash)) {
			continue; // Version 1 lines carry no shader hash.
		}
		recorded++;
		if (!baked.has(shader_hash)) {
			stale++;
			stale_shaders.insert(shader_hash);
		}
	}
	if (stale == 0) {
		return;
	}
	const String message = vformat(TTR("%s: %d of %d recorded pipelines (from %d shaders) match no shader in this export. Either the engine or a material changed those shaders since the list was recorded, or they belong to a renderer or material this export does not include. Changed ones are compiled when first drawn on a player's first visit instead of while the game loads; record the list again with ?recordpipelines."), keys_path, stale, recorded, stale_shaders.size());
	if (export_platform.is_valid()) {
		export_platform->add_message(EditorExportPlatform::EXPORT_MESSAGE_WARNING, TTR("WebGPU"), message);
	} else {
		WARN_PRINT(message);
	}
}

bool ShaderBakerExportPluginPlatformWebGPU::matches_driver(const String &p_driver) {
	return p_driver == "webgpu";
}

bool ShaderBakerExportPluginPlatformWebGPU::bakes_disabled_groups() const {
	// The web runtime has no shader compiler: a variant the device selects
	// but the cache lacks is a hard failure. Group and variant enablement is
	// decided by the HOST editor's renderer (its FP16 support, its XR state,
	// its subgroup and subpass capabilities), which need not match the
	// browser's, so every group is baked and skips_variant() trims the ones
	// the web can never select.
	return true;
}

bool ShaderBakerExportPluginPlatformWebGPU::skips_variant(const Vector<String> &p_stage_sources) const {
	// The WebGPU runtime can never select multiview variant groups (WGSL has
	// no ViewIndex; stereo renders one pass per view), so baking them only
	// inflates the exported cache - the load path tolerates the holes.
	// FP16 groups are baked by default: the loader requests the shader-f16
	// device feature where the adapter offers it and the driver then reports
	// SUPPORTS_HALF_FLOAT, so the runtime selects the FP16 group on capable
	// devices and falls back to the FP32 group elsewhere - which is why both
	// groups must be present in the cache. Projects that care more about
	// download size than shader speed can opt out through the setting below
	// (surfaced as an export option by the godot_webgpu addon); devices then
	// use the FP32 group everywhere, exactly the pre-FP16 behavior.
	const bool bake_fp16 = ProjectSettings::get_singleton()->get_setting("rendering/webgpu/bake_fp16_shader_variants", true);
	for (const String &source : p_stage_sources) {
		// These runtime paths have dedicated no-image-atomic / separate-pass variants.
		if (source.contains("#define SUBPASS") ||
				(source.contains("#define MODE_RENDER_SDF") && !source.contains("#define NO_IMAGE_ATOMICS")) ||
				(source.contains("emissive_only_map_buffer") && !source.contains("#define NO_IMAGE_ATOMICS"))) {
			return true;
		}
		if (source.contains("#define USE_MULTIVIEW")) {
			return true;
		}
		// Scene shaders under the standard binding layout: the loader requests
		// the core storage-buffer limit, so the web runtime always selects the
		// compact layout's groups (LightStorage::uses_compact_scene_bindings).
		if (source.contains("#define MAX_LIGHTMAP_TEXTURES") && !source.contains("#define SCENE_COMPACT_BINDINGS")) {
			return true;
		}
		// The reduced-lightmap-slot block only differs from the compact one in
		// its lightmap versions; every other variant in it would be a
		// duplicate, and they are the largest shaders in the pack.
		if (source.contains("#define SCENE_FLOOR_LIGHTMAPS") && !source.contains("#define USE_LIGHTMAP")) {
			return true;
		}
		if (!bake_fp16 && source.contains("#define EXPLICIT_FP16")) {
			return true;
		}
	}
	return false;
}

void ShaderBakerExportPluginPlatformWebGPU::prepare_stage_sources(Vector<String> &r_sources) const {
	for (int i = 0; i < r_sources.size(); i++) {
		String source = r_sources[i];
		// The host driver compiles the scene SPIR-V. Mark the compact scene layout for WebGPU-only shader paths.
		source = source.replace("#define SCENE_COMPACT_BINDINGS\n", "#define SCENE_COMPACT_BINDINGS\n#define WEBGPU_SCENE_BAKE\n");
		// FSR's half path also requires Int16, which shader-f16 does not provide.
		// Use AMD's complete FP32 algorithm under either runtime precision variant.
		source = source.replace("#define MODE_FSR_UPSCALE_NORMAL", "#define MODE_FSR_UPSCALE_FALLBACK");
		if (source.contains("#define FFX_FSR2_OPTION_HDR_COLOR_INPUT")) {
			// SPD has an exact shared-memory reduction for devices without quad operations.
			source = source.replace("#define FFX_FSR2_OPTION_HDR_COLOR_INPUT", "#define SPD_NO_WAVE_OPERATIONS\n#define FFX_FSR2_OPTION_HDR_COLOR_INPUT");
			source = source.replace("layout (set = 1, binding = FSR2_BIND_SRV_RECONSTRUCTED_PREV_NEAREST_DEPTH)        uniform utexture2D r_reconstructed_previous_nearest_depth;", "layout(set = 1, binding = FSR2_BIND_SRV_RECONSTRUCTED_PREV_NEAREST_DEPTH, std430) readonly buffer WebGPUReadDepth { uint r_reconstructed_previous_nearest_depth[]; };");
			source = source.replace("layout (set = 1, binding = FSR2_BIND_UAV_RECONSTRUCTED_PREV_NEAREST_DEPTH, r32ui) uniform uimage2D   rw_reconstructed_previous_nearest_depth;", "layout(set = 1, binding = FSR2_BIND_UAV_RECONSTRUCTED_PREV_NEAREST_DEPTH, std430) buffer WebGPUWriteDepth { uint rw_reconstructed_previous_nearest_depth[]; };");
			source = source.replace("layout (set = 1, binding = FSR2_BIND_UAV_SPD_GLOBAL_ATOMIC, r32ui)       coherent uniform uimage2D   rw_spd_global_atomic;", "layout(set = 1, binding = FSR2_BIND_UAV_SPD_GLOBAL_ATOMIC, std430) coherent buffer WebGPUCounter { uint rw_spd_global_atomic[]; };");
			source = source.replace("FSR2_BIND_UAV_UPSCALED_OUTPUT /* app controlled format */", "FSR2_BIND_UAV_UPSCALED_OUTPUT, rgba16f");
			source = source.replace("return uintBitsToFloat(texelFetch(r_reconstructed_previous_nearest_depth, iPxPos, 0).r);", "if (any(lessThan(iPxPos, ivec2(0))) || any(greaterThanEqual(iPxPos, MaxRenderSize()))) { return 0.0; } return uintBitsToFloat(r_reconstructed_previous_nearest_depth[iPxPos.y * MaxRenderSize().x + iPxPos.x]);");
			source = source.replace("imageAtomicMax(rw_reconstructed_previous_nearest_depth, iPxSample, uDepth);", "if (all(greaterThanEqual(iPxSample, ivec2(0))) && all(lessThan(iPxSample, MaxRenderSize()))) { atomicMax(rw_reconstructed_previous_nearest_depth[iPxSample.y * MaxRenderSize().x + iPxSample.x], uDepth); }");
			source = source.replace("imageAtomicMin(rw_reconstructed_previous_nearest_depth, iPxSample, uDepth);", "if (all(greaterThanEqual(iPxSample, ivec2(0))) && all(lessThan(iPxSample, MaxRenderSize()))) { atomicMin(rw_reconstructed_previous_nearest_depth[iPxSample.y * MaxRenderSize().x + iPxSample.x], uDepth); }");
			source = source.replace("imageStore(rw_reconstructed_previous_nearest_depth, iPxSample, uvec4(uValue, 0, 0, 0));", "if (all(greaterThanEqual(iPxSample, ivec2(0))) && all(lessThan(iPxSample, MaxRenderSize()))) { rw_reconstructed_previous_nearest_depth[iPxSample.y * MaxRenderSize().x + iPxSample.x] = uValue; }");
			source = source.replace("imageAtomicAdd(rw_spd_global_atomic, ivec2(0,0), 1)", "atomicAdd(rw_spd_global_atomic[0], 1u)");
			source = source.replace("imageStore(rw_spd_global_atomic, ivec2(0,0), uvec4(0));", "atomicExchange(rw_spd_global_atomic[0], 0u);");
			source = source.replace("#define FFX_HALF 1", "#define FFX_HALF 0");
			source = source.replace("uniform image2D    rw_auto_exposure;", "buffer WebGPUExposure { vec2 rw_auto_exposure; };");
			source = source.replace("FSR2_BIND_UAV_AUTO_EXPOSURE, rg32f", "FSR2_BIND_UAV_AUTO_EXPOSURE, std430");
			source = source.replace("uniform texture2D  r_auto_exposure;", "readonly buffer WebGPUReadExposure { vec2 r_auto_exposure; };");
			source = source.replace("binding = FSR2_BIND_SRV_AUTO_EXPOSURE)", "binding = FSR2_BIND_SRV_AUTO_EXPOSURE, std430)");
			source = source.replace("texelFetch(r_auto_exposure, FfxInt32x2(0, 0), 0).x", "r_auto_exposure.x");
			source = source.replace("imageLoad(rw_auto_exposure, ivec2(0,0)).xy", "rw_auto_exposure");
			source = source.replace("imageStore(rw_auto_exposure, ivec2(0,0), vec4(value, 0.0f, 0.0f));", "rw_auto_exposure = value;");

			source = source.replace("    SpdDownsampleMips_0_1(x, y, workGroupID, localInvocationIndex, mips, slice);\n\n    SpdDownsampleNextFour(x, y, workGroupID, localInvocationIndex, 2, mips, slice);\n\n    if (mips <= 6)\n        return;\n\n    if (SpdExitWorkgroup(numWorkGroups, localInvocationIndex, slice))\n        return;\n\n    SpdResetAtomicCounter(slice);", "    // WebGPU dispatch 1 writes the local six mips; dispatch 2 reads them.\n    // A command boundary supplies visibility across workgroups, which an\n    // atomic counter and workgroupBarrier cannot establish in WGSL.\n    if (numWorkGroups != 0u) {\n        SpdDownsampleMips_0_1(x, y, workGroupID, localInvocationIndex, mips, slice);\n        SpdDownsampleNextFour(x, y, workGroupID, localInvocationIndex, 2, mips, slice);\n        return;\n    }\n    if (mips <= 6) return;\n    if (localInvocationIndex == 0u) SpdResetAtomicCounter(slice);");
		}
		r_sources.write[i] = source;
	}
}
