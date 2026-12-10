#!/usr/bin/env python3
"""Execute the driver's cache invalidation helpers against recycled handles.

The compiled bodies come from the driver. The fixture substitutes containers
and GPU release calls so handle reuse and release counts are deterministic;
the real browser profile-switch test separately checks WebGPU validation.
"""
from pathlib import Path
import os
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
source = (ROOT / 'drivers/webgpu/rendering_device_driver_webgpu.cpp').read_text()
begin = source.index('void RenderingDeviceDriverWebGPU::_uniform_set_cache_group(')
end = source.index('WGPUBindGroup RenderingDeviceDriverWebGPU::_uniform_set_build(', begin)
bodies = source[begin:end]

fixture = r'''
#include <cassert>
#include <cstdint>
#include <map>
#include <set>
#define DEV_ASSERT assert
using WGPUBindGroupLayout = void *;
using WGPUBindGroup = void *;
template<class K, class V> struct KeyValue { K key; V value; };
template<class K, class V> struct HashMap {
    std::map<K, KeyValue<K,V>> data;
    struct Iterator {
        typename std::map<K,KeyValue<K,V>>::iterator it;
        bool operator!=(const Iterator &other) const { return it != other.it; }
        Iterator &operator++() { ++it; return *this; }
        KeyValue<K,V> &operator*() { return it->second; }
    };
    Iterator begin() { return {data.begin()}; }
    Iterator end() { return {data.end()}; }
    bool has(K key) const { return data.count(key) != 0; }
    V &operator[](K key) { return data.try_emplace(key,KeyValue<K,V>{key,V{}}).first->second.value; }
    void insert(K key,V value) { (*this)[key] = value; }
    void erase(K key) { data.erase(key); }
    V *getptr(K key) { auto it=data.find(key);return it==data.end()?nullptr:&it->second.value; }
    void clear() { data.clear(); }
};
template<class T> struct HashSet : std::set<T> {
    bool is_empty() const { return this->empty(); }
};
std::map<WGPUBindGroup,int> releases;
void wgpuBindGroupRelease(WGPUBindGroup group) { assert(group); ++releases[group]; }
struct RenderingDeviceDriverWebGPU {
    struct UniformSetInfo {
        HashMap<WGPUBindGroupLayout,WGPUBindGroup> layout_groups;
        WGPUBindGroupLayout last_layout = nullptr;
        WGPUBindGroup last_group = nullptr;
        uint32_t last_offset_keep_mask = 0;
    };
    HashMap<WGPUBindGroupLayout,HashSet<UniformSetInfo *>> layout_uniform_sets;
    void _uniform_set_cache_group(UniformSetInfo *,WGPUBindGroupLayout,WGPUBindGroup);
    void _uniform_set_clear_groups(UniformSetInfo *);
    void _uniform_sets_drop_layout(WGPUBindGroupLayout);
};
'''
checks = r'''
int main() {
    RenderingDeviceDriverWebGPU driver;
    RenderingDeviceDriverWebGPU::UniformSetInfo a,b;
    auto layout=reinterpret_cast<void *>(uintptr_t(100));
    auto other=reinterpret_cast<void *>(uintptr_t(200));
    auto ga=reinterpret_cast<void *>(uintptr_t(1));
    auto gb=reinterpret_cast<void *>(uintptr_t(2));
    auto gc=reinterpret_cast<void *>(uintptr_t(3));
    driver._uniform_set_cache_group(&a,layout,ga);
    driver._uniform_set_cache_group(&b,layout,gb);
    driver._uniform_set_cache_group(&a,other,gc);
    a.last_layout=layout;a.last_group=ga;a.last_offset_keep_mask=7;
    b.last_layout=layout;b.last_group=gb;b.last_offset_keep_mask=1;
    driver._uniform_sets_drop_layout(layout);
    assert(!a.layout_groups.has(layout)&&!b.layout_groups.has(layout));
    assert(!a.last_layout&&!a.last_group&&!a.last_offset_keep_mask);
    assert(!b.last_layout&&!b.last_group&&!b.last_offset_keep_mask);
    assert(a.layout_groups.has(other)&&releases[gc]==0);
    assert(releases[ga]==1&&releases[gb]==1);
    assert(!driver.layout_uniform_sets.has(layout));
    // A different layout allocated at the same handle must obtain a new group.
    auto replacement=reinterpret_cast<void *>(uintptr_t(4));
    driver._uniform_set_cache_group(&a,layout,replacement);
    assert(a.layout_groups[layout]==replacement);
    driver._uniform_set_clear_groups(&b);
    driver._uniform_set_clear_groups(&a);
    assert(driver.layout_uniform_sets.data.empty());
    assert(releases[replacement]==1&&releases[gc]==1);
    driver._uniform_sets_drop_layout(layout);
    driver._uniform_sets_drop_layout(other);
    assert(releases[ga]==1&&releases[gb]==1&&releases[gc]==1&&releases[replacement]==1);
    // Ring replacement removes reverse users before the set is destroyed.
    for(uintptr_t i=10;i<110;i++) {
        auto group=reinterpret_cast<void *>(i);
        driver._uniform_set_cache_group(&a,layout,group);
        driver._uniform_set_clear_groups(&a);
        driver._uniform_sets_drop_layout(layout);
        assert(releases[group]==1&&driver.layout_uniform_sets.data.empty());
    }
}
'''
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    cpp, binary = root/'test.cpp', root/('test.exe' if os.name == 'nt' else 'test')
    cpp.write_text(fixture+bodies+checks)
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
print('Uniform-set layout lifetime: recycled handles, shared users, fast path and ring cleanup passed')
