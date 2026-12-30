"""Package complete native 2D KTX2 levels as immutable, locally verified batches."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import struct

MAGIC = bytes.fromhex("ab4b5458203230bb0d0a1a0a")
MAX_FILE = 32 << 20
TAIL = 128
# Vulkan format -> WebGPU name, DFD color model, transfer function.
FORMATS = {
    code + delta: (name + ("-srgb" if delta else ""), model, 1 + bool(delta))
    for code, delta_srgb, name, model in (
        (37, 6, "rgba8unorm", 1),
        (137, 1, "bc3-rgba-unorm", 130),
        (145, 1, "bc7-rgba-unorm", 134),
        (147, 1, "etc2-rgb8unorm", 161),
        (151, 1, "etc2-rgba8unorm", 161),
        (157, 1, "astc-4x4-unorm", 162),
    )
    for delta in (0, delta_srgb)
}
FORMATS[155] = ("eac-rg11unorm", 161, 1)  # No sRGB EAC format.


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def block_bytes(vk):
    return 4 if FORMATS[vk][1] == 1 else 8 if vk in (147, 148) else 16


def level_size(width, height, mip, raw, stride=16):
    w, h = max(1, width >> mip), max(1, height >> mip)
    return w * h * 4 if raw else ((w + 3) // 4) * ((h + 3) // 4) * stride


def descriptor(model, transfer, vk=None):
    """Single-plane straight alpha and BT.709, matching libktx vk2dfd."""
    alpha = 31 if transfer == 2 else 15
    if model == 1:
        bits, channels = 8, [0, 1, 2, alpha]
    elif vk in (147, 148):
        bits, channels = 64, [2]  # ETC2 color
    elif vk == 155:
        bits, channels = 64, [0, 1]  # EAC red, green
    elif model in (130, 161):
        bits, channels = 64, [alpha, 2 if model == 161 else 0]
    else:
        bits, channels = 128, [0]
    block, stride = (0, 4) if model == 1 else (3, block_bytes(vk) if vk is not None else 16)
    size = 28 + 16 * len(channels)
    result = struct.pack("<IIHH9B7x", size, 0, 2, size - 4, model, 1, transfer, 0, block, block, 0, 0, stride)
    for i, channel in enumerate(channels):
        result += struct.pack("<HBB8xI", bits * i, bits - 1, channel, 255 if bits == 8 else 0xffffffff)
    return result


def parse(data):
    require(80 <= len(data) <= MAX_FILE and data.startswith(MAGIC), "KTX2 header or size")
    vk, size, w, h, d, layers, faces, levels, scheme, off, length, kv, kv_size, sg, sg_size = struct.unpack_from("<13I2Q", data, 12)
    require(vk in FORMATS and (size, d, layers, faces, scheme, sg, sg_size) == (1, 0, 0, 1, 0, 0, 0),
            "requires native-format 2D KTX2 without Basis or supercompression")
    name, model, transfer = FORMATS[vk]
    raw = model == 1
    block = 1 if raw else 4
    stride = block_bytes(vk)
    require(0 < min(w, h) and max(w, h) <= 8192 and w % block == h % block == 0, "unsupported dimensions")
    require(levels == max(w, h).bit_length() and levels >= 2, "complete mip chain required")
    require(off == 80 + levels * 24 and length >= 44 and off + length <= len(data), "invalid DFD placement")
    # One straight-alpha basic descriptor, BT.709 primaries. No alternate
    # color spaces, premultiplication, swizzle or flipped orientation.
    require(data[off:off + length] == descriptor(model, transfer, vk), "unsupported DFD")
    cursor = off + length
    if kv_size:
        require(kv == cursor and kv_size <= 65536 and kv + kv_size <= len(data), "invalid KVD")
        while cursor < kv + kv_size:
            require(cursor + 4 <= kv + kv_size, "truncated key")
            n, = struct.unpack_from("<I", data, cursor)
            cursor += 4
            require(0 < n <= kv + kv_size - cursor, "invalid key size")
            key, sep, value = data[cursor:cursor+n].partition(b"\0")
            require(sep and (key in (b"KTXwriter", b"KTXwriterScParams") or
                             (key == b"KTXorientation" and value.rstrip(b"\0") == b"rd")), "unsupported metadata")
            cursor += (n + 3) & ~3
        require(cursor == kv + kv_size, "invalid key alignment")
    else:
        require(kv == 0, "unexpected metadata offset")
    cursor = (cursor + stride - 1) // stride * stride
    mips = [None] * levels
    for mip in reversed(range(levels)):
        pos, count, decoded = struct.unpack_from("<3Q", data, 80 + mip * 24)
        require(pos == cursor and count == decoded == level_size(w, h, mip, raw, stride) and pos + count <= len(data),
                f"invalid level {mip}")
        cursor += count
        mips[mip] = data[pos:cursor]
    require(cursor == len(data), "trailing data")
    return w, h, name, transfer, mips


def package(paths, out):
    require(1 <= len(paths) <= 7, "expected one to seven variants")
    out.mkdir(parents=True, exist_ok=True)

    def emit(data, suffix):
        digest = sha256(data).hexdigest()
        (out / (digest + suffix)).write_bytes(data)
        return digest

    variants = []
    shape = None
    for path in paths:
        with path.open("rb") as f:
            data = f.read(MAX_FILE + 1)
        w, h, fmt, transfer, mips = parse(data)
        require(shape is None or shape == (w, h, transfer), "mismatched dimensions or transfer")
        require(not any(v["format"] == fmt for v in variants), "duplicate format")
        shape = w, h, transfer
        tail = next(i for i in range(len(mips)) if max(w, h) >> i <= TAIL)
        groups = mips[:tail] + [b"".join(reversed(mips[tail:]))]
        variants.append(dict(format=fmt, bytes=len(data), full=emit(data, ".ktx2"),
                             groups=[emit(group, ".bin") for group in groups]))
    manifest = json.dumps(dict(version=1, width=w, height=h, variants=variants), separators=(",", ":")).encode()
    return dict(url=emit(manifest, ".json") + ".json", bytes=len(manifest), sha256=sha256(manifest).hexdigest())


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("out", type=Path)
    cli.add_argument("variants", nargs="+", type=Path)
    args = cli.parse_args()
    print(json.dumps(package(args.variants, args.out)))
