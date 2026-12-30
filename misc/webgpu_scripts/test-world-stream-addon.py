#!/usr/bin/env python3
"""Build a tiny world and test a real Godot editor import, run and standalone pack."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
editor = str(Path(sys.argv[1]).resolve(strict=True))
admission = '--admission' in sys.argv[2:]


def run(*args, cwd, timeout=75):
    proc = subprocess.run(args, cwd=cwd, capture_output=True, text=True, timeout=timeout,
                          env=dict(os.environ, GODOT_SILENCE_ROOT_WARNING="1"))
    output = proc.stdout + proc.stderr
    if proc.returncode or "ERROR:" in output or "SCRIPT ERROR" in output:
        raise RuntimeError(f"{args}\n{output[-3900:]}")
    for line in output.splitlines():
        if "WORLD_STREAM_" in line:
            print(line)
    return output


with tempfile.TemporaryDirectory(prefix="godot-world-stream-") as tmp:
    work = Path(tmp)
    project = work / "fixture"
    project.mkdir()
    for name in ("main.tscn", "main.gd"):
        shutil.copy2(here / "world_stream_fixture" / name, project / name)
    (project / "project.godot").write_text('''config_version=5
[application]
config/name="World Stream fixture"
run/main_scene="res://main.tscn"
[editor_plugins]
enabled=PackedStringArray("res://addons/world_stream/plugin.cfg")
[rendering]
renderer/rendering_method="gl_compatibility"
''')
    (project / "export_presets.cfg").write_text('''[preset.0]
name="Check"
platform="Linux"
runnable=true
export_filter="all_resources"
include_filter=""
exclude_filter="stream/*.json"
export_path=""
script_export_mode=1
[preset.0.options]
world_stream/manifest="res://stream/world.json"
''')
    plan = {"application":"worldtest", "areas":{}, "settings":{"activation_distance":5, "required_distance":3,
            "retain_distance":10, "retention_seconds":0.1, "safety_seconds":0, "max_prepared_cells":2}}
    for zone, x in (("forest", 0), ("door", 100)):
        data = '[gd_scene format=3]\n\n[sub_resource type="BoxMesh" id="box"]\n\n[node name="Area" type="Node3D"]\n'
        for i in range(2):
            data += f'\n[node name="Box{i}" type="MeshInstance3D" parent="."]\ntransform = Transform3D(1, 0, 0, 0, 1, 0, 0, 0, 1, {x+i}, 0, 0)\nmesh = SubResource("box")\n'
        (project / (zone + ".tscn")).write_text(data)
        plan["areas"][zone] = {"scene":"res://" + zone + ".tscn", "bounds_padding":1}
    if admission:
        plan['settings'].update(admission_mode='combined', upload_budget_bytes=100, max_wait_frames=6, index_native_lods=True)
        for area in plan['areas'].values():
            area['upload_bytes_by_root'] = {'Box0': 35, 'Box1': 40}
    (project / "plan.json").write_text(json.dumps(plan))
    run(sys.executable, here / "install-world-stream.py", project, cwd=work)
    # Drive the same file selection signal as the menu, only in the temporary test project.
    addon = project / "addons/world_stream"
    original = (addon / "plugin.cfg").read_text()
    harness = addon / "editor_fixture.gd"
    harness.write_text('''@tool
extends "res://addons/world_stream/plugin.gd"

func _ready() -> void:
    _exercise_menu.call_deferred()

func _exercise_menu() -> void:
    picker.file_selected.emit("res://plan.json")
    while worker.is_started(): await get_tree().process_frame
    print("WORLD_STREAM_MENU_FINISHED")
    get_tree().quit()
''')
    (addon / "plugin.cfg").write_text(original.replace('script="plugin.gd"', 'script="editor_fixture.gd"'))
    build = run(editor, "--headless", "--path", project, "--editor", "--quit-after", "1200", cwd=work)
    assert "WORLD_STREAM_MENU_FINISHED" in build and "Verified world manifest res://stream/world.json" in build, build[-850:]
    assert "STREAM_BOUNDS " in build and "STREAM_FIDELITY " in build, build[-850:]
    if admission:
        cells = json.loads((project/'stream/world.json').read_text())['cells']
        assert [c['upload_bytes'] for c in cells.values()] == [75, 75]
        assert all(c['native_lod_meshes'] == [] for c in cells.values())
    (addon / "plugin.cfg").write_text(original)
    harness.unlink()
    run(editor, "--headless", "--path", project, "--editor", "--import", cwd=work)
    native = run(editor, "--headless", "--path", project, cwd=work)
    assert "WORLD_STREAM_TEST baked=false activations=2 ok=true" in native
    presets = project / "export_presets.cfg"
    config = presets.read_text()
    packs = []
    for platform in ("Linux", "Web"):
        presets.write_text(config.replace('platform="Linux"', f'platform="{platform}"'))
        pack = work / (platform + ".pck")
        result = run(editor, "--headless", "--path", project, "--export-pack", "Check", pack, cwd=work)
        assert "WORLD_STREAM_EXPORT" in result and pack.is_file(), result[-1000:]
        packs.append(pack)
    shutil.rmtree(project)
    for pack in packs:
        print("Loading", pack.name, "without the source project")
        result = run(editor, "--headless", "--main-pack", pack, "--", "packed", cwd=work)
        assert "WORLD_STREAM_TEST baked=true activations=2 ok=true" in result
        if admission:
            assert '"byte_limit":100' in result and '"mode":"combined"' in result
