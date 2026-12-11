/**************************************************************************/
/*  web_main.cpp                                                          */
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

#include "display_server_web.h"
#include "godot_js.h"
#include "os_web.h"

#include "core/config/engine.h"
#include "core/io/resource_loader.h"
#include "core/math/math_funcs.h"
#include "core/object/class_db.h"
#include "core/os/main_loop.h"
#include "core/os/os.h"
#include "core/profiling/profiling.h"
#include "core/templates/sort_array.h"
#include "main/main.h"
#include "platform/web/api/javascript_bridge_singleton.h"

#ifdef TOOLS_ENABLED
#include "core/io/file_access.h"
#include "editor/editor_debugger_server_messageport.h"
#include "editor/editor_node.h"
#include "scene/main/scene_tree.h"
#include "scene/main/window.h" // SceneTree only forward declares it.
#endif

#include <emscripten/emscripten.h>

#include <cstdlib>

static OS_Web *os = nullptr;
#ifndef PROXY_TO_PTHREAD_ENABLED
static uint64_t target_ticks = 0;
// Display refresh period as the browser delivers animation callbacks: the
// median interval between callbacks over the last window, so delayed or
// bunched callbacks don't move it (0 until known).
static uint64_t refresh_usec = 0;
static const int REFRESH_WINDOW = 120;
static uint64_t refresh_window[REFRESH_WINDOW];
static int refresh_window_count = 0;
static uint64_t last_callback_ticks = 0;
// When the last frame actually ran.
static uint64_t last_frame_ticks = 0;
#endif

static bool main_started = false;
// ?recordclasses on the page URL (see ClassDB::start_recording_instantiated).
static bool record_classes = false;
static int recorded_class_count = 0;
static bool shutdown_complete = false;

void exit_callback() {
	if (!shutdown_complete) {
		return; // Still waiting.
	}
	if (main_started) {
		Main::cleanup();
		main_started = false;
	}
	int exit_code = OS_Web::get_singleton()->get_exit_code();
	delete os; // We used a normal new, so it needs a normal delete.
	os = nullptr;
	godot_cleanup_profiler();
	emscripten_force_exit(exit_code); // Exit runtime.
}

void cleanup_after_sync() {
	shutdown_complete = true;
}

// A display refresh that lands just before the frame target still counts as on
// time. Without this, callback jitter of a fraction of a millisecond skips the
// refresh, so a 30 FPS limit on a 60 Hz display alternates 50 ms and 16 ms
// frames instead of pacing evenly. The target itself still advances by exactly
// one interval, so the average rate stays at the limit.
#ifndef PROXY_TO_PTHREAD_ENABLED
static const uint64_t FRAME_PACING_TOLERANCE_USEC = 2000;
#endif

void main_loop_callback() {
#ifndef PROXY_TO_PTHREAD_ENABLED
	uint64_t current_ticks = os->get_ticks_usec();
	if (last_callback_ticks > 0) {
		refresh_window[refresh_window_count++] = current_ticks - last_callback_ticks;
		if (refresh_window_count == REFRESH_WINDOW) {
			SortArray<uint64_t> sorter;
			sorter.sort(refresh_window, REFRESH_WINDOW);
			refresh_usec = refresh_window[REFRESH_WINDOW / 2];
			refresh_window_count = 0;
		}
	}
	last_callback_ticks = current_ticks;

	// When the frame limit is about a whole number of display refreshes
	// (30 FPS on a 60 Hz or 120 Hz display), time each frame from when the
	// previous frame actually ran, with half a refresh of slack, instead of
	// from a target that advances by one interval per frame. With a target,
	// a late frame is followed by a catch-up frame on the next refresh,
	// which refills the GPU queue faster than the GPU drains it, and the
	// browser then holds the page for several refreshes. Timing from the
	// last frame (rather than counting refreshes) also stays correct when
	// the browser switches refresh rate.
	int max_fps = Engine::get_singleton()->get_max_fps();
	uint64_t paced_tolerance = 0;
	if (max_fps > 0 && refresh_usec > 0) {
		const int64_t interval = 1000000 / max_fps;
		const int64_t refresh = (int64_t)refresh_usec;
		// The fewest refreshes that still respect the limit (a little slack
		// for timer jitter), used only when that doesn't slow the game by
		// more than a quarter; otherwise the time-based limit below applies.
		const int64_t n = (interval - refresh / 16 + refresh - 1) / refresh;
		if (n >= 1 && n <= 8 && n * refresh * 4 <= interval * 5) {
			paced_tolerance = MIN(refresh_usec / 2, (uint64_t)4000);
		}
	}
#endif

	bool force_draw = DisplayServerWeb::get_singleton()->check_size_force_redraw();
	if (force_draw) {
		Main::force_redraw();
#ifndef PROXY_TO_PTHREAD_ENABLED
	} else if (paced_tolerance > 0) {
		if (current_ticks + paced_tolerance < last_frame_ticks + (uint64_t)(1000000 / max_fps)) {
			return; // Skip frame.
		}
	} else if (current_ticks + FRAME_PACING_TOLERANCE_USEC < target_ticks) {
		return; // Skip frame.
#endif
	}

#ifndef PROXY_TO_PTHREAD_ENABLED
	last_frame_ticks = current_ticks;
	if (max_fps > 0) {
		// A tolerated early callback has current_ticks < target_ticks. Check
		// ordering before subtracting unsigned timestamps so it keeps cadence.
		if (current_ticks > target_ticks && current_ticks - target_ticks > 1000000) {
			// When the window loses focus, we stop getting updates and accumulate delay.
			// For this reason, if the difference is too big, we reset target ticks to the current ticks.
			target_ticks = current_ticks;
		}
		target_ticks += (uint64_t)(1000000 / max_fps);
	}
#endif

	if (record_classes && (Engine::get_singleton()->get_frames_drawn() % 60) == 0) {
		// The page reads window.__godotRecordedClasses for the keep list
		// (res://build_profile_keep.txt), as it does __godotWebGPUPipelineKeys.
		const PackedStringArray names = ClassDB::get_instantiated_classes();
		if (names.size() != recorded_class_count) {
			recorded_class_count = names.size();
			JavaScriptBridge::get_singleton()->eval("window.__godotRecordedClasses = '" + String("\\n").join(names) + "';", true);
		}
	}

	if (os->main_loop_iterate()) {
		emscripten_cancel_main_loop(); // Cancel current loop and set the cleanup one.
		emscripten_set_main_loop(exit_callback, -1, false);
		godot_js_os_finish_async(cleanup_after_sync);
	}
}

