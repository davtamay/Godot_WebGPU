#!/usr/bin/env python3
"""Headless lifecycle test of the installed add-on with cooperative scheduling."""
from pathlib import Path
import json
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
editor = Path(sys.argv[1]).resolve(strict=True)

with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp)
    (project / "project.godot").write_text('config_version=5\n[application]\nconfig/name="Paced streaming test"\n')
    subprocess.run([sys.executable, here / "install-world-stream.py", project], check=True)
    simple = '[gd_scene format=3]\n[node name="Area" type="Node3D"]\n'
    (project / "area.tscn").write_text(simple)
    cells = {}
    for name in ("a", "b"):
        (project / (name + ".tscn")).write_text(simple + f'[node name="{name}" type="Node3D" parent="."]\n')
        cells[name] = dict(area="area", bounds=[[-1,-1,-1],[1,1,1]], parent=".", bundle=name,
                           dependencies=[], scene="res://" + name + ".tscn")
    plan = dict(version=1, settings=dict(frame_budget_ms=3.0),
                areas={"area":dict(root="res://area.tscn", cells=list(cells))}, cells=cells)
    (project / "world.json").write_text(json.dumps(plan))
    (project / "check.gd").write_text('''extends SceneTree
const Host = preload("res://addons/world_stream/world.gd")
var player := Node3D.new()
var activated := {}
var prepared := {}
func _initialize():
    call_deferred("check")

func start_world() -> Node:
    var host := Host.new()
    host.observer = player
    host.manifest = "res://world.json"
    host.scene_units_per_frame = 1
    host.set_mesh_busy(true)
    root.add_child(host)
    return host

func check():
    root.add_child(player)
    var h := start_world()
    var store: Node = h.world.content
    store.changed.connect(func(id, phase):
        if phase == "prepared":
            assert(store.scene_roots(id).is_empty())
            prepared[id] = Engine.get_process_frames()
    )
    h.world.cell_activated.connect(func(id,_area):
        assert(not h.cell_ready(id))
        assert(prepared[id] < Engine.get_process_frames())
        activated[id] = Engine.get_process_frames()
    )
    for i in 10: await process_frame
    assert(prepared.is_empty() and activated.is_empty() and not h.cell_ready("a"))
    h.set_mesh_busy(false)
    for i in 150:
        if h.cell_ready("a") and h.cell_ready("b"): break
        await process_frame
    assert(activated.size() == 2 and activated.a != activated.b)
    assert(h.cell_ready("a") and h.cell_ready("b"))
    assert(h.world.scene_slice.peak == 1)
    assert(store.scene_roots("a").size() == 1)
    h.set_mesh_busy(true)
    assert(not h.cell_ready("a"))
    await h.stop()
    assert(not h.cell_ready("a") and h.world == null)
    h.queue_free()
    var waiting := start_world()
    for i in 10: await process_frame
    assert(waiting.world.content.state("a") == "loading")
    await waiting.stop()
    assert(waiting.world == null)
    waiting.queue_free()
    var standby := start_world()
    standby.world.activating = false
    standby.set_mesh_busy(false)
    for i in 120:
        if standby.world.content.state("a") == "prepared": break
        await process_frame
    assert(standby.world.content.state("a") == "prepared")
    var prepared_root: Node = standby.world.content._slots["a"].standby
    assert(is_instance_valid(prepared_root) and not prepared_root.is_inside_tree())
    await standby.stop()
    assert(not is_instance_valid(prepared_root))
    standby.queue_free()
    print("PASS paced activation, mesh contention, settled readiness, cancellation and retirement")
    quit()
''')
    run = subprocess.run([editor, "--headless", "--path", project, "--script", "res://check.gd",
                          "--quit-after", "600"], cwd=project, capture_output=True, text=True, timeout=25)
    output = run.stdout + run.stderr
    if run.returncode or "ERROR:" in output or "PASS paced" not in output or "leaked" in output:
        raise RuntimeError(output[-3400:])
    print(next(line for line in output.splitlines() if "PASS paced" in line))
