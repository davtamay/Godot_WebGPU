/**************************************************************************/
/*  engine_splitter.cpp                                                   */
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

#include "engine_splitter.h"

#include "core/io/dir_access.h"
#include "core/io/file_access.h"
#include "core/os/os.h"
#include "core/templates/hash_map.h"
#include "core/templates/local_vector.h"

// A recording is a hash of the engine it was made with, then for each function
// a number that is zero when it never ran.
static constexpr int RECORDING_HEADER = 8;

static String _find_tool(const String &p_name) {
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

bool WebEngineSplitter::has_tools() {
	return !_find_tool("wasm-split").is_empty() && !_find_tool("wasm-dis").is_empty();
}

Error WebEngineSplitter::_run(const String &p_tool, const List<String> &p_arguments, String &r_error) {
	String output;
	int exit_code = -1;
	const Error error = OS::get_singleton()->execute(_find_tool(p_tool), p_arguments, &output, &exit_code, true);
	if (error != OK || exit_code != 0) {
		r_error = p_tool + ": " + output.strip_edges().left(500);
		return error != OK ? error : FAILED;
	}
	return OK;
}

Error WebEngineSplitter::instrument(const String &p_engine, const String &p_recorder, String &r_error) {
	return _run("wasm-split", { "--instrument", p_engine, "-o", p_recorder, "--profile-export=__write_profile", "-all" }, r_error);
}

Vector<String> WebEngineSplitter::find_recordings(const String &p_directory) {
	Vector<String> recordings;
	for (const String &file : DirAccess::get_files_at(p_directory)) {
		if (file.begins_with("web_engine") && file.get_extension() == "recording") {
			recordings.push_back(p_directory.path_join(file));
		}
	}
	return recordings;
}

Error WebEngineSplitter::_merge_recordings(const Vector<String> &p_recordings, Vector<uint8_t> &r_used, String &r_error) {
	for (const String &path : p_recordings) {
		const Vector<uint8_t> recording = FileAccess::get_file_as_bytes(path);
		if (recording.size() <= RECORDING_HEADER || recording.size() % 4 != 0) {
			r_error = vformat(TTR("%s is not an engine recording."), path.get_file());
			return ERR_INVALID_DATA;
		}
		if (r_used.is_empty()) {
			r_used = recording;
			continue;
		}
		if (recording.size() != r_used.size() || memcmp(recording.ptr(), r_used.ptr(), RECORDING_HEADER) != 0) {
			r_error = TTR("The recordings were made with different engine builds.");
			return ERR_INVALID_DATA;
		}
		uint8_t *used = r_used.ptrw();
		for (int64_t i = RECORDING_HEADER; i < recording.size(); i++) {
			used[i] |= recording[i];
		}
	}
	return OK;
}

// Another device takes other branches: everything the recorded functions can call
// directly comes along. Calls through a table (virtual methods, signals) still can
// miss, for which the loader is prepared.
Error WebEngineSplitter::_add_called_functions(const String &p_engine, Vector<uint8_t> &r_used, String &r_error) {
	const String text_path = OS::get_singleton()->get_temp_path().path_join(vformat("godot_engine_split_%d.wat", OS::get_singleton()->get_process_id()));
	Error error = _run("wasm-dis", { p_engine, "-all", "-o", text_path }, r_error);
	if (error != OK) {
		return error;
	}
	const Vector<uint8_t> text = FileAccess::get_file_as_bytes(text_path);
	DirAccess::remove_absolute(text_path);

	// Functions are numbered in the order they are defined in; their names are
	// numbers too unless the template kept its symbols.
	HashMap<String, uint32_t> index_of_name;
	LocalVector<LocalVector<String>> calls;
	const char *at = reinterpret_cast<const char *>(text.ptr());
	const char *end = at + text.size();
	while (at < end) {
		const char *line_end = static_cast<const char *>(memchr(at, '\n', end - at));
		line_end = line_end ? line_end : end;
		const char *c = at;
		while (c < line_end && *c == ' ') {
			c++;
		}
		const bool definition = c == at + 1 && line_end - c > 7 && memcmp(c, "(func $", 7) == 0;
		int name_offset = definition ? 7 : 0;
		if (!definition) {
			for (const char *call : { "(call $", "(return_call $" }) {
				const int length = strlen(call);
				if (line_end - c > length && memcmp(c, call, length) == 0) {
					name_offset = length;
				}
			}
		}
		if (name_offset != 0) {
			const char *name = c + name_offset;
			const char *name_end = name;
			while (name_end < line_end && *name_end != ' ' && *name_end != ')') {
				name_end++;
			}
			const String function = String::utf8(name, name_end - name);
			if (definition) {
				index_of_name.insert(function, calls.size());
				calls.push_back(LocalVector<String>());
			} else if (!calls.is_empty()) {
				calls[calls.size() - 1].push_back(function);
			}
		}
		at = line_end + 1;
	}
	const uint32_t count = (r_used.size() - RECORDING_HEADER) / 4;
	if (calls.size() != count) {
		r_error = TTR("The recording was made with another engine build. Record it again with ?recordengine.");
		return ERR_INVALID_DATA;
	}

	uint8_t *used = r_used.ptrw() + RECORDING_HEADER;
	LocalVector<uint32_t> pending;
	for (uint32_t i = 0; i < count; i++) {
		if (used[i * 4] || used[i * 4 + 1] || used[i * 4 + 2] || used[i * 4 + 3]) {
			used[i * 4] = 1;
			pending.push_back(i);
		}
	}
	while (!pending.is_empty()) {
		const uint32_t function = pending[pending.size() - 1];
		pending.resize(pending.size() - 1);
		for (const String &name : calls[function]) {
			const uint32_t *called = index_of_name.getptr(name); // Imports are not in it.
			if (called && !used[*called * 4]) {
				used[*called * 4] = 1;
				pending.push_back(*called);
			}
		}
	}
	return OK;
}

Error WebEngineSplitter::split(const String &p_engine, const String &p_rest, const Vector<String> &p_recordings, String &r_error) {
	Vector<uint8_t> used;
	Error error = _merge_recordings(p_recordings, used, r_error);
	if (error != OK) {
		return error;
	}
	error = _add_called_functions(p_engine, used, r_error);
	if (error != OK) {
		return error;
	}
	const String base = OS::get_singleton()->get_temp_path().path_join(vformat("godot_engine_split_%d", OS::get_singleton()->get_process_id()));
	const String profile = base + ".prof";
	const String first = base + ".wasm";
	{
		Ref<FileAccess> f = FileAccess::open(profile, FileAccess::WRITE);
		ERR_FAIL_COND_V(f.is_null(), ERR_FILE_CANT_WRITE);
		f->store_buffer(used);
	}
	// Without placeholders a function of the rest is an empty table slot, and calling
	// it early traps. With them the first part would import a JavaScript function
	// for each.
	error = _run("wasm-split", { p_engine, "--profile=" + profile, "-o1", first, "-o2", p_rest, "--export-prefix=%", "--import-namespace=primary", "--no-placeholders", "-all" }, r_error);
	DirAccess::remove_absolute(profile);
	if (error == OK) {
		// Both parts exist now: replace the whole engine.
		error = DirAccess::copy_absolute(first, p_engine);
	}
	DirAccess::remove_absolute(first);
	return error;
}
