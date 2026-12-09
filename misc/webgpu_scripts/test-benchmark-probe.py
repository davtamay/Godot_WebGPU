#!/usr/bin/env python3
"""Exercise the reusable probe against known samples in a temporary Godot project."""
from pathlib import Path
import subprocess
import sys
import tempfile

HERE = Path(__file__).parent
FIXTURE = '''extends SceneTree
func _initialize() -> void:
    call_deferred("run")
func run() -> void:
    var probe = load("res://benchmark_probe.gd").new()
    root.add_child(probe)
    probe.set_process(false)
    probe.start("fixture")
    probe.set_phase("samples")
    for value in [10.0,20.0,30.0,40.0,60.0,1200.0]: probe.record_frame(value)
    probe.record_frame(-1)
    probe.record_frame(NAN)
    var stats: Dictionary = probe.phase_summary("samples")
    assert(stats.frames==6 and stats.p50_ms==30 and stats.p95_ms==1200)
    assert(stats.over_50_ms==2 and stats.over_100_ms==1)
    for i in range(100): probe.set_phase("phase%d" % i)
    assert(probe.phases.size()<=33)
    var report: Dictionary = probe.finish({"success":true})
    assert(report.outcome.success and report.phases.samples.frames==6)
    probe.start("reset")
    assert(probe.phases.size()==1 and probe.result.is_empty())
    probe.free()
    print("BENCHMARK_PROBE_TEST passed")
    quit()
'''

with tempfile.TemporaryDirectory(prefix='godot-benchmark-probe-') as directory:
    root = Path(directory)
    (root / 'project.godot').write_text('config_version=5\n')
    (root / 'fixture.gd').write_text(FIXTURE)
    (root / 'benchmark_probe.gd').write_bytes((HERE / 'content_runtime/benchmark_probe.gd').read_bytes())
    result = subprocess.run([sys.argv[1], '--headless', '--path', str(root), '--script', 'res://fixture.gd'],
                            capture_output=True, text=True, timeout=15)
    output = result.stdout + result.stderr
    if result.returncode or 'SCRIPT ERROR' in output or 'BENCHMARK_PROBE_TEST passed' not in output:
        raise RuntimeError(output)
    print('BENCHMARK_PROBE_TEST passed: quantiles, overflow, invalid samples, phase cap, reset')
