#!/usr/bin/env python3
"""Turn a shader dump into the lists verify.mjs and bench.html read.

    make_corpus.py corpus <dump_dir> <corpus_dir>
    make_corpus.py bench <mobile_corpus> <forward_plus_corpus> <bench_corpus.json>

The dump comes from an editor built with corpus-dump.patch, exporting with
DUMP_CORPUS=<dump_dir> and GODOT_WEBGPU_NO_BAKE_CACHE=1.
"""

import hashlib
import json
import sys
from pathlib import Path


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def corpus(dump, out):
    variants, untranslated, count = {}, 0, 0
    versions = {}
    for meta in sorted(dump.glob("*.meta")):
        shader, variant, stages, key, cache_path = meta.read_text().strip().split("|")
        entry = {"shader": shader, "variant": int(variant), "stages": []}
        for stage in stages.split(","):
            file = (dump / f"{key}.{stage}").resolve()
            wgsl = Path(f"{file}.wgsl")
            if wgsl.exists():
                entry["stages"].append({
                    "stage": int(stage),
                    "glsl": f"{file}.glsl",
                    "wgsl": str(wgsl),
                    "spirv_sha256": sha256(Path(f"{file}.spv").read_bytes()),
                    "wgsl_sha256": sha256(wgsl.read_bytes()),
                })
        if len(entry["stages"]) != len(stages.split(",")):
            untranslated += 1
            continue
        count += 1
        variants.setdefault(key, entry)
        versions.setdefault((shader, cache_path.split("/")[-1]), []).append(entry)
    if not variants:
        sys.exit("No variant has a WGSL reference: was the editor built with corpus-dump.patch?")
    out.mkdir(parents=True, exist_ok=True)
    (out / "corpus.json").write_text(json.dumps(list(variants.values())))
    (out / "versions.json").write_text(
        json.dumps([{"shader": s, "version": v, "variants": e} for (s, v), e in versions.items()])
    )
    print(f"{count} variants, {len(variants)} distinct, {untranslated} without WGSL, {len(versions)} shader versions")


# The variants of one scene material that has to be compiled (indices from the
# ShaderVersion enums, plus the compact layout's offset).
MOBILE, FORWARD_PLUS = "SceneForwardMobileShaderRD", "SceneForwardClusteredShaderRD"


def bench(mobile, forward_plus, out):
    sets = []

    def add(name, folder, shader, variants):
        # The material with the most code, a lit one, rather than the engine's
        # own unshaded ones: this is the wait to plan for.
        candidates = [v for v in json.loads((folder / "versions.json").read_text()) if v["shader"] == shader]

        def size(version):
            return sum(Path(s["wgsl"]).stat().st_size for v in version["variants"] for s in v["stages"])

        version = {v["variant"]: v for v in max(candidates, key=size)["variants"]}
        order = variants or sorted(version)
        if any(v not in version for v in order):
            sys.exit(f"{name}: not every variant is in the corpus")
        chosen = [
            [{"stage": s["stage"], "glsl": Path(s["glsl"]).read_text()} for s in version[v]["stages"]] for v in order
        ]
        sets.append({"name": name, "variants": chosen})

    # f16 blocks where the device has shader-f16, as the Galaxy S25 does.
    add("Mobile: color, shadow", mobile, MOBILE, [60, 62])
    add("Mobile: with fallback shaders", mobile, MOBILE, [60, 62, 70, 72])
    add("Forward+: color, depth", forward_plus, FORWARD_PLUS, [72, 52])
    add("Mobile: all variants", mobile, MOBILE, None)
    out.write_text(json.dumps(sets))
    for entry in sets:
        print(entry["name"], len(entry["variants"]), "variants")


if __name__ == "__main__":
    mode, *paths = sys.argv[1:]
    {"corpus": corpus, "bench": bench}[mode](*map(Path, paths))
