"""Generate KTX2 fixtures, package them, and exercise the real browser loader offline."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import struct
import subprocess
import tempfile

from package import FORMATS, MAGIC, block_bytes, descriptor, level_size, package, parse


def fixture(vk, w=512, h=512, payload=None):
    """Wrap exact authored blocks or synthetic test bytes without transcoding."""
    name, model, transfer = FORMATS[vk]
    levels = max(w, h).bit_length()
    dfd = descriptor(model, transfer, vk)
    off = 80 + levels * 24
    header = MAGIC + struct.pack("<13I2Q", vk, 1, w, h, 0, 0, 1, levels, 0, off, len(dfd), 0, 0, 0, 0)
    raw = model == 1
    align = block_bytes(vk)
    body = bytearray(dfd + bytes(-(off + len(dfd)) % align))
    index = bytearray(levels * 24)
    end = len(payload) if payload else 0
    for mip in reversed(range(levels)):
        length = level_size(w, h, mip, raw, align)
        struct.pack_into("<3Q", index, mip * 24, off + len(body), length, length)
        body += payload[end-length:end] if payload else bytes([mip + vk]) * length
        end -= length
    result = header + index + body
    decoded = parse(result)
    assert decoded[:4] == (w, h, name, transfer)
    if payload:
        assert end == 0 and b"".join(decoded[-1]) == payload
    return result


def validate():
    for vk in FORMATS:
        fixture(vk, 512, 128)
    good = fixture(37)
    for offset, value in [(0, 0), (12, 0), (16, 2), (28, 1), (32, 1), (36, 6), (40, 2),
                          (44, 2), (48, 4), (52, 0), (56, 4), (64, 4), (80, 0), (88, 4),
                          (96, 8), (80 + 9 * 24, 400), (80 + 10 * 24 + 12, 0)]:
        broken = bytearray(good)
        struct.pack_into("<I", broken, offset, value)
        try:
            parse(broken)
        except ValueError:
            continue
        raise AssertionError(offset)
    for broken in [good[:-1], good + b"extra"]:
        try:
            parse(broken)
        except ValueError:
            continue
        raise AssertionError("length accepted")
    print("PASS 13 canonical formats, 18 malformed inputs", flush=True)


def run(root, variants, node):
    paths = []
    for vk, data in variants.items():
        path = root / f"{vk}.ktx2"
        path.write_bytes(data)
        paths.append(path)
    pin = package(paths, root)
    manifest = json.loads((root / pin["url"]).read_bytes())
    for variant, data in zip(manifest["variants"], variants.values()):
        mips = parse(data)[-1]
        groups = variant["groups"]
        parts = [(root / (digest + ".bin")).read_bytes() for digest in groups]
        assert all(sha256(b).hexdigest() == digest for b, digest in zip(parts, groups))
        assert b"".join(reversed(parts)) == b"".join(reversed(mips))
        print(f"{variant['format']} initial={len(parts[-1]) + pin['bytes']} "
              f"all={sum(map(len, parts)) + pin['bytes']} original={len(data)} "
              f"texture={sum(map(len, mips))}", flush=True)
    subprocess.run([node, str(Path(__file__).with_name("test.mjs")), str(root), json.dumps(pin)], check=True)


def test_native(root, node):
    from from_ctex import wrap
    cases = []
    for vk, fmt in [(147, 30), (155, 28), (151, 31)]:
        data = fixture(vk)
        hdr = b"GST2\x01\0\0\0" + bytes(28) + struct.pack("<IHHII", 0, 512, 512, 9, fmt)
        raw = hdr + b"".join(parse(data)[-1])
        assert wrap(raw) == data
        if fmt == 28:
            try:
                wrap(raw, True)
            except ValueError:
                pass
            else:
                raise AssertionError("Unexpected sRGB EAC variant")
        else:
            assert parse(wrap(raw, True))[-1] == parse(data)[-1]
        ctex, ktx = root / f"{vk}.ctex", root / f"{vk}.ktx2"
        ctex.write_bytes(raw)
        ktx.write_bytes(data)
        pin = package([ktx], root)
        cases.append(dict(path=ctex.name, pin=pin, expected=FORMATS[vk][0]))
        (root / "pin.json").write_text(json.dumps(pin))
        subprocess.run([node, str(Path(__file__).with_name("test_pages.mjs")), root, root / "pin.json", ctex], check=True)
    (root / "cases.json").write_text(json.dumps(cases))
    subprocess.run([node, str(Path(__file__).with_name("test_native_tail.mjs")), root], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--node", default="node")
    parser.add_argument("--ctex", type=Path, help="D609 fixture's project/.godot/imported directory")
    args = parser.parse_args()
    validate()
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        run(root, {vk: fixture(vk) for vk in (37, 137, 151, 145, 157)}, args.node)
        test_native(root, args.node)
        if args.ctex:
            for name, pair in [("checks", {19: 137, 31: 151}), ("prism", {22: 145, 35: 157})]:
                variants = {}
                for path in sorted(args.ctex.glob(name + ".png-*.ctex")):
                    source = path.read_bytes()
                    assert source[:8] == b"GST2\x01\0\0\0"
                    kind, w, h, last, fmt = struct.unpack_from("<IHHII", source, 36)
                    assert (kind, w, h, last) == (0, 512, 512, 9)
                    vk = pair[fmt]
                    variants[vk] = fixture(vk, w, h, source[52:])
                assert len(variants) == 2
                run(root, variants, args.node)
