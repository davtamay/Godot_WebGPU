"""Generate a paced leaf-first load order for a trusted, isolated static zone."""
import argparse
import hashlib
import json
import re
from pathlib import Path
from defer_pck import directory

def jobs(pack, base, scene, dependencies=()):
    _, rows = directory(pack)
    _, shared = directory(base) if base else (0, {})
    def content(name):
        _, start, size, _ = rows[name]
        return pack[start:start+size]
    def cost(key):
        if key not in rows and key not in shared:
            raise ValueError('Unresolved dependency '+key)
        return rows.get(key, shared.get(key))[2]
    planned = {}
    for name in sorted(rows):
        if not name.endswith('.import'):
            continue
        record = content(name)
        if b'type="CompressedTexture2D"' not in record:
            continue
        paths = re.findall(rb'(?m)^path(?:\.[a-zA-Z0-9_]+)?="res://([^"]+)"', record)
        if not paths:
            raise ValueError('Unsupported texture import '+name)
        sizes = [cost(p.decode()) for p in paths]
        planned[name[:-7]] = max(sizes)
    for name in [*dependencies, scene]:
        if not name or name in planned or name.startswith('/') or '..' in name.split('/') or ':' in name:
            raise ValueError('Expected unique packed names')
        if name+'.remap' in rows:
            ref = re.search(rb'(?m)^path="res://([^"]+)"',content(name+'.remap'))
            if ref is None:
                raise ValueError('Unrecognized redirect '+name)
            planned[name] = cost(ref[1].decode())
        else:
            planned[name] = cost(name)
    return [['res://'+name, size] for name, size in planned.items()]

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('pack',type=Path)
    parser.add_argument('scene')
    parser.add_argument('--base',type=Path)
    parser.add_argument('--dependency', action='append',default=[])
    args=parser.parse_args()
    zone=args.pack.read_bytes()
    core=args.base.read_bytes() if args.base else b''
    print(json.dumps(dict(zone=hashlib.sha256(zone).hexdigest(),
                          base=hashlib.sha256(core).hexdigest() if core else None,
                          jobs=jobs(zone,core,args.scene,args.dependency))))
