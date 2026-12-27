#!/usr/bin/env python3
"""Execute the driver's upload of a persistently mapped buffer.

The compiled bodies come from the driver. A fake GPU buffer receives only the
spans they write, so a change that is not uploaded, or one that is written past
the end, shows up as a difference.
"""
from pathlib import Path
import os
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
source = (ROOT / 'drivers/webgpu/rendering_device_driver_webgpu.cpp').read_text()


def body(begin, end):
    start = source.index(begin)
    return source[start:source.index(end, start)]


bodies = body('// True when the 64 bytes at p_a and p_b differ anywhere.', '// Whether every byte is zero')
bodies += body('void RenderingDeviceDriverWebGPU::_flush_dynamic_buffer(', 'void RenderingDeviceDriverWebGPU::buffer_flush(BufferID')

fixture = r'''
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <random>
#include <vector>
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define memalloc malloc
using WGPUBuffer = std::vector<uint8_t> *;
struct RenderingDeviceDriverWebGPU {
    struct BufferInfo {
        WGPUBuffer buffer = nullptr;
        uint64_t size = 0;
        bool dirty = false;
        uint8_t *shadow = nullptr;
        uint8_t *last_upload = nullptr;
    };
    bool use_diff_flush = true;
    bool use_zero_skip = true;
    uint32_t writes = 0;
    uint64_t written = 0;
    void _counted_write_buffer(WGPUBuffer p_buffer, uint64_t p_offset, const void *p_data, uint64_t p_size) {
        // What wgpuQueueWriteBuffer validates.
        assert(p_size > 0 && p_offset % 4 == 0 && p_size % 4 == 0 && p_offset + p_size <= p_buffer->size());
        memcpy(p_buffer->data() + p_offset, p_data, p_size);
        writes++;
        written += p_size;
    }
    void _flush_dynamic_buffer(BufferInfo *p_buffer, uint64_t p_offset = 0, uint64_t p_size = UINT64_MAX);
};
''' + bodies + r'''
struct Mapped {
    RenderingDeviceDriverWebGPU driver;
    RenderingDeviceDriverWebGPU::BufferInfo info;
    std::vector<uint8_t> gpu, shadow;
    explicit Mapped(uint64_t p_size) :
            gpu(p_size), shadow(p_size) {
        info.buffer = &gpu;
        info.shadow = shadow.data();
        info.size = p_size;
    }
    ~Mapped() { free(info.last_upload); }
    void flush(uint64_t p_offset = 0, uint64_t p_size = UINT64_MAX) {
        driver.writes = 0;
        driver.written = 0;
        info.dirty = true;
        driver._flush_dynamic_buffer(&info, p_offset, p_size);
        assert(!info.dirty);
        assert(gpu == shadow);
    }
};

int main() {
    {
        // The first flush uploads what is not zero, wherever it is.
        Mapped m(1 << 16);
        m.shadow[40000] = 1;
        m.flush(0, 64);
        assert(m.driver.writes == 1 && m.driver.written == 64);
        m.flush();
        assert(m.driver.writes == 0);
        // Far apart: a write each. Close together: one for both.
        m.shadow[0] = m.shadow[65535] = 2;
        m.flush();
        assert(m.driver.writes == 2 && m.driver.written == 128);
        m.shadow[1000] = m.shadow[2000] = 3;
        m.flush();
        assert(m.driver.writes == 1 && m.driver.written < 1200);
        for (uint8_t &byte : m.shadow) {
            byte++;
        }
        m.flush();
        assert(m.driver.writes == 1 && m.driver.written == m.gpu.size());
    }
    std::mt19937 random(7);
    for (uint32_t round = 0; round < 3000; round++) {
        Mapped m((1 + random() % 3000) * 4);
        m.driver.use_diff_flush = random() % 8 != 0;
        m.driver.use_zero_skip = random() % 8 != 0;
        const uint64_t size = m.shadow.size();
        for (uint32_t frame = 0; frame < 6; frame++) {
            const uint64_t from = random() % size;
            const uint64_t count = 1 + random() % (size - from);
            for (uint32_t change = random() % 12; change > 0; change--) {
                m.shadow[from + random() % count] = uint8_t(random());
            }
            if (random() % 3 == 0) {
                m.flush();
            } else {
                m.flush(from, count);
            }
        }
    }
    puts("Dynamic buffers: every change is uploaded, distant ones on their own, nothing past the end");
}
'''
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory) / 'test.cpp'
    path.write_text(fixture)
    executable = Path(directory) / 'test'
    subprocess.run([os.environ.get('CXX', 'g++'), '-std=c++17', '-Wall', '-Wextra', '-Werror', str(path), '-o', str(executable)], check=True)
    subprocess.run([str(executable)], check=True)
