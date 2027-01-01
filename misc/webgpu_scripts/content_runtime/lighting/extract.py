"""Generate the tests directly from the renderer files, including a pinned negative control."""
from pathlib import Path
import subprocess
engine = Path(__file__).resolve().parents[4]
prefix='servers/rendering/'
reference='1fd99b10675de71d1bc2b2736a3693f407fe1770'
def read(name,control=False):
    file=prefix+name
    if control:
        return subprocess.check_output(['git','show',reference+':'+file],cwd=engine).decode()
    return (engine/file).read_text()
def span(s,start,end):
    i=s.index(start)
    return s[i:s.index(end,i)]
def function(s,sig,indent=''):
    return span(s,sig,'\n'+indent+'}')+'\n'+indent+'}\n'
atlas='renderer_rd/storage_rd/light_storage.cpp'
for control in (True,False):
    text=read(atlas,control)
    # Class scope is the fixture. Keep every method body verbatim.
    body=span(text,'void LightStorage::shadow_atlas_set_size(', 'void LightStorage::shadow_atlas_update(RID')
    Path('atlas_old.inc' if control else 'atlas.inc').write_text(body.replace('LightStorage::',''))
for control in (True,False):
    c=read('renderer_scene_cull.cpp',control)
    h=read('renderer_scene_cull.h',control)
    lamp=span(h,'bool is_shadow_dirty() const','\n\t\tInstanceLightData()')
    Path('lamp_old.inc' if control else 'lamp.inc').write_text(lamp)
    pair=''
    for name in ('_instance_pair','_instance_unpair'):
        # Extract the light-vs-geometry case only, excluding probe / decal / GI branches.
        block=span(c,'void RendererSceneCull::'+name+'(', '\n\t} else if (self->geometry_instance_pair_mask')
        pair+=block.replace('RendererSceneCull::','')+'\n\t}\n}\n'
    if not control:pair+=function(c,'void RendererSceneCull::_mark_geometry_shadows_dirty(').replace('RendererSceneCull::','')
    pair+=function(c,'void RendererSceneCull::instance_set_layer_mask(').replace('RendererSceneCull::','')
    update=span(c,'void RendererSceneCull::_update_instance(Instance','void RendererSceneCull::_unpair_instance(')
    motion=span(update,'//make sure lights are updated if it casts shadow','\n\t\tif (!p_instance->lightmap')
    pair+='void move(Instance *p_instance) { auto *geom = static_cast<InstanceGeometryData *>(p_instance->base_data);\n'+motion+'\n}\n'
    material=span(c,'if (can_cast_shadows != geom->can_cast_shadows)', 'geom->material_is_animated =')
    pair+='void material(Instance *p_instance, bool can_cast_shadows) { auto *geom=static_cast<InstanceGeometryData *>(p_instance->base_data);\n'+material+'\n}\n'
    Path('pairs_old.inc' if control else 'pairs.inc').write_text(pair)
assert 'light->shadow_caster_mask = RSG::light_storage->light_get_shadow_caster_mask(p_instance->base);' in update
assert update.index('light->make_shadow_dirty();') < update.index('light->shadow_caster_mask =') < update.index('pair.pair();')
assert h.index('_instance_pair(instance, pair->b);') < h.index('pair->a->pairs.add(&pair->list_a);')
assert 'pair->b->pairs.add(&pair->list_b);' in h
assert c.count('p_visible_layers & instance->layer_mask & RSG::light_storage->light_get_shadow_caster_mask(p_instance->base)')==4
assert 'case Dependency::DEPENDENCY_CHANGED_LIGHT:' in h
assert 'case Dependency::DEPENDENCY_CHANGED_CULL_MASK:' in h
for src in (read(atlas),subprocess.check_output(['git','show',reference+':drivers/gles3/storage/light_storage.cpp'],cwd=engine).decode()):
    assert 'DEPENDENCY_CHANGED_LIGHT' in function(src,'void LightStorage::light_set_shadow_caster_mask(')
    assert 'DEPENDENCY_CHANGED_CULL_MASK' in function(src,'void LightStorage::light_set_cull_mask(')
print('Extracted renderer and verified dependency, raw overlap and positional query paths.')
