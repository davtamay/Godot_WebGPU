"""Unit tests for compressed vertex streams. Write only to a new test workspace."""
from pathlib import Path
import argparse,base64,importlib.util,json,struct,subprocess,os,zlib
ROOT=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('band_compiler',ROOT/'compile.py')
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
record=module.record

def denied(*args):
    try:
        record(*args)
    except ValueError:
        return
    raise AssertionError("Expected rejection")

def tests():
    count=12
    vertex=bytes((37*i+128)%256 for i in range(count*12))
    attr=bytes((73*i+119)%256 for i in range(count*4))
    def triangles(*indices):
        return struct.pack('<'+'H'*len(indices),*indices)
    bands=[triangles(6,3,4,6,4,1,1,3,6),triangles(7,2,5,2,3,5)]
    src=count,vertex,attr,bands
    plan=record(*src,[0,5])
    assert plan[:4]==[12,64,2,0]
    raw=zlib.decompress(base64.b64decode(plan[-1]))
    assert len(raw)==16*64+30
    offset=16*64
    def row(buf,n,uv,i):
        return buf[8*i:8*i+8]+buf[8*n+4*i:8*n+4*i+4]+uv[4*i:4*i+4]
    for band in bands:
        indices=raw[offset:offset+len(band)]
        for j in range(0,len(band),2):
            old=struct.unpack_from('<H',band,j)[0]
            new=struct.unpack_from('<H',indices,j)[0]-count
            assert row(vertex,count,attr,old)==row(raw,64,raw[12*64:],new)
        offset+=len(band)
    for bad in ([],[0,-1],[-1,-1],[32,0]):
        denied(*src,bad)
    denied(count,vertex,attr,[b''],[0])
    denied(count,vertex,attr,[triangles(1,2,12)],[0])
    denied(count,vertex[:-1],attr,bands,[0,5])
    denied(count,vertex,attr[:-1],bands,[0,5])
    denied(65535,bytes(65535*12),bytes(65535*4),bands,[0,5])
    print('PASS original and reordered vertex, normal and UV records, invalid formats, count and overflow')
    return dict(vertex=vertex.hex(),attr=attr.hex(),lods=[v.hex() for v in bands],plan=plan)

def run():
    cli=argparse.ArgumentParser()
    cli.add_argument('--godot',type=Path)
    cli.add_argument('--workspace',type=Path)
    args=cli.parse_args()
    fixture=tests()
    if not args.godot:return
    if not args.workspace:cli.error('Give --workspace for the disposable project')
    d=args.workspace.resolve()
    d.mkdir(parents=True,exist_ok=False)
    (d/'project.godot').write_text('config_version=5\n[application]\nconfig/name="Packed band test"\n')
    for name in ['guard.gd','compact_lods.gd','packed_lods.gd','test_pack.gd']:
        (d/name).write_bytes((ROOT/name).read_bytes())
    (d/'test.json').write_text(json.dumps(fixture))
    env=dict(os.environ,APPDATA=str(d),LOCALAPPDATA=str(d))
    cp=subprocess.run([str(args.godot.resolve()),'--headless','--audio-driver','Dummy','--quit-after','3',
                       '--path',str(d),'--script','test_pack.gd'],env=env,check=True,capture_output=True,text=True)
    print(cp.stdout,cp.stderr)
    assert 'PASS native' in cp.stdout and 'ERROR' not in cp.stderr

if __name__=='__main__':
    run()
