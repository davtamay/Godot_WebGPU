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
mock = r"""
#include <cassert>
#include <cstdint>
#include <vector>
#include <algorithm>
#define MAX std::max
int live=1, mainThread=1;
int godot_js_webgpu_initial_upload(){return live;}
int emscripten_is_main_runtime_thread(){return mainThread;}
enum { WGPUTextureUsage_CopyDst=1,WGPUTextureUsage_RenderAttachment=2,WGPUTextureUsage_StorageBinding=4 };
enum { WGPUTextureFormat_R8Unorm, WGPUTextureFormat_RGBA8Unorm, WGPUTextureFormat_RGBA8UnormSrgb,WGPUTextureFormat_BC1RGBAUnorm,WGPUTextureFormat_BC1RGBAUnormSrgb,WGPUTextureFormat_BC5RGUnorm };
struct TextureInfo {
 enum {SWIZZLE_EXPAND_NONE=0};
 bool owned=true,borrowed=false;int texture=1,swizzle_expand=0,usage=1,wgpu_format=WGPUTextureFormat_RGBA8Unorm;
};
struct TextureID{TextureInfo *id;};
struct TextureFormat{uint32_t width,height,mipmaps;};
struct WGPUExtent3D{uint32_t width,height,depth;};
struct WGPUTexelCopyBufferLayout{uint32_t bytesPerRow,rowsPerImage;};
struct Vector3i{};
struct WGPUTexelCopyTextureInfo{int handle;unsigned level;};
WGPUTexelCopyTextureInfo _texel_copy_texture_info(int h,unsigned i,Vector3i,int){return {h,i};}
template<typename T> struct Vector:std::vector<T>{const T*ptr()const{return this->data();}};
std::vector<uint8_t> snapshot;
unsigned calls=0;
void wgpuQueueWriteTexture(int,WGPUTexelCopyTextureInfo*d,const uint8_t*p,uint64_t n,WGPUTexelCopyBufferLayout*l,WGPUExtent3D*e){
 assert(d->handle==1 && d->level==calls++);
 assert(l->bytesPerRow*l->rowsPerImage==n);
 assert(e->width>0 && e->height>0 && e->depth==1);
 snapshot.insert(snapshot.end(),p,p+n);
}
struct RenderingDeviceDriverWebGPU{
 bool use_initial_upload=true;int xr_import_epoch=0,queue=1;
 bool texture_write_initial(TextureID,const TextureFormat&,const Vector<uint8_t>&);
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
   assert(r.texture_write_initial({&t},{1024,256,11},a));
   assert(calls==11 && std::equal(snapshot.begin(),snapshot.end(),a.begin(),a.end()));
   a[0]^=1;assert(snapshot[0]!=a[0]);
   calls=0;snapshot.clear();a.pop_back();
   assert(!r.texture_write_initial({&t},{1024,256,11},a) && calls==0);
 }
 t.wgpu_format=1;a.resize(262144);
 auto send=[&](){return r.texture_write_initial({&t},{256,256,1},a);};
 live=0;assert(!send());live=1;mainThread=0;assert(!send());mainThread=1;
 r.xr_import_epoch=1;assert(!send());r.xr_import_epoch=0;
 r.use_initial_upload=false;assert(!send());r.use_initial_upload=true;
 t.owned=false;assert(!send());t.owned=true;
 t.borrowed=true;assert(!send());t.borrowed=false;
 t.usage=5;assert(!send());t.usage=1;
 t.swizzle_expand=1;assert(!send());t.swizzle_expand=0;
 t.wgpu_format=999;assert(!send());t.wgpu_format=1;
 assert(calls==0 && send() && calls==1);
}
"""
with tempfile.TemporaryDirectory() as directory:
    path = Path(directory)
    (path / "test.cpp").write_text(mock + body + cases)
    sdk = Path(os.environ["EMSDK"])
    subprocess.run([os.environ["EMSDK_PYTHON"], sdk / "upstream/emscripten/em++.py", "test.cpp", "-std=c++17", "-o", "test.js"], cwd=path, check=True)
    subprocess.run([os.environ["EMSDK_NODE"], "test.js"], cwd=path, check=True)
print("PASS: first-use levels, contiguous bytes, copy lifetime, short input, disabled, worker, device, XR and shape fallbacks")
