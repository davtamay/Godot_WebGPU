#!/usr/bin/env python3
"""Execute the driver's push constants without a GPU.

Compiles PushConstantSlotsWebGPU and the driver functions around it. A buffer
that gets only what the class says to upload stands for the GPU's: every push
must read its own values there. When a frame runs out of slots, a dispatch whose
shader reads push constants must be skipped: it would otherwise read another
dispatch's constants, which made the SDFGI GI pass trace NaN rays and hang the
GPU.
"""
from pathlib import Path
import os
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
DRIVER = ROOT / 'drivers/webgpu'
source = (DRIVER / 'rendering_device_driver_webgpu.cpp').read_text(encoding='utf-8')

def body(signature, until):
    begin = source.index(signature)
    return source[begin:source.index(until, begin)]

bodies = body('void RenderingDeviceDriverWebGPU::command_bind_push_constants(', 'void RenderingDeviceDriverWebGPU::_flush_bind_groups(')
bodies += body('void RenderingDeviceDriverWebGPU::command_compute_dispatch(CommandBufferID', 'void RenderingDeviceDriverWebGPU::command_compute_dispatch_indirect(')
bodies += body('bool RenderingDeviceDriverWebGPU::_push_constants_lost(', 'void RenderingDeviceDriverWebGPU::begin_segment(')

# Stand-ins for the engine headers the class includes.
LOCAL_VECTOR = r'''
#pragma once
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <cstring>
#include <vector>
#define DEV_ASSERT(c) assert(c)
#define likely(x) (x)
#define unlikely(x) (x)
#define MIN(a, b) ((a) < (b) ? (a) : (b))
#define MAX(a, b) ((a) > (b) ? (a) : (b))
inline unsigned sort_calls = 0;
template<class T> struct LocalVector : std::vector<T> {
    uint32_t size() const { return uint32_t(std::vector<T>::size()); }
    T *ptr() { return this->data(); }
    const T *ptr() const { return this->data(); }
    bool is_empty() const { return this->empty(); }
    void sort() { ++sort_calls; std::sort(this->begin(), this->end()); }
};
'''
HASHFUNCS = r'''
#pragma once
#include <cstdint>
inline uint32_t hash_mask = UINT32_MAX; // 0 makes every hash collide.
inline uint32_t hash_murmur3_buffer(const void *p_key, int p_length) {
    uint32_t h = 2166136261u;
    for (int i = 0; i < p_length; i++) { h = (h ^ ((const uint8_t *)p_key)[i]) * 16777619u; }
    return h & hash_mask;
}
'''

