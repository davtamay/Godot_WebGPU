"""Rebind approved immutable Texture2D aliases in a Godot 4.9 RSCC scene.
Requires verification of imported CTEX paths and UIDs before calling.
"""
import struct
import zstandard as zstd


def check(ok):
    if not ok:
        raise ValueError('Unsupported or mismatched scene texture alias')


def unpack(blob):
    check(blob[:4] == blob[-4:] == b'RSCC')
    mode, size, n = struct.unpack_from('<III', blob, 4)
    check(mode == 2 and size == 4194304 and 0 < n < 256 << 20)
    count = n // size + 1
    sizes = struct.unpack_from('<' + 'I'*count, blob, 16)
    pos = 16 + 4*count
    check(sum(sizes) + pos + 4 == len(blob))
    parts = []
    for length in sizes:
        part = zstd.ZstdDecompressor().decompress(blob[pos:pos+length], max_output_size=size)
        check(len(part) == min(size, n - size * len(parts)))
        parts.append(part)
        pos += length
    return b''.join(parts), size


def rewrite(blob, aliases, ids, *, reviewed=False):
    """Change only external references and internal offsets. Preserve payloads."""
    if reviewed is not True or not aliases:
        return blob
    raw, size = unpack(blob)
    check(raw[:24] == struct.pack('<6I', 0, 0, 4, 9, 6, 12))
    check(raw[24:36] == b'PackedScene\0' and raw[36:48] == struct.pack('<QI', 0, 3))
    check(not any(raw[56:100]))
    pos = 100
    def integer():
        nonlocal pos
        n, = struct.unpack_from('<I', raw, pos)
        pos += 4
        check(n < 100000)
        return n
    def string():
        nonlocal pos
        n = integer()
        pos += n
        check(n and raw[pos-1] == 0)
        return raw[pos-n:pos-1].decode()
    names = integer()
    for _ in range(names):
        string()
    table_end = pos
    found = set()
    parts = bytearray()
    prev = 0
    for _ in range(integer()):
        kind = string()
        start = pos
        path = string()
        uid, = struct.unpack_from('<Q', raw, pos)
        pos += 8
        if path in aliases:
            target = aliases[path]
            check(kind == 'Texture2D' and path not in found and uid == ids[path])
            check(target.startswith('res://') and '..' not in target and '\0' not in target and target not in aliases)
            found.add(path)
            data = target.encode() + b'\0'
            parts.extend(raw[prev:start] + struct.pack('<I',len(data)) + data + struct.pack('<Q',ids[target]))
            prev = pos
    check(found == set(aliases))
    delta = len(parts) - prev
    # Preserve block boundaries and every payload offset. Append one unused
    # string-table entry without changing the indices of existing names.
    check(delta <= -6 and pos < size)
    n = -delta - 4
    parts.extend(raw[prev:pos])
    prev = pos
    parts[table_end:table_end] = struct.pack('<I',n) + b'_'*(n-1) + b'\0'
    struct.pack_into('<I',parts,100,names + 1)
    delta = 0
    offsets = []
    for _ in range(integer()):
        string()
        before, = struct.unpack_from('<Q', raw, pos)
        offsets.append(before)
        parts.extend(raw[prev:pos] + struct.pack('<Q', before + delta))
        pos += 8
        prev = pos
    check(offsets and pos <= min(offsets) <= max(offsets) < len(raw))
    parts.extend(raw[prev:])
    check(parts[pos+delta:] == raw[pos:] and len(parts) % size != 0)
    check(len(parts) == len(raw) and parts[size:] == raw[size:])
    first = zstd.ZstdCompressor(level=19).compress(parts[:size])
    count = len(raw) // size + 1
    base = 16 + 4*count
    old, = struct.unpack_from('<I', blob,16)
    result = blob[:16] + struct.pack('<I',len(first)) + blob[20:base] + first + blob[base+old:]
    check(unpack(result)[0] == parts)
    return result
