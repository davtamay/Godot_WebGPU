"""Compile the actual setter in a small C++ fixture against a counted allocator."""
from pathlib import Path
from subprocess import check_output
root=Path(__file__).resolve().parents[4]
src='servers/rendering/renderer_rd/forward_mobile/render_forward_mobile.cpp'
legacy=check_output(['git','-C',str(root),'show','1fd99b10675de71d1bc2b2736a3693f407fe1770:'+src],text=True)
fresh=(root/src).read_text()
head="""
#include <cstring>
#include <cassert>
#include <iostream>
using namespace std;
struct Color { float x,y,z,w; };
struct Capture { Color sh[9]; };
struct RenderForwardMobile {
    struct {
        int acquired=0, released=0;
        Capture *alloc() { acquired++; return new Capture; }
        void free(Capture *p){ released++; delete p; }
    } geometry_instance_lightmap_sh;
    static RenderForwardMobile *get_singleton(){ static RenderForwardMobile mobile; return &mobile; }
    struct GeometryInstanceForwardMobile {
        Capture *lightmap_sh=nullptr;
        unsigned dirty=0;
        void _mark_dirty() { ++dirty; }
        void set_lightmap_capture(const Color *p_sh9);
    };
};
"""
foot="""
int main(){
    RenderForwardMobile::GeometryInstanceForwardMobile actor;
    auto &allocator=RenderForwardMobile::get_singleton()->geometry_instance_lightmap_sh;
    actor.set_lightmap_capture(nullptr);
    Color src[9]{};
    actor.set_lightmap_capture(src);
    const unsigned before=actor.dirty;
    auto *const address=actor.lightmap_sh;
    for(int i=0;i<1000;i++){
        if (i<500) for(int k=0;k<9;k++)src[k]=Color{float(i),float(k),0.125f*i,0.25f*k};
        actor.set_lightmap_capture(src);
        assert(actor.lightmap_sh==address && memcmp(src,actor.lightmap_sh->sh,sizeof(src))==0);
    }
    std::cout<<"1000 updates, dirty notifications "<<actor.dirty-before<<", changes through sample 500"<<std::endl;
    assert(actor.dirty-before==EXPECTED);
    actor.set_lightmap_capture(nullptr);
    assert(!actor.lightmap_sh);
    actor.set_lightmap_capture(nullptr);
    actor.set_lightmap_capture(src);
    assert(actor.lightmap_sh && memcmp(src,actor.lightmap_sh->sh,sizeof(src))==0);
    actor.set_lightmap_capture(nullptr);
    assert(allocator.acquired==2 && allocator.released==2);
    if(!EXPECTED)assert(actor.dirty==4);
}
"""
for name,source,expected in [('prior',legacy,1000),('fresh',fresh,0)]:
    a=source.index("void RenderForwardMobile::GeometryInstanceForwardMobile::set_lightmap_capture(")
    b=source.index('\n}',a)+2
    (Path('probes_'+name+'.cpp')).write_text(head+source[a:b]+foot.replace('EXPECTED',str(expected)))
