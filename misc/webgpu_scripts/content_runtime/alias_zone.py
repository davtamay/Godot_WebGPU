"""Opt-in post-export CTEX deduplication for packs mounted after a pinned, resident base."""
from defer_pck import *
import re
def rebuild(data,changes,remove):
    _,rows=directory(data)
    content=bytearray()
    table=bytearray(data[:104])+struct.pack('<I',len(rows)-len(remove))
    offsets={}
    for key,(_,o,n,_) in sorted(rows.items(),key=lambda r:r[1][1]):
        if key in remove:continue
        offsets[key]=len(content)
        content+=changes.get(key,memoryview(data)[o:o+n])
        content+=bytes(-len(content)%16)
    for path,(_,o,n,_) in rows.items():
        if path in remove:continue
        name=path.encode()
        name+=bytes(-len(name)%4)
        body=changes.get(path,memoryview(data)[o:o+n])
        table+=struct.pack('<I',len(name))+name+struct.pack('<QQ16sI',offsets[path],len(body),hashlib.md5(body).digest(),0)
    table+=bytes(-len(table)%16)
    struct.pack_into('<QQ',table,24,len(table),104)
    out=bytes(table+content)
    _,actual=directory(out)
    check(set(actual)==set(rows)-remove,'Wrong zone paths')
    for path,(_,o,n,_) in actual.items():
        _,old,size,_=rows[path]
        check(out[o:o+n]==changes.get(path,data[old:old+size]),'Unexpected change '+path)
    return out

def reuse(base,zone,resident):
    _,core=directory(base)
    _,rows=directory(zone)
    targets={}
    for name,(_,o,n,digest) in core.items():
        if name.startswith('.godot/imported/') and name.endswith('.ctex') and o+n<=resident and base[o:o+4]==b'GST2':
            targets[n,digest]=name
    changes={}
    used=[]
    remove=set()
    for key,(_,o,n,digest) in rows.items():
        target=targets.get((n,digest))
        if target is None or not key.startswith('.godot/imported/') or not key.endswith('.ctex'): continue
        _,co,_,_=core[target]
        check(base[co:co+n]==zone[o:o+n],'Resource identity mismatch')
        check(target not in rows and key not in core,'Resource name collision')
        pattern=rb'(?m)^(path(?:[.][A-Za-z0-9_]+)?)="res://'+re.escape(key.encode())+rb'"(?=\r?$)'
        refs=[]
        for path,(_,pos,size,_) in rows.items():
            if not path.endswith('.import'):continue
            data=changes.get(path,zone[pos:pos+size])
            if key.encode() not in data:continue
            check(b'type="CompressedTexture2D"' in data,'Unexpected type')
            new,count=re.subn(pattern,lambda m:m[1]+b'="res://'+target.encode()+b'"',data)
            check(count==1 and key.encode() not in new,'Unexpected import record')
            changes[path]=new
            refs.append('res://'+path[:-7])
        if refs:
            used.append(dict(original=key,base=target,sha=sha(zone[o:o+n]),bytes=n,paths=refs))
            remove.add(key)
    out=rebuild(zone,changes,remove) if used else zone
    return out,dict(base=sha(base),source=sha(zone),output=sha(out),before=len(zone),after=len(out),saved=len(zone)-len(out),aliases=used)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('base',type=Path)
    p.add_argument('zone',type=Path)
    p.add_argument('output',type=Path)
    p.add_argument('--resident',required=True,type=int)
    p.add_argument('--base-sha',required=True)
    a=p.parse_args()
    base=a.base.read_bytes()
    check(sha(base)==a.base_sha,'Pinned core mismatch')
    out,report=reuse(base,a.zone.read_bytes(),a.resident)
    with a.output.open('xb') as f:f.write(out)
    print(json.dumps(report,indent=2))
