#!/usr/bin/env python3
"""Compile the web callback's actual pacing gate against a deterministic clock.

The fixture replaces browser/engine services, not the pacing calculations. It
checks scheduling decisions; physical browser presentation requires device tests.
"""
from pathlib import Path
import os
import subprocess
import tempfile

source = (Path(__file__).resolve().parents[2] / 'platform/web/web_main.cpp').read_text()
state = source[source.index('static OS_Web *os'):source.index('static bool main_started')]
tolerance = source[source.index('#ifndef PROXY_TO_PTHREAD_ENABLED\nstatic const uint64_t FRAME_PACING_TOLERANCE_USEC'):source.index('void main_loop_callback()')]
gate = source[source.index('void main_loop_callback()'):source.index('\tif (record_classes &&')]

fixture = r'''
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <vector>
#define MIN std::min
#define MAX std::max
template<class T> struct SortArray { void sort(T *p, int n) { std::sort(p, p+n); } };
uint64_t clock_usec = 0;
int frames = 0, forced = 0, fps_limit = 0;
bool resize_requested = false;
struct OS_Web { uint64_t get_ticks_usec() { return clock_usec; } };
struct Engine {
    static Engine *get_singleton() { static Engine engine; return &engine; }
    int get_max_fps() { return fps_limit; }
};
struct DisplayServerWeb {
    static DisplayServerWeb *get_singleton() { static DisplayServerWeb display; return &display; }
    bool check_size_force_redraw() { return resize_requested; }
};
struct Main { static void force_redraw() { forced++; } };
'''

