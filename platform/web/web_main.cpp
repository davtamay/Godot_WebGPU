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
#include "core/io/json.h"
#include "core/io/resource_loader.h"
#include "core/math/math_funcs.h"
#include "core/object/callable_mp.h"
#include "core/object/class_db.h"
#include "core/os/main_loop.h"
#include "core/os/os.h"
#include "core/profiling/profiling.h"
#include "core/templates/sort_array.h"
#include "main/main.h"
#include "platform/web/api/javascript_bridge_singleton.h"
#include "scene/main/node.h"
#include "scene/main/scene_tree.h"
#include "servers/rendering/dynamic_resolution_controller.h"

#ifdef WEBGPU_ENABLED
#include "drivers/webgpu/file_access_streamed_webgpu.h"
#include "drivers/webgpu/first_images_webgpu.h"
#include "drivers/webgpu/frame_trace_webgpu.h"
#include "drivers/webgpu/large_textures_webgpu.h"
#include "drivers/webgpu/mesh_budget_webgpu.h"
#include "scene/main/window.h"
#include "servers/rendering/rendering_device.h"
#include "servers/rendering/rendering_server.h"

static bool trace_gpu = false;
#if defined(__EMSCRIPTEN_PTHREADS__) && !defined(PROXY_TO_PTHREAD_ENABLED)
static bool pace_meshes = false;
extern "C" int godot_js_webgpu_mesh_pacing();
#endif
extern "C" {
int godot_js_webgpu_trace_mode(int p_webgpu);
void godot_js_webgpu_trace_frame(double p_start, double p_end, double p_gpu, const double *p_fields);
int godot_js_webgpu_is_streaming_pack();
}
#endif

#ifdef TOOLS_ENABLED
#include "core/io/file_access.h"
#include "editor/editor_debugger_server_messageport.h"
#include "editor/editor_node.h"
#include "scene/main/window.h" // SceneTree only forward declares it.
#endif

#include <emscripten/emscripten.h>

#include <cstdlib>

static OS_Web *os = nullptr;
#ifndef PROXY_TO_PTHREAD_ENABLED
static uint64_t target_ticks = 0;
// Display refresh period as the browser delivers animation callbacks: the
// lower quartile of the intervals between callbacks over the last window.
// Callbacks are never early, but a busy page makes most of them late, which
// would drag a median up to the frame time (0 until known).
static uint64_t refresh_usec = 0;
static const int REFRESH_WINDOW = 120;
static uint64_t refresh_window[REFRESH_WINDOW];
static int refresh_window_count = 0;
static uint64_t last_callback_ticks = 0;
// When the last frame actually ran.
static uint64_t last_frame_ticks = 0;

// Automatic pacing. When the GPU can't finish a frame within the refreshes
// the frame limit allows (one, with no limit or a limit at the refresh rate),
// the loop still runs a frame whenever the browser offers a callback, so
// frames reach the screen after one refresh, then three, then two: uneven
// motion even at a decent average. The loop then runs a frame every Nth
// refresh instead (30 FPS on a 60 Hz display rather than an uneven 30-55),
// and periodically tries one refresh fewer to step back up. It never paces
// faster than the project's frame limit. Off unless ?autopace=1 (or
// ?autopaceab) is on the page URL: on a Galaxy S25 it halved a steady 57 FPS
// for 10 s or more after each passing hitch, and Chrome slows its callbacks
// while the GPU is behind, so the refresh estimate is not reliable there.
static bool auto_pace_enabled = false;
// Display refreshes per frame; 1 is unpaced.
static int auto_pace = 1;
static uint64_t auto_pace_refresh_usec = 0;
static const int AUTO_PACE_WINDOW = 60;
static uint64_t auto_pace_intervals[AUTO_PACE_WINDOW];
static int auto_pace_count = 0;
// While trying one refresh fewer: the pace to return to if that fails.
static int auto_pace_probe_from = 0;
static uint64_t auto_pace_steady_since = 0;
static uint64_t auto_pace_probe_wait_usec = 10000000;
static const uint64_t AUTO_PACE_PROBE_WAIT_MIN_USEC = 10000000;
static const uint64_t AUTO_PACE_PROBE_WAIT_MAX_USEC = 80000000;
static int auto_pace_changes = 0;
static const uint64_t AUTO_PACE_MAX_REFRESH_USEC = 21000;

