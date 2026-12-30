#!/usr/bin/env python3
"""Deterministic budget tests and a live, installed WorldStream3D lifecycle."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
editor = Path(sys.argv[1]).resolve(strict=True)

with tempfile.TemporaryDirectory() as tmp:
    project = Path(tmp)
    (project / 'project.godot').write_text('config_version=5\n[application]\nconfig/name="Admission fixture"\n')
    subprocess.run([sys.executable, here / 'install-world-stream.py', project], check=True)
    source = '[gd_scene format=3]\n[node name="Area" type="Node3D"]\n'
    for name in ('Near', 'AlsoNear'):
        source += f'[node name="{name}" type="Node3D" parent="."]\n'
    (project / 'area.tscn').write_text(source)
    plan = dict(application='admission', settings=dict(frame_budget_ms=5, admission_mode='combined',
                                                       upload_budget_bytes=100, max_wait_frames=5),
                areas={'area': dict(scene='res://area.tscn', bounds=[[-1,-1,-1],[1,1,1]],
                                    upload_bytes_by_root={'Near': 250, 'AlsoNear': 60})})
    (project / 'plan.json').write_text(json.dumps(plan))
    subprocess.run([sys.executable, project/'addons/world_stream/build-stream-world.py',
                    project, project/'plan.json', 'fixture'], check=True)
    (project / 'check.gd').write_text('''extends SceneTree
const Host = preload("res://addons/world_stream/world.gd")
const Plan = preload("res://addons/world_stream/plan.gd")
const Budget = preload("res://addons/world_stream/stream_slice.gd")
var player := Node3D.new()

func _initialize() -> void:
    call_deferred("check")

func budget(mode: String) -> Budget:
    var slice := Budget.new()
    slice.configure(3,100,{"admission_mode":mode,"upload_budget_bytes":100,"max_wait_frames":3})
    var jobs := {}
    var sooner := slice.schedule(jobs,"soon",false,1001000,1000,1,0.1)
    var less_slack := slice.schedule(jobs,"slow",false,2001000,1000,1,1.5)
    assert(less_slack > sooner)
    slice.demand = jobs
    slice.open_frame(1,1000)
    return slice

func deterministic() -> void:
    var both := budget("combined")
    assert(both.admit("soon","resource",60,1001))
    assert(not both.admit("soon","resource",41,1002))
    assert(both.admit("soon","resource",40,1002))
    both.observe("standby",70)
    both.observe("standby",110)
    assert(both.metrics().forecast_usec.standby == 80)
    assert(not both.admit("soon","standby",0,1021))
    assert(both.admit("soon","standby",0,1020))
    assert(not both.admit("slow","resource",0,1040))
    assert(both.metrics().peak_estimated_bytes == 100)
    both.open_frame(2,2000)
    assert(both.admit("slow","resource",900,2001))
    assert(not both.admit("soon","resource",1,2002))
    both.open_frame(3,3000)
    assert(not both.admit("soon","resource",1,3001))
    both.open_frame(4,4000)
    both.mesh_busy = true
    assert(not both.admit("soon","resource",1,4001))
    both.mesh_busy = false
    both.resource_busy = true
    assert(not both.admit("soon","resource",1,4001))
    both.resource_busy = false
    assert(both.admit("soon","resource",1,4001))
    assert(both.metrics().aged == 1 and both.metrics().oversized == 1)
    var next := {}
    var aged := both.schedule(next,"slow",false,2001000,5000,5,0.1)
    var recent := both.schedule(next,"recent",false,5000,5000,5,0.1)
    var needed := both.schedule(next,"required",true,5000,5000,5,0.0)
    assert(needed > aged and aged > recent)
    both.demand = next
    both.open_frame(5,5000)
    assert(not both.admit("soon","resource",1,5001))
    assert(both.admit("required","resource",80,5001))
    assert(not both.admit("required","resource",80,5002))
    assert(both.metrics().early == 1)
    both.check_deadline("required",5010)
    both.check_deadline("required",5020,true)
    assert(both.metrics().deadline_misses == 1)
    both.open_frame(30,30000)
    assert(both.admit("recent","resource",-1,30001))
    assert(both.metrics().byte_debt == 0 and both.metrics().frame_estimated_bytes == 100)
    assert(both.metrics().unknown_costs == 1)
    var time := budget("time")
    time.observe("resource",50)
    assert(time.admit("soon","resource",600,1001))
    assert(not time.admit("slow","resource",600,1051))
    assert(time.metrics().byte_holds == 0)
    var bytes := budget("bytes")
    bytes.observe("resource",500)
    assert(bytes.admit("soon","resource",55,1001))
    assert(not bytes.admit("slow","resource",46,1002))
    assert(bytes.metrics().time_holds == 0)

func check() -> void:
    deterministic()
    var data: Dictionary = Plan.read("res://fixture/world.json",true).data
    assert(Plan.validate(data,true) == "")
    for bad in [0,1.5,601,true,"2"]:
        data.settings.max_wait_frames = bad
        assert(Plan.validate(data,true) != "")
    data.settings.max_wait_frames = 5
    data.cells.area_000.upload_bytes = -1
    assert(Plan.validate(data,true) != "")
    root.add_child(player)
    var host := Host.new()
    host.manifest = "res://fixture/world.json"
    host.observer = player
    host.set_mesh_busy(true)
    root.add_child(host)
    var store: Node = host.world.content
    for i in 20: await process_frame
    assert(store.state("area_000") == "loading")
    assert(host.stream_metrics().admission.resource_starts == 0)
    player.position.x = 600
    for i in 50:
        await process_frame
        if store.snapshot().leases == 0: break
    assert(store.snapshot().leases == 0 and store.snapshot().packs == 0)
    assert(host.stream_metrics().admission.cancellations == 2)
    player.position.x = 0
    host.set_mesh_busy(false)
    for i in 100:
        await process_frame
        if host.cell_ready("area_000") and host.cell_ready("area_001"): break
    assert(host.cell_ready("area_000") and host.cell_ready("area_001"))
    var stats: Dictionary = host.stream_metrics().admission
    assert(stats.resource_starts == 2 and stats.estimated_bytes == 310)
    assert(stats.oversized == 1 and stats.peak_estimated_bytes == 250)
    assert(stats.deadline_misses >= 2 and stats.forecast_usec.has("activate"))
    assert(host.world.scene_slice.peak == 1)
    await host.stop()
    host.queue_free()
    print("PASS stream admission ",JSON.stringify(stats))
    quit()
''')
    run = subprocess.run([editor, '--headless', '--path', project, '--script',
                          'res://check.gd', '--quit-after', '500'], cwd=project,
                         capture_output=True, text=True, timeout=25)
    output = run.stdout + run.stderr
    if run.returncode or 'ERROR:' in output or 'PASS stream admission' not in output or 'leaked' in output:
        raise RuntimeError(output[-4200:])
    print('\n'.join(line for line in output.splitlines() if line.startswith(('ENGINE_STREAM_MISS', 'PASS'))))
