"""Resolve immutable Godot caster rows and conservative prefix bounds at export."""
from pathlib import Path
import base64,math,json,struct
D=Path(__file__).resolve().parent
def encode(rows,casters=True):
    specs=[];bounds=bytearray();transforms=bytearray();seen=set()
    for name,shadow,n,encoded,*geometry in rows:
        if shadow and not casters:continue
        if not name.isalnum() or name in seen or shadow not in (0,1) or type(n)!=int or not 2<=n<=512:raise ValueError('unsupported group')
        if len(geometry)!=7 or not all(map(math.isfinite,geometry)) or min(geometry[3:6])<=0:raise ValueError('invalid bounds')
        seen.add(name)
        data=base64.b64decode(encoded,validate=True)
        if len(data)!=n*48:raise ValueError('record mismatch')
        if shadow:transforms.extend(data)
        for m in struct.iter_unpack('<12f',data):
            lo=[];hi=[]
            for axis in range(3):
                j=axis*4
                center=sum(m[j+k]*geometry[k]for k in range(3))+m[j+3]
                radius=sum(abs(m[j+k])*geometry[k+3]for k in range(3))+.03
                lo.append(math.floor((center-radius)*128));hi.append(math.ceil((center+radius)*128))
            if min(lo)<-32768 or max(hi)>32767:raise ValueError('outside quantized domain')
            bounds.extend(struct.pack('<6h',*lo,*hi))
        specs.append([name,shadow,n,geometry[-1]])
    if not specs:raise ValueError('empty plan')
    return specs,bounds,transforms
def pack(rows,casters=True):
    specs,bounds,raw=encode(rows,casters)
    b64=lambda x:base64.b64encode(x).decode()
    fmt=lambda x:json.dumps(x,separators=(',',':'))
    gd=(D/'caster.gd').read_text(encoding='utf-8-sig').replace('@@rows@@',b64(raw)).replace('@@parts@@',fmt(specs))
    js=(D/'append.js').read_text(encoding='utf-8-sig').replace('@@boxes@@',b64(bounds)).replace('@@counts@@',fmt([s[2] for s in specs])).replace('@@size@@',str(len(specs)))
    return gd,js