// ?autopaceab[=seconds]: measure the frame cadence with automatic pacing off
// and on in alternating blocks (8 s unless given), 16 in all; the first
// quarter of each block is not counted. Each block is published to
// window.__godotFramePacing and logged for the test page.
static bool auto_pace_ab = false;
static int auto_pace_ab_block = -1;
static uint64_t auto_pace_ab_block_start = 0;
static const int AUTO_PACE_AB_BLOCKS = 16;
static const bool AUTO_PACE_AB_ORDER[8] = { false, true, true, false, true, false, false, true };
static uint64_t auto_pace_ab_block_usec = 8000000;
static const int AUTO_PACE_AB_MAX_FRAMES = 2048;
static uint32_t auto_pace_ab_intervals[AUTO_PACE_AB_MAX_FRAMES];
static int auto_pace_ab_frames = 0;
static uint64_t auto_pace_ab_measure_usec = 0;
static uint64_t auto_pace_ab_pace_sum = 0;

static bool _auto_pace_active() {
	if (!auto_pace_enabled) {
		return false;
	}
	if (auto_pace_ab && auto_pace_ab_block >= 0 && auto_pace_ab_block < AUTO_PACE_AB_BLOCKS) {
		return AUTO_PACE_AB_ORDER[auto_pace_ab_block % 8];
	}
	return true;
}

static void _auto_pace_set(int p_pace) {
	if (p_pace != auto_pace) {
		auto_pace = p_pace;
		auto_pace_changes++;
	}
}

// Called with the interval since the previous frame, for every frame the
// automatic pacing could have timed. p_floor is the refreshes per frame the
// project's frame limit asks for.
static void _auto_pace_observe(uint64_t p_interval, uint64_t p_now, int p_floor) {
	const uint64_t refresh = refresh_usec;
	if (auto_pace < p_floor) {
		_auto_pace_set(p_floor);
		auto_pace_probe_from = 0;
		auto_pace_count = 0;
		auto_pace_steady_since = p_now;
		return;
	}
	if (auto_pace_refresh_usec == 0 || refresh * 5 > auto_pace_refresh_usec * 6 || refresh * 6 < auto_pace_refresh_usec * 5) {
		// First measurement, or the browser changed refresh rate: a pace in
		// refreshes no longer means the same frame time, so start over.
		auto_pace_refresh_usec = refresh;
		_auto_pace_set(p_floor);
		auto_pace_probe_from = 0;
		auto_pace_count = 0;
		auto_pace_steady_since = p_now;
		return;
	}
	auto_pace_intervals[auto_pace_count++] = p_interval;
	if (auto_pace_count < AUTO_PACE_WINDOW) {
		return;
	}
	auto_pace_count = 0;

	// A frame is late when it reached the screen more than half a refresh
	// after its slot.
	int late = 0;
	for (int i = 0; i < AUTO_PACE_WINDOW; i++) {
		if (auto_pace_intervals[i] * 2 > (uint64_t)(2 * auto_pace + 1) * refresh) {
			late++;
		}
	}
	const int late_percent = late * 100 / AUTO_PACE_WINDOW;

	if (auto_pace_probe_from > 0) {
		// The window just measured ran at one refresh fewer.
		if (late_percent > 15) {
			_auto_pace_set(auto_pace_probe_from);
			auto_pace_probe_wait_usec = MIN(auto_pace_probe_wait_usec * 2, AUTO_PACE_PROBE_WAIT_MAX_USEC);
		} else {
			auto_pace_probe_wait_usec = AUTO_PACE_PROBE_WAIT_MIN_USEC;
		}
		auto_pace_probe_from = 0;
		auto_pace_steady_since = p_now;
		return;
	}

	// Never pace below 20 FPS: past that, an uneven rate reads better than a
	// slow even one.
	const int max_pace = MAX(1, (int)(50000 / refresh));
	if (late_percent > 30) {
		if (auto_pace < max_pace) {
			_auto_pace_set(auto_pace + 1);
		}
		auto_pace_steady_since = p_now;
	} else if (late_percent > 5) {
		auto_pace_steady_since = p_now;
	} else if (auto_pace > p_floor && p_now - auto_pace_steady_since >= auto_pace_probe_wait_usec) {
		auto_pace_probe_from = auto_pace;
		_auto_pace_set(auto_pace - 1);
	}
}

