"""Compile extracted production predicates and queue update code with mock handles."""
from pathlib import Path
import sys, subprocess, tempfile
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
struct {uint32_t indirect_param_writes=0,bundle_texture_invalidations=0,attachment_only_frees=0;} perf;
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
        if(!same_params && (entry.params_baked || drawn_this_frame)) continue;
'''+grab(s[s.index('const bool drawn_this_frame ='):],'if (!same_params) {','bundle = entry.bundle;')+r'''
        assert(!memcmp(output.data(),cb.render_draw_params.ptr(),param_bytes));
        assert(!memcmp(entry.params.ptr(),cb.render_draw_params.ptr(),param_bytes));
    }while(false);
    return sent;
}
int main(){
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
    for opts in ([['-DOLD']] if base else [[],['-DWEBGPU_SKIP_UNBINDABLE_EPOCH','-DWEBGPU_TRIM_INDIRECT_UPLOADS']]):
        subprocess.run(['g++','-std=c++17','-O2','-fsanitize=undefined',*opts,str(p),'-o',d+'/test'],check=True)
        subprocess.run([d+'/test'],check=True)