void print_web_header() {
	// Emscripten.
	char *emscripten_version_char = godot_js_emscripten_get_version();
	String emscripten_version = vformat("Emscripten %s", emscripten_version_char);
	// `free()` is used here because it's not memory that was allocated by Godot.
	free(emscripten_version_char);

	// Build features.
	String thread_support = OS::get_singleton()->has_feature("threads")
			? "multi-threaded"
			: "single-threaded";
	String extensions_support = OS::get_singleton()->has_feature("web_extensions")
			? "GDExtension support"
			: "no GDExtension support";

	Vector<String> build_configuration = { emscripten_version, thread_support, extensions_support };
	print_line(vformat("Build configuration: %s.", String(", ").join(build_configuration)));
}

/// When calling main, it is assumed FS is setup and synced.
extern EMSCRIPTEN_KEEPALIVE int godot_web_main(int argc, char *argv[]) {
	godot_init_profiler();

	os = new OS_Web();

#ifdef TOOLS_ENABLED
	EditorNode::add_init_callback(&EditorDebuggerServerMessagePort::initialize);
#endif

	// We must override main when testing is enabled
	TEST_MAIN_OVERRIDE

	Error err = Main::setup(argv[0], argc - 1, &argv[1]);

	// Proper shutdown in case of setup failure.
	if (err != OK) {
		// Will only exit after sync.
		emscripten_set_main_loop(exit_callback, -1, false);
		godot_js_os_finish_async(cleanup_after_sync);
		if (err == ERR_HELP) { // Returned by --help and --version, so success.
			return EXIT_SUCCESS;
		}
		return EXIT_FAILURE;
	}

	print_web_header();

	main_started = true;

	// Ease up compatibility.
	ResourceLoader::set_abort_on_missing_resources(false);

	if (JavaScriptBridge::get_singleton() && bool(JavaScriptBridge::get_singleton()->eval("new URLSearchParams(location.search).has('recordclasses')", true))) {
		record_classes = true;
		ClassDB::start_recording_instantiated();
		print_line("Recording the classes this session creates (?recordclasses); read window.__godotRecordedClasses.");
	}

	int ret = Main::start();
	os->set_exit_code(ret);
	os->get_main_loop()->initialize();
#ifdef TOOLS_ENABLED
	if (Engine::get_singleton()->is_project_manager_hint() && FileAccess::exists("/tmp/preload.zip")) {
		PackedStringArray ps;
		ps.push_back("/tmp/preload.zip");
		SceneTree::get_singleton()->get_root()->emit_signal(SNAME("files_dropped"), ps);
	}
#endif
	emscripten_set_main_loop(main_loop_callback, -1, false);
	// Immediately run the first iteration.
	// We are inside an animation frame, we want to immediately draw on the newly setup canvas.
	main_loop_callback();

	return os->get_exit_code();
}
