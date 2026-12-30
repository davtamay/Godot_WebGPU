"""Compile the real driver method against an observing queue. Run with activated emsdk."""
from pathlib import Path
import os
import subprocess
import tempfile

base = Path(__file__).resolve().parents[2]
source = (base / "drivers/webgpu/rendering_device_driver_webgpu.cpp").read_text()
body = source[source.index("bool RenderingDeviceDriverWebGPU::texture_write_initial("):source.index("void RenderingDeviceDriverWebGPU::command_copy_texture(")]
rd = (base / "servers/rendering/rendering_device.cpp").read_text()
assert rd.count("driver->texture_write_initial(") == 1
assert rd.index("RID RenderingDevice::texture_create(") < rd.index("driver->texture_write_initial(") < rd.index("RID RenderingDevice::texture_create_shared(")
mock = (base / "drivers/webgpu/frame_trace_webgpu.h").read_text().replace("#pragma once", "") + r"""
#include <cassert>
#include <cstdint>
#include <vector>
#include <algorithm>
#define MAX std::max
int live=1, mainThread=1, proxies=0;
#define WEBGPU_MAIN_THREAD_GUARD(...) if (!mainThread) { proxies++;mainThread=1;bool ok=__VA_ARGS__;mainThread=0;return ok; }
int godot_js_webgpu_initial_upload(){return live;}
int emscripten_is_main_runtime_thread(){return mainThread;}
enum { WGPUTextureUsage_CopyDst=1,WGPUTextureUsage_RenderAttachment=2,WGPUTextureUsage_StorageBinding=4 };
enum { WGPUTextureFormat_R8Unorm, WGPUTextureFormat_RGBA8Unorm, WGPUTextureFormat_RGBA8UnormSrgb,WGPUTextureFormat_BC1RGBAUnorm,WGPUTextureFormat_BC1RGBAUnormSrgb,WGPUTextureFormat_BC5RGUnorm,WGPUTextureFormat_RGBA16Float,WGPUTextureFormat_RGB9E5Ufloat };
struct TextureInfo {
 enum {SWIZZLE_EXPAND_NONE=0};
 bool owned=true,borrowed=false;int texture=1,swizzle_expand=0,usage=1,wgpu_format=WGPUTextureFormat_RGBA8Unorm;
};
struct TextureID{TextureInfo *id;};
struct TextureFormat{uint32_t width,height,mipmaps,array_layers=1;};
struct WGPUExtent3D{uint32_t width,height,depth;};
struct WGPUTexelCopyBufferLayout{uint32_t bytesPerRow,rowsPerImage;};
struct Vector3i{};
struct WGPUTexelCopyTextureInfo{int handle;unsigned level,layer;};
WGPUTexelCopyTextureInfo _texel_copy_texture_info(int h,unsigned i,Vector3i,unsigned layer){return {h,i,layer};}
template<typename T> struct Vector:std::vector<T>{using std::vector<T>::vector;const T*ptr()const{return this->data();}};
std::vector<uint8_t> snapshot;
unsigned calls=0, levels=11;
void wgpuQueueWriteTexture(int,WGPUTexelCopyTextureInfo*d,const uint8_t*p,uint64_t n,WGPUTexelCopyBufferLayout*l,WGPUExtent3D*e){
 assert(d->handle==1 && d->level==calls%levels && d->layer==calls/levels);
 calls++;
 assert(l->bytesPerRow*l->rowsPerImage==n);
 assert(e->width>0 && e->height>0 && e->depth==1);
 snapshot.insert(snapshot.end(),p,p+n);
}
struct RenderingDeviceDriverWebGPU{
 bool use_array_upload=false,use_initial_upload=true;int xr_import_epoch=0,queue=1;
 bool texture_write_initial(TextureID,const TextureFormat&,const Vector<Vector<uint8_t>>&);
};
"""
cases = r"""
int main(){
 RenderingDeviceDriverWebGPU r;
 TextureInfo t;
 Vector<uint8_t> a;
 for(unsigned fmt=0;fmt<=5;fmt++){
   t.wgpu_format=fmt; unsigned w=1024,h=256;
   unsigned size=0;
   for(int j=0;j<11;j++){
     if(fmt>=3)size+=((w+3)/4)*((h+3)/4)*(fmt==5?16:8);
     else size+=w*h*(fmt==0?1:4);
     w=MAX(1u,w/2);h=MAX(1u,h/2);
   }
   a.resize(size);for(unsigned i=0;i<size;i++)a[i]=(i*17)&255;
   assert(r.texture_write_initial({&t},{1024,256,11},{a}));
   assert(calls==11 && std::equal(snapshot.begin(),snapshot.end(),a.begin(),a.end()));
   a[0]^=1;assert(snapshot[0]!=a[0]);
   calls=0;snapshot.clear();a.pop_back();
   assert(!r.texture_write_initial({&t},{1024,256,11},{a}) && calls==0);
 }
 t.wgpu_format=1;a.resize(262144);
 levels=1;auto send=[&](){return r.texture_write_initial({&t},{256,256,1},{a});};
 live=0;assert(!send());live=1;mainThread=0;assert(!send());mainThread=1;
 r.xr_import_epoch=1;assert(!send());r.xr_import_epoch=0;
 r.use_initial_upload=false;assert(!send());r.use_initial_upload=true;
 t.owned=false;assert(!send());t.owned=true;
 t.borrowed=true;assert(!send());t.borrowed=false;
 t.usage=5;assert(!send());t.usage=1;
 t.swizzle_expand=1;assert(!send());t.swizzle_expand=0;
 t.wgpu_format=999;assert(!send());t.wgpu_format=1;
 assert(calls==0 && send() && calls==1);
 calls=0; snapshot.clear(); levels=2;
 Vector<Vector<uint8_t>> all(12);
 for(int i=0;i<12;i++) all[i].resize((256*256+128*128)*8,i);
 auto array=[&](){return r.texture_write_initial({&t},{256,256,2,12},all);};
 t.wgpu_format=WGPUTextureFormat_RGBA16Float;
 live=2; mainThread=0;
 assert(!array() && proxies==0);
 r.use_array_upload=true;
 all.back().pop_back(); assert(!array() && calls==0); all.back().push_back(11);
 live=1; assert(!array() && calls==0);live=2;
 r.xr_import_epoch=1; assert(!array() && calls==0);r.xr_import_epoch=0;
 t.borrowed=true; assert(!array() && calls==0);t.borrowed=false;
 assert(!r.texture_write_initial({&t},{256,256,2,11},all) && calls==0);
 proxies=0;assert(array() && calls==24 && proxies==1 && !mainThread);
 size_t pos=0;for(const auto &layer:all){
   assert(std::equal(layer.begin(),layer.end(),snapshot.begin()+pos));pos+=layer.size();
 }
 assert(pos==snapshot.size());
 calls=0; levels=1;snapshot.clear();mainThread=1;
 t.wgpu_format=WGPUTextureFormat_RGB9E5Ufloat;
 for(auto &layer:all) layer.resize(256*256*4);
 assert(r.texture_write_initial({&t},{256,256,1,12},all) && calls==12);
 calls=0;
 for(auto &layer:all) layer.resize(1024*1024*4);
 assert(!r.texture_write_initial({&t},{1024,1024,1,12},all) && calls==0);
}
"""
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory)
    (path / "test.cpp").write_text(mock + body + cases)
    sdk = Path(os.environ["EMSDK"])
    subprocess.run([os.environ["EMSDK_PYTHON"], sdk / "upstream/emscripten/em++.py", "test.cpp", "-std=c++17", "-sALLOW_MEMORY_GROWTH", "-o", "test.js"], cwd=path, check=True)
    subprocess.run([os.environ["EMSDK_NODE"], "test.js"], cwd=path, check=True)
print("PASS: first-use levels, contiguous bytes, copy lifetime, short input, disabled, worker, device, XR, 12-layer HDR order, one proxy, late invalid layer and bounded fallback")