static void _auto_pace_ab_publish(int p_block, bool p_auto, int p_frames, double p_fps, double p_p95_ms, double p_max_ms, int p_over_50, double p_mean_pace);

static void _auto_pace_ab_frame(uint64_t p_interval, uint64_t p_now, int p_pace) {
	if (auto_pace_ab_block < 0) {
		auto_pace_ab_block = 0;
		auto_pace_ab_block_start = p_now;
		return;
	}
	if (auto_pace_ab_block >= AUTO_PACE_AB_BLOCKS) {
		return;
	}
	const uint64_t elapsed = p_now - auto_pace_ab_block_start;
	if (elapsed < auto_pace_ab_block_usec) {
		if (elapsed * 4 >= auto_pace_ab_block_usec && auto_pace_ab_frames < AUTO_PACE_AB_MAX_FRAMES) {
			auto_pace_ab_intervals[auto_pace_ab_frames++] = (uint32_t)MIN(p_interval, (uint64_t)UINT32_MAX);
			auto_pace_ab_measure_usec += p_interval;
			auto_pace_ab_pace_sum += p_pace;
		}
		return;
	}

	// Block finished: publish it.
	const int frames = auto_pace_ab_frames;
	uint32_t p95 = 0;
	uint32_t max_interval = 0;
	int over_50 = 0;
	if (frames > 0) {
		SortArray<uint32_t> sorter;
		sorter.sort(auto_pace_ab_intervals, frames);
		p95 = auto_pace_ab_intervals[MIN(frames - 1, frames * 95 / 100)];
		max_interval = auto_pace_ab_intervals[frames - 1];
		for (int i = 0; i < frames; i++) {
			if (auto_pace_ab_intervals[i] > 50000) {
				over_50++;
			}
		}
	}
	const double fps = auto_pace_ab_measure_usec > 0 ? frames * 1000000.0 / auto_pace_ab_measure_usec : 0.0;
	const double mean_pace = frames > 0 ? (double)auto_pace_ab_pace_sum / frames : 0.0;
	_auto_pace_ab_publish(auto_pace_ab_block, AUTO_PACE_AB_ORDER[auto_pace_ab_block % 8], frames, fps, p95 / 1000.0, max_interval / 1000.0, over_50, mean_pace);
	auto_pace_ab_block++;
	auto_pace_ab_block_start = p_now;
	auto_pace_ab_frames = 0;
	auto_pace_ab_measure_usec = 0;
	auto_pace_ab_pace_sum = 0;
}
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
			refresh_usec = refresh_window[REFRESH_WINDOW / 4];
			DynamicResolutionController::set_refresh_interval_usec(refresh_usec);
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
	uint64_t paced_interval = 0;
	uint64_t paced_tolerance = 0;
	// Refreshes per frame the frame limit asks for, when it is a whole number
	// of refreshes (1 with no limit); 0 when the time-based limit applies.
	int limit_pace = 0;
	// Refreshes per frame actually applied, for ?autopaceab (0 = time-based).
	int applied_pace = 0;
	// Displays refresh at 48 Hz or faster. A longer estimate means callbacks
	// are late because the page itself is busy, and pacing on it would only
	// slow the game further.
	const bool refresh_known = refresh_usec > 0 && refresh_usec <= AUTO_PACE_MAX_REFRESH_USEC;
	if (max_fps <= 0 && refresh_known) {
		limit_pace = 1;
	} else if (max_fps > 0 && refresh_known) {
		const int64_t interval = 1000000 / max_fps;
		const int64_t refresh = (int64_t)refresh_usec;
		// The fewest refreshes that still respect the limit (a little slack
		// for timer jitter), used only when that doesn't slow the game by
		// more than a quarter; otherwise the time-based limit below applies.
		const int64_t n = (interval - refresh / 16 + refresh - 1) / refresh;
		if (n >= 1 && n <= 8 && n * refresh * 4 <= interval * 5) {
			limit_pace = (int)n;
			paced_interval = (uint64_t)interval;
			paced_tolerance = MIN(refresh_usec / 2, (uint64_t)4000);
		}
	}
	applied_pace = limit_pace;
	if (limit_pace > 0 && auto_pace > limit_pace && _auto_pace_active()) {
		paced_interval = (uint64_t)auto_pace * refresh_usec;
		paced_tolerance = MIN(refresh_usec / 2, (uint64_t)4000);
		applied_pace = auto_pace;
	}