checks = r'''
void tick(uint64_t now) { clock_usec=now; main_loop_callback(); }
#ifndef PROXY_TO_PTHREAD_ENABLED
static void _auto_pace_ab_publish(int, bool, int, double, double, double, int, double) {}
void reset(int fps) {
    frames=forced=0; resize_requested=false; fps_limit=fps;
    target_ticks=refresh_usec=last_frame_ticks=last_callback_ticks=0;
    refresh_window_count=0;
    auto_pace_enabled=true; auto_pace=1; auto_pace_refresh_usec=0; auto_pace_count=0;
    auto_pace_probe_from=0; auto_pace_steady_since=0; auto_pace_probe_wait_usec=AUTO_PACE_PROBE_WAIT_MIN_USEC;
}
// A GPU that needs p_gpu_usec per frame on a 60 Hz display. The browser
// delivers a callback each refresh unless two frames are already queued, and a
// frame reaches the screen at the first refresh after its GPU work ends.
// Returns the intervals between frames on screen from p_from_s on. From
// p_switch_s (when set) the GPU needs p_gpu_after_usec instead.
std::vector<int> gpu_bound(bool p_auto, int p_fps, uint64_t p_gpu_usec, double p_seconds, double p_from_s, uint64_t p_gpu_after_usec=0, double p_switch_s=0) {
    reset(p_fps);
    auto_pace_enabled=p_auto;
    const uint64_t vsync=16667;
    std::vector<uint64_t> queue;
    uint64_t shown_last=0;
    std::vector<int> shown;
    for (uint64_t t=vsync; t<(uint64_t)(p_seconds*1e6); t+=vsync) {
        while (!queue.empty() && queue.front()<=t) {
            const uint64_t shown_at=(queue.front()+vsync-1)/vsync*vsync;
            if (shown_last && shown_at>=(uint64_t)(p_from_s*1e6)) shown.push_back(int((shown_at-shown_last+vsync/2)/vsync));
            shown_last=shown_at;
            queue.erase(queue.begin());
        }
        if (queue.size()>=2) continue;
        const int before=frames;
        tick(t);
        const uint64_t cost=(p_switch_s>0 && t>=(uint64_t)(p_switch_s*1e6)) ? p_gpu_after_usec : p_gpu_usec;
        if (frames>before) queue.push_back(std::max(t, queue.empty() ? t : queue.back())+cost);
    }
    return shown;
}
int share(const std::vector<int> &p_shown, int p_refreshes) {
    int n=0;
    for (int v : p_shown) n+=v==p_refreshes;
    return int(100.0*n/p_shown.size());
}
void describe(const char *p_label, const std::vector<int> &p_shown) {
    printf("%s: %d frames shown, 1 refresh %d%%, 2 refreshes %d%%, 3 refreshes %d%%, pace %d, changes %d\n",
            p_label, int(p_shown.size()), share(p_shown, 1), share(p_shown, 2), share(p_shown, 3), auto_pace, auto_pace_changes);
    fflush(stdout);
}
void steady_rate(int refresh_hz, int fps) {
    reset(fps);
    // Allow the native median estimator to learn from real callback intervals.
    for(int i=1;i<=240;i++) tick(uint64_t(i)*1000000/refresh_hz);
    const int before=frames;
    for(int i=241;i<=240+refresh_hz*4;i++) tick(uint64_t(i)*1000000/refresh_hz);
    assert(frames-before==fps*4);
}
#endif
int main() {
#ifndef PROXY_TO_PTHREAD_ENABLED
    // Opt-in: off unless the page asks for it.
    assert(!auto_pace_enabled);
#endif
    OS_Web device; os=&device;
#ifdef PROXY_TO_PTHREAD_ENABLED
    fps_limit=30;
    for(int i=0;i<20;i++) tick(i*1000);
    assert(frames==20); // Threaded scheduling belongs to Emscripten.
    resize_requested=true; tick(20000); assert(forced==1);
#else
    reset(60); target_ticks=100000;
    tick(98000); // An early callback exactly within the 2 ms tolerance.
    assert(frames==1);
    assert(target_ticks==116666); // Preserve cadence, do not treat wraparound as a pause.
    tick(114665); assert(frames==1); // One microsecond outside tolerance.
    tick(114666); assert(frames==2); assert(target_ticks==133332);

    reset(60); target_ticks=100000;
    tick(1100000); assert(target_ticks==116666); // Exactly one second is not a reset.
    reset(60); target_ticks=100000;
    tick(1100001); assert(target_ticks==1116667); // A real long pause rebases the target.

    reset(60); target_ticks=100000; resize_requested=true;
    tick(50000); assert(frames==1 && forced==1);
    assert(target_ticks==116666); // Forced redraw must not spuriously trigger pause recovery.

    steady_rate(60,30); steady_rate(120,30); steady_rate(120,60);
    steady_rate(60,45); // Non-integral refresh ratio uses target-based pacing.
    reset(0);
    for(int i=1;i<=240;i++) tick(uint64_t(i)*1000000/120);
    assert(frames==240);

    reset(30); refresh_usec=16666; last_frame_ticks=100000; target_ticks=133333;
    tick(116666); assert(frames==0);
    tick(133332); assert(frames==1);
    tick(150000); assert(frames==1); // No immediate catch-up frame.

    // Automatic pacing. A GPU that keeps up is never paced.
    for (int fps : {0, 60}) assert(share(gpu_bound(true, fps, 12000, 20, 2), 1)==100);
    // A GPU needing 28 ms on a 60 Hz display: unpaced frames reach the screen
    // after one refresh, then two, unevenly; paced, every second refresh, with
    // one short probe for a faster rate in the window measured (it engages
    // about 3 s in: 2 s to learn the refresh rate, then one 60-frame window).
    for (int fps : {0, 60}) {
        const std::vector<int> unpaced=gpu_bound(false, fps, 28000, 20, 2);
        describe(fps ? "28 ms GPU, limit 60, unpaced" : "28 ms GPU, no limit, unpaced", unpaced);
        assert(share(unpaced, 2)<70 && share(unpaced, 1)>20);
        const std::vector<int> paced=gpu_bound(true, fps, 28000, 20, 5);
        describe(fps ? "28 ms GPU, limit 60, automatic pacing" : "28 ms GPU, no limit, automatic pacing", paced);
        assert(share(paced, 2)>=90);
    }
    // Recovery: the GPU speeds up (28 ms, then 12 ms from 10 s); a probe for
    // a faster rate finds room within its first wait and the pace steps back.
    {
        const std::vector<int> recovered=gpu_bound(true, 0, 28000, 40, 30, 12000, 10);
        describe("28 ms then 12 ms GPU, automatic pacing", recovered);
        assert(auto_pace==1 && share(recovered, 1)==100);
    }
    // Off (the default).
    {
        const std::vector<int> off=gpu_bound(false, 0, 28000, 10, 2);
        assert(auto_pace==1 && share(off, 2)<70);
    }
#endif
}
'''

with tempfile.TemporaryDirectory(prefix='godot-web-frame-pacing-') as directory:
    root = Path(directory).resolve()
    assert root.parent == Path(tempfile.gettempdir()).resolve()
    assert root.name.startswith('godot-web-frame-pacing-')
    cpp = root / 'test.cpp'
    cpp.write_text(fixture + state + tolerance + gate + '\nframes++;\n}\n' + checks)
    env = dict(os.environ)
    for threaded in [False, True]:
        binary = root / ('test-threaded' if threaded else 'test-single')
        if os.name == 'nt':
            from SCons.Environment import Environment
            compiler = Environment(tools=['msvc', 'mslink'], TARGET_ARCH='amd64')
            env.update(compiler['ENV'])
            binary = binary.with_suffix('.exe')
            command = [compiler.WhereIs('cl'), '/nologo', '/EHsc', '/std:c++17', str(cpp), '/Fe' + str(binary)]
            if threaded:
                command.append('/DPROXY_TO_PTHREAD_ENABLED')
        else:
            command = [os.environ.get('CXX', 'c++'), '-std=c++17', str(cpp), '-o', str(binary)]
            if threaded:
                command.append('-DPROXY_TO_PTHREAD_ENABLED')
        subprocess.run(command, cwd=root, env=env, check=True)
        subprocess.run([str(binary)], cwd=root, check=True)
print('PASS: web pacing early/late callbacks, pause recovery, resize, refresh ratios, unlimited and threaded gates')
