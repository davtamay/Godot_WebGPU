#!/usr/bin/env python3
"""Exercise the Forward+ metadata eligibility and slot writes from the renderer."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parents[2] / "servers/rendering/renderer_rd"
folder = root / "forward_clustered"
source = Path(sys.argv[1] if len(sys.argv) > 1 else folder / "render_forward_clustered.cpp").read_text()
header = (folder / "render_forward_clustered.h").read_text()
shader = (root / "shaders/forward_clustered/scene_forward_clustered.glsl").read_text()
inc = (root / "shaders/forward_clustered/scene_forward_clustered_inc.glsl").read_text()
assert "sc_shared_draw_metadata() ? draw_call.uv_offset : instances.data[instance_index].flags" in shader
assert "sc_shared_draw_metadata() ? draw_call.multimesh_motion_vectors_previous_offset : instances.data[instance_index].layer_mask" in shader
assert "sc_packed_1() >> 17" in inc


def block(text, marker):
    start = text.index(marker)
    left = text.index("{", start)
    depth = 1
    for pos in range(left + 1, len(text)):
        depth += (text[pos] == "{") - (text[pos] == "}")
        if not depth:
            return text[start:pos + 1]
    raise ValueError(marker)


def conditional(marker):
    k = source.index(marker)
    return block(source[source.rindex("if constexpr", 0, k):], "if constexpr")


fixture = r"""
#include <cstdint>
#include <cstdio>
enum { PASS_MODE_COLOR, PASS_MODE_DEPTH_MATERIAL, PASS_MODE_SHADOW };
enum { COLOR_PASS_FLAG_TRANSPARENT=1, COLOR_PASS_FLAG_SEPARATE_SPECULAR=2,
       COLOR_PASS_FLAG_MULTIVIEW=4, COLOR_PASS_FLAG_MOTION_VECTORS=8,
       INSTANCE_DATA_FLAG_PARTICLES=16 };
struct PushConstantUbershader { uint32_t words[4]; };
""" + block(header, "struct DrawMetadata {") + ";\n" + block(header, "struct PushConstant {") + r""";
static_assert(sizeof(PushConstant) == 32);
struct Instance { unsigned flags, layer_mask; };
struct Owner { int instance_count; unsigned base_flags; };
struct Surface { Owner *owner; };
struct Params { const DrawMetadata *draw_metadata; };
struct Info { int repeat; };
struct Specialization { bool multimesh; bool shared_draw_metadata = false; };
struct Pipeline { bool ubershader; };

template<int p_pass_mode, int p_color_pass_flags>
bool run() {
    // All transitions reuse the same push constants, just as successive draws do.
    const bool material = p_pass_mode == PASS_MODE_DEPTH_MATERIAL;
    PushConstant push_constant = { 0, material ? 0xaabbccddu : 0u, 0, 0, {} };
    DrawMetadata storage[3] = {};
    for (unsigned bits=0; bits<256; ++bits) {
        const uint32_t i = bits % 3;
        const uint32_t p_offset = 0;
        Instance instance_data{0x81000000u | bits, 1u << (bits % 32)};
        DrawMetadata *snapshot = storage;
""" + block(source, "if (snapshot) {") + r"""
        Owner owner{(bits&1) ? 9 : 1, (bits&2) ? INSTANCE_DATA_FLAG_PARTICLES : 0u};
        Surface surface{&owner};
        Surface *surf=&surface;
        Info element_info{(bits&4) ? 2 : 1};
        Specialization pipeline_specialization{bool(bits&8)};
        const bool emulate_point_size = bits&16;
        Pipeline pipeline_key{bool(bits&32)};
        Params params{(bits&64) ? nullptr : storage};
        Params *p_params=&params;
        push_constant.base_index = i;
        push_constant.multimesh_motion_vectors_current_offset = 37;
        push_constant.multimesh_motion_vectors_previous_offset = 51;
""" + conditional("pipeline_specialization.shared_draw_metadata =") + "\n" + conditional("const DrawMetadata &metadata =") + r"""
        const bool eligible = p_pass_mode == PASS_MODE_COLOR &&
            (p_color_pass_flags == 0 || p_color_pass_flags == 2) &&
            !(bits & (2|4|16|64)) && (!(bits&1) || (bits&8));
        const bool used = eligible && !pipeline_key.ubershader;
        if (pipeline_specialization.shared_draw_metadata != eligible ||
                push_constant.base_index != i || push_constant.multimesh_motion_vectors_current_offset != 37 ||
                push_constant.uv_offset != (used ? instance_data.flags : material ? 0xaabbccddu : 0u) ||
                push_constant.multimesh_motion_vectors_previous_offset != (used ? instance_data.layer_mask : 51u)) {
            std::fprintf(stderr,"Unexpected fields for mode %d pass %d case %u\n",p_pass_mode,p_color_pass_flags,bits);
            return false;
        }
    }
    return true;
}
int main(){
    return !(run<PASS_MODE_COLOR,0>() && run<PASS_MODE_COLOR,1>() && run<PASS_MODE_COLOR,2>() &&
             run<PASS_MODE_COLOR,4>() && run<PASS_MODE_COLOR,8>() && run<PASS_MODE_COLOR,10>() &&
             run<PASS_MODE_DEPTH_MATERIAL,0>() && run<PASS_MODE_SHADOW,0>());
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
        cmd = [compiler.WhereIs("cl"), "/nologo", "/EHsc", "/std:c++17", str(cpp), "/Fe" + str(binary)]
    else:
        cmd = [os.environ.get("CXX", "c++"), "-std=c++17", str(cpp), "-o", str(binary)]
    subprocess.run(cmd, cwd=tmp, env=env, check=True)
    subprocess.run([str(binary)], cwd=tmp, check=True)
print("Forward+ draw metadata eligibility, slot reuse and fallback cases passed")
