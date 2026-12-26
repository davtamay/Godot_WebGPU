#!/usr/bin/env python3
"""Exports the phone test and packs it as one folder that any HTTPS host can serve.

usage: pack.py EDITOR RELEASE_TEMPLATE.zip OUT_DIR

RELEASE_TEMPLATE is single-threaded and has the shader module in it
(shader_module/package.py). The editor needs Tint and a display with Vulkan
(xvfb-run -a). Open OUT_DIR/index.html on the phone; the page does the rest.
"""

import gzip
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent

PRESET = """[preset.0]

name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter=""

[preset.0.options]

custom_template/release="{template}"
variant/extensions_support=false
variant/thread_support=false
vram_texture_compression/for_desktop=false
vram_texture_compression/for_mobile=false
shader_baker/enabled=true
shader_baker/missed_shaders=1
html/canvas_resize_policy=2
"""


def main() -> None:
    if len(sys.argv) != 4:
        sys.exit(__doc__)
    editor, template, out = (Path(argument).resolve() for argument in sys.argv[1:])
    with tempfile.TemporaryDirectory() as work:
        project, export = Path(work, "project"), Path(work, "export")
        shutil.copytree(HERE, project, ignore=shutil.ignore_patterns("page", "pack.py", "play.mjs", ".godot"))
        export.mkdir()
        (project / "export_presets.cfg").write_text(PRESET.format(template=template.as_posix()))
        command = [editor, "--path", project, "--rendering-method", "mobile", "--audio-driver", "Dummy"]
        subprocess.run([*command, "--export-release", "Web", export / "index.html"], check=True, timeout=600)
        config = json.loads(re.search(r"GODOT_CONFIG = (\{.*\});", (export / "index.html").read_text())[1])
        if not config.get("shaderModule"):
            sys.exit("The export has no shader module: see the warnings above.")
        # The page has the only canvas, and no service worker.
        config["ensureCrossOriginIsolationHeaders"] = False
        out.mkdir(parents=True, exist_ok=True)
        for name in ["index.js", "index.shaders.js", "index.shaders.wasm", "index.audio.worklet.js", "index.audio.position.worklet.js"]:
            shutil.copy(export / name, out / name)
        shutil.copy(export / "index.pck", out / "scene.bin")
        engine = gzip.compress((export / "index.wasm").read_bytes(), 9, mtime=0)
        (out / "engine.bin").write_bytes(engine)
    commit = subprocess.run([editor, "--version"], capture_output=True, text=True).stdout.strip().split(".")[-1]
    page = (HERE / "page/page.template.html").read_text()
    colors = (HERE / "page/colors.json").read_text().strip()
    for name, value in {"GODOT_CONFIG_JSON": json.dumps(config), "COLORS_JSON": colors, "ENGINE_SIZE": str(len(engine)), "ENGINE_COMMIT": commit}.items():
        page = page.replace(name, value)
    (out / "index.html").write_text(page)
    for file in sorted(out.iterdir()):
        print(f"{file.stat().st_size:>10}  {file.name}")


if __name__ == "__main__":
    main()
