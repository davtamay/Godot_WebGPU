// CPU-only Godot method extraction. Containers and hardware handles are test doubles.
#include <algorithm>
#include <cassert>
#include <cmath>
#include <cstdint>
#include <iostream>
#include <map>
#include <set>
#include <utility>
#include <vector>

#define ERR_FAIL_NULL_V(p, v) assert(p)
#define ERR_FAIL_NULL(p) assert(p)
#define ERR_FAIL_COND_V(p, v) assert(!(p))
#define ERR_FAIL_COND(p) assert(!(p))
#define ERR_FAIL_INDEX(p, n) assert((p) >= 0 && (p) < (n))
#define ERR_CONTINUE(p) assert(!(p))
#define DEV_ASSERT(p) assert(p)
#define MIN(a,b) ((a)<(b)?(a):(b))
#define SWAP std::swap
namespace RSE {enum {LIGHT_SPOT, LIGHT_OMNI, LIGHT_AREA, INSTANCE_MESH=4, INSTANCE_PARTICLES=5, INSTANCE_LIGHT=6, INSTANCE_GEOMETRY_MASK=(1<<4)|(1<<5)};}
namespace Math {
    uint32_t next_power_of_2(uint32_t x){ if(!x)return 0;uint32_t bit=1;while(bit<x)bit*=2;return bit; }
    using std::sqrt;
}
struct RID {
    int id;
    RID(int v=0):id(v){}
    bool operator<(RID o)const{return id<o.id;}
    bool operator==(RID o)const{return id==o.id;}
    bool is_valid()const{return id!=0;}
};
template<typename K, typename V>struct KeyValue {
    K key;
    V value;
    KeyValue(const std::pair<const K,V>&p):key(p.first),value(p.second){}
};
template<typename T>struct Vector {
    std::vector<T> v;
    Vector&write=*this;
    const T *ptr()const{return v.data();}
    T&operator[](size_t i){return v.at(i);}
    int size()const{return static_cast<int>(v.size());}
    void clear(){v.clear();}
    void resize(size_t n){v.resize(n);}
};
template<typename T>struct Owner {
    std::map<RID,T> m;
    T*get_or_null(RID key){return m.count(key)?&m.at(key):nullptr;}
};
struct Owners:std::map<RID,uint32_t>{bool has(RID r)const{return count(r)>0;}};
struct ShadowAtlas {
    struct Quadrant {
        struct Shadow {RID owner;uint64_t version=0,alloc_tick=0;};
        Vector<Shadow> shadows;
        uint32_t subdivision=0;
    } quadrants[4];
    int size=0,size_order[4]={0,1,2,3};
    bool use_16_bits=false;
    uint32_t smallest_subdiv=0;
    RID depth;
    Owners shadow_owners;
};
struct LightInstance {int light_type=RSE::LIGHT_SPOT;uint64_t last_scene_pass=0;std::set<RID> shadow_atlases;};
struct OS {uint64_t tick=0;static OS*get_singleton(){static OS state;return &state;} uint64_t get_ticks_msec(){return tick;}};
struct RD {static RD*get_singleton(){static RD state;return &state;}void free_rid(RID){}};
struct RendererSceneRenderRD {static RendererSceneRenderRD*get_singleton(){static RendererSceneRenderRD state;return &state;} uint64_t get_scene_pass(){return 13;}};
struct AtlasFixture {
    enum:uint32_t{QUADRANT_SHIFT=27,OMNI_LIGHT_FLAG=1<<26,SHADOW_INDEX_MASK=OMNI_LIGHT_FLAG-1,SHADOW_INVALID=0xFFFFFFFF};
    Owner<ShadowAtlas> shadow_atlas_owner;
    Owner<LightInstance> light_instance_owner;
    uint64_t shadow_atlas_realloc_tolerance_msec=500;
#ifdef CONTROL
#include "atlas_old.inc"
#else
#include "atlas.inc"
#endif
    void exercise(int type){
        OS::get_singleton()->tick=100;
        auto &atlas=shadow_atlas_owner.m[1];
        auto &target=light_instance_owner.m[2];
        target.light_type=type;target.last_scene_pass=13;
        const bool omni=type==RSE::LIGHT_OMNI;
        auto update=[&](float coverage,uint64_t version){return shadow_atlas_update_light(1,2,coverage,version);};
        assert(!update(.1f,1));
        shadow_atlas_set_size(1,1024,false);
        shadow_atlas_set_quadrant_subdivision(1,0,16);
        shadow_atlas_set_quadrant_subdivision(1,1,4);
        auto &low=atlas.quadrants[0].shadows;
        auto &high=atlas.quadrants[1].shadows;
        assert(update(.2f,1));
        assert(!update(.2f,1));
        assert(low[0].owner==2 && low[0].version==1);
        if(omni)assert(low[1].owner==2 && low[1].version==1);
        // Fill all preferred slots with visible owners.
        for(int i=0;i<4;i++){
            light_instance_owner.m[10+i].last_scene_pass=13;
            assert(shadow_atlas_update_light(1,10+i,.49f,1));
        }
        assert(!update(.49f,1)); // Within allocation tolerance.
        OS::get_singleton()->tick=700;
        const auto key=atlas.shadow_owners.at(2);
        const uint64_t stamp=uint64_t(1)<<39;
        assert(update(.49f,stamp));
        int repeats=0;
        for(int i=0;i<120;i++){OS::get_singleton()->tick+=16;repeats+=update(.49f,stamp);}
        assert(atlas.shadow_owners.at(2)==key && low[0].alloc_tick==100);
        std::cout<<"type="<<type<<" retained repeats="<<repeats<<"/120\n";
#ifdef CONTROL
        assert(repeats==120);
#else
        assert(!repeats && low[0].version==stamp);
        if(omni)assert(low[1].version==stamp);
        assert(update(.49f,stamp+1));
        assert(!update(.49f,stamp+1));
        // Mark one spot evictable. Omni must wait for two adjacent slots.
        light_instance_owner.m[10].last_scene_pass=1;
        if(omni){
            assert(!update(.49f,stamp+1));
            light_instance_owner.m[11].last_scene_pass=2;
        }
        assert(update(.49f,stamp+1)); // Successful relocation itself requires drawing.
        assert(!update(.49f,stamp+1));
        assert(!low[0].owner.is_valid() && !low[0].version);
        assert(!atlas.shadow_owners.has(10) && light_instance_owner.m[10].shadow_atlases.empty());
        assert(high[0].owner==2 && high[0].version==stamp+1);
        if(omni){
            assert(!low[1].owner.is_valid() && !low[1].version);
            assert(high[1].owner==2 && high[1].version==stamp+1);
            assert(!atlas.shadow_owners.has(11));
        }
        // Same-size retained update, and eviction of both halves through the second one.
        assert(update(.49f,stamp+2));
        if(omni)assert(high[1].version==stamp+2);
        _shadow_atlas_invalidate_shadow(&high[omni?1:0],1,&atlas,1,omni?1:0);
        assert(!atlas.shadow_owners.has(2) && target.shadow_atlases.empty());
        assert(!high[0].owner.is_valid());
        if(omni)assert(!high[1].owner.is_valid());
        assert(update(.49f,stamp+2));
        shadow_atlas_set_size(1,2048,true);
        assert(target.shadow_atlases.empty() && atlas.shadow_owners.empty());
        assert(update(.49f,stamp+2));
        assert(!update(.49f,stamp+2));
        shadow_atlas_set_quadrant_subdivision(1,1,16);
        assert(!atlas.shadow_owners.has(2));
        assert(update(.49f,stamp+2));
#endif
    }
};
#include "scene.h"
int main(){
    for(int type:{RSE::LIGHT_SPOT,RSE::LIGHT_OMNI,RSE::LIGHT_AREA})AtlasFixture{}.exercise(type);
    RendererSceneCull{}.exercise();
}
