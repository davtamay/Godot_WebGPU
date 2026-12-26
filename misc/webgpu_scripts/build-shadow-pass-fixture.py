#!/usr/bin/env python3
"""Build a deterministic, GPU-baked fixture with an explicitly chosen template."""

import argparse
import os
import re
import shutil
import subprocess
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--editor", required=True, type=Path)
parser.add_argument("--template", required=True, type=Path)
parser.add_argument("--output", required=True, type=Path)
parser.add_argument("--threads", choices=("yes", "no"), default="yes")
args = parser.parse_args()
editor, template = args.editor.resolve(strict=True), args.template.resolve(strict=True)
output = args.output.resolve()
if output.exists():
    raise ValueError("Use a new output directory to preserve earlier evidence")
project = output / "project"
shutil.copytree(Path(__file__).parent / "shadow_merge_fixture", project)
export = output / "export"
export.mkdir()
(project / "export_presets.cfg").write_text(
    f'''[preset.0]
name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter="build.gd"
script_export_mode=2

[preset.0.options]
custom_template/release="{template.as_posix()}"
variant/thread_support={"true" if args.threads == "yes" else "false"}
shader_baker/enabled=true
shader_baker/missing_shaders=0
webgpu/enabled=true
webgpu/bake_fp16_variants=true
html/export_icon=false
html/canvas_resize_policy=2
html/focus_canvas_on_start=true
compression/mode=2
progressive_web_app/enabled=false
''',
    encoding="utf-8",
)
env = dict(os.environ, GODOT_TINT_PATH=str(editor.parent / "tint.exe"))
env.pop("GODOT_TINT_PATH_SUBGROUPS", None)
startup = None
if os.name == "nt":
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = 0
base = [str(editor), "--audio-driver", "Dummy", "--path", str(project)]
for label, command in [
    ("scene", base + ["--headless", "--script", "res://build.gd"]),
    ("import", base + ["--headless", "--editor", "--import"]),
    (
        "export",
        base
        + [
            "--verbose",
            "--rendering-method",
            "forward_plus",
            "--rendering-driver",
            "vulkan",
            "--export-release",
            "Web",
            str(export / "game.html"),
        ],
    ),
]:
    log_path = output / (label + ".log")
    with log_path.open("wb") as log:
        subprocess.run(
            command, env=env, stdout=log, stderr=subprocess.STDOUT, timeout=600, check=True, startupinfo=startup
        )
    text = log_path.read_text(encoding="utf-8", errors="replace")
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
    if re.search(r"^ERROR:|SCRIPT ERROR|FATAL|excluding shader|this shader variant will be missing", text, re.M):
        raise RuntimeError(f"{label} reported an error; see {log_path}")
print(export, flush=True)
