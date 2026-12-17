#!/usr/bin/env python3
"""Check motion attachment packing, shader declarations and depth sampler scope."""
import os
from pathlib import Path
import subprocess
import tempfile

if not __debug__:
    raise RuntimeError("Use Python with assertions enabled.")

root = Path(__file__).resolve().parents[2]
rd = root / "servers/rendering/renderer_rd"
web = root / "drivers/webgpu/rendering_device_driver_webgpu"
header = web.with_suffix(".h").read_text(encoding="utf8")
driver = web.with_suffix(".cpp").read_text(encoding="utf8")
renderer = (rd / "forward_clustered/render_forward_clustered.cpp").read_text(encoding="utf8")
shader = (rd / "shaders/forward_clustered/scene_forward_clustered.glsl").read_text(encoding="utf8")
sss = (rd / "shaders/effects/subsurface_scattering.glsl").read_text(encoding="utf8")


def block(source, start):
    i = source.index(start)
    return source[i:source.index("}", i)+1]


slot = block(header, "bool combined_slot_reads_depth(")
assert 'shader->subsurface_scattering = shader->name == "SubsurfaceScatteringShaderRD";' in driver
assert "combined_slot_reads_depth(set_index, uniform.binding)" in driver
assert "combined_slot_reads_depth(p_set_index, uniform.binding) ? _get_nonfiltering_sampler()" in driver
assert "reads_depth ? WGPUSamplerBindingType_NonFiltering" in driver
assert "layout(set = 2, binding = 0) uniform sampler2D source_depth;" in sss
assert "texture(source_depth, uv)" in sss and "(vec2(ssC) + 0.5) / vec2(params.screen_size)" in sss
live = block(renderer, "if (velocity_buffer.is_valid() && specular.is_null()")
warm = block(renderer, "if (!p_specular && p_pack_velocity)")
assert "motion_vectors, view_count, using_webgpu)" in renderer
start = shader.index("#ifdef MOTION_VECTORS", shader.index("out vec4 frag_color;"))
outputs = shader[start:shader.index('#include "../scene_forward_aa_inc.glsl"', start)]
start = shader.index("#ifdef WEBGPU_SCENE_BAKE", shader.index("vec2 prev_position_uv ="))
assignment = shader[start:shader.index("#endif", start)+6]

fixture = """
#include <cassert>
#include <cstdint>
#include <utility>
#define SWAP(a,b) std::swap(a,b)
struct Slot {
    int id;
    bool is_valid() const { return id != 0; }
    bool is_null() const { return !is_valid(); }
};
struct RenderForwardClustered {
    bool using_webgpu;
    static RenderForwardClustered *get_singleton() {
        static RenderForwardClustered instance;
        return &instance;
    }
};
struct Shader {
    bool combined_slots_read_depth, subsurface_scattering;
""" + slot + """
};
int main() {
    for (bool gpu : {false,true}) for (bool p_specular : {false,true}) for (bool motion : {false,true}) {
        RenderForwardClustered::get_singleton()->using_webgpu = gpu;
        Slot specular{p_specular ? 1 : 0}, velocity_buffer{motion ? 2 : 0};
        struct { Slot write[3]; } attachments{{{3},specular,velocity_buffer}};
        bool p_pack_velocity = gpu;
        """ + live + """
        if (motion) {
            """ + warm + """
        }
        assert(specular.id == attachments.write[1].id);
        assert(velocity_buffer.id == attachments.write[2].id);
        assert(specular.id == (p_specular ? 1 : gpu && motion ? 2 : 0));
        assert(velocity_buffer.id == (motion && (!gpu || p_specular) ? 2 : 0));
    }
    for (bool all : {false,true}) for (bool scatter : {false,true}) {
        Shader shader{all,scatter};
        for (int set = 0; set < 4; ++set) for (int binding = 0; binding < 4; ++binding) {
            assert(shader.combined_slot_reads_depth(set,binding) == (all || (scatter && set == 2 && binding == 0)));
        }
    }
}
"""
with tempfile.TemporaryDirectory() as tmp:
    cpp = Path(tmp) / "test.cpp"
    binary = Path(tmp) / ("test.exe" if os.name == "nt" else "test")
    cpp.write_text(fixture)
    env = dict(os.environ)
    if os.name == "nt":
        from SCons.Environment import Environment
        compiler = Environment(tools=["msvc", "mslink"], TARGET_ARCH="amd64")
        env.update(compiler["ENV"])
        cc = [compiler.WhereIs("cl"), "/nologo"]
        cmd = cc + ["/EHsc", "/std:c++17", str(cpp), "/Fe" + str(binary)]
        preprocess = cc + ["/EP", str(cpp)]
    else:
        cc = [os.environ.get("CXX", "c++")]
        cmd = cc + ["-std=c++17", str(cpp), "-o", str(binary)]
        preprocess = cc + ["-E", "-P", str(cpp)]
    subprocess.run(cmd, cwd=tmp, env=env, check=True)
    subprocess.run([str(binary)], cwd=tmp, check=True)
    for webgpu in (False, True):
        for specular in (False, True):
            for motion in (False, True):
                flags = {"WEBGPU_SCENE_BAKE": webgpu, "MODE_SEPARATE_SPECULAR": specular, "MOTION_VECTORS": motion}
                defines = "".join("#define "+name+"\n" for name, enabled in flags.items() if enabled)
                cpp.write_text(defines + outputs + "\n#ifdef MOTION_VECTORS\n" + assignment + "\n#endif\n")
                actual = subprocess.check_output(preprocess, cwd=tmp, env=env, text=True)
                loc = 1 if webgpu and not specular else 2
                size = 4 if webgpu else 2
                value = "prev_position_uv - position_uv"
                if webgpu:
                    value = "vec4("+value+", 0.0, 1.0)"
                expected = f"layout(location = {loc}) out vec{size} motion_vector; motion_vector = {value};" if motion else ""
                assert actual.split() == expected.split(), (flags, actual)
print("Motion output declarations, live/precompiled attachment ordering and depth sampler scope passed")
