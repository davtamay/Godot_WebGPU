#!/usr/bin/env python3
"""Execute the driver's push-constant ring overflow handling.

The compiled bodies come from the driver (or from SOURCE when given, so the
pre-fix driver can be checked as a negative control). When a frame runs out of
ring slots, a dispatch whose shader reads push constants must be skipped: it
would otherwise reuse the previous slot (another dispatch's constants), which
on WebGPU made the SDFGI GI pass trace NaN rays and hang the GPU.
"""
from pathlib import Path
import os
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
source = Path(sys.argv[1]).read_text() if len(sys.argv) > 1 else (ROOT / 'drivers/webgpu/rendering_device_driver_webgpu.cpp').read_text()

def body(signature, until):
    begin = source.index(signature)
    return source[begin:source.index(until, begin)]

bodies = body('void RenderingDeviceDriverWebGPU::command_bind_push_constants(', 'void RenderingDeviceDriverWebGPU::_push_constant_mark_dirty(')
bodies += body('void RenderingDeviceDriverWebGPU::command_compute_dispatch(CommandBufferID', 'void RenderingDeviceDriverWebGPU::command_compute_dispatch_indirect(')
has_lost = '_push_constants_lost(const CommandBufferInfo' in source
if has_lost:
    bodies += body('bool RenderingDeviceDriverWebGPU::_push_constants_lost(', 'void RenderingDeviceDriverWebGPU::begin_segment(')

fixture = r'''
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstring>
#define unlikely(x) (x)
#define likely(x) (x)
#define ERR_FAIL_COND(c) do { if (c) return; } while (0)
#define ERR_FAIL_NULL(p) do { if (!(p)) return; } while (0)
#define ERR_PRINT(m) do { } while (0)
#define vformat(...) 0
template<class T> struct VectorView {
    const T *p; uint32_t n;
    uint32_t size() const { return n; }
    const T *ptr() const { return p; }
    const T &operator[](uint32_t i) const { return p[i]; }
};
using WGPUComputePassEncoder = void *;
int dispatches = 0;
void wgpuComputePassEncoderDispatchWorkgroups(WGPUComputePassEncoder, uint32_t, uint32_t, uint32_t) { dispatches++; }
struct RenderingDeviceDriverWebGPU {
    static const uint32_t PUSH_CONSTANT_SLOT_SIZE = 256;
    static const uint32_t PUSH_CONSTANT_RING_MAX_SIZE = 32 * 1024 * 1024;
    struct ShaderID { uint64_t id; };
    struct CommandBufferID { uint64_t id; };
    struct ShaderInfo { uint32_t push_constant_size = 0; };
    struct CommandBufferInfo {
        WGPUComputePassEncoder compute_pass_encoder = (void *)1;
        const ShaderInfo *current_shader = nullptr;
        uint32_t push_constant_offset = 0;
        bool push_constant_lost = false;
        bool push_constant_dirty = false;
    };
    uint8_t ring[512] = {};
    uint8_t *push_constant_shadow = ring;
    uint32_t push_constant_used = 0;
    uint32_t push_constant_capacity = 512; // Two slots.
    bool push_constant_grow_pending = false;
    bool push_constant_overflow_reported = false;
    bool use_push_constant_diff = true;
    void _push_constant_mark_dirty(uint32_t, uint32_t) {}
    void _flush_bind_groups(CommandBufferInfo *) {}
    void command_bind_push_constants(CommandBufferID, ShaderID, uint32_t, VectorView<uint32_t>);
    void command_compute_dispatch(CommandBufferID, uint32_t, uint32_t, uint32_t);
    bool _push_constants_lost(const CommandBufferInfo *) const;
};
using CommandBufferID = RenderingDeviceDriverWebGPU::CommandBufferID;
using ShaderID = RenderingDeviceDriverWebGPU::ShaderID;
using CommandBufferInfo = RenderingDeviceDriverWebGPU::CommandBufferInfo;
HAS_LOST_STUB
BODIES
int main() {
    RenderingDeviceDriverWebGPU driver;
    CommandBufferInfo cb;
    RenderingDeviceDriverWebGPU::ShaderInfo reads{16}, plain{0};
    CommandBufferID id{(uint64_t)&cb};
    uint32_t data[4] = {1, 2, 3, 4};
    VectorView<uint32_t> view{data, 4};
    cb.current_shader = &reads;
    for (int i = 0; i < 2; i++) {
        driver.command_bind_push_constants(id, {}, 0, view);
        driver.command_compute_dispatch(id, 1, 1, 1);
    }
    assert(dispatches == 2 && cb.push_constant_offset == 256);
    // Third set of constants does not fit: the dispatch must not run with slot 256.
    driver.command_bind_push_constants(id, {}, 0, view);
    assert(driver.push_constant_grow_pending);
    driver.command_compute_dispatch(id, 1, 1, 1);
    if (dispatches != 2) { std::printf("dispatch ran with another dispatch's push constants\n"); return 1; }
    // A shader that reads no push constants is unaffected.
    cb.current_shader = &plain;
    driver.command_compute_dispatch(id, 1, 1, 1);
    assert(dispatches == 3);
    // Room again (next frame): constants bind and dispatches run.
    driver.push_constant_used = 0;
    cb.current_shader = &reads;
    driver.command_bind_push_constants(id, {}, 0, view);
    driver.command_compute_dispatch(id, 1, 1, 1);
    assert(dispatches == 4 && cb.push_constant_offset == 0);
    std::printf("Push constant overflow: skipped stale-constant dispatch, plain shaders and next frame unaffected\n");
    return 0;
}
'''
stub = '' if has_lost else 'bool RenderingDeviceDriverWebGPU::_push_constants_lost(const CommandBufferInfo *) const { return false; }'
fixture = fixture.replace('HAS_LOST_STUB', stub).replace('BODIES', bodies)
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    cpp, binary = root / 'test.cpp', root / ('test.exe' if os.name == 'nt' else 'test')
    cpp.write_text(fixture)
    env = dict(os.environ)
    if os.name == 'nt':
        from SCons.Environment import Environment
        compiler = Environment(tools=['msvc', 'mslink'], TARGET_ARCH='amd64')
        env.update(compiler['ENV'])
        command = [compiler.WhereIs('cl'), '/nologo', '/EHsc', '/std:c++17', str(cpp), '/Fe' + str(binary)]
    else:
        command = [os.environ.get('CXX', 'c++'), '-std=c++17', str(cpp), '-o', str(binary)]
    subprocess.run(command, cwd=root, env=env, check=True, stdout=subprocess.DEVNULL)
    sys.exit(subprocess.run([str(binary)], cwd=root).returncode)