#endif

	bool force_draw = DisplayServerWeb::get_singleton()->check_size_force_redraw();
	if (force_draw) {
		Main::force_redraw();
#ifndef PROXY_TO_PTHREAD_ENABLED
	} else if (paced_interval > 0) {
		if (current_ticks + paced_tolerance < last_frame_ticks + paced_interval) {
			return; // Skip frame.
		}
	} else if (current_ticks + FRAME_PACING_TOLERANCE_USEC < target_ticks) {
		return; // Skip frame.
#endif
	}

#ifndef PROXY_TO_PTHREAD_ENABLED
	if (last_frame_ticks > 0 && !force_draw) {
		const uint64_t frame_interval = current_ticks - last_frame_ticks;
		// Long gaps (hidden tab, loading) say nothing about rendering cost.
		if (frame_interval < 250000) {
			if (auto_pace_ab) {
				_auto_pace_ab_frame(frame_interval, current_ticks, applied_pace);
			}
			if (limit_pace > 0 && _auto_pace_active()) {
				_auto_pace_observe(frame_interval, current_ticks, limit_pace);
			}
		}
	}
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

#ifdef WEBGPU_ENABLED
	const double trace_start = WebGPUFrameTrace::enabled ? emscripten_get_now() : 0;
#endif
	const bool quit = os->main_loop_iterate();
#if defined(WEBGPU_ENABLED) && defined(__EMSCRIPTEN_PTHREADS__) && !defined(PROXY_TO_PTHREAD_ENABLED)
	if (pace_meshes) {
		WebGPUMeshBudget::advance(!quit && Engine::get_singleton()->get_frames_drawn() >= 8);
	}
#endif
#ifdef WEBGPU_ENABLED
	if (WebGPUFrameTrace::enabled) {
		double gpu_ms = 0;
		if (!quit && trace_gpu && SceneTree::get_singleton() && SceneTree::get_singleton()->get_root()) {
			// This is the last resolved viewport sample. Do not stall for a current timestamp.
			gpu_ms = RenderingServer::get_singleton()->viewport_get_measured_render_time_gpu(SceneTree::get_singleton()->get_root()->get_viewport_rid());
		}
		static_assert(WebGPUFrameTrace::NUM_FIELDS == 15);
		godot_js_webgpu_trace_frame(trace_start, emscripten_get_now(), gpu_ms, WebGPUFrameTrace::sample);
		for (double &value : WebGPUFrameTrace::sample) {
			value = 0;
		}
	}
#endif
	if (quit) {
		emscripten_cancel_main_loop(); // Cancel current loop and set the cleanup one.
		emscripten_set_main_loop(exit_callback, -1, false);
		godot_js_os_finish_async(cleanup_after_sync);
	}
}

