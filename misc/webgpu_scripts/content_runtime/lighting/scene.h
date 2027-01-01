// Only the light-vs-geometry branch is extracted. Simulate the spatial pair
// list and the BVH rebuild performed by Godot on an instance layer change.
struct RendererSceneCull {
    RendererSceneCull *singleton=this;
    struct Instance;
    struct InstancePair{Instance *a,*b;};
    struct InstanceData{enum{FLAG_GEOM_LIGHTING_DIRTY=1,FLAG_GEOM_PROJECTOR_SOFTSHADOW_DIRTY=2};int flags=0;uint32_t layer_mask=0;};
    struct Scenario{InstanceData instance_data[2];} scenario;
    struct Instance{int base_type=RSE::INSTANCE_MESH;void*base_data=nullptr;uint32_t layer_mask=1;Scenario *scenario=nullptr;int array_index=0;std::vector<InstancePair> pairs;};
    struct Geometry{uint32_t layer=0;void set_layer_mask(uint32_t mask){layer=mask;}} geometry;
    template<typename T>struct HashSet:std::set<T>{using Iterator=typename std::set<T>::iterator;};
    struct InstanceGeometryData{
        Geometry*geometry_instance=nullptr;
        HashSet<Instance*> lights;
        bool can_cast_shadows=true;
        int projector_count=0,softshadow_count=0;
    };
    struct InstanceLightData{
        uint32_t cull_mask=1,shadow_caster_mask=2;
        bool uses_projector=true,uses_softshadow=true;
        std::set<Instance*> geometries;
        int32_t shadow_dirty_count=0;
        uint32_t light_update_frame_id=0,light_intersects_multiple_cameras_timeout_frame_id=0;
        bool light_intersects_multiple_cameras=false;
#ifdef CONTROL
#include "lamp_old.inc"
#else
#include "lamp.inc"
#endif
    };
    Owner<Instance> instance_owner;
    bool queued=false;
    void _instance_queue_update(Instance*,bool,bool){queued=true;}
    void _unpair_instance(Instance *inst){
        for(auto pair:inst->pairs)_instance_unpair(pair.b,pair.a);
        inst->pairs.clear();
    }
#ifdef CONTROL
#include "pairs_old.inc"
#else
#include "pairs.inc"
#endif
    void exercise(){
        InstanceGeometryData geom;
        geom.geometry_instance=&geometry;
        auto &g=instance_owner.m[30];
        g.scenario=&scenario;g.base_data=&geom;
        InstanceLightData data;
        Instance lamp;lamp.base_type=RSE::INSTANCE_LIGHT;lamp.base_data=&data;
        Instance unrelated;unrelated.base_type=8;
        auto pair=[&](){
            _instance_pair(&lamp,&g);
            g.pairs.push_back({&g,&lamp});
            g.pairs.push_back({&unrelated,&g});
        };
        auto settle=[&]() {while(data.is_shadow_dirty())data.decrement_shadow_dirty();};
        auto change=[&](uint32_t layer,bool before,bool after){
            settle();queued=false;
            instance_set_layer_mask(30,layer);
            assert(geometry.layer==layer&&queued&&data.is_shadow_dirty()==before);
            assert(!geom.lights.size()&&!data.geometries.size()&&!geom.projector_count&&!geom.softshadow_count);
            settle();pair();
            assert(data.is_shadow_dirty()==after);
            assert(bool(geom.lights.count(&lamp))==bool(layer&data.cull_mask));
            assert(geom.projector_count==int(bool(layer&data.cull_mask)));
            assert(geom.softshadow_count==int(bool(layer&data.cull_mask)));
        };
        pair();
        int excluded=0,actual=0;
        for(int i=0;i<120;i++){move(&g);excluded+=data.is_shadow_dirty();}
#ifdef CONTROL
        assert(excluded==120);
        std::cout<<"previous moving receiver dirty="<<excluded<<"/120\n";
        return;
#else
        assert(!excluded && geom.lights.size()==1 && data.geometries.size()==1);
        material(&g,false);material(&g,true);
        assert(!data.is_shadow_dirty());
        change(3,false,true);
        for(int i=0;i<120;i++){settle();move(&g);actual+=data.is_shadow_dirty();}
        assert(actual==120);
        change(1,true,false); // caster leaves but remains a receiver
        change(2,false,true); // caster only
        settle();move(&g);
        assert(data.is_shadow_dirty()&&geom.lights.empty());
        settle();material(&g,false);
        assert(data.is_shadow_dirty());
        settle();move(&g);assert(!data.is_shadow_dirty());
        material(&g,true);assert(data.is_shadow_dirty());
        change(4,true,false); // leaves both
        change(1,false,false);
        data.shadow_caster_mask=1;data.make_shadow_dirty();
        settle();move(&g);assert(data.shadow_dirty_count==2);
        data.detect_light_intersects_multiple_cameras(11);
        data.detect_light_intersects_multiple_cameras(11);
        move(&g);assert(data.shadow_dirty_count==1);
        settle();data.shadow_caster_mask=0;
        _unpair_instance(&g);assert(!data.is_shadow_dirty());
        // Two reverse-order raw contacts. A change may affect just one lamp.
        InstanceLightData otherData;
        Instance second;second.base_type=RSE::INSTANCE_LIGHT;second.base_data=&otherData;
        g.pairs={{&lamp,&g},{&g,&second}};otherData.shadow_caster_mask=1;
        g.base_type=RSE::INSTANCE_PARTICLES;
        move(&g);assert(!data.is_shadow_dirty()&&otherData.is_shadow_dirty());
        g.pairs.clear();
        // Check independent high-bit and zero masks, old and new layer eligibility,
        // and receiver-only pairing across the whole product of these sample sets.
        constexpr uint32_t masks[]={0,1,2,3,0x80000000,0xFFFFFFFF};
        int transitions=0;
        for(auto recv:masks)for(auto cast:masks)for(auto from:masks)for(auto to:masks){
            if(from==to)continue;
            data.cull_mask=recv;data.shadow_caster_mask=cast;g.layer_mask=from;
            pair();change(to,bool(cast&from),bool(cast&to));
            settle();move(&g);assert(data.is_shadow_dirty()==bool(cast&to));
            _unpair_instance(&g);transitions++;
        }
        std::cout<<"independent layer transitions="<<transitions<<"\n";
        std::cout<<"moving receiver dirty="<<excluded<<"/120, real caster dirty="<<actual<<"/120, transitions OK\n";
#endif
    }
};
