#!/usr/bin/env python3
"""Execute the native dictionary-cache bodies with deterministic allocations.

This checks ownership, limits and validation exits. Python compression tests and
real browser exports separately verify actual Zstd decoding and shader identity.
"""
from pathlib import Path
import os
import subprocess
import tempfile

source = (Path(__file__).resolve().parents[2] / 'drivers/webgpu/rendering_device_driver_webgpu.cpp').read_text()
begin = source.index('bool RenderingDeviceDriverWebGPU::_decompress_wgsl(')
end = source.index('RenderingDeviceDriver::ShaderID RenderingDeviceDriverWebGPU::shader_create_from_container(', begin)
bodies = source[begin:end]
fixture = r'''
#include <cassert>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <set>
#include <string>
#include <vector>
#define ERR_FAIL_COND_V(c,v) do { if(c) return v; } while(0)
#define ERR_FAIL_COND_V_MSG(c,v,m) ERR_FAIL_COND_V(c,v)
#define ERR_FAIL_NULL_V(p,v) ERR_FAIL_COND_V(!(p),v)
constexpr int OK=0;
struct String : std::string {
    using std::string::string;
    String(const std::string &s):std::string(s){}
    static String hex_encode_buffer(const uint8_t *p,size_t n) {
        String result;const char *hex="0123456789abcdef";
        for(size_t i=0;i<n;i++){result+=hex[p[i]>>4];result+=hex[p[i]&15];}return result;
    }
};
template<class T> struct Vector : std::vector<T> {
    using std::vector<T>::vector;
    const T *ptr() const { return this->data(); }
};
template<class K,class V> struct KeyValue { K key; V value; };
template<class K,class V> struct HashMap {
    std::map<K,KeyValue<K,V>> data;
    struct Iterator {
        typename std::map<K,KeyValue<K,V>>::iterator it;
        bool operator!=(const Iterator &o)const{return it!=o.it;}
        Iterator &operator++(){++it;return *this;}
        KeyValue<K,V> &operator*(){return it->second;}
    };
    Iterator begin(){return {data.begin()};} Iterator end(){return {data.end()};}
    bool has(K k)const{return data.count(k)!=0;}
    V &operator[](K k){return data.at(k).value;}
    void insert(K k,V v){data.emplace(k,KeyValue<K,V>{k,v});}
    size_t size()const{return data.size();} void clear(){data.clear();}
};
template<class T> struct Ref {
    std::shared_ptr<T> value;
    bool is_null()const{return !value;} T *operator->(){return value.get();}
};
struct FileAccess {
    enum {READ}; Vector<uint8_t> bytes;
    static std::map<String,Vector<uint8_t>> files;
    static Ref<FileAccess> open(const String &name,int){
        if(!files.count(name))return {};
        auto p=std::make_shared<FileAccess>();p->bytes=files.at(name);return {p};
    }
    size_t get_length(){return bytes.size();}
    Vector<uint8_t> get_buffer(size_t){return bytes;}
};
std::map<String,Vector<uint8_t>> FileAccess::files;
struct CryptoCore { static int sha256(const uint8_t *p,size_t n,uint8_t *out){assert(n>=32);memcpy(out,p,32);return OK;} };
struct ZSTD_DDict_s { size_t allocation; }; using ZSTD_DDict=ZSTD_DDict_s;
struct ZSTD_DCtx {};
std::set<ZSTD_DDict *> live;size_t creates=0,frees=0,contexts=0;
bool fail_dictionary=false,fail_context=false,fail_decode=false;
ZSTD_DDict *ZSTD_createDDict(const void *,size_t n){
    if(fail_dictionary)return nullptr;auto p=new ZSTD_DDict{n+70000};live.insert(p);creates++;return p;
}
size_t ZSTD_sizeof_DDict(const ZSTD_DDict *p){return p->allocation;}
void ZSTD_freeDDict(ZSTD_DDict *p){assert(live.erase(p)==1);frees++;delete p;}
ZSTD_DCtx *ZSTD_createDCtx(){if(fail_context)return nullptr;contexts++;return new ZSTD_DCtx;}
void ZSTD_freeDCtx(ZSTD_DCtx *p){assert(contexts);contexts--;delete p;}
size_t ZSTD_decompress(void *out,size_t cap,const void *in,size_t n){if(n>cap||fail_decode)return size_t(-1);memcpy(out,in,n);return n;}
size_t ZSTD_decompress_usingDDict(ZSTD_DCtx *,void *out,size_t cap,const void *in,size_t n,const ZSTD_DDict *d){assert(live.count(const_cast<ZSTD_DDict *>(d)));return ZSTD_decompress(out,cap,in,n);}
bool ZSTD_isError(size_t n){return n==size_t(-1);}
struct RWLock { int readers=0;bool writer=false; };
struct RWLockRead { RWLock &l;RWLockRead(RWLock &p):l(p){assert(!l.writer);l.readers++;}~RWLockRead(){l.readers--;} };
struct RWLockWrite { RWLock &l;RWLockWrite(RWLock &p):l(p){assert(!l.writer&&!l.readers);l.writer=true;}~RWLockWrite(){l.writer=false;} };
struct RenderingDeviceDriverWebGPU {
    RWLock shader_dictionary_lock;
    HashMap<String,ZSTD_DDict *> shader_dictionaries;uint64_t shader_dictionary_bytes=0;
    bool _decompress_wgsl(const uint8_t *,uint32_t,uint32_t,uint8_t *,uint32_t);
    void _clear_shader_dictionaries();~RenderingDeviceDriverWebGPU();
    void _free_regional_depth_clear_warm(){}
    void _free_index_arena(){}
    void _free_sampler_bias_buffers(){}
};
Vector<uint8_t> payload(uint8_t id,size_t size=1048576){
    Vector<uint8_t> code(35,0);code[0]=id;code[32]='a';code[33]='b';code[34]='c';
    Vector<uint8_t> bytes(size,0);if(size)bytes[0]=id;
    FileAccess::files["res://.godot/webgpu/dictionaries/"+String::hex_encode_buffer(code.data(),32)+".zdict"]=bytes;
    return code;
}
'''
checks = r'''
int main(){
    uint8_t out[3];
    {
        RenderingDeviceDriverWebGPU driver;
        auto code=payload(1);
        auto decode=[&](const Vector<uint8_t> &v){return driver._decompress_wgsl(v.data(),uint32_t(v.size()),0x101,out,3);};
        assert(decode(code)&&memcmp(out,"abc",3)==0&&creates==1);
        assert(decode(code)&&creates==1); // Prepared table reuse.
        assert(decode(payload(2))&&decode(payload(3))&&frees==0);
        assert(decode(payload(4))&&creates==4&&frees==3); // Actual allocation cap.
        assert(driver.shader_dictionary_bytes<=4194304&&driver.shader_dictionaries.size()==1);
        assert(decode(code)&&creates==5); // Evicted dictionaries can load again.
        driver._clear_shader_dictionaries();assert(live.empty()&&driver.shader_dictionary_bytes==0);
        for(int i=10;i<27;i++)assert(decode(payload(uint8_t(i),64)));
        assert(driver.shader_dictionaries.size()==1); // Sixteen-entry cap, independent of bytes.
        size_t before=creates;
        assert(!decode(payload(30,1048577)));assert(creates==before);
        auto bad=payload(31);bad[0]=32;assert(!decode(bad)); // Missing hash path.
        auto corrupt=payload(33);
        FileAccess::files["res://.godot/webgpu/dictionaries/"+String::hex_encode_buffer(corrupt.data(),32)+".zdict"][0]=34;
        assert(!decode(corrupt)); // File hash must match reference.
        auto valid=payload(35);
        fail_dictionary=true;assert(!decode(valid));fail_dictionary=false;
        fail_context=true;assert(!decode(valid));fail_context=false;
        fail_decode=true;assert(!decode(valid));fail_decode=false;
        assert(decode(valid)&&contexts==0);
        assert(!driver._decompress_wgsl(valid.data(),32,0x101,out,3));
        assert(!driver._decompress_wgsl(valid.data(),35,0x201,out,3));
        assert(driver._decompress_wgsl(valid.data()+32,3,0,out,3));
        assert(!driver._decompress_wgsl(valid.data()+32,2,0,out,3));
        assert(driver._decompress_wgsl(valid.data()+32,3,1,out,3));
    }
    assert(live.empty()&&creates==frees&&contexts==0); // Destruction releases retained tables.
}
'''
with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    cpp, binary = root / 'test.cpp', root / ('test.exe' if os.name == 'nt' else 'test')
    cpp.write_text(fixture + bodies + checks)
    env = dict(os.environ)
    if os.name == 'nt':
        from SCons.Environment import Environment
        compiler = Environment(tools=['msvc', 'mslink'], TARGET_ARCH='amd64')
        env.update(compiler['ENV'])
        command = [compiler.WhereIs('cl'), '/nologo', '/EHsc', '/std:c++17', str(cpp), '/Fe' + str(binary)]
    else:
        command = [os.environ.get('CXX', 'c++'), '-std=c++17', str(cpp), '-o', str(binary)]
    subprocess.run(command, cwd=root, env=env, check=True)
    subprocess.run([str(binary)], cwd=root, check=True)
print('Shader dictionary lifetime: reuse, byte/count eviction, validation exits and destruction passed')
