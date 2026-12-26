#!/usr/bin/env python3
"""The version of the run-time shader module that belongs to this source tree.

The engine reads the bindings of a shader the module compiled as if the export
had compiled it, so both have to run the same passes. The module's build writes
the version into it, and the exporter only accepts the one it was built with.
"""

import hashlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]

FILES = [
    "drivers/webgpu/shader_passes_webgpu.cpp",
    "drivers/webgpu/shader_passes_webgpu.h",
    "drivers/webgpu/spirv_preprocess.cpp",
    "drivers/webgpu/spirv_preprocess.h",
    # The steps around them, and with build.sh the version of Tint.
    "misc/webgpu_scripts/shader_module/CMakeLists.txt",
    "misc/webgpu_scripts/shader_module/build.sh",
    "misc/webgpu_scripts/shader_module/module.cpp",
    "misc/webgpu_scripts/shader_module/shader_worker.js",
    "thirdparty/glslang/glslang/build_info.h",
]


def shader_module_version():
    digest = hashlib.sha256()
    for name in FILES:
        # A checkout on Windows may have changed the line endings.
        digest.update(name.encode() + b"\0" + (ROOT / name).read_bytes().replace(b"\r\n", b"\n") + b"\0")
    return digest.hexdigest()[:16]


if __name__ == "__main__":
    print(shader_module_version())
