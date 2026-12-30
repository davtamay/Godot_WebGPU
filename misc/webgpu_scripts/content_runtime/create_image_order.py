"""Build a scene-bound texture hint plan from a trusted directory-first Godot export."""
from defer_pck import check, directory, sha, PART
import argparse, json, re
from pathlib import Path

def generate(pack, name, scene, prefix, hints, fallback):
    _, members = directory(pack)
    check(type(scene) is int and 0 < scene <= len(pack), 'Invalid scene boundary')
    for group in (prefix, hints, fallback):
        check(isinstance(group, list) and all(isinstance(path, str) for path in group), 'Expected path array')
    paths = prefix + hints + fallback
    check(len(paths) <= 128 and len(prefix) <= 32 and len(fallback) <= 64, 'Too many hints')
    check(len(set(paths)) == len(paths) and len('\n'.join(paths)) < 16383, 'Duplicate or oversized hints')
    for path in paths:
        check(len(path) <= 255 and '..' not in path and re.fullmatch(r'res://\.godot/imported/[A-Za-z0-9_. -]+\.ctex', path), 'Invalid texture name')
        check(path[6:] in members, 'Missing texture '+path)
        _, offset, length, _ = members[path[6:]]
        check(length > 0 and offset + length <= scene, 'Outside verified scene '+path)
    check(all(path.endswith('.etc2.ctex') for path in fallback), 'Invalid ETC2 fallback')
    parts = [sha(pack[i:i+PART]) for i in range(0,len(pack),PART)]
    v = dict(v=2,file=name,length=len(pack),parts=parts,prefix=prefix,fallback=fallback,scene=scene)
    data = json.dumps(v,separators=(',',':'))
    check(len(parts) <= 256 and len(data) <= 32768, 'Plan exceeds loader budget')
    return dict(data=data,sha=sha(data.encode()))

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pack',type=Path)
    parser.add_argument('paths',type=Path,help='JSON arrays named prefix, hints and fallback')
    parser.add_argument('--scene',type=int,required=True)
    args = parser.parse_args()
    order = json.loads(args.paths.read_bytes())
    result = generate(args.pack.read_bytes(),args.pack.name,args.scene,order['prefix'],order['hints'],order['fallback'])
    print('window.__godotImageOrder='+json.dumps(result,separators=(',',':'))+';')
