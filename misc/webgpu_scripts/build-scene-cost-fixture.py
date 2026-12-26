#!/usr/bin/env python3
"""Export an isolated fixed-pose renderer workload from unchanged project resources."""

import argparse
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("prepare_startup", here / "prepare-startup.py")
preparation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preparation)

parser = argparse.ArgumentParser(description=__doc__)
for name in ("project", "config", "editor", "template", "output"):
    parser.add_argument("--" + name, required=True, type=Path)
args = parser.parse_args()
source = args.project.resolve(strict=True)
output = args.output.resolve()
if output.exists() or output.is_relative_to(source):
    raise ValueError("Use a new output directory outside the source project")
editor, template = args.editor.resolve(strict=True), args.template.resolve(strict=True)
config = json.loads(args.config.read_text(encoding="utf-8"))
if not config.get("poses") or not config.get("scene"):
    raise ValueError("Specify a scene and one or more camera poses")
before = preparation.inventory(source)
if any(name in before for name in ("render-cost.json", "render-cost.gd", "render-cost.tscn")):
    raise ValueError("Source project uses a reserved fixture filename")
stage = output / "project"
shutil.copytree(source, stage, ignore=lambda base, names: [n for n in names if n in preparation.EXCLUDED])
if preparation.inventory(stage) != before:
    raise ValueError("Staging changed source resources")
(stage / "render-cost.json").write_text(json.dumps(config), encoding="utf-8")
shutil.copy2(here / "scene_cost_fixture/main.gd", stage / "render-cost.gd")
(stage / "render-cost.tscn").write_text(
    '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://render-cost.gd" id="1"]\n[node name="RenderCost" type="Node3D"]\nscript = ExtResource("1")\n',
    encoding="utf-8",
)
project = (stage / "project.godot").read_text(encoding="utf-8")
project = re.sub(r"^run/main_scene=.*$", 'run/main_scene="res://render-cost.tscn"', project, flags=re.M)
# Preserve singleton declarations so unchanged project scripts still compile.
# The fixture disables their processing before instantiating the source scene.
(stage / "project.godot").write_text(project, encoding="utf-8")
for name in ("webgpu_pipelines.pack", "webgpu_pipelines.keys"):
    (stage / name).unlink(missing_ok=True)
(stage / "export_presets.cfg").write_text(
    f'''[preset.0]
name="Web"
platform="Web"
runnable=true
export_filter="all_resources"
include_filter="*.json"
exclude_filter=""
script_export_mode=2

[preset.0.options]
custom_template/release="{template.as_posix()}"
variant/thread_support=true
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
export = output / "export"
export.mkdir()
env = dict(os.environ, GODOT_TINT_PATH=str(editor.parent / "tint.exe"))
env.pop("GODOT_TINT_PATH_SUBGROUPS", None)
startup = None
if os.name == "nt":
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = 0
base = [str(editor), "--audio-driver", "Dummy", "--path", str(stage)]
for label, command in [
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
    print(label, flush=True)
    log_path = output / (label + ".log")
    with log_path.open("wb") as log:
        subprocess.run(
            command, env=env, stdout=log, stderr=subprocess.STDOUT, check=True, timeout=1800, startupinfo=startup
        )
    text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", log_path.read_text(encoding="utf-8", errors="replace"))
    if re.search(r"^ERROR:|SCRIPT ERROR|FATAL|excluding shader|this shader variant will be missing", text, re.M):
        raise RuntimeError(f"{label} reported errors; see {log_path}")
if preparation.inventory(source) != before:
    raise ValueError("Source project changed during fixture export")


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


(output / "manifest.json").write_text(
    json.dumps(
        {
            "source": str(source),
            "source_sha256": before,
            "source_unchanged": True,
            "config": config,
            "editor_sha256": sha(editor),
            "template_sha256": sha(template),
            "export_sha256": {p.name: sha(p) for p in export.iterdir() if p.is_file()},
            "scope": "Static rendering cost; not gameplay or streaming performance",
        },
        indent=2,
    ),
    encoding="utf-8",
)
print(export, flush=True)
