#!/usr/bin/env python3
"""Install the actual add-on and exercise pressure, cameras, tracking and lease restoration."""
from pathlib import Path
import json
import subprocess
import sys
import tempfile

here = Path(__file__).resolve().parent
editor = Path(sys.argv[1]).resolve(strict=True)

with tempfile.TemporaryDirectory(prefix='adaptive-world-') as tmp:
    project = Path(tmp)
    (project / 'project.godot').write_text('config_version=5\n[application]\nconfig/name="Detail test"\n')
    subprocess.run([sys.executable, '-B', here/'install-world-stream.py', project], check=True)
    (project/'root.tscn').write_text('[gd_scene format=3]\n[node name="Root" type="Node3D"]\n')
    cell = dict(area='area', parent='.', scene='res://detail.tscn', bundle='scene', dependencies=[],
                bounds=[[-1,-1,-41],[1,1,-39]])
    plan = dict(version=1, cells={'cell': cell}, settings={},
                areas={'area': dict(root='res://root.tscn', cells=['cell'])})
    (project/'world.json').write_text(json.dumps(plan))
    (project/'plan.json').write_text(json.dumps({'areas': {'area': {}}}))
    (project/'test.gd').write_text('''extends SceneTree
const Detail = preload("res://addons/world_stream/adaptive_detail.gd")
const Host = preload("res://addons/world_stream/world.gd")
var camera := Camera3D.new()
var mesh := ArrayMesh.new()

func _initialize() -> void:
    call_deferred("run")

func make_node(z: float) -> MeshInstance3D:
    var n := MeshInstance3D.new()
    n.mesh = mesh
    n.position = Vector3(0,0,z)
    n.lod_bias = 1.25
    return n

func pressure(d: Detail, n: int, gap: int, hz: float = 60) -> void:
    for i in n: d._observe(gap,hz)

func run() -> void:
    root.size = Vector2i(1280,720)
    root.add_child(camera)
    camera.make_current()
    await process_frame
    var arrays := []
    arrays.resize(Mesh.ARRAY_MAX)
    arrays[Mesh.ARRAY_VERTEX] = PackedVector3Array([Vector3(-1,-1,0),Vector3(1,-1,0),Vector3(1,1,0),Vector3(-1,1,0)])
    arrays[Mesh.ARRAY_INDEX] = PackedInt32Array([0,1,2,0,2,3])
    mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES,arrays,[],{1.0:PackedInt32Array([0,1,2])})
    assert(mesh._get_surfaces()[0].has("lods"))
    assert(ResourceSaver.save(mesh,"res://indexed.tres")==OK)
    mesh=load("res://indexed.tres")
    var area := Node3D.new()
    root.add_child(area)
    var near := make_node(-3)
    var far := make_node(-40)
    var excluded := make_node(-45)
    var behind := make_node(30)
    var branch := Node3D.new()
    branch.set_meta("adaptive_detail_exclude",true)
    area.add_child(branch)
    branch.add_child(excluded)
    for n in [far,near,behind]: area.add_child(n)
    var d := Detail.new()
    d.track("none",[area],[])
    assert(d.metrics().groups==0)
    d.track("mismatched",[area],["res://other.tres"])
    d._work()
    assert(d.metrics().tracked==0)
    d.clear()
    d.track("indexed",[area],["res://indexed.tres"])
    for i in 5: d._work()
    assert(d.metrics().tracked==3)
    d.clear()
    d.track("cell",[area])
    for i in 5:
        await process_frame
        d.update(camera,60)
    assert(d.metrics().views==1 and d.metrics().tracked==3 and d.metrics().samples>=1)
    d.suspend()
    d.update(camera,60)
    pressure(d,59,24000)
    assert(d.metrics().level==0)
    pressure(d,1,24000)
    d._work()
    assert(d.metrics().level==1 and is_equal_approx(far.lod_bias,1.0))
    assert(near.lod_bias==1.25 and excluded.lod_bias==1.25 and behind.lod_bias==1.25)
    assert(far.mesh==mesh and far.visible)
    pressure(d,60,24000)
    d._work()
    assert(is_equal_approx(far.lod_bias,0.75))
    far.position.z=-2
    d._work()
    assert(far.lod_bias==1.25)
    far.position.z=-40
    d._work()
    pressure(d,179,16667)
    assert(d.metrics().level==2)
    pressure(d,1,16667)
    d._work()
    assert(d.metrics().level==1 and is_equal_approx(far.lod_bias,1.0))
    pressure(d,180,16667)
    assert(far.lod_bias==1.25 and d.metrics().level==0)
    pressure(d,60,24000)
    d._work()
    d._observe(300000,60)
    assert(d.metrics().level==0 and far.lod_bias==1.25)
    d.suspend()
    d._mode="flat"
    pressure(d,45,16667,0)
    assert(is_equal_approx(d.metrics().target_hz,60))
    pressure(d,60,24000)
    d._observe(11111,90)
    assert(d.metrics().level==0)
    d.suspend()
    d.update(camera,60)
    pressure(d,60,24000)
    d._work()
    far.lod_bias=1.15
    d._work()
    d.untrack("cell")
    assert(is_equal_approx(far.lod_bias,1.15) and d.metrics().tracked==0)
    d.track("retry",[far])
    d.update(camera,60)
    d._work()
    assert(is_equal_approx(far.lod_bias,0.92))
    d.clear()
    assert(is_equal_approx(far.lod_bias,1.15) and d.metrics().groups==0)
    d.track("threshold",[far])
    d.update(camera,60)
    pressure(d,60,24000)
    d._work()
    assert(d.metrics().adjusted==1)
    root.mesh_lod_threshold=0
    d.update(camera,60)
    assert(d.metrics().adjusted==0 and is_equal_approx(far.lod_bias,1.15))
    root.mesh_lod_threshold=1.0
    d.update(camera,NAN)
    assert(d.metrics().level==0 and d.metrics().target_hz==0.0)
    if ClassDB.class_exists("XRCamera3D"):
        var xr: Camera3D = ClassDB.instantiate("XRCamera3D")
        root.add_child(xr)
        xr.make_current()
        d.update(xr,90)
        assert(d.metrics().mode=="xr" and d.metrics().views==0 and d.metrics().adjusted==0)
        xr.free()
        camera.make_current()
    d.clear()

    # Project the same unequal eye views through the production projection path.
    var p := Projection.create_perspective(80.0,1.0,0.1,200.0,false)
    var left := Transform3D(Basis(Vector3.UP,0.2),Vector3(-0.03,0,0))
    var right := Transform3D(Basis(Vector3.UP,-0.2),Vector3(0.03,0,0))
    var eyes := d._capture(Transform3D.IDENTITY,[p,p],[left,right],1024,true)
    assert(eyes.size()==2)
    assert(d._capture(Transform3D.IDENTITY,[p],[left],1024,true).is_empty())
    assert(d._capture(Transform3D.IDENTITY,[p,Projection.IDENTITY],[left,right],1024,true).is_empty())
    var right_only := AABB(Vector3(37,-1,-41),Vector3(2,2,2))
    d._level=1
    d._views=[eyes[0]]
    assert(d._bias(right_only,false)==1.0)
    d._views=eyes
    assert(d._bias(right_only,false)<1.0)
    assert(d._bias(AABB(Vector3(-1,-1,-4),Vector3(2,2,2)),false)==1.0)
    var px := 0.5*1024*p.y.y
    var middle := AABB(Vector3(-0.5,-0.5,-px*sqrt(2.0)/96.0),Vector3(1,1,0))
    d._views=d._capture(Transform3D.IDENTITY,[p],[Transform3D.IDENTITY],1024,false)
    assert(d._bias(middle,false)==1.0 and d._bias(middle,true)<1.0)
    d.clear()
    area.free()

    var scene := Node3D.new()
    var child := make_node(-40)
    scene.add_child(child)
    child.owner=scene
    var packed := PackedScene.new()
    assert(packed.pack(scene)==OK and ResourceSaver.save(packed,"res://detail.tscn")==OK)
    scene.free()
    var h := Host.new()
    h.observer=camera
    h.automatic_detail=true
    h.detail_target_hz=60
    h.manifest="res://world.json"
    root.add_child(h)
    for i in 150:
        await process_frame
        if h.cell_ready("cell") and h.stream_metrics().detail.tracked==1:break
    assert(h.cell_ready("cell") and h.stream_metrics().detail.views==1)
    assert(h.stream_metrics().detail.tracked==1)
    var leased: Node = h.world.cell_roots("cell")[0]
    pressure(h._detail,60,24000)
    h._detail._work()
    assert(is_equal_approx(leased.lod_bias,1.0))
    h.world.paused=true
    await process_frame
    assert(leased.lod_bias==1.25)
    h.world.paused=false
    await process_frame
    pressure(h._detail,60,24000)
    h._detail._work()
    assert(is_equal_approx(leased.lod_bias,1.0))
    paused=true
    assert(leased.lod_bias==1.25 and not h.stream_metrics().has("detail"))
    paused=false
    h.automatic_detail=false
    await process_frame
    assert(not h.stream_metrics().has("detail"))
    h.set_process(false)
    h.world.stereo_frusta=[eyes[0].planes,eyes[1].planes]
    h.world._begin_plan()
    assert(h.world._visible(right_only) and not h.world._single_view())
    assert(h.world._required_now({"area":"area","box":right_only},eyes[0].planes,[],0.0))
    h.world.stereo_frusta=[]
    assert(h.world._single_view())
    await h.stop()
    h.queue_free()
    assert(not is_instance_valid(leased))
    print("PASS adaptive detail, hysteresis, exclusion, restoration, asymmetric views and live cell lease")
    quit()
''')
    proc = subprocess.run([editor,'--headless','--path',project,'--script','res://test.gd','--quit-after','350'],
                          capture_output=True, text=True, cwd=project, timeout=20)
    result = proc.stdout + proc.stderr
    if proc.returncode or 'PASS adaptive' not in result or 'ERROR:' in result or 'leaked' in result:
        raise RuntimeError(result[-2400:])
    print(next(line for line in result.splitlines() if line.startswith('PASS adaptive')))
    plan['settings']['index_native_lods'] = True
    (project/'world.json').write_text(json.dumps(plan))
    scan = subprocess.run([editor,'--headless','--path',project,'--script',
                           'res://addons/world_stream/content_runtime/measure_stream_bounds.gd','--',
                           'res://world.json','res://plan.json'], cwd=project, timeout=20, capture_output=True, text=True)
    if scan.returncode or 'STREAM_BOUNDS' not in scan.stdout or 'ERROR:' in scan.stderr:
        raise RuntimeError(scan.stdout + scan.stderr)
    baked = json.loads((project/'world.json').read_text())
    assert baked['cells']['cell']['native_lod_meshes'] == ['res://indexed.tres'], baked
    print("PASS opt-in baked native mesh LOD index")
