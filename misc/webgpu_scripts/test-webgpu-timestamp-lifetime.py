#!/usr/bin/env python3
"""Exercise production timestamp mapping with delayed success and device loss."""
import os
from pathlib import Path
import subprocess
import tempfile

driver = Path(__file__).resolve().parents[2] / "drivers/webgpu"
header = (driver / "rendering_device_driver_webgpu.h").read_text()
source = (driver / "rendering_device_driver_webgpu.cpp").read_text()


def between(text, start, end):
    index = text.index(start)
    return text[index:text.index(end, index)]


fixture = r"""
#include <algorithm>
#include <cassert>
#include <cstdint>
#include <vector>
using WGPUQuerySet = void *;
using WGPUBuffer = void *;
using WGPUCommandEncoder = void *;
using WGPUCommandBuffer = void *;
using WGPUStringView = int;
using WGPUMapAsyncStatus = int;
using std::size_t;
template<class T> struct LocalVector: std::vector<T> {
    void erase(T v){ std::vector<T>::erase(std::find(this->begin(),this->end(), v)); }
};
constexpr int WGPUCallbackMode_AllowSpontaneous=1, WGPUMapAsyncStatus_Success=1, WGPUMapMode_Read=1;
#define WGPU_BUFFER_MAP_CALLBACK_INFO_INIT {}
#define ERR_FAIL_NULL(x) assert(x)
#define WEBGPU_MAIN_THREAD_GUARD(...)
int destroyed=0, buffers=0, queries=0, unmaps=0;
#define memdelete(p) do { ++destroyed; delete p; } while(0)
struct WGPUBufferMapCallbackInfo {
    int mode;
    void *userdata1,*userdata2;
    void (*callback)(int,int,void*,void*);
};
std::vector<WGPUBufferMapCallbackInfo> pending;
void wgpuBufferMapAsync(void*,int,int,size_t,WGPUBufferMapCallbackInfo cb){pending.push_back(cb);}
void *wgpuDeviceCreateCommandEncoder(void *d,void*){return d;}
void *wgpuCommandEncoderFinish(void *d,void*){return d;}
void wgpuCommandEncoderResolveQuerySet(void*,void*,int,unsigned,void*,int){}
void wgpuCommandEncoderCopyBufferToBuffer(void*,void*,int,void*,int,uint64_t){}
void wgpuQueueSubmit(void*,int,void**){}
void wgpuCommandBufferRelease(void*){}
void wgpuCommandEncoderRelease(void*){}
void wgpuQuerySetRelease(void*){queries++;}
void wgpuBufferRelease(void*){buffers++;}
void wgpuBufferUnmap(void*){unmaps++;}
const void *wgpuBufferGetConstMappedRange(void*,int,size_t){static uint64_t data[]={5,7};return data;}
struct QueryPoolID {void *id;};
struct RenderingDeviceDriverWebGPU {
    void *device=this,*queue=this;
    void timestamp_query_pool_free(QueryPoolID p);
"""
fixture += between(header, "struct TimestampPoolInfo {", "WGPUSampler nonfiltering_substitute_sampler") + "};\n"
fixture += between(source, "void RenderingDeviceDriverWebGPU::_resolve_timestamp_pools() {", "\n}\n") + "\n}\n"
for method in ["timestamp_query_pool_free", "_release_timestamp_pool"]:
    fixture += between(source, "void RenderingDeviceDriverWebGPU::" + method + "(", "\n}\n") + "\n}\n"
fixture += r"""
int main(){
    RenderingDeviceDriverWebGPU driver;
    for(int mode=0;mode<4;mode++){
        auto *pool=new RenderingDeviceDriverWebGPU::TimestampPoolInfo;
        pool->query_set=pool->resolve=pool;
        for(auto &r:pool->readbacks)r.buffer=&r;
        pool->values.resize(2);
        driver.timestamp_pools.push_back(pool);
        for(int i=0;i<4;i++){
            pool->written=2;pool->resolve_pending=true;
            driver._resolve_timestamp_pools();
        }
        assert(pending.size()==3);
        if(mode%2==0)driver.timestamp_query_pool_free({pool});
        while(!pending.empty()){
            assert(destroyed==mode && buffers==4*mode && queries==mode);
            auto cb=pending.back();pending.pop_back();
            cb.callback(mode<2?WGPUMapAsyncStatus_Success:0,0,cb.userdata1,cb.userdata2);
        }
        if(mode%2==1){
            assert(pool->values_count==(mode<2?2u:0u));
            driver.timestamp_query_pool_free({pool});
        }
        assert(destroyed==mode+1 && buffers==4*(mode+1) && queries==mode+1);
        assert(driver.timestamp_pools.empty());
    }
    assert(unmaps==6);
}
"""
with tempfile.TemporaryDirectory() as directory:
    cpp = Path(directory) / "timestamps.cpp"
    binary = cpp.with_suffix(".exe" if os.name == "nt" else "")
    cpp.write_text(fixture)
    subprocess.run([os.environ.get("CXX", "c++"), "-std=c++17", "-O2", str(cpp), "-o", str(binary)], check=True)
    subprocess.run([str(binary)], check=True)
print("PASS timestamp map success and cancellation, free before/after, ring full and exactly-once release")
