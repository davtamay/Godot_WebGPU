"""CPU-only checks for optional exact startup compaction and scene bounds."""
import hashlib
from pathlib import Path
import struct
import tempfile
from compact_pack import compact_pack, directory, prune_uid_cache
from scene_tail import scene_tail, PART

def reject(fn):
    try:
        fn()
    except ValueError:
        return
    raise AssertionError("Malformed input accepted")

def pack(files):
    data = bytearray(104) + struct.pack('<I', len(files))
    body = bytearray()
    for key, value in files.items():
        path = key.encode()
        path += bytes(-len(path) % 4)
        data += struct.pack('<I', len(path)) + path
        data += struct.pack('<QQ16sI', len(body), len(value), hashlib.md5(value).digest(), 0)
        body += value
        body += bytes(-len(body) % 16)
    data += bytes(-len(data) % 16)
    struct.pack_into('<4sI12xIQQ', data, 0, b'GDPC', 4, 2, len(data), 104)
    return bytes(data + body)

def test():
    a = b'GST2\x01\0\0\0' + bytes(44) + b'exact'
    b = a[:19] + b'\x01' + a[20:]
    files = {'a.ctex': a, 'dead': b'unused', 'scene': b'early', 'b.ctex': b, 'late': b'late'}
    def compact(data):
        return compact_pack(data, omit={'dead'}, replace={'scene': b'new'}, late={'b.ctex', 'late'},
                            aliases={'b.ctex': 'a.ctex'})
    data, at = compact(pack(files))
    rows = directory(data)[1]
    assert 'dead' not in rows and rows['a.ctex'][1] == rows['b.ctex'][1]
    assert rows['late'][1] == at
    for offset in [12, 17, 18, 23, 48, 53]:
        changed = bytearray(b)
        changed[offset] ^= 1
        reject(lambda: compact(pack({**files, 'b.ctex': changed})))
    reject(lambda: compact_pack(pack(files), omit={'unknown'}, replace={}))
    reject(lambda: compact_pack(pack(files), omit={'dead'}, replace={'dead': b'x'}))
    item = struct.pack('<QI', 1, 10) + b'res://dead'
    cache = struct.pack('<I', 1) + item
    assert prune_uid_cache(cache, {'res://dead'}) == bytes(4)
    assert prune_uid_cache(cache, {'res://other'}) == cache
    reject(lambda: prune_uid_cache(cache + b'x', set()))
    with tempfile.TemporaryDirectory() as folder:
        p = Path(folder) / 'game.pck'
        p.write_bytes(bytes(PART) + b'last')
        parts = [hashlib.sha256(buf).hexdigest() for buf in (bytes(PART), b'last')]
        plan = scene_tail(p, 1024, parts)
        assert plan['source'] == parts
        assert b''.join((p.parent / ('game.pck.' + h + '.pck')).read_bytes() for h in plan['hashes']) == p.read_bytes()
        reject(lambda: scene_tail(p, PART, parts))
        reject(lambda: scene_tail(p, 1, parts))
        reject(lambda: scene_tail(p, 1024, parts[::-1]))
    print("PASS compact PCK, strict GST2 aliases, UID cleanup, alternate tail and negative cases")

if __name__ == '__main__':
    test()
