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
    wgsl = {sha256(p.read_bytes()): p.with_name(p.name[: -len(".raw.spv")] + ".wgsl") for p in dump.glob("*.raw.spv")}
    stages, untranslated, stage_count = {}, 0, 0
    versions = {}
    for meta in sorted(dump.glob("*.meta")):
        shader, variant, stage, key, cache_path = meta.read_text().strip().split("|")[:5]
        spirv = (dump / f"{key}.spv").read_bytes()
        reference = wgsl.get(sha256(spirv))
        if reference is None:
            untranslated += 1
            continue
        stage_count += 1
        glsl = (dump / f"{key}.{stage}.glsl").resolve()
        entry = {
            "shader": shader,
            "variant": int(variant),
            "stage": int(stage),
            "glsl": str(glsl),
            "wgsl": str(reference.resolve()),
            "spirv_version": spirv[5] << 8 | spirv[6] << 16,
            "spirv_sha256": sha256(spirv),
            "wgsl_sha256": sha256(reference.read_bytes()),
        }
        stages.setdefault(str(glsl), entry)
        versions.setdefault((shader, cache_path.split("/")[-1]), []).append(entry)
    if not stages:
        sys.exit("No stage has a WGSL reference: was the editor built with corpus-dump.patch?")
    out.mkdir(parents=True, exist_ok=True)
    (out / "corpus.json").write_text(json.dumps(list(stages.values())))
    (out / "versions.json").write_text(json.dumps([{"shader": s, "version": v, "stages": e} for (s, v), e in versions.items()]))
    print(f"{stage_count} stages, {len(stages)} distinct, {untranslated} without WGSL, {len(versions)} shader versions")


# The variants of one scene material that has to be compiled (indices from the
# ShaderVersion enums, plus the compact layout's offset).
MOBILE, FORWARD_PLUS = "SceneForwardMobileShaderRD", "SceneForwardClusteredShaderRD"


def bench(mobile, forward_plus, out):
    sets = []

    def add(name, folder, shader, variants):
        # The material with the most code, a lit one, rather than the engine's
        # own unshaded ones: this is the wait to plan for.
        candidates = [v for v in json.loads((folder / "versions.json").read_text()) if v["shader"] == shader]
        version = max(candidates, key=lambda v: sum(Path(e["wgsl"]).stat().st_size for e in v["stages"]))
        order = {v: i for i, v in enumerate(variants or sorted({e["variant"] for e in version["stages"]}))}
        chosen = sorted((e for e in version["stages"] if e["variant"] in order), key=lambda e: (order[e["variant"]], e["stage"]))
        if len({e["variant"] for e in chosen}) != len(order):
            sys.exit(f"{name}: not every variant is in the corpus")
        fields = ("stage", "variant", "spirv_version")
        sets.append({"name": name, "stages": [{k: e[k] for k in fields} | {"glsl": Path(e["glsl"]).read_text()} for e in chosen]})

    # f16 blocks where the device has shader-f16, as the Galaxy S25 does.
    add("Mobile: color, shadow", mobile, MOBILE, [60, 62])
    add("Mobile: with fallback shaders", mobile, MOBILE, [60, 62, 70, 72])
    add("Forward+: color, depth", forward_plus, FORWARD_PLUS, [72, 52])
    add("Mobile: all variants", mobile, MOBILE, None)
    out.write_text(json.dumps(sets))
    for entry in sets:
        print(entry["name"], len(entry["stages"]), "stages")


if __name__ == "__main__":
    mode, *paths = sys.argv[1:]
    {"corpus": corpus, "bench": bench}[mode](*map(Path, paths))
