"""Compile first-use LOD streams for a reviewed compressed 3D surface."""
from pathlib import Path
import hashlib,base64,zlib,struct,json
D=Path(__file__).resolve().parent
def record(n,vertex,attrs,indices,pad):
    if len(vertex)!=12*n or len(attrs)!=4*n or n<3 or n>=65536 or len(indices)!=len(pad):
        raise ValueError('unexpected stream shape')
    first=next((j for j,q in enumerate(pad)if q>=0),None)
    if first is None or any(not 0<=q<32 for q in pad[first:]):
        raise ValueError('pack only a nonempty suffix of native index bands')
    signature=hashlib.sha256(vertex+attrs)
    ordered=[]
    result=[]
    for j,src in enumerate(indices):
        if not src or len(src)%6:raise ValueError('invalid triangle stream')
        signature.update(src)
        if j<first:continue
        lookup={}
        remapped=bytearray()
        ordered.extend([0]*pad[j])
        for off, in struct.iter_unpack('<H',src):
            if off>=n:raise ValueError('index out of bounds')
            if off not in lookup:
                lookup[off]=n+len(ordered)
                ordered.append(off)
            if lookup[off]>=65536:raise ValueError('surface no longer u16')
            remapped+=struct.pack('<H',lookup[off])
        ordered.extend([0]*(-len(ordered)%32))
        result.append(remapped)
    if n+len(ordered)>=65536:raise ValueError('surface no longer u16')
    pos=b''.join(vertex[8*i:8*i+8]for i in ordered)
    norm=b''.join(vertex[n*8+4*i:n*8+4*i+4]for i in ordered)
    uv=b''.join(attrs[4*i:4*i+4]for i in ordered)
    payload=pos+norm+uv+b''.join(result)
    return [n,len(ordered),len(indices),first,signature.hexdigest(),base64.b64encode(zlib.compress(payload,9)).decode()]