static void _auto_pace_ab_publish(int p_block, bool p_auto, int p_frames, double p_fps, double p_p95_ms, double p_max_ms, int p_over_50, double p_mean_pace) {
#ifndef PROXY_TO_PTHREAD_ENABLED
	const String record = vformat("{block:%d,auto:%s,frames:%d,fps:%.2f,p95_ms:%.2f,max_ms:%.2f,over_50:%d,mean_pace:%.2f,refresh_ms:%.3f,pace_changes:%d}",
			p_block, p_auto ? "true" : "false", p_frames, p_fps, p_p95_ms, p_max_ms, p_over_50, p_mean_pace, refresh_usec / 1000.0, auto_pace_changes);
	if (JavaScriptBridge::get_singleton()) {
		// Logged from JavaScript rather than print_line: a page that observes
		// this one wraps console.log after the engine has bound its own copy.
		JavaScriptBridge::get_singleton()->eval("(function (r) { (window.__godotFramePacing = window.__godotFramePacing || []).push(r); console.log('Frame pacing block ' + JSON.stringify(r)); })(" + record + ");", true);
	}
#endif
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

// The page reads window.__godotRecordedScenes (?recordclasses): the scene files
// this session put into the tree. Loading a scene is not enough to be listed.
static void _record_scene(Node *p_node) {
	static PackedStringArray scenes;
	const String path = p_node->get_scene_file_path();
	if (!path.is_empty() && !scenes.has(path)) {
		scenes.push_back(path);
		JavaScriptBridge::get_singleton()->eval("window.__godotRecordedScenes = " + JSON::stringify(scenes) + ";", true);
	}
}

// Loads the project and starts its main loop.
static void start_main() {
	int ret = Main::start();
	os->set_exit_code(ret);
	if (record_classes && SceneTree::get_singleton()) {
		// Before initialize(), which puts the main scene into the tree.
		SceneTree::get_singleton()->connect(SNAME("node_added"), callable_mp_static(&_record_scene));
	}
	os->get_main_loop()->initialize();
#ifdef WEBGPU_ENABLED
	if (trace_gpu && SceneTree::get_singleton() && SceneTree::get_singleton()->get_root()) {
		RenderingServer::get_singleton()->viewport_set_measure_render_time(SceneTree::get_singleton()->get_root()->get_viewport_rid(), true);
	}
#endif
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
}

#ifdef WEBGPU_ENABLED
// The engine started with the first part of the project's pack (see
// preloadStreamed in preloader.js), or with the first part of itself (see
// split_engine.js), and loads the project once all of it arrived.
static void wait_for_pack_callback() {
	if (godot_js_webgpu_is_streaming_pack()) {
		return;
	}
	emscripten_cancel_main_loop();
	if (RenderingDevice::get_singleton()) {
		WebGPUFirstImages::start();
	}
	start_main();
}
#endif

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

#if defined(WEBGPU_ENABLED) && !defined(PROXY_TO_PTHREAD_ENABLED)
	const int trace_mode = godot_js_webgpu_trace_mode(os->get_current_rendering_driver_name() == "webgpu");
	WebGPUFrameTrace::enabled = trace_mode != 0;
	trace_gpu = trace_mode == 2;
#ifdef __EMSCRIPTEN_PTHREADS__
	pace_meshes = os->get_current_rendering_driver_name() == "webgpu" && godot_js_webgpu_mesh_pacing();
#endif
#endif

	main_started = true;

	// Ease up compatibility.
	ResourceLoader::set_abort_on_missing_resources(false);

	if (JavaScriptBridge::get_singleton() && bool(JavaScriptBridge::get_singleton()->eval("new URLSearchParams(location.search).has('recordclasses')", true))) {
		record_classes = true;
		ClassDB::start_recording_instantiated();
		print_line("Recording the classes this session creates (?recordclasses); read window.__godotRecordedClasses.");
	}

#ifndef PROXY_TO_PTHREAD_ENABLED
	if (JavaScriptBridge::get_singleton()) {
		if (String(JavaScriptBridge::get_singleton()->eval("new URLSearchParams(location.search).get('autopace') || ''", true)) == "1") {
			auto_pace_enabled = true;
			print_line("Automatic frame pacing is on (?autopace=1).");
		}
		const String ab = JavaScriptBridge::get_singleton()->eval("(function () { const p = new URLSearchParams(location.search); return p.has('autopaceab') ? (p.get('autopaceab') || '8') : ''; })()", true);
		if (!ab.is_empty()) {
			auto_pace_enabled = true;
			auto_pace_ab = true;
			auto_pace_ab_block_usec = (uint64_t)(CLAMP(ab.to_float(), 2.0, 60.0) * 1000000.0);
			print_line(vformat("Measuring frame pacing off and on in alternating %.1f s blocks (?autopaceab); read window.__godotFramePacing.", auto_pace_ab_block_usec / 1000000.0));
		}
	}
#endif

#ifdef WEBGPU_ENABLED
	if (godot_js_webgpu_is_streaming_pack()) {
		for (int i = 1; i + 1 < argc; i++) {
			if (String(argv[i]) == "--main-pack") {
				FileAccessStreamedWebGPU::start(argv[i + 1]);
				WebGPULargeTextures::start();
			}
		}
		emscripten_set_main_loop(wait_for_pack_callback, -1, false);
		return EXIT_SUCCESS;
	}
#endif
	start_main();

	return os->get_exit_code();
}
