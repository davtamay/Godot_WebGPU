"""Reorder a directory-first, unencrypted Godot 4 PCK for late scene dependencies."""
import argparse, json, hashlib, struct
from pathlib import Path
PART=8<<20
def check(ok,msg):
    if not ok: raise ValueError(msg)
def sha(data):return hashlib.sha256(data).hexdigest()
def directory(data):
    check(len(data)>=108 and data[:4]==b'GDPC','Not a Godot pack')
    ver,flags,base,at=struct.unpack_from('<I12xIQQ',data,4)
    check(ver==4 and flags==2 and at==104 and 108<=base<=len(data) and base%16==0,'Need v4 directory-first plain pack')
    count,=struct.unpack_from('<I',data,at); at+=4
    rows={}
    for i in range(count):
        check(at+4<base,'Truncated path')
        n,=struct.unpack_from('<I',data,at); at+=4
        check(0<n<=4096 and n%4==0 and at+n+36<=base,'Bad directory entry')
        path=data[at:at+n].rstrip(b'\0').decode('utf8');at+=n
        check(path and '\0' not in path and path not in rows,'Bad or duplicate name')
        offset,length,digest,kind=struct.unpack_from('<QQ16sI',data,at)
        check(kind==0 and offset+length<=len(data)-base and offset%16==0,'Encrypted, removed or invalid entry')
        content=memoryview(data)[base+offset:base+offset+length]
        check(hashlib.md5(content).digest()==digest,'Invalid Godot resource checksum '+path)
        rows[path]=(at,base+offset,length,digest)
        at+=36
    check(at<=base and not any(data[at:base]),'Unexpected directory trailer')
    return base,rows

def layout(data,late,overrides=None):
    """Explicit, validated paths only. Alias storage remains shared across scene boundaries."""
    base,rows=directory(data)
    overrides=overrides or {}
    late=set(late)
    check(late and late<rows.keys() and overrides.keys()<=rows.keys(),'Missing paths or invalid late set')
    check(all(isinstance(b,bytes) for b in overrides.values()),'Need explicit replacement bytes')
    dest=bytearray(data[:base])
    used={}
    for is_late in [False,True]:
        for path,(at,source,n,_) in sorted(rows.items(),key=lambda kv:kv[1][1]):
            if (path in late)!=is_late:continue
            content=overrides.get(path,memoryview(data)[source:source+n])
            key=(source,n) if path not in overrides else path
            if key not in used:
                used[key]=len(dest)-base
                dest.extend(content)
                dest.extend(bytes(-len(dest)%16))
            struct.pack_into('<QQ16s',dest,at,used[key],len(content),hashlib.md5(content).digest())
        if not is_late: scene=len(dest)
    check(base<scene<len(dest),'No movable tail')
    result=bytes(dest)
    _,new=directory(result)
    check(new.keys()==rows.keys(),'Directory drift')
    for path,(_,offset,n,_) in new.items():
        _,old,count,_=rows[path]
        check(result[offset:offset+n]==overrides.get(path,data[old:old+count]),'Content drift '+path)
        check(path in late or offset+n<=scene,'Incomplete startup '+path)
    hashes=[sha(result[i:i+PART]) for i in range(0,len(result),PART)]
    return result,dict(sha256=sha(result),length=len(result),mainPackParts=hashes,mainPackScene=scene,
                       verifiedSceneBytes=min(len(result),((scene+PART-1)//PART)*PART),late=sorted(late))
if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pack',type=Path)
    parser.add_argument('late_paths',type=Path,help='JSON array of packed file names. Include only independently proven late dependencies.')
    parser.add_argument('output',type=Path)
    args=parser.parse_args()
    names=json.loads(args.late_paths.read_bytes())
    check(isinstance(names,list) and all(isinstance(k,str) for k in names),'Expected late path array')
    out,meta=layout(args.pack.read_bytes(),names)
    args.output.mkdir(parents=True,exist_ok=False)
    (args.output/args.pack.name).write_bytes(out)
    for i,h in enumerate(meta['mainPackParts']):
        (args.output/(args.pack.name+'.'+h+'.pck')).write_bytes(out[i*PART:(i+1)*PART])
    (args.output/'layout.json').write_text(json.dumps(meta,indent=2))
