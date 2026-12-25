#!/usr/bin/env python3
"""Put a Godot web export and a split engine together as the benchmark's page.

usage: pack-page.py EXPORT_DIR ENGINE_DIR FIRST.wasm REST.wasm UNBROTLI_DIR OUT_DIR [--leave-out TEXT ...]

EXPORT_DIR    what the editor exported: index.html, index.pck, index.pipelines.pack
ENGINE_DIR    the unzipped web template the split engine came from (godot.js, worklets)
FIRST, REST   what split-engine.py wrote
UNBROTLI_DIR  node_modules/brotli-dec-wasm (npm, MIT)
--leave-out   leave files whose path contains TEXT out of scene.bin. scene_all.bin keeps
              them for devices without the features listed in page.template.html

The scene is repacked: images first, so that the browser starts on them while the rest
arrives, and scenes without their own compression, which Brotli beats by a quarter.
"""

import gzip
import hashlib
import json
import os
import re
import shutil
import struct
import sys

import brotli
import zstandard


def read_pack(path):
    with open(path, "rb") as f:
        data = f.read()
    base, directory = struct.unpack_from("<QQ", data, 24)
    count = struct.unpack_from("<I", data, directory)[0]
    at, files = directory + 4, {}
    for _ in range(count):
        length = struct.unpack_from("<I", data, at)[0]
        name = data[at + 4 : at + 4 + length].rstrip(b"\0").decode()
        at += 4 + length
        offset, size = struct.unpack_from("<QQ", data, at)
        at += 36
        files[name] = data[base + offset : base + offset + size]
    return data[:base], files


def write_pack(head, files):
    out, entries = bytearray(head), []
    base = len(head)
    for name, data in files:
        out += bytes(-(len(out) - base) % 32)
        entries.append((name, len(out) - base, data))
        out += data
    out += bytes(-len(out) % 32)
    struct.pack_into("<Q", out, 32, len(out))
    out += struct.pack("<I", len(entries))
    for name, offset, data in entries:
        text = name.encode()
        text += bytes(-len(text) % 4)
        out += struct.pack("<I", len(text)) + text + struct.pack("<QQ", offset, len(data))
        out += hashlib.md5(data).digest() + struct.pack("<I", 0)
    return bytes(out)


def plain_scene(data):
    """A compressed binary scene (RSCC) as a plain one (RSRC)."""
    if data[:4] != b"RSCC":
        return data
    _, block, total = struct.unpack_from("<III", data, 4)
    sizes = struct.unpack_from("<%dI" % (total // block + 1), data, 16)
    at, out = 16 + 4 * len(sizes), bytearray()
    for size in sizes:
        out += zstandard.ZstdDecompressor().decompress(data[at : at + size], max_output_size=block)
        at += size
    del out[total:]
    # Offsets in the compressed form count from after the magic, here from before it.
    at = 0

    def u32():
        nonlocal at
        at += 4
        return struct.unpack_from("<I", out, at - 4)[0]

    def text():
        nonlocal at
        length = u32()
        at += length
        return bytes(out[at - length : at]).rstrip(b"\0").decode()

    def move_offset():
        nonlocal at
        offset = struct.unpack_from("<Q", out, at)[0]
        if offset:
            struct.pack_into("<Q", out, at, offset + 4)
        at += 8

    if u32() != 0:
        raise ValueError("big-endian scenes are not supported")
    at += 16
    if text() != "PackedScene":
        raise ValueError("not a scene")
    move_offset()
    flags = u32()
    at += 8
    if flags & 8:
        text()
    at += 44
    for _ in range(u32()):
        text()
    for _ in range(u32()):
        text()
        text()
        at += 8 if flags & 2 else 0
    for _ in range(u32()):
        text()
        move_offset()
    return b"RSRC" + bytes(out)


def main():
    arguments = sys.argv[1:]
    leave_out = []
    while "--leave-out" in arguments:
        at = arguments.index("--leave-out")
        leave_out.append(arguments[at + 1])
        del arguments[at : at + 2]
    if len(arguments) != 6:
        sys.exit(__doc__)
    export, engine, first, rest, unbrotli, out = arguments
    os.makedirs(out, exist_ok=True)
    files = {}

    def read(*path):
        with open(os.path.join(*path), "rb") as f:
            return f.read()

    def store(name, data, packed):
        with open(os.path.join(out, name), "wb") as f:
            f.write(packed)
        files[name] = [len(packed), hashlib.sha256(packed).hexdigest()[:12], len(data)]

    def small(data):
        return brotli.compress(data, quality=11, lgwin=24)

    store("engine.bin", read(first), small(read(first)))
    # Gzip, because the worker that prepares it has a native decoder for that.
    store("rest.bin", read(rest), gzip.compress(read(rest), 9, mtime=0))
    pipelines = read(export, "index.pipelines.pack")
    store("pipelines.bin", pipelines, gzip.compress(pipelines, 9, mtime=0))

    head, content = read_pack(os.path.join(export, "index.pck"))
    content = {k: plain_scene(v) if k.endswith(".scn") else v for k, v in content.items()}
    order = sorted(content.items(), key=lambda f: (not f[0].endswith(".ctex"), -len(f[1]) if f[0].endswith(".ctex") else 0))
    everything = write_pack(head, order)
    store("scene_all.bin", everything, small(everything))
    chosen = write_pack(head, [f for f in order if not any(text in f[0] for text in leave_out)])
    store("scene.bin", chosen, small(chosen))

    config = json.loads(re.search(r"const GODOT_CONFIG = (\{.*?\});", read(export, "index.html").decode()).group(1))
    config["fileSizes"] = {"index.pck": files["scene.bin"][2], "index.wasm": files["engine.bin"][2]}
    config["pipelinePack"] = "pipelines.pack"
    config["args"] = ["--audio-driver", "Dummy"]
    folder = os.path.dirname(os.path.abspath(__file__))
    page = re.sub(r"\bRECORD\b(?!ED)", "false", read(folder, "page.template.html").decode())
    page = page.replace("FILES_JSON", json.dumps(files)).replace("GODOT_CONFIG_JSON", json.dumps(config))
    with open(os.path.join(out, "index.html"), "w", encoding="utf-8") as f:
        f.write(page)
    shutil.copy(os.path.join(engine, "godot.js"), os.path.join(out, "engine.js"))
    for worklet in ("audio.worklet.js", "audio.position.worklet.js"):
        shutil.copy(os.path.join(engine, "godot." + worklet), os.path.join(out, "index." + worklet))
    shutil.copy(os.path.join(unbrotli, "pkg", "brotli_dec_wasm.js"), os.path.join(out, "unbrotli.js"))
    shutil.copy(os.path.join(unbrotli, "pkg", "brotli_dec_wasm_bg.wasm"), os.path.join(out, "unbrotli.bin"))
    shutil.copy(os.path.join(unbrotli, "LICENSE-MIT.txt"), os.path.join(out, "unbrotli-license.txt"))
    for name, (packed, _, size) in files.items():
        print("%-14s %9d bytes, unpacked %9d" % (name, packed, size))


if __name__ == "__main__":
    main()
