#!/usr/bin/env python3
"""Run the driver's bundle replay and invalidation against recycled buffers."""
from pathlib import Path
import os
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
source = (ROOT / 'drivers/webgpu/rendering_device_driver_webgpu.cpp').read_text()
header = (ROOT / 'drivers/webgpu/rendering_device_driver_webgpu.h').read_text()
records = header[header.index('\tstruct RenderCommandRecord {'):header.index('\tstruct RenderPassInfo;', header.index('\tstruct RenderCommandRecord {'))]
replay = source[source.index('void RenderingDeviceDriverWebGPU::_replay_render_records('):source.index('// Defined with the dynamic-buffer upload below.')]
invalidate = source[source.index('void RenderingDeviceDriverWebGPU::_invalidate_buffer_bundles('):source.index('void RenderingDeviceDriverWebGPU::buffer_free(')]
fixture = (ROOT / 'drivers/webgpu/bundle_dependencies_webgpu.h').read_text() + r'''
#include <cassert>
#include <cstdint>
#include <cstring>
#include <set>
#include <vector>
using WGPUBuffer = void *;
using WGPURenderPipeline = void *;
using WGPUBindGroup = void *;
using WGPURenderPassEncoder = void *;
using WGPURenderBundleEncoder = void *;
using WGPUIndexFormat = uint32_t;
constexpr uint64_t WGPU_WHOLE_SIZE = UINT64_MAX;
template<class T> struct HashSet : std::set<T> {};
template<class... A> void wgpuRenderBundleEncoderSetPipeline(A...) {}
template<class... A> void wgpuRenderBundleEncoderSetBindGroup(A...) {}
template<class... A> void wgpuRenderBundleEncoderSetVertexBuffer(A...) {}
template<class... A> void wgpuRenderBundleEncoderSetIndexBuffer(A...) {}
template<class... A> void wgpuRenderBundleEncoderDraw(A...) {}
template<class... A> void wgpuRenderBundleEncoderDrawIndexed(A...) {}
template<class... A> void wgpuRenderBundleEncoderDrawIndirect(A...) {}
template<class... A> void wgpuRenderBundleEncoderDrawIndexedIndirect(A...) {}
#define unlikely(x) (x)
struct PushConstantSlotsWebGPU { static constexpr uint32_t NO_SLOT = UINT32_MAX; };
struct RenderingDeviceDriverWebGPU {
'''+records+r'''
    struct CommandBufferInfo { std::vector<RenderCommandRecord> render_records; std::vector<DrawParams> render_draw_params; std::vector<uint32_t> render_push_offsets; };
    HashSet<WGPUBuffer> bundle_buffer_references;
    using Dependencies = BundleDependenciesWebGPU;
    bool dependency_cache = false;
    Dependencies dependency_journal;
    uint64_t resource_epoch = 0;
    bool perf_counters_enabled = true;
    struct { uint32_t bundle_buffer_invalidations=0, bundle_buffer_unreferenced_frees=0, bundle_binds=0; } perf;
    void _invalidate_buffer_bundles(WGPUBuffer);
    void _replay_render_records(const CommandBufferInfo *, WGPURenderPassEncoder, WGPURenderBundleEncoder, WGPUBuffer);
    template<class... A> void _pass_set_pipeline(A...) {}
    template<class... A> void _pass_set_bind_group(A...) {}
    template<class... A> void _pass_set_vertex_buffer(A...) {}
    template<class... A> void _pass_set_index_buffer(A...) {}
    template<class... A> void _pass_draw(A...) {}
    template<class... A> void _pass_draw_indexed(A...) {}
    template<class... A> void _pass_draw_indirect(A...) {}
    template<class... A> void _pass_draw_indexed_indirect(A...) {}
};
'''
checks = r'''
int main() {
    RenderingDeviceDriverWebGPU driver;
    using Record = RenderingDeviceDriverWebGPU::RenderCommandRecord;
    RenderingDeviceDriverWebGPU::CommandBufferInfo commands;
    auto handle=[](uintptr_t n){ return reinterpret_cast<void *>(n); };
    Record vertex{}; vertex.type=Record::TYPE_SET_VERTEX_BUFFER;vertex.set_vertex_buffer.buffer=handle(1);
    Record index{}; index.type=Record::TYPE_SET_INDEX_BUFFER;index.set_index_buffer.buffer=handle(2);
    Record indirect{}; indirect.type=Record::TYPE_DRAW_INDIRECT;indirect.draw_indirect.buffer=handle(3);
    Record indexed{}; indexed.type=Record::TYPE_DRAW_INDEXED_INDIRECT;indexed.draw_indirect.buffer=handle(4);
    commands.render_records={vertex,index,indirect,indexed};
    // Captures flushed directly must not poison the unrelated bundle cache.
    driver._replay_render_records(&commands,handle(10),nullptr,nullptr);
    for(uintptr_t i=1;i<=4;i++)driver._invalidate_buffer_bundles(handle(i));
    assert(driver.resource_epoch==0 && driver.bundle_buffer_references.empty());
    // Every direct buffer binding in a real bundle protects against stale replay.
    driver._replay_render_records(&commands,nullptr,handle(20),nullptr);
    assert(driver.bundle_buffer_references.size()==4);
    for(uintptr_t i=1;i<=4;i++) {
        driver._invalidate_buffer_bundles(handle(i));
        assert(driver.resource_epoch==i);
        // A newly allocated direct-only buffer may reuse the released handle.
        driver._invalidate_buffer_bundles(handle(i));
        assert(driver.resource_epoch==i);
    }
    // The same handle can later belong to another bundle and invalidate again.
    driver._replay_render_records(&commands,nullptr,handle(20),nullptr);
    driver._invalidate_buffer_bundles(handle(1));
    assert(driver.resource_epoch==5);
    // Conservative references recorded by bind-group creation remain protected.
    driver.bundle_buffer_references.insert(handle(30));
    driver._invalidate_buffer_bundles(handle(30));
    assert(driver.resource_epoch==6);
    for(uintptr_t i=100;i<10100;i++)driver._invalidate_buffer_bundles(handle(i));
    assert(driver.resource_epoch==6 && driver.bundle_buffer_references.size()==3);
    // Journal mode must also retire a handle absent from the direct set.
    using Dependencies = RenderingDeviceDriverWebGPU::Dependencies;
    Dependencies::Filter used, empty;
    used.add(Dependencies::key(Dependencies::BUFFER, 31));
    driver.dependency_cache=true;
    driver._invalidate_buffer_bundles(handle(31));
    assert(driver.resource_epoch==7);
    assert(!driver.dependency_journal.compatible(&used,6,7));
    assert(driver.dependency_journal.compatible(&empty,6,7));
}
'''
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    cpp, binary = root/'test.cpp', root/('test.exe' if os.name == 'nt' else 'test')
    cpp.write_text(fixture+replay+invalidate+checks)
    env = dict(os.environ)
    if os.name == 'nt':
        from SCons.Environment import Environment
        compiler = Environment(tools=['msvc','mslink'], TARGET_ARCH='amd64')
        env.update(compiler['ENV'])
        command = [compiler.WhereIs('cl'), '/nologo', '/EHsc', '/std:c++17', str(cpp), '/Fe'+str(binary)]
    else:
        command = [os.environ.get('CXX','c++'), '-std=c++17', str(cpp), '-o', str(binary)]
    subprocess.run(command,cwd=root,env=env,check=True)
    subprocess.run([str(binary)],cwd=root,check=True)
print('Bundle buffer lifetime: direct replay, vertex/index/indirect references, churn and recycled handles passed')
