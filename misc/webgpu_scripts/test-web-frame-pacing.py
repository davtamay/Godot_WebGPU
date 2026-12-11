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
#include <vector>
#define MIN std::min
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
void reset(int fps) {
    frames=forced=0; resize_requested=false; fps_limit=fps;
    target_ticks=refresh_usec=last_frame_ticks=last_callback_ticks=0;
    refresh_window_count=0;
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
