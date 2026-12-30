"""Compact a directory-first PCK offline. Only omit explicitly audited unused assets.

Alias ordinary raw GST2 v1 records only when dimensions, mip settings and every
payload byte agree. In a release build the importer's DETECT_3D flag is unused.
Do not use on editor packs or where callers require exact original file headers.
"""
import hashlib
import struct
from defer_pck import directory, check

def _release_alias(a, b):
    check(len(a) >= 52 and a[:8] == b'GST2\x01\0\0\0' and a[36:40] == bytes(4), 'Expected raw GST2 v1')
    check(a[:19] == b[:19] and a[20:] == b[20:] and a[19] ^ b[19] in (0, 1),
          'Only editor DETECT_3D may differ')

def compact_pack(source, *, omit, replace, aliases=None, late=()):
    """Preserve directory order, payload order, checksums and the scene boundary.
    Return bytes plus the first byte after the physically early resources.
    """
    _, records = directory(source)
    omit, late, aliases = set(omit), set(late), aliases or {}
    keep = records.keys() - omit
    check(omit < records.keys() and replace.keys() <= keep and late <= keep, 'Unexpected resource list')
    check(aliases.keys() <= keep and set(aliases.values()) <= keep - aliases.keys(), 'Unsafe alias chain')
    check(all(isinstance(body, bytes) for body in replace.values()), 'Explicit replacement bytes required')
    values = {k: replace.get(k, source[o:o+n]) for k, (_, o, n, _) in records.items() if k in keep}
    for k, to in aliases.items():
        check(k.endswith('.ctex') and to.endswith('.ctex'), 'Only CTEX aliases')
        check((k in late or to not in late) and records[to][1] <= records[k][1], 'Cannot delay startup bytes')
        _release_alias(values[k], values[to])
        values[k] = values[to]
    out = bytearray(source[:104]) + struct.pack('<I', len(keep))
    table = {}
    for key in values:
        name = key.encode()
        name += bytes(-len(name) % 4)
        out += struct.pack('<I', len(name)) + name
        table[key] = len(out)
        out += bytes(36)
    out += bytes(-len(out) % 16)
    base = len(out)
    struct.pack_into('<QQ', out, 24, base, 104)
    offsets = {}
    order = sorted(values, key=lambda k: (records[k][1], k in aliases))
    for delayed in [False, True]:
        for key in order:
            if (key in late) != delayed:
                continue
            body = values[key]
            ref = aliases.get(key, key)
            if ref == key:
                offsets[key] = len(out) - base
                out += body
                out += bytes(-len(out) % 16)
            struct.pack_into('<QQ16s', out, table[key], offsets[ref], len(body), hashlib.md5(body).digest())
        if not delayed:
            scene = len(out)
    result = bytes(out)
    _, rows = directory(result)
    check(rows.keys() == keep, 'Directory drift')
    for k, (_, o, n, _) in rows.items():
        check(result[o:o+n] == values[k] and (k in late or o+n <= scene), 'Content or boundary drift')
    return result, scene

def prune_uid_cache(cache, paths):
    """Drop only exact res:// paths in an exported Godot 4 UID cache."""
    n, = struct.unpack_from('<I', cache)
    at = 4
    entries = []
    for _ in range(n):
        length, = struct.unpack_from('<I', cache, at+8)
        end = at+12+length
        check(length > 0 and end <= len(cache), 'Invalid UID cache')
        if cache[at+12:end].decode() not in paths:
            entries.append(cache[at:end])
        at = end
    check(at == len(cache), 'Unexpected UID cache trailer')
    return struct.pack('<I', len(entries)) + b''.join(entries)