fixture = r'''
#include "push_constant_slots_webgpu.h"
#include "core/templates/hashfuncs.h"
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <random>
#define ERR_FAIL_COND(c) do { if (c) return; } while (0)
#define ERR_FAIL_NULL(p) do { if (!(p)) return; } while (0)
#define ERR_PRINT(m) do { } while (0)
#define vformat(...) 0
#define CHECK(c) do { if (!(c)) { std::printf("line %d: %s\n", __LINE__, #c); std::exit(1); } } while (0)
template<class T> struct VectorView {
    const T *p; uint32_t n;
    uint32_t size() const { return n; }
    const T *ptr() const { return p; }
};
using WGPUComputePassEncoder = void *;
int dispatches = 0;
void wgpuComputePassEncoderDispatchWorkgroups(WGPUComputePassEncoder, uint32_t, uint32_t, uint32_t) { dispatches++; }
struct RenderingDeviceDriverWebGPU {
    bool perf_counters_enabled = true;
    struct { uint32_t push_calls = 0, push_reuses = 0; } perf;
    static const uint32_t PUSH_CONSTANT_SLOT_SIZE = PushConstantSlotsWebGPU::SLOT_SIZE;
    static const uint32_t PUSH_CONSTANT_RING_MAX_SIZE = 32 * 1024 * 1024;
    struct ShaderID { uint64_t id; };
    struct CommandBufferID { uint64_t id; };
    struct ShaderInfo { uint32_t push_constant_size = 0; };
    struct BundleCacheEntry {
        uint32_t push_owner = 0;
        LocalVector<uint32_t> push_offsets;
    };
    struct CommandBufferInfo {
        void *render_pass_encoder = nullptr;
        WGPUComputePassEncoder compute_pass_encoder = (void *)1;
        bool render_bundleable = false;
        LocalVector<uint32_t> render_push_words, render_push_starts, render_push_offsets;
        bool render_push_recorded = false;
        const ShaderInfo *current_shader = nullptr;
        uint32_t push_constant_offset = 0;
        bool push_constant_lost = false;
        bool push_constant_dirty = false;
    };
    PushConstantSlotsWebGPU push_constant_slots;
    bool push_constant_grow_pending = false;
    bool push_constant_overflow_reported = false;
    void _flush_bind_groups(CommandBufferInfo *) {}
    void command_bind_push_constants(CommandBufferID, ShaderID, uint32_t, VectorView<uint32_t>);
    void command_compute_dispatch(CommandBufferID, uint32_t, uint32_t, uint32_t);
    bool _push_constants_lost(const CommandBufferInfo *) const;
    void _push_constants_overflowed();
    void _push_constants_clear_capture(CommandBufferInfo *);
    void _push_constants_share(CommandBufferInfo *);
    bool _push_constants_give_to_bundle(CommandBufferInfo *, uint32_t);
    PushConstantSlotsWebGPU::Reuse _push_constants_reuse_bundle(const CommandBufferInfo *, const BundleCacheEntry &);
};
using CommandBufferID = RenderingDeviceDriverWebGPU::CommandBufferID;
using ShaderID = RenderingDeviceDriverWebGPU::ShaderID;
using CommandBufferInfo = RenderingDeviceDriverWebGPU::CommandBufferInfo;
using BundleCacheEntry = RenderingDeviceDriverWebGPU::BundleCacheEntry;
BODIES
using Push = std::vector<uint32_t>;

void test_overflow() {
    RenderingDeviceDriverWebGPU driver;
    driver.push_constant_slots.reset(512); // Two slots.
    CommandBufferInfo cb;
    RenderingDeviceDriverWebGPU::ShaderInfo reads{16}, plain{0};
    CommandBufferID id{(uint64_t)&cb};
    auto dispatch = [&](uint32_t value) {
        const Push data = {value, 2, 3, 4};
        driver.command_bind_push_constants(id, {}, 0, {data.data(), 4});
        driver.command_compute_dispatch(id, 1, 1, 1);
    };
    cb.current_shader = &reads;
    dispatch(1);
    dispatch(2);
    CHECK(dispatches == 2 && cb.push_constant_offset == 256);
    // The third set of constants does not fit: no dispatch with those of another.
    dispatch(3);
    CHECK(driver.push_constant_grow_pending);
    CHECK(dispatches == 2);
    // A shader that reads no push constants is unaffected.
    cb.current_shader = &plain;
    driver.command_compute_dispatch(id, 1, 1, 1);
    CHECK(dispatches == 3);
    // Values the frame already has still fit.
    cb.current_shader = &reads;
    dispatch(1);
    CHECK(dispatches == 4 && cb.push_constant_offset == 0);
    // Room again in the next frame.
    driver.push_constant_slots.begin_frame();
    dispatch(3);
    CHECK(dispatches == 5);
}

// The buffer of the GPU, which only gets what is said to be uploaded, and what
// each draw of the frame should read there.
struct Gpu {
    std::vector<uint32_t> buffer;
    std::vector<std::pair<uint32_t, Push>> reads;
    uint32_t uploaded = 0;

    void begin(PushConstantSlotsWebGPU &p_slots) {
        p_slots.begin_frame();
        buffer.resize(p_slots.get_slot_count() * 64);
        reads.clear();
    }
    void end(PushConstantSlotsWebGPU &p_slots) {
        uploaded = 0;
        const LocalVector<uint32_t> &spans = p_slots.take_dirty_spans();
        for (uint32_t i = 0; i < spans.size(); i += 2) {
            CHECK(spans[i] < spans[i + 1] && spans[i + 1] <= buffer.size() * 4 && (i == 0 || spans[i] > spans[i - 1]));
            std::memcpy((uint8_t *)buffer.data() + spans[i], p_slots.get_shadow() + spans[i], spans[i + 1] - spans[i]);
            uploaded += spans[i + 1] - spans[i];
        }
        for (const std::pair<uint32_t, Push> &read : reads) {
            CHECK(read.first % 256 == 0 && std::memcmp(buffer.data() + read.first / 4, read.second.data(), read.second.size() * 4) == 0);
        }
    }
};

// A pass as the driver ends one: through its bundle, or with shared slots.
struct Scene {
    RenderingDeviceDriverWebGPU driver;
    Gpu gpu;
    uint32_t lost = 0;

    void capture(CommandBufferInfo &r_cb, const std::vector<Push> &p_pushes) {
        r_cb.render_pass_encoder = (void *)1;
        r_cb.render_bundleable = true;
        for (const Push &push : p_pushes) {
            // A push without a draw leaves no trace.
            const Push skipped = {1, 2, 3};
            driver.command_bind_push_constants({(uint64_t)&r_cb}, {}, 0, {skipped.data(), 3});
            driver.command_bind_push_constants({(uint64_t)&r_cb}, {}, 0, {push.data(), uint32_t(push.size())});
            CHECK(r_cb.render_push_starts.size() == uint32_t(&push - p_pushes.data()) + 1);
            r_cb.render_push_recorded = true;
        }
    }
    void read(const LocalVector<uint32_t> &p_offsets, const std::vector<Push> &p_pushes) {
        CHECK(p_offsets.size() == p_pushes.size());
        for (uint32_t i = 0; i < p_offsets.size(); i++) {
            if (p_offsets[i] == PushConstantSlotsWebGPU::NO_SLOT) {
                lost++;
            } else {
                gpu.reads.push_back({p_offsets[i], p_pushes[i]});
            }
        }
    }
    void share(const std::vector<Push> &p_pushes) {
        CommandBufferInfo cb;
        capture(cb, p_pushes);
        driver._push_constants_share(&cb);
        read(cb.render_push_offsets, p_pushes);
    }
    bool build(BundleCacheEntry &r_entry, const std::vector<Push> &p_pushes, bool p_give = false) {
        CommandBufferInfo cb;
        capture(cb, p_pushes);
        const uint32_t owner = p_give ? driver.push_constant_slots.create_owner() : 0;
        if (!driver._push_constants_give_to_bundle(&cb, owner)) {
            driver.push_constant_slots.release_owned(owner, cb.render_push_offsets);
            return false;
        }
        release(r_entry);
        r_entry.push_owner = owner;
        r_entry.push_offsets = cb.render_push_offsets;
        read(r_entry.push_offsets, p_pushes);
        return true;
    }
    PushConstantSlotsWebGPU::Reuse replay(BundleCacheEntry &r_entry, const std::vector<Push> &p_pushes) {
        CommandBufferInfo cb;
        capture(cb, p_pushes);
        const PushConstantSlotsWebGPU::Reuse reuse = driver._push_constants_reuse_bundle(&cb, r_entry);
        if (reuse == PushConstantSlotsWebGPU::REUSE_OK) {
            read(r_entry.push_offsets, p_pushes);
        }
        return reuse;
    }
    void release(BundleCacheEntry &r_entry) {
        driver.push_constant_slots.release_owned(r_entry.push_owner, r_entry.push_offsets);
        r_entry = BundleCacheEntry();
    }
    void begin() { gpu.begin(driver.push_constant_slots); }
    void end() { gpu.end(driver.push_constant_slots); }
};

std::vector<Push> draws(uint32_t p_from, uint32_t p_count) {
    std::vector<Push> list;
    for (uint32_t i = 0; i < p_count; i++) {
        list.push_back({0, p_from + i, 0, 0});
    }
    return list;
}

void test_shared() {
    Scene scene;
    scene.driver.push_constant_slots.reset(1024 * 256);
    std::vector<Push> list = draws(1000, 300);
    for (uint32_t i = 0; i < 20; i++) {
        scene.begin();
        scene.share(list);
        scene.end();
        CHECK(i == 0 ? scene.gpu.uploaded > 0 : scene.gpu.uploaded == 16);
        scene.begin();
        scene.share(list);
        scene.end();
        CHECK(scene.gpu.uploaded == 0);
        // One draw more at the start: only its own values are new.
        list.insert(list.begin(), {7, i, 0, 0});
    }
    // Equal values share a slot, but the same words in a longer push are others.
    scene.begin();
    scene.share({{0, 5, 0, 0}, {0, 5, 0, 0}, {0, 5, 0, 0, 0, 0, 0, 0}});
    scene.end();
    CHECK(scene.driver.push_constant_slots.get_used_count() == 2);
}

void test_bundle() {
    Scene scene;
    PushConstantSlotsWebGPU &slots = scene.driver.push_constant_slots;
    slots.reset(256 * 256);
    BundleCacheEntry bundle;
    scene.begin();
    scene.share(draws(0, 20));
    CHECK(scene.build(bundle, draws(0, 20)));
    scene.end();
    CHECK(slots.get_used_count() == 20);
    // It needs no slots of its own while its constants stay the same.
    scene.begin();
    CHECK(scene.replay(bundle, draws(0, 20)) == PushConstantSlotsWebGPU::REUSE_OK);
    CHECK(scene.replay(bundle, draws(1, 20)) == PushConstantSlotsWebGPU::REUSE_NOT_OWNED);
    CHECK(scene.build(bundle, draws(1, 20), true));
    scene.end();
    // New values are written to the slots the bundle was recorded with.
    const std::vector<uint32_t> offsets = bundle.push_offsets;
    for (uint32_t i = 1; i < 500; i++) {
        scene.begin();
        scene.share(draws(i * 100, 60));
        CHECK(scene.replay(bundle, draws(i, 20)) == PushConstantSlotsWebGPU::REUSE_OK);
        CHECK(scene.replay(bundle, draws(i, 20)) == PushConstantSlotsWebGPU::REUSE_OK);
        // It already drew in this frame, and would draw with these instead.
        CHECK(scene.replay(bundle, draws(i + 1, 20)) == PushConstantSlotsWebGPU::REUSE_IN_USE);
        scene.end();
        CHECK(offsets == bundle.push_offsets);
        CHECK(!slots.is_crowded());
    }
    // Released after it drew: this frame still needs the values.
    scene.begin();
    CHECK(scene.replay(bundle, draws(7000, 20)) == PushConstantSlotsWebGPU::REUSE_OK);
    scene.release(bundle);
    scene.share(draws(8000, 100));
    scene.end();
    // Not drawn for long, it loses its slots to others and says so.
    scene.begin();
    CHECK(scene.build(bundle, draws(0, 20), true));
    scene.end();
    for (uint32_t i = 0; i < 40; i++) {
        scene.begin();
        scene.share(draws(10000 + i * 100, 100));
        scene.end();
    }
    scene.begin();
    CHECK(scene.replay(bundle, draws(0, 20)) == PushConstantSlotsWebGPU::REUSE_NOT_OWNED);
    scene.end();
}

void test_random(uint32_t p_slots, bool p_upload_all, uint32_t p_hash_mask) {
    hash_mask = p_hash_mask;
    std::mt19937 random(p_slots);
    Scene scene;
    PushConstantSlotsWebGPU &slots = scene.driver.push_constant_slots;
    slots.set_upload_all(p_upload_all);
    slots.reset(p_slots * 256);
    struct Pass {
        std::vector<Push> list;
        BundleCacheEntry bundle;
    };
    std::vector<Pass> passes(4);
    for (uint32_t frame = 0; frame < 2000; frame++) {
        scene.begin();
        scene.lost = 0;
        std::vector<Push> different;
        bool owned = false;
        for (Pass &pass : passes) {
            if (random() % 4 == 0) {
                continue; // Not drawn in this frame.
            }
            for (uint32_t edits = random() % 4; edits > 0; edits--) {
                Push push(1 + random() % 8, 0);
                push[random() % push.size()] = random() % (p_slots * 2);
                const uint32_t kind = random() % 8;
                if (kind == 0 || pass.list.empty()) {
                    pass.list.insert(pass.list.begin() + random() % (pass.list.size() + 1), push);
                    scene.release(pass.bundle);
                } else if (kind == 1) {
                    pass.list.erase(pass.list.begin() + random() % pass.list.size());
                    scene.release(pass.bundle);
                } else {
                    Push &changed = pass.list[random() % pass.list.size()];
                    changed[random() % changed.size()] = random();
                }
            }
            for (uint32_t times = 1 + random() % 2; times > 0; times--) {
                PushConstantSlotsWebGPU::Reuse reuse = PushConstantSlotsWebGPU::REUSE_IN_USE;
                if (!pass.bundle.push_offsets.is_empty()) {
                    owned = true;
                    reuse = scene.replay(pass.bundle, pass.list);
                    if (reuse == PushConstantSlotsWebGPU::REUSE_OK) {
                        continue;
                    }
                }
                const bool give = reuse == PushConstantSlotsWebGPU::REUSE_NOT_OWNED;
                if (give || (pass.bundle.push_offsets.is_empty() && random() % 3 == 0)) {
                    owned = true;
                    if (scene.build(pass.bundle, pass.list, give)) {
                        continue;
                    }
                }
                scene.share(pass.list);
                different.insert(different.end(), pass.list.begin(), pass.list.end());
            }
        }
        scene.end();
        // Constants are only lost when the frame really needs more slots.
        std::sort(different.begin(), different.end());
        different.erase(std::unique(different.begin(), different.end()), different.end());
        CHECK(owned || (scene.lost > 0) == (different.size() > p_slots));
        CHECK(scene.lost == 0 || slots.get_used_count() == p_slots);
        if (random() % 300 == 0) {
            // A larger buffer replaces this one, as when a frame overflowed.
            slots.reset(p_slots * 256);
            scene.gpu.buffer.assign(p_slots * 64, 0);
            for (Pass &pass : passes) {
                pass.bundle = BundleCacheEntry();
                pass.list.resize(pass.list.size() / 2);
            }
        }
    }
    hash_mask = UINT32_MAX;
}

void test_dirty_order() {
    PushConstantSlotsWebGPU slots;
    const auto owner = slots.create_owner();
    slots.set_upload_all(true);
    slots.reset(16 * 256);
    sort_calls = 0;
    for (uint32_t i = 0; i < 16; ++i) {
        CHECK(slots.push_owned(owner, &i, 1) == i * 256);
    }
    const auto &initial = slots.take_dirty_spans();
    CHECK(!sort_calls && initial.size() == 2 && initial[0] == 0 && initial[1] == 15 * 256 + 4);
    slots.begin_frame();
    for (uint32_t i : {15, 15, 8, 0, 0}) {
        CHECK(slots.reuse(owner, i * 256, &i, 1) == PushConstantSlotsWebGPU::REUSE_OK);
    }
    const auto &runs = slots.take_dirty_spans();
    CHECK(sort_calls == 1 && runs.size() == 6);
    CHECK(runs[0] == 0 && runs[1] == 4 && runs[2] == 2048 && runs[3] == 2052);
    CHECK(runs[4] == 3840 && runs[5] == 3844);
    slots.begin_frame();
    for (uint32_t i : {2, 2, 4}) {
        CHECK(slots.reuse(owner, i * 256, &i, 1) == PushConstantSlotsWebGPU::REUSE_OK);
    }
    const auto &ordered = slots.take_dirty_spans();
    CHECK(sort_calls == 1 && ordered.size() == 2 && ordered[0] == 512 && ordered[1] == 1028);
    CHECK(slots.take_dirty_spans().is_empty());
}

int main() {
    test_dirty_order();
    test_overflow();
    test_shared();
    test_bundle();
    for (uint32_t slots : {2u, 16u, 64u, 1024u}) {
        for (bool upload_all : {false, true}) {
            test_random(slots, upload_all, UINT32_MAX);
            test_random(slots, upload_all, 3);
        }
    }
    std::printf("Push constants: every draw reads its own values, repeated ones upload nothing, bundles keep their slots\n");
    return 0;
}
'''
fixture = fixture.replace('BODIES', bodies)
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    headers = root / 'core/templates'
    headers.mkdir(parents=True)
    (headers / 'local_vector.h').write_text(LOCAL_VECTOR)
    (headers / 'hashfuncs.h').write_text(HASHFUNCS)
    cpp, binary = root / 'test.cpp', root / ('test.exe' if os.name == 'nt' else 'test')
    cpp.write_text(fixture)
    env = dict(os.environ)
    if os.name == 'nt':
        from SCons.Environment import Environment
        compiler = Environment(tools=['msvc', 'mslink'], TARGET_ARCH='amd64')
        env.update(compiler['ENV'])
        command = [compiler.WhereIs('cl'), '/nologo', '/EHsc', '/std:c++17', '/I' + str(root), '/I' + str(DRIVER), str(cpp), str(DRIVER / 'push_constant_slots_webgpu.cpp'), '/Fe' + str(binary)]
    else:
        command = [os.environ.get('CXX', 'c++'), '-std=c++17', '-g', '-I', str(root), '-I', str(DRIVER), str(cpp), str(DRIVER / 'push_constant_slots_webgpu.cpp'), '-o', str(binary)]
    subprocess.run(command, cwd=root, env=env, check=True)
    sys.exit(subprocess.run([str(binary)], cwd=root).returncode)
