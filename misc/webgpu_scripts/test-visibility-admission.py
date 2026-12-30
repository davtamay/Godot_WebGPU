#!/usr/bin/env python3
"""Exercise the forward-mobile camera guard shared by both visibility paths."""
import os
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parents[2]
source = (root / "servers/rendering/renderer_rd/forward_mobile/render_forward_mobile.cpp").read_text(encoding="utf-8")
first = source.index("bool ordinary_view =")
guard = source[first:source.index("// Keep the existing merge boundaries", first)]
for path in ("WebGPUInstances::begin(", "WebGPUClusters::begin("):
    call = source.index(path, first)
    assert "ordinary_view &&" in source[source.rindex("if (", first, call):call], path

fixture = r"""
#include <cassert>
#include <cstdio>
struct Vector2 {
    float x = 0, y = 0;
    bool operator==(Vector2 b) const { return x == b.x && y == b.y; }
};
struct Camera {
    unsigned view_count = 1;
    Vector2 taa_jitter;
    bool cam_orthogonal = false, calculate_motion_vectors = false;
};
namespace RSE { enum { VIEWPORT_DEBUG_DRAW_DISABLED = 0 }; }
static bool active = false;
struct XRServer {
    static XRServer *get_singleton() { static XRServer server; return &server; }
    XRServer &get_primary_interface() { return *this; }
    bool is_null() const { return !active; }
};

bool admitted(unsigned flags) {
    Camera view;
    const auto *camera = &view;
    struct { bool used_opaque_stencil; } scene_state = {bool(flags & 1)};
    bool is_multiview = flags & 2;
    bool is_reflection_probe = flags & 4;
    if (flags & 8) view.view_count = 2;
    if (flags & 16) view.taa_jitter.y = -0.001f;
    view.cam_orthogonal = flags & 32;
    view.calculate_motion_vectors = flags & 64;
    auto get_debug_draw_mode = [flags]() { return flags & 128; };
    active = flags & 256;
""" + guard + r"""
    return ordinary_view;
}
int main() {
    for (unsigned flags = 0; flags != 512; ++flags) {
#ifdef XR_DISABLED
        assert(admitted(flags) == ((flags & 255) == 0));
#else
        assert(admitted(flags) == (flags == 0));
#endif
    }
    puts("PASS 512 visibility combinations, including stereo, motion, reflections and jitter.");
}
"""

with tempfile.TemporaryDirectory() as directory:
    cpp = Path(directory) / "admission.cpp"
    binary = cpp.with_suffix(".exe" if os.name == "nt" else "")
    cpp.write_text(fixture, encoding="utf-8")
    for flags in ([], ["-DXR_DISABLED"]):
        subprocess.run([os.environ.get("CXX", "c++"), "-std=c++17", "-Wall", "-Wextra", "-Werror",
                        *flags, str(cpp), "-o", str(binary)], cwd=directory, check=True)
        subprocess.run([str(binary)], cwd=directory, check=True)
