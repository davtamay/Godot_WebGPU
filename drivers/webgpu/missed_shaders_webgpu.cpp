/**************************************************************************/
/*  missed_shaders_webgpu.cpp                                             */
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

#include "missed_shaders_webgpu.h"

#ifdef WEBGPU_MISSED_SHADERS_ENABLED

#include "core/config/project_settings.h"
#include "core/io/file_access.h"
#include "core/io/json.h"
#include "core/os/mutex.h"
#include "core/os/os.h"
#include "core/templates/hash_set.h"
#include "core/templates/safe_refcount.h"
#include "core/version.h"

extern "C" {
// Adds entries to the page's list of missed shaders (JSON, see flush()).
void godot_js_webgpu_add_missed_shaders(const char *p_json);
}

namespace WebGPUMissedShaders {

// The exporter reads the same file (ShaderBakerExportPluginPlatformWebGPU).
static const char *MISSED_SHADERS_PATH = "res://webgpu_shaders.missed";

static thread_local const Source *current_source = nullptr;

static Mutex mutex;
static HashSet<String> listed;
static HashSet<String> reported;
static Array queued;
static SafeFlag has_queued;

SourceScope::SourceScope(const String &p_code, const String &p_path) :
		source{ p_code, p_path }, previous(current_source) {
	current_source = &source;
}

SourceScope::~SourceScope() {
	current_source = previous;
}

Source get_current_source() {
	return current_source != nullptr ? *current_source : Source();
}

// Materials made in code have no file name. Their render modes are the part of
// the code that a developer recognizes.
static String _describe(const Source &p_source) {
	if (!p_source.path.is_empty()) {
		return vformat("used by %s", p_source.path);
	}
	const int start = p_source.code.find("render_mode ");
	const int end = start < 0 ? -1 : p_source.code.find_char(';', start);
	if (end < 0) {
		return "of a material made in code";
	}
	return vformat("of a material made in code (%s)", p_source.code.substr(start, end - start));
}

void report(const String &p_shader_name, const Source &p_source, bool p_is_compiled) {
	const String renderer = OS::get_singleton()->get_current_rendering_method();
	{
		MutexLock lock(mutex);
		const String key = p_shader_name + "\n" + p_source.code;
		if (!listed.has(key) && !p_source.code.is_empty()) {
			listed.insert(key);
			Dictionary entry;
			entry["renderer"] = renderer;
			entry["path"] = p_source.path;
			entry["code"] = p_source.code;
			queued.push_back(entry);
			has_queued.set();
		}

		if (reported.has(key)) {
			return; // Another group of variants of the same shader.
		}
		if (!p_is_compiled) {
			reported.insert(key);
		}
	}

	if (p_is_compiled) {
		print_verbose(vformat("Shader '%s' %s is missing from the baked shader cache and is compiled now (renderer: %s). It was added to this page's list of missed shaders.", p_shader_name, _describe(p_source), renderer));
		return;
	}

	if (p_source.code.is_empty()) {
		ERR_PRINT(vformat("Shader '%s' is missing from the baked shader cache and cannot be compiled at runtime. It is one of the engine's own, so check that the project was exported with the renderer that is running (%s).", p_shader_name, renderer));
	} else {
		ERR_PRINT(vformat("Shader '%s' %s is missing from the baked shader cache and cannot be compiled at runtime (renderer: %s). It was added to this page's list of missed shaders.", p_shader_name, _describe(p_source), renderer));
	}
}

void flush() {
	if (!has_queued.is_set()) {
		return;
	}

	Dictionary message;
	{
		MutexLock lock(mutex);
		message["shaders"] = queued;
		queued = Array();
		has_queued.clear();
	}
	message["engine"] = GODOT_VERSION_HASH;
	message["project"] = GLOBAL_GET("application/config/name");

	// A new list has to hold what the shipped one fixed, or those shaders
	// would be missing again after the next export.
	static bool shipped_list_sent = false;
	if (!shipped_list_sent) {
		shipped_list_sent = true;
		if (FileAccess::exists(MISSED_SHADERS_PATH)) {
			message["shipped"] = FileAccess::get_file_as_string(MISSED_SHADERS_PATH);
		}
	}
	godot_js_webgpu_add_missed_shaders(JSON::stringify(message).utf8().get_data());
}

} // namespace WebGPUMissedShaders

#endif // WEBGPU_MISSED_SHADERS_ENABLED
