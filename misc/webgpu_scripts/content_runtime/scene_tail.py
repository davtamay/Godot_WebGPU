"""Emit a pinned alternate boundary for a small verified tail. Keep ordinary chunks."""
from hashlib import sha256
from pathlib import Path
import argparse
import json

PART=8*1024*1024

def scene_tail(pack,scene,parts):
    path=Path(pack)
    length=path.stat().st_size
    count=(length+PART-1)//PART
    if type(scene) is not int or not 2<=count<=256 or not (count-2)*PART<scene<(count-1)*PART or length-scene>PART:
        raise ValueError("Requires a scene cut inside the penultimate chunk and a tail of at most 8 MiB")
    def digest(buf):
        return sha256(buf).hexdigest()
    with path.open('rb') as src:
        current=[digest(src.read(PART)) for _ in range(count)]
        if current!=parts or src.read(1):
            raise ValueError("Source file does not match the complete parts plan")
        src.seek((count-2)*PART)
        pair=[src.read(scene-src.tell()),src.read(PART)]
    hashes=list(map(digest,pair))
    # Revalidate the actual alternate bytes, even if the source is being repacked.
    combined=b''.join(pair)
    if len(combined)!=length-(count-2)*PART or [digest(combined[:PART]),digest(combined[PART:])]!=parts[-2:]:
        raise ValueError("Changed input during packaging")
    for key,buf in zip(hashes,pair):
        output=path.with_name(path.name+'.'+key+'.pck')
        if output.exists():
            if output.read_bytes()!=buf:
                raise ValueError("Mismatched existing sidecar")
        else:
            with output.open('xb') as f:
                f.write(buf)
    return dict(v=1,bytes=length,scene=scene,source=parts[-2:],hashes=hashes)

if __name__=='__main__':
    cli=argparse.ArgumentParser(description=__doc__)
    cli.add_argument('pack',type=Path)
    cli.add_argument('config',type=Path,help='JSON export with mainPackParts and mainPackScene')
    args=cli.parse_args()
    cfg=json.loads(args.config.read_bytes())
    print(json.dumps(scene_tail(args.pack,cfg['mainPackScene'],cfg['mainPackParts'])))
