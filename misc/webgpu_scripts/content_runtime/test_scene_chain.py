"""Run a disposable headless scene lifecycle against a native editor."""
from pathlib import Path
import shutil, subprocess, sys, tempfile

with tempfile.TemporaryDirectory() as folder:
    root=Path(folder)
    (root/'project.godot').write_text('config_version=5\n[application]\nconfig/name="Scene chain tests"\n')
    shutil.copyfile(Path(__file__).with_name('scene_chain.gd'),root/'scene_chain.gd')
    (root/'a.tscn').write_text('[gd_scene format=3]\n[node name="RoomA" type="Node3D"]\n')
    (root/'b.tscn').write_text('[gd_scene format=3]\n[node name="RoomB" type="Node3D"]\n')
    (root/'leaf.tres').write_text('[gd_resource type="BoxMesh" format=3]\n[resource]\nsize=Vector3(2,1,3)\n')
    (root/'test.gd').write_text('''extends SceneTree
const Chain = preload("scene_chain.gd")
func _initialize(): call_deferred("run")
func run():
    var chain=Chain.new()
    var a="res://a.tscn"
    var b="res://b.tscn"
    var jobs=[["res://leaf.tres",35],[a,5]]
    assert(not chain.prepare(a,[[b,0]]))
    assert(not chain.prepare(a,[[a,1],[a,1]]))
    assert(not chain.prepare(a,[["res://../escape",1],[a,1]]))
    assert(not chain.prepare(b,jobs))
    assert(chain.prepare(a,jobs))
    chain.advance(10,true)
    chain.advance(0)
    assert(chain.metrics().started==0)
    chain.advance(10)
    chain.advance(10)
    assert(chain.metrics().started==1 and chain.metrics().debt==25)
    chain.cancel()
    assert(chain.prepare(b,[[b,10]]))
    for i in 60:
        await process_frame
        chain.advance(10)
        if chain.metrics().ready:break
    assert(chain.metrics().stale==1 and chain.metrics().ready)
    var result=chain.demand(b)
    assert(result is PackedScene)
    chain.remember(b,result)
    assert(chain.prepare(a,jobs))
    var ticks=0
    for i in 60:
        await process_frame
        chain.advance(10)
        ticks+=1
        if chain.metrics().ready:break
    assert(ticks>=5 and chain.metrics().ready)
    assert(chain.demand(b)==result and chain.metrics().ready)
    assert(chain.demand(a)!=result and not chain.metrics().ready)
    assert(chain.prepare(a,jobs))
    await process_frame
    chain.advance(10)
    assert(chain.demand(a) is PackedScene)
    chain.close()
    assert(chain.metrics().active=="")
    print("PASS paced admission, cancellation, retained return, mandatory demand and shutdown")
    quit()
''')
    proc=subprocess.run([Path(sys.argv[1]).resolve(),'--headless','--path',root,'--script','res://test.gd','--quit-after','250'],
                        capture_output=True,text=True,cwd=root,timeout=20)
    text=proc.stdout+proc.stderr
    print(text)
    assert proc.returncode==0 and 'PASS paced' in text and 'ERROR:' not in text and 'leaked' not in text
