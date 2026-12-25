#!/usr/bin/env python3
"""Puts a built shader module into web export templates.

  package.py stamp <build_dir>
      Records which sources the module in <build_dir> was built from. build.sh
      runs this.
  package.py add <build_dir> <template.zip>...
      Adds the module to templates that were built from the commit that is
      checked out. Refuses a module whose sources have changed since.

The exporter takes a module only from a template of its own engine build. A
module can stay in use across commits as long as its own sources are the same,
so only this script has to run again.
"""

import hashlib
import json
import subprocess
import sys
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
STAMP = "sources.sha256"

# Everything in the repository that decides what the module does.
SOURCES = [
    "drivers/webgpu/bake_passes_webgpu.cpp",
    "drivers/webgpu/bake_passes_webgpu.h",
    "drivers/webgpu/spirv_preprocess.cpp",
    "drivers/webgpu/spirv_preprocess.h",
    "misc/webgpu_scripts/shader_module/CMakeLists.txt",
    "misc/webgpu_scripts/shader_module/build.sh",
    "misc/webgpu_scripts/shader_module/module.cpp",
    "modules/glslang/SCsub",
    "thirdparty/glslang",
]


def hash_sources() -> str:
    digest = hashlib.sha256()
    for source in SOURCES:
        path = ROOT / source
        for file in sorted(path.rglob("*")) if path.is_dir() else [path]:
            if file.is_file():
                # Line endings depend on the checkout, not on the source.
                content = file.read_bytes().replace(b"\r\n", b"\n")
                digest.update(f"{file.relative_to(ROOT).as_posix()} {len(content)}\n".encode())
                digest.update(content)
    return digest.hexdigest()


def add(build: Path, templates: list[Path]) -> None:
    stamp = build / STAMP
    if not stamp.is_file() or stamp.read_text().strip() != hash_sources():
        sys.exit(f"The module in {build} was built from other sources. Run build.sh again.")
    engine = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, check=True, capture_output=True, text=True).stdout
    # The worker and Emscripten's loader become one script.
    script = (build / "godot_shader_module.js").read_bytes() + b"\n" + (HERE / "shader_worker.js").read_bytes()
    files = {
        "godot.shaders.js": script,
        "godot.shaders.wasm": (build / "godot_shader_module.wasm").read_bytes(),
        "godot.shaders.json": json.dumps({"engine": engine.strip()}).encode(),
    }
    for template in templates:
        # A zip entry cannot be replaced, so an earlier module means a new file.
        with zipfile.ZipFile(template) as source:
            kept = [(info, source.read(info)) for info in source.infolist() if info.filename not in files]
        written = template.with_name(template.name + ".new")
        with zipfile.ZipFile(written, "w", zipfile.ZIP_DEFLATED) as target:
            for info, content in kept:
                target.writestr(info, content)
            for name, content in files.items():
                target.writestr(name, content)
        written.replace(template)
        print(f"{template}: shader module for engine {engine[:9]}")


def main() -> None:
    arguments = sys.argv[1:]
    if len(arguments) == 2 and arguments[0] == "stamp":
        (Path(arguments[1]) / STAMP).write_text(hash_sources() + "\n")
    elif len(arguments) >= 3 and arguments[0] == "add":
        add(Path(arguments[1]), [Path(name) for name in arguments[2:]])
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
