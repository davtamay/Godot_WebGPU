"""Exercise the native viewport control path with no browser or frame tracer."""
import os
from pathlib import Path
import subprocess
import tempfile


root = Path(__file__).resolve().parents[2]
renderer = root / "servers/rendering"
source = (renderer / "renderer_viewport.cpp").read_text(encoding="utf8")
header = (renderer / "renderer_viewport.h").read_text(encoding="utf8")
driver = (root / "drivers/webgpu/rendering_device_driver_webgpu.h").read_text(encoding="utf8")


def method(name):
    start = source.index(name)
    return source[start:source.index("\n}", start) + 2]


draw = method("void RendererViewport::_draw_viewport(")
capture = "if (p_viewport->measure_render_time || _uses_dynamic_scaling_3d(p_viewport)) {"
assert draw.count(capture) == 2
blocks = [capture + part[:part.index("\n\t}") + 3] for part in draw.split(capture)[1:]]
capability = next(line for line in driver.splitlines() if "bool supports_timestamp_queries()" in line)
fields = header[header.index("uint64_t time_cpu_begin;"):header.index("RID shadow_atlas;")]
fixture = r"""
#include "servers/rendering/dynamic_resolution_controller.h"
#include <cassert>
#include <cstdio>
#include <string>
#include <string_view>
#define ERR_FAIL_NULL(x) assert(x)
#define GLOBAL_GET_CACHED(type, name) type(project(name))
#define MIN(a, b) std::min(a, b)
#define MAX(a, b) std::max(a, b)
#define CLAMP(a, b, c) std::clamp(a, b, c)
#define print_verbose(...)
using String = std::string;
#define itos std::to_string
struct RID { int get_id() const { return 1; } };
struct Rect2i {};
struct Size2i {};
struct RenderSceneBuffers {};
template<class T> struct Ref {
    bool valid = true;
    bool is_valid() const { return valid; }
    void unref() { valid = false; }
};
namespace DisplayServerEnums { constexpr int INVALID_WINDOW_ID = -1; }
static bool enabled = false, adaptive = true;
double project(std::string_view p_name) {
    if (p_name == "rendering/scaling_3d/dynamic_resolution") return enabled;
    if (p_name == "rendering/scaling_3d/dynamic_resolution_adaptive") return adaptive;
    if (p_name == "rendering/scaling_3d/dynamic_resolution_headroom") return 0.15;
    if (p_name == "rendering/scaling_3d/dynamic_resolution_min_scale") return 0.7;
    assert(p_name == "rendering/scaling_3d/dynamic_resolution_target_fps");
    return 60;
}
struct RenderingDeviceDriverWebGPU {
    bool device_has_timestamp_query = false;
""" + capability + r"""
};
struct Harness {
    bool present = true;
    std::string driver_name = "webgpu";
    int cap = 0, captures = 0;
    uint64_t now = 0;
    RenderingDeviceDriverWebGPU driver;
    static Harness *get_singleton() { static Harness h; return &h; }
    RenderingDeviceDriverWebGPU *get_device_driver() { return present ? &driver : nullptr; }
    std::string get_current_rendering_driver_name() { return driver_name; }
    int get_max_fps() { return cap; }
    uint64_t get_ticks_usec() { return now; }
    void render_target_set_render_region(RID, Rect2i) {}
    void capture_timestamp(const String &s) {
        assert(s == (captures % 2 ? "vp_end_1" : "vp_begin_1"));
        captures++;
    }
};
using Engine = Harness;
using OS = Harness;
using RD = Harness;
namespace RSG { auto *utilities = Harness::get_singleton(); auto *texture_storage = utilities; }
struct RendererViewport {
    struct Viewport {
        int viewport_to_screen = 0, view_count = 1;
        bool use_xr = false, disable_3d = false, measure_render_time = false;
        RID self, render_target;
        float scaling_3d_scale = 1.0;
        Ref<RenderSceneBuffers> render_buffers;
""" + fields + r"""
    } viewport{};
    struct { Viewport *vp; Viewport *get_or_null(RID) { return vp; } } viewport_owner{&viewport};
    struct { RID rid; RID &operator[](const String &) { return rid; } } timestamp_vp_map;
    bool _uses_dynamic_scaling_3d(const Viewport *) const;
    void _update_dynamic_scaling_3d(Viewport *);
    void viewport_set_use_xr(RID, bool);
    void _configure_3d_render_buffers(Viewport *vp) {
        vp->render_buffers_factor = vp->dynamic_scaling_3d_factor;
    }
    void frame() {
        Viewport *p_viewport = &viewport;
        auto &h = *RSG::utilities;
        h.now += h.cap == 30 ? 33333 : 16667;
        _update_dynamic_scaling_3d(p_viewport);
""" + blocks[0] + blocks[1] + r"""
        viewport.time_gpu_begin = h.now * 1000;
        viewport.time_gpu_end = viewport.time_gpu_begin + 18000000;
        viewport.time_cpu_begin = h.now;
        viewport.time_cpu_end = h.now + 2500;
    }
};
""" + method("bool RendererViewport::_uses_dynamic_scaling_3d(") + "\n" + method(
    "void RendererViewport::_update_dynamic_scaling_3d(") + "\n" + method("void RendererViewport::viewport_set_use_xr(") + r"""
// Replay the same load function through the real viewport methods, including
// the two startup draws. Synthetic timings exercise policy, not hardware speed.
#ifdef WEBGPU_ENABLED
static void replay(int policy, int scenario) {
    RendererViewport test;
    auto &v = test.viewport;
    auto &h = *RSG::utilities;
    h = Harness();
    enabled = policy != 0;
    adaptive = policy == 2;
    h.cap = scenario == 3 ? 30 : 60;
    h.driver.device_has_timestamp_query = scenario != 4;
    DynamicResolutionController::set_refresh_interval_usec(16667);
    const uint64_t period = h.cap == 30 ? 33333 : 16667;
    const int steps = 20 * h.cap;
    int changes = 0, reduced = 0, over = 0;
    int first = -1, recovered = -1;
    uint64_t gpu_clock = 1000000;
    for (int i = -2; i < steps; i++) {
        const bool busy = i >= 2*h.cap && i < 10*h.cap;
        const uint64_t cpu = scenario == 1 && busy ? 23700 : 2400;
        const float prev = v.dynamic_scaling_3d_factor;
        int pixel_cost = 4400;
        if (busy && scenario != 2) pixel_cost = scenario == 1 ? 7600 : 16000;
        const uint64_t gpu = 4000 + uint64_t(pixel_cost * prev * prev);
        uint64_t gap = std::max(period, std::max(cpu,gpu));
        if (scenario == 2 && i == 170) gap = 356480;
        if (scenario == 1 && busy) gap = 24700;
        h.now += gap;
        gpu_clock += gap*1000;
        v.time_gpu_begin = gpu_clock;
        v.time_gpu_end = h.driver.device_has_timestamp_query ? gpu_clock + gpu*1000 : 0;
        v.time_cpu_begin = h.now;
        v.time_cpu_end = h.now + cpu;
        test._update_dynamic_scaling_3d(&v);
        if (i < 0) continue;
        const float next = v.dynamic_scaling_3d_factor;
        assert(next == 1.0f || next == 0.7f);
        if (prev < 1.0f) reduced++;
        if (gpu > period) over++;
        if (prev != next) {
            changes++;
            if (first < 0) first = i;
            if (next == 1) recovered = i;
        }
    }
    if (!enabled || scenario == 2 || scenario == 4) assert(!changes && !reduced);
    if (adaptive && (scenario == 1 || scenario == 3)) assert(!changes && !reduced);
    if (policy && scenario == 0) assert(changes == 2 && first > 0 && recovered > first && reduced && over < 480);
    if (policy == 1 && (scenario == 1 || scenario == 3)) assert(reduced);
    printf("REPLAY %d %d %d %d %d %d %d %d\n", scenario, policy, steps, changes, first, recovered, reduced, over);
}
#endif
int main() {
#ifdef WEBGPU_ENABLED
    for (int scenario=0; scenario!=5; scenario++) {
        for (int policy=0; policy!=3; policy++) replay(policy, scenario);
    }
    *RSG::utilities = Harness();
    enabled = false;
    adaptive = true;
    DynamicResolutionController::set_refresh_interval_usec(0);
#endif
    RendererViewport test;
    auto &v = test.viewport;
    auto &h = *RSG::utilities;
    test.frame(); // Default off.
    enabled = true;
    test.frame(); // Unsupported query feature.
    h.driver.device_has_timestamp_query = true;
    h.driver_name = "opengl3";
    test.frame();
    h.driver_name = "webgpu";
    h.present = false;
    test.frame();
    h.present = true;
    v.viewport_to_screen = -1;
    test.frame();
    v.viewport_to_screen = 0;
    v.disable_3d = true;
    test.frame();
    v.disable_3d = false;
    assert(!h.captures && v.dynamic_scaling_3d_warm == 0);
#ifdef WEBGPU_ENABLED
    h.cap = 30;
    test.frame();
    assert(v.render_buffers_factor == 0.7f);
    for (int i = 0; i < 120; ++i) test.frame();
    assert(h.captures == 242 && v.render_buffers_factor == 1 && !v.measure_render_time);
    h.cap = 60;
    for (int i = 0; i < 120; ++i) test.frame();
    assert(v.render_buffers_factor == 0.7f);
    test.viewport_set_use_xr({}, true);
    assert(v.render_buffers_factor == 1 && !test._uses_dynamic_scaling_3d(&v));
    assert(!v.dynamic_scaling_3d_controller.active() && !v.dynamic_scaling_3d_warm);
    test.viewport_set_use_xr({}, false);
    assert(v.render_buffers_factor == 1 && test._uses_dynamic_scaling_3d(&v));
    test.frame();
    test.frame();
    assert(v.render_buffers_factor == 1 && !v.dynamic_scaling_3d_controller.active());
#else
    test.frame();
    assert(!h.captures && v.render_buffers_factor == 1);
#endif
    adaptive = false;
    assert(test._uses_dynamic_scaling_3d(&v)); // Original dynamic policy still available.
    puts("PASS viewport opt-in, no-trace timestamp capture, capability and fallback gates");
}
"""

with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / "test.cpp"
    path.write_text(fixture, encoding="utf8")
    binary = Path(directory) / ("test.exe" if os.name == "nt" else "test")
    for flags in (["-DWEBGPU_ENABLED", "-DRD_ENABLED"], []):
        cxx = os.environ.get("CXX", "c++")
        if Path(cxx).name.lower() in ("cl", "cl.exe"):
            cmd = [cxx, "/nologo", "/EHsc", "/std:c++17", "/O2", "/utf-8", "/DWEB_ENABLED", *flags,
                   "/I" + str(root), str(path), "/Fe:" + str(binary)]
        else:
            cmd = [cxx, "-std=c++17", "-O2", "-DWEB_ENABLED", *flags, "-I", str(root), str(path), "-o", str(binary)]
        subprocess.run(cmd, cwd=directory, check=True)
        subprocess.run([str(binary)], cwd=directory, check=True)
