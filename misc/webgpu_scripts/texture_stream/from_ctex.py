"""Convert supported lossless-block Godot 4 GST2 mip chains to KTX2 sidecars."""
import argparse
import json
import struct
from pathlib import Path
from tempfile import TemporaryDirectory
from package import FORMATS, MAGIC, block_bytes, descriptor, level_size, package, parse, require

def wrap(source, srgb=False):
    require(len(source)>=52 and source[:8]==b'GST2\x01\x00\x00\x00','Not GST2 v1')
    kind,w,h,last,fmt=struct.unpack_from('<IHHII',source,36)
    formats={5:37,19:137,22:145,28:155,30:147,31:151,35:157}
    require(kind==0 and fmt in formats and w>0 and h>0 and last==max(w,h).bit_length()-1,'Need a complete raw mip chain')
    require(not (fmt==28 and srgb),"EAC RG11 has no sRGB representation")
    raw=fmt==5
    vk=formats[fmt]+((6 if raw else 1) if srgb else 0)
    _,model,transfer=FORMATS[vk]
    count=last+1
    dfd=descriptor(model,transfer,vk)
    off=80+24*count
    header=MAGIC+struct.pack('<13I2Q',vk,1,w,h,0,0,1,count,0,off,len(dfd),0,0,0,0)
    index=bytearray(count*24)
    body=bytearray(dfd+bytes(-(off+len(dfd))%block_bytes(vk)))
    end=len(source)
    for mip in reversed(range(count)):
        size=level_size(w,h,mip,raw,block_bytes(vk))
        require(end>=52+size,'Truncated level')
        struct.pack_into('<3Q',index,mip*24,off+len(body),size,size)
        body.extend(source[end-size:end])
        end-=size
    payload=header+index+body
    require(end==52 and b''.join(parse(payload)[-1])==source[52:],'Original payload mismatch')
    return payload

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('out',type=Path)
    parser.add_argument('sources',type=Path,nargs='+')
    parser.add_argument('--srgb',action='store_true')
    args=parser.parse_args()
    args.out.mkdir(parents=True,exist_ok=True)
    with TemporaryDirectory(dir=args.out) as folder:
        variants=[]
        for i,file in enumerate(args.sources):
            dest=Path(folder)/(str(i)+'.ktx2')
            dest.write_bytes(wrap(file.read_bytes(),args.srgb))
            variants.append(dest)
        print(json.dumps(package(variants,args.out)))
