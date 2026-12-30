"""Generate negotiated HTTP Brotli representations without changing Godot resource identities."""
import argparse
import hashlib
import json
from pathlib import Path
import tempfile

def sha(b):
    return hashlib.sha256(b).hexdigest()

def prepare(root, output, quality=4, minimum=8192, ratio=.94):
    import brotli
    root, output = root.resolve(strict=True), output.resolve()
    if root == output or root in output.parents or output.exists() or not root.is_dir():
        raise ValueError("Choose a fresh output directory outside the source tree")
    if not 0 <= quality <= 11 or not 0 < ratio < 1 or minimum < 1:
        raise ValueError("Invalid compression settings")
    manifest = {}
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        dest = Path(tmp)/"payload"
        dest.mkdir()
        for p in sorted(root.rglob("*")):
            if p.is_symlink() or not p.is_file() or root not in p.resolve().parents:
                continue
            if p.suffix in ('.gz', '.br', '.zip') or p.stat().st_size < minimum:
                continue
            data = p.read_bytes()
            encoded = brotli.compress(data, quality=quality)
            if len(encoded) >= ratio * len(data):
                continue
            if brotli.decompress(encoded) != data:
                raise ValueError(f"Roundtrip failed for {p.name}")
            relative = p.relative_to(root).as_posix()
            digest = sha(encoded)
            (dest/(digest+'.br')).write_bytes(encoded)
            manifest[relative] = dict(sha256=sha(data), size=len(data), br=digest, encoded=len(encoded))
        (dest/'representations.json').write_text(json.dumps(manifest, indent=2), encoding="utf8")
        dest.rename(output)
    return manifest

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--quality', type=int, default=4)
    args = parser.parse_args()
    files = prepare(args.source, args.output, args.quality)
    print(len(files), "representations", sum(f['size'] - f['encoded'] for f in files.values()), "bytes saved if each is requested once")
