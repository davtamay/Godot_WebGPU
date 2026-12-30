"""Compile extracted production predicates and queue update code with mock handles."""
from pathlib import Path
import os, sys, subprocess, tempfile
root=Path(sys.argv[1])/'drivers/webgpu'
s=(root/'rendering_device_driver_webgpu.cpp').read_text()
h=(root/'rendering_device_driver_webgpu.h').read_text()
def grab(src,a,b):
    start=src.index(a)
    return src[start:src.index(b,start)]
base='can_encode_indirect =' not in s
code=r'''
#include <cstdint>
#include <vector>
#include <cstring>
#include <cassert>
#include <iostream>
using WGPURenderPipeline=void*;
using WGPUBindGroup=void*;
using WGPUBuffer=void*;
using WGPUIndexFormat=uint32_t;
template<typename T> struct Vec:std::vector<T> {T* ptr(){return this->data();}};
'''+grab(h,'struct RenderCommandRecord {','struct RenderPassInfo;')+grab(s,'static inline bool _block64_differs','// Whether every byte is zero')+r'''
struct Commands {Vec<RenderCommandRecord> render_records; Vec<DrawParams> render_draw_params;};
struct Entry {Vec<DrawParams> params; bool params_baked=false; int params_buffer=0; int last_param_frame=0;};
struct {uint32_t param_rejects=0,indirect_param_writes=0,bundle_texture_invalidations=0,attachment_only_frees=0;} perf;
bool perf_counters_enabled=true;
struct TextureInfo {bool owned; uint32_t usage;};
constexpr int WGPUTextureUsage_TextureBinding=4,WGPUTextureUsage_StorageBinding=8;
int freed(bool owned,uint32_t usage){
    int resource_epoch=0;
    TextureInfo t{owned,usage}; struct {void* id;} p_texture{&t};
'''+grab(s[s.index('void RenderingDeviceDriverWebGPU::texture_free'):],'TextureInfo *texture =' if 'const bool unbindable =' in s else 'perf.bundle_texture_invalidations++;','wgpuTextureViewRelease(texture->view);')+r'''
    return resource_epoch;
}
int run(bool indexed,bool feature,bool nonzero,unsigned n,unsigned at,bool baked=false,int previous=0){
    Commands cb; auto *cb_info=&cb;
    Entry entry; entry.params.resize(n);
    cb.render_records.resize(n); cb.render_draw_params.resize(n);
    for(unsigned i=0;i<n;++i){
        auto &rec=cb.render_records[i];
        if(indexed){rec.type=RenderCommandRecord::TYPE_DRAW_INDEXED;rec.draw_indexed.param_index=i;}
        else {rec.type=RenderCommandRecord::TYPE_DRAW;rec.draw.param_index=i;}
    }
    auto &args=cb.render_draw_params[at].args;
    args[0]=0xff000000;
    if(indexed) args[3]=0xffffffff;
    if(nonzero) args[indexed?4:3]=7;
    bool device_has_indirect_first_instance=feature,use_indirect_params=true;
    entry.params_baked=baked;entry.last_param_frame=previous;
    const int present_count=1;
    const uint64_t param_bytes=n*sizeof(DrawParams);
    unsigned sent=0;
    std::vector<uint8_t> output(param_bytes);
    auto _counted_write_buffer=[&](int,uint64_t offset,const void*data,uint64_t bytes){
        assert(!sent && !(offset%4) && !(bytes%4) && bytes && offset+bytes<=param_bytes);
        memcpy(output.data()+offset,data,bytes);sent=bytes;
    };
'''+('' if base else grab(s,'const auto can_encode_indirect =','const auto hash_stream ='))+r'''
    do {
'''+grab(s,'const bool drawn_this_frame =','matched = true;')+r'''
        bool give_push_slots = false;
'''+grab(s,'if (!same_params && (entry.params_baked || drawn_this_frame))', 'const PushConstantSlotsWebGPU::Reuse reuse =')+r'''
'''+grab(s[s.index('const bool drawn_this_frame ='):],'if (!same_params) {','bundle = entry.bundle;')+r'''
        assert(!memcmp(output.data(),cb.render_draw_params.ptr(),param_bytes));
        assert(!memcmp(entry.params.ptr(),cb.render_draw_params.ptr(),param_bytes));
    }while(false);
    return sent;
}
// A pipeline record shifts record positions away from parameter indices.
// Both draws start valid. Only the last draw's firstInstance changes.
bool replay_first_instance(bool indexed, bool device_has_indirect_first_instance) {
    Commands cb;
    auto *cb_info = &cb;
    using R = RenderCommandRecord;
    cb.render_records.resize(3);
    cb.render_records[0].type = R::TYPE_SET_PIPELINE;
    for (unsigned i = 0; i < 2; ++i) {
        auto &rec = cb.render_records[i + 1];
        if (indexed == (i == 1)) {
            rec.type = R::TYPE_DRAW_INDEXED;
            rec.draw_indexed.param_index = i;
        } else {
            rec.type = R::TYPE_DRAW;
            rec.draw.param_index = i;
        }
        cb.render_draw_params.push_back({{3, 1, 0, 0, 0}});
    }
    Entry entry;
    entry.params = cb.render_draw_params;
    const auto original = entry.params;
    const uint64_t param_bytes = 2 * sizeof(DrawParams);
    const bool use_indirect_params = true;
    const int present_count = 1;
    auto gpu = entry.params;
    int writes = 0;
    auto _counted_write_buffer = [&](int, uint64_t offset, const void *data, uint64_t bytes) {
        assert(bytes && !(offset % 4) && !(bytes % 4) && offset + bytes <= param_bytes);
        memcpy(reinterpret_cast<uint8_t *>(gpu.ptr()) + offset, data, bytes);
        ++writes;
    };
'''+('' if base else grab(s,'const auto can_encode_indirect =','const auto hash_stream ='))+r'''
    auto build_indirect = [&]() {
'''+grab(s,'bool indirect_ok = use_indirect_params','WGPUBuffer params_buffer =')+r'''
        return indirect_ok;
    };
    assert(build_indirect());
    cb.render_draw_params[1].args[indexed ? 4 : 3] = 7;
    assert(build_indirect() == device_has_indirect_first_instance);
    bool replay = false;
    do {
'''+grab(s,'const bool drawn_this_frame =','matched = true;')+r'''
        assert(!same_params && !drawn_this_frame);
'''+grab(s[s.index('const bool drawn_this_frame ='):],'if (!same_params) {','bundle = entry.bundle;')+r'''
        replay = true;
    } while (false);
    const auto &expected = replay ? cb.render_draw_params : original;
    assert(writes == int(replay));
    assert(!memcmp(entry.params.ptr(), expected.data(), param_bytes));
    assert(!memcmp(gpu.ptr(), expected.data(), param_bytes));
    return replay;
}

// Reuse a nonzero cached stream across frames, including sparse byte changes
// near block boundaries. A partial write must reconstruct the full new stream.
void check_updates(unsigned n) {
    Commands cb;
    auto *cb_info = &cb;
    Entry entry;
    for (unsigned i = 0; i < n; ++i) {
        RenderCommandRecord rec{};
        rec.type = RenderCommandRecord::TYPE_DRAW_INDEXED;
        rec.draw_indexed.param_index = i;
        cb.render_records.push_back(rec);
        entry.params.push_back({{3, 1, i, 0, 1}});
    }
    const bool device_has_indirect_first_instance = true, use_indirect_params = true;
    const uint64_t param_bytes = n * sizeof(DrawParams);
    auto gpu = entry.params;
    unsigned writes = 0;
    auto _counted_write_buffer = [&](int, uint64_t offset, const void *data, uint64_t bytes) {
        ++writes;
        assert(writes == 1 && bytes && !(offset % 4) && !(bytes % 4));
        assert(offset < param_bytes && bytes <= param_bytes - offset);
#ifndef WEBGPU_TRIM_INDIRECT_UPLOADS
        assert(offset == 0 && bytes == param_bytes);
#endif
        memcpy(reinterpret_cast<uint8_t *>(gpu.ptr()) + offset, data, bytes);
    };
'''+('' if base else grab(s,'const auto can_encode_indirect =','const auto hash_stream ='))+r'''
    auto submit = [&](int present_count, bool changed) {
        writes = 0;
        do {
'''+grab(s,'const bool drawn_this_frame =','matched = true;')+r'''
            assert(same_params != changed && !drawn_this_frame);
'''+grab(s[s.index('const bool drawn_this_frame ='):],'if (!same_params) {','bundle = entry.bundle;')+r'''
            entry.last_param_frame = present_count;
        } while (false);
        assert(writes == unsigned(changed));
        assert(!memcmp(gpu.ptr(), cb.render_draw_params.ptr(), param_bytes));
        assert(!memcmp(entry.params.ptr(), gpu.ptr(), param_bytes));
    };
    cb.render_draw_params = entry.params;
    auto *bytes = reinterpret_cast<uint8_t *>(cb.render_draw_params.ptr());
    int frame = 1;
    submit(frame++, false);
    for (uint64_t i = 0; i < param_bytes; ++i) {
        bytes[i] ^= 0x80;
        submit(frame++, true);
        submit(frame++, false);
    }
    bytes[0] ^= 1;
    bytes[param_bytes - 1] ^= 1;
    submit(frame++, true);
    for (uint64_t i = 0; i < param_bytes; ++i) bytes[i] ^= 0xff;
    submit(frame++, true);
}
int main(int argc, char **) {
    for (bool feature : {false, true}) {
        for (bool indexed : {false, true}) {
            const bool replay = replay_first_instance(indexed, feature);
            if (argc > 1) {
                std::cout << replay;
                continue;
            }
#ifdef OLD
            assert(replay);
#else
            assert(replay == feature);
#endif
        }
    }
    if (argc > 1) return 0;
    for (unsigned n : {1, 3, 4, 16, 17, 65}) check_updates(n);
    for (unsigned usage = 0; usage < 32; ++usage) {
        assert(freed(false, usage) == 1);
#ifdef WEBGPU_SKIP_UNBINDABLE_EPOCH
        assert(freed(true, usage) == int(!usage || (usage & 12) != 0));
#else
        assert(freed(true, usage) == 1);
#endif
    }
    int bad=0;
    for(bool indexed:{false,true}){
        bad+=run(indexed,false,true,3,2)>0;
        assert(run(indexed,true,true,3,2)>0);
        assert(!run(indexed,true,true,3,2,true));
        assert(!run(indexed,true,true,3,2,false,1));
        for(unsigned n:{1,2,3,4,5,31,64,257,1000}){
            for(unsigned i=0;i<n;i++)assert(run(indexed,false,false,n,i)>0);
        }
    }
    assert(freed(true,4)&&freed(true,8)&&freed(false,16)&&freed(true,0));
    std::cout<<"unsupported writes "<<bad<<", attachment epoch delta "<<freed(true,16)<<", single edit bytes of 20000 "<<run(true,true,false,1000,500)<<std::endl;
#ifdef OLD
    assert(bad==2);
#else
    assert(!bad);
#endif
#ifdef WEBGPU_SKIP_UNBINDABLE_EPOCH
    assert(!freed(true,16));
#else
    assert(freed(true,16));
#endif
#ifdef WEBGPU_TRIM_INDIRECT_UPLOADS
    assert(run(true,true,false,1000,500)<=64);
#else
    assert(run(true,true,false,1000,500)==20000);
#endif
}
'''
with tempfile.TemporaryDirectory() as d:
    p=Path(d)/'test.cpp'
    p.write_text(code)
    skip = '-DWEBGPU_SKIP_UNBINDABLE_EPOCH'
    trim = '-DWEBGPU_TRIM_INDIRECT_UPLOADS'
    for opts in ([['-DOLD']] if base else [[], [skip], [trim], [skip, trim]]):
        print('Testing', ' '.join(opts) or 'control', flush=True)
        # Windows clang++ distributions may omit the UBSan runtime. Keep the
        # same checks, trapping on violations without a runtime dependency.
        compiler = os.environ.get('CXX', 'g++')
        trap = os.name == 'nt' and 'clang' in Path(compiler).name.lower()
        sanitizer = '-fsanitize-trap=undefined' if trap else '-fno-sanitize-recover=undefined'
        subprocess.run([compiler,'-std=c++17','-O2','-fsanitize=undefined',sanitizer,*opts,str(p),'-o',d+'/test'],check=True)
        if '--pixels' in sys.argv[2:]:
            routes = subprocess.check_output([d+'/test', '--routes'], text=True)
            subprocess.run(['node', Path(__file__).with_name('first-instance.mjs'), routes], check=True)
        subprocess.run([d+'/test'],check=True)
