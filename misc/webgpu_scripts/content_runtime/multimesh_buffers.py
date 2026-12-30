"""Read trusted, single-precision Godot 4 v6 static MultiMesh subresources without a renderer."""
import argparse
import json
from pathlib import Path
import struct
from defer_pck import directory, check

def unpack_scene(raw):
    if raw[:4]==b'RSRC':
        return raw[4:]
    check(raw[:4]==b'RSCC','Expected binary Godot scene')
    mode,block,length=struct.unpack_from('<III',raw,4)
    check(mode==2 and 0<block<=16*1024*1024 and 0<length<=256*1024*1024,'Need a small Zstandard scene')
    import zstandard
    reader=zstandard.ZstdDecompressor()
    count=length//block+1
    check(count<=65536,'Too many blocks')
    sizes=struct.unpack_from('<%dI'%count,raw,16)
    pos=16+count*4
    out=bytearray()
    for n in sizes:
        check(pos+n<=len(raw),'Truncated stream')
        chunk=reader.decompress(raw[pos:pos+n],max_output_size=block)
        check(len(chunk)==min(block,length-len(out)),'Invalid block')
        out.extend(chunk)
        pos+=n
    check(len(out)==length and raw[pos:]==b'RSCC','Invalid size or trailer')
    return out

def inspect(raw):
    data=unpack_scene(raw)
    pos=0
    def fields(fmt='I'):
        nonlocal pos
        values=struct.unpack_from('<'+fmt,data,pos)
        pos+=struct.calcsize('<'+fmt)
        return values[0] if len(values)==1 else values
    def text():
        nonlocal pos
        n=fields()
        check(0<n<=65536 and pos+n<=len(data) and data[pos+n-1]==0,'String format')
        result=data[pos:pos+n-1].decode()
        pos+=n
        return result
    endian,real,major,minor,version=fields('5I')
    check((endian,real,major,version)==(0,0,4,6) and text()=='PackedScene','Expected 4.x v6 single-precision scene')
    _,flags,_=fields('QIQ')
    check(flags==3,'Unsupported flags')
    pos+=44
    props=[text() for _ in range(fields())]
    for i in range(fields()):
        text(); text(); fields('Q')
    internal=[]
    for i in range(fields()):
        name=text()
        internal.append((name,pos,fields('Q')))
    check(all(pos<=p<len(data) for _,_,p in internal),'Offsets outside resource')
    result={}
    for name,_,pos in internal:
        if text()!='MultiMesh':
            continue
        row={}
        locations={}
        for i in range(fields()):
            field=props[fields()]
            code=fields()
            check(field not in locations,'Duplicate property')
            locations[field]=(pos,code)
            if code==1:
                value=None
            elif code in (2,3):
                value=fields('i')
            elif code==15:
                value=fields('6f')
            elif code==24:
                check(fields()==2,'External mesh')
                value=fields()
            elif code==33:
                n=fields()
                check(0<n<=1200000,'Unexpected buffer length')
                value=fields('%df'%n)
            else:
                raise ValueError('Unsupported MultiMesh property '+field)
            row[field]=value
        check(row.get('transform_format')==1 and not row.get('use_colors') and not row.get('use_custom_data'),'Need plain 3D transforms')
        check(len(row['buffer'])==row['instance_count']*12,'Mismatched transform count')
        key=name.removeprefix('local://')
        check(key not in result,'Duplicate ID')
        result[key]=(row,locations)
    check(bool(result),'No eligible instances')
    return data,internal,result

def extract(raw):
    return {k:v[0]["buffer"] for k,v in inspect(raw)[2].items()}

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pack',type=Path)
    parser.add_argument('member')
    parser.add_argument('output',type=Path)
    args=parser.parse_args()
    d=args.pack.read_bytes()
    _,offset,size,_=directory(d)[1][args.member]
    rows=extract(d[offset:offset+size])
    args.output.write_text(json.dumps(rows,allow_nan=False))
    print(len(rows),'batches',sum(map(len,rows.values()))//12,'transforms')
