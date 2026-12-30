#!/usr/bin/env python3
"""Compare production staging batches with a sort-all, merge-at-submit reference."""
import os
from pathlib import Path
import subprocess
import tempfile

driver = Path(__file__).resolve().parents[2] / "drivers/webgpu"
header = (driver / "rendering_device_driver_webgpu.h").read_text(encoding="utf-8")
source = (driver / "rendering_device_driver_webgpu.cpp").read_text(encoding="utf-8")


def extract(text, start, end):
    first = text.index(start)
    return text[first:text.index(end, first)]


fixture = r"""
#include <algorithm>
#include <array>
#include <cassert>
#include <cstdint>
#include <cstdio>
#include <random>
#include <tuple>
#include <vector>
#define _FORCE_INLINE_ inline
#define MIN std::min
#define MAX std::max
template<class T> struct LocalVector : std::vector<T> {
    unsigned sorts = 0;
    template<class Order> void sort_custom() {
        ++sorts;
        std::sort(this->begin(), this->end(), Order());
    }
    void remove_at_unordered(uint32_t i) {
        (*this)[i] = this->back();
        this->pop_back();
    }
    bool is_empty() const { return this->empty(); }
};
using Range = std::tuple<unsigned, uint64_t, uint64_t>;
constexpr unsigned SIZE = 1024 * 1024;
struct BufferInfo { unsigned buffer; uint8_t *shadow; };
struct RenderingDeviceDriverWebGPU {
    bool use_write_batching = true;
    std::vector<Range> calls;
    std::array<BufferInfo, 3> buffers;
    void _counted_write_buffer(unsigned id, uint64_t begin, const void *src, uint64_t bytes) {
        assert(id < buffers.size() && bytes && begin + bytes <= SIZE);
        assert((bytes | begin) % 4 == 0 && src == buffers[id].shadow + begin);
        calls.emplace_back(id, begin, begin + bytes);
    }
    void retire(BufferInfo *freed) {
""" + extract(source, "for (uint32_t i = pending_shadow_writes.size();", "\n\t}\n\tBufferInfo *buffer =") + """
    }
""" + extract(header, "struct PendingShadowWrite {", "HashMap<uint32_t, WGPUBuffer> constant_tile_buffers") + """
};
""" + extract(source, "void RenderingDeviceDriverWebGPU::_upload_shadow_region(", "// Reuse immutable constant tiles") + r"""

int main() {
    RenderingDeviceDriverWebGPU driver;
    std::vector<uint8_t> memory(3 * SIZE);
    for (unsigned i = 0; i < 3; ++i) driver.buffers[i] = {i, memory.data() + i * SIZE};
    auto &pending = driver.pending_shadow_writes;
    std::vector<Range> expected;
    auto queue = [&](unsigned i, unsigned begin, unsigned bytes) {
        driver._upload_shadow_region(&driver.buffers[i], begin, bytes);
        if (bytes) expected.emplace_back(i, begin, begin + bytes);
    };
    auto submit = [&]() {
        if (driver.use_write_batching) {
            assert(driver.calls.empty());
            std::sort(expected.begin(), expected.end());
            std::vector<Range> merged;
            for (auto [id, begin, end] : expected) {
                if (!merged.empty() && id == std::get<0>(merged.back()) && begin <= std::get<2>(merged.back()) + 1024) {
                    auto &last = std::get<2>(merged.back());
                    last = std::max(last, end);
                } else {
                    merged.emplace_back(id, begin, end);
                }
            }
            expected.swap(merged);
        } else {
            assert(driver.calls == expected && pending.empty());
        }
        driver._flush_pending_shadow_writes();
        driver._flush_pending_shadow_writes();
        assert(driver.calls == expected && pending.empty());
        driver.calls.clear();
        expected.clear();
    };
    for (unsigned i = 0; i < 4096; ++i) queue(0, i * 256, 256);
    assert(pending.size() == 1);
    submit();
    assert(!pending.sorts);
    queue(1, 2060, 4);
    queue(1, 1032, 4); // Exactly 1024 bytes between, in reverse order.
    queue(1, 1032, 4);
    queue(1, 0, 4); // 1028 bytes between.
    assert(pending.size() == 2);
    queue(1, 512, 4); // Bridge the two runs.
    queue(2, 0, 0);
    submit();
    assert(pending.sorts == 1);
    std::mt19937 random(628);
    for (unsigned pass = 0; pass < 2000; ++pass) {
        driver.use_write_batching = pass % 10 != 0;
        unsigned count = random() % 256;
        for (unsigned i = 0; i < count; ++i) {
            unsigned id = random() % 3;
            if (driver.use_write_batching && random() % 41 == 0) {
                driver.retire(&driver.buffers[id]);
                expected.erase(std::remove_if(expected.begin(), expected.end(),
                    [id](Range r) { return std::get<0>(r) == id; }), expected.end());
            }
            queue(id, 4 * (random() % (pass % 2 ? 8192 : 65536)), 4 * (random() % 1024));
        }
        submit();
    }
    puts("PASS 4096 sequential writes -> one pending span and no sort. "
         "2000 submissions matched source addresses, extents and order including release and direct fallback.");
}
"""

with tempfile.TemporaryDirectory() as directory:
    cpp = Path(directory) / "staging.cpp"
    binary = cpp.with_suffix(".exe" if os.name == "nt" else "")
    cpp.write_text(fixture, encoding="utf-8")
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror",
                    str(cpp), "-o", str(binary)], check=True, cwd=directory)
    subprocess.run([str(binary)], check=True, cwd=directory)
