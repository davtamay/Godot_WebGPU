#!/usr/bin/env python3
"""Exercise the real scheduler with deterministic transfer/residency costs."""
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

here=Path(__file__).resolve().parent
with tempfile.TemporaryDirectory(prefix='godot-stream-policy-') as directory:
    project=Path(directory)
    (project/'project.godot').write_text('config_version=5\n[application]\nconfig/name="Streaming policy fixture"\n[autoload]\nSharedContent="*res://stream_content.gd"\n')
    (project/'root.tscn').write_text('[gd_scene format=3]\n[node name="Area" type="Node3D"]\n')
    (project/'unit.tscn').write_text('[gd_scene format=3]\n[sub_resource type="BoxMesh" id="mesh"]\nsize=Vector3(1,2,3)\n[node name="Unit" type="Node3D"]\n[node name="Box" type="MeshInstance3D" parent="."]\nmesh=SubResource("mesh")\n')
    shutil.copy2(here/'content_runtime/stream_world.gd',project/'stream_world.gd')
    shutil.copy2(here/'content_runtime/stream_content.gd',project/'stream_content.gd')
    shutil.copy2(here/'streaming_fixture/test_policy.gd',project/'test_policy.gd')
    shutil.copy2(here/'streaming_fixture/lazy_mesh.gd',project/'lazy_mesh.gd')
    scene = '[gd_scene format=3]\n[ext_resource type="Script" path="res://lazy_mesh.gd" id="script"]\n'
    scene += ''.join(f'[sub_resource type="BoxMesh" id="mesh{i}"]\nscript=ExtResource("script")\n' for i in range(6))
    scene += '[node name="Unit" type="Node3D"]\n'
    scene += ''.join(f'[node name="Mesh{i}" type="MeshInstance3D" parent="."]\nmesh=SubResource("mesh{i}")\n' for i in range(6))
    (project/'lazy_unit.tscn').write_text(scene)
    try:
        result=subprocess.run([sys.argv[1],'--headless','--path',str(project),'--script','res://test_policy.gd'],capture_output=True,text=True,timeout=30)
    except subprocess.TimeoutExpired as error:
        print(error.stdout, error.stderr)
        raise
    print(result.stdout,end='');print(result.stderr,end='')
    assert result.returncode==0 and '"passed":true' in result.stdout and 'SCRIPT ERROR' not in result.stderr and 'ERROR:' not in result.stderr
    shutil.copy2(here/'streaming_fixture/test_sparse.gd',project/'test_sparse.gd')
    sparse = subprocess.run([sys.argv[1], '--headless', '--path', str(project), '--script', 'res://test_sparse.gd'],
                            capture_output=True, text=True, timeout=30)
    print(sparse.stdout,end='');print(sparse.stderr,end='')
    if sparse.returncode or 'SPARSE_TEST passed=true' not in sparse.stdout or 'ERROR:' in sparse.stderr:
        raise RuntimeError('Sparse world checks failed')

    shutil.copy2(here/'streaming_fixture/test_dense.gd', project/'test_dense.gd')
    dense = subprocess.run([sys.argv[1], '--headless', '--fixed-fps', '60', '--path', str(project),
                            '--script', 'res://test_dense.gd'], capture_output=True, text=True, timeout=30)
    print(dense.stdout, end='')
    print(dense.stderr, end='')
    if dense.returncode or 'DENSE_END ' not in dense.stdout or 'ERROR:' in dense.stderr:
        raise RuntimeError('Dense lease order, lifecycle or movement checks failed')
