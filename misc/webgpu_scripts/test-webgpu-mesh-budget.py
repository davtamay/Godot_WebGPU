#!/usr/bin/env python3
"""Exercise the actual loader admission gate with deterministic render ticks and timeouts."""
import os
from pathlib import Path
import subprocess
import tempfile

driver = Path(__file__).resolve().parents[2] / "drivers/webgpu"
source = (driver / "mesh_budget_webgpu.h").read_text().replace("#pragma once", "")
stub = r"""
#include <cstdint>
#include <cassert>
static int waits = 0, wakes = 0, mode = 0;
static bool browser = false;
bool emscripten_is_main_runtime_thread(){ return browser; }
void emscripten_futex_wait(void *, uint32_t, double);
void emscripten_futex_wake(void *, int){ ++wakes; }
"""
fixture = r"""
using namespace WebGPUMeshBudget;
void emscripten_futex_wait(void *, uint32_t val, double ms) {
    assert(val == state.load() && (val & WAITER) && ms == 18);
    ++waits;
    if(mode == 1) advance(true);
    if(mode == 2) advance(false);
    if(mode == 3){ advance(true); acquire(20000000); }
}
int main() {
    acquire(4000000); assert(state == 0);
    advance(true);
    browser = true; acquire(4000000); browser = false;
    assert(state == GENERATION);
    for(int i=0; i<16; i++) acquire(0);
    assert(waits == 0);
    mode = 1; acquire(128 * 1024);
    assert(waits == 1 && wakes == 1 && state == 2*GENERATION+2);
    advance(true);
    acquire(UINT64_MAX);
    assert(state == 3*GENERATION+UNITS);
    mode = 0; acquire(1);
    assert(waits == 2 && (state & BYPASS));
    for(int i=0;i<5000;i++) acquire(UINT64_MAX);
    assert(waits == 2);
    advance(true);
    acquire(UINT64_MAX);
    mode = 3; acquire(1);
    assert(waits == 3);
    mode = 2; acquire(2);
    assert(state == 0 && waits == 4);
    state = 0xffff0000u; advance(true);
    assert(state == GENERATION);
}
"""
with tempfile.TemporaryDirectory() as directory:
    cpp = Path(directory) / "budget.cpp"
    binary = cpp.with_suffix(".exe" if os.name == "nt" else "")
    source = source.replace("#include <emscripten/threading.h>", stub)
    cpp.write_text("#define __EMSCRIPTEN_PTHREADS__ 1\n" + source + fixture)
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++17", "-O2", str(cpp), "-o", str(binary)], check=True)
    subprocess.run([str(binary)], check=True)
print("PASS mesh admission, browser bypass, timeout escape, wake, competing workers, exit and wrap")
