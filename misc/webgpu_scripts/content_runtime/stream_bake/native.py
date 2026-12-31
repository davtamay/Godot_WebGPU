"""Lossless offline conversion from WAT1 to native Godot ArrayMesh resources.

Use the same Godot build as the target. The kit writes temporary editor state
inside its own directory, so use a private copy for conversion.
"""
from pathlib import Path as P
import os, re, struct, subprocess, tempfile, hashlib
ROOT=P(__file__).resolve().parent


def convert(meshes:dict[str,bytes],*,editor,compressed=False)->dict[str,bytes]:
    """Input and result are dictionaries keyed by extension-free, safe stems."""
    if not meshes:raise ValueError('No mesh data')
    if len(set(k.casefold() for k in meshes))!=len(meshes):raise ValueError('Case collision')
    for k,b in meshes.items():
        if not re.fullmatch(r'[a-zA-Z0-9_-]{1,96}',k) or len(b)<12:raise ValueError(k)
        magic,v,i=struct.unpack_from('<III',b)
        if magic!=0x57415431 or v<3 or i<3 or i%3 or len(b)!=12+56*v+4*i:
            raise ValueError('Malformed WAT1 mesh '+k)
    with tempfile.TemporaryDirectory(dir=ROOT,prefix='mesh_') as temp:
        work=P(temp)
        for k,b in meshes.items():(work/(k+'.bin')).write_bytes(b)
        env=dict(os.environ,APPDATA=str(work),LOCALAPPDATA=str(work),XDG_DATA_HOME=str(work))
        result=subprocess.run([str(P(editor).resolve()),'--headless','--path',str(ROOT),'--audio-driver','Dummy',
            '--script','res://bake.gd','--',str(work),'res://'+work.name,*sorted(meshes)],cwd=ROOT,env=env,
            stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=60)
        if result.returncode or b'ALL_MESHES_VERIFIED' not in result.stdout or b'ERROR:' in result.stdout:
            raise RuntimeError(result.stdout.decode('utf8',errors='replace'))
        suffix='.compressed.res' if compressed else '.res'
        blobs={k:(work/(k+suffix)).read_bytes() for k in meshes}
    if any(not b.startswith(b'RSCC' if compressed else b'RSRC') for b in blobs.values()):
        raise ValueError('Unexpected resource container')
    return blobs
