"""Audit the exported Forward+ instance metadata stress test without a browser."""
import json
import re
import sys
from hashlib import sha256
from math import isfinite
from pathlib import Path
from statistics import median
from zipfile import ZipFile

if not __debug__:
    raise RuntimeError("Run the verifier with Python assertions enabled.")

ROOT = Path(__file__).resolve().parent
CASES = (
    "single-1 single-64 single-128 single-256 single-512 "
    "custom-1 custom-64 custom-256 custom-512 "
    "tile-1 tile-split-1 tile-8 tile-split-8 tile-custom-1 tile-custom-8 tile-custom-split-8 "
    "wide-1 wide-64 wide-256 wide-512 tile-wide-8 tile-wide-split-8"
).split()
BUILD = "b636da4c871f3e0d05ce8a2529c9c3beb04b7e52"
TEMPLATE = "3c654134bf647d9d0a86948d66a37364792c204f840e97759736063c0b811fc9"
WASM = "6487a9e1fd196562754a1bce6d9f03a4bb94589a9a983f1d0e843a2a84db7e89"
FLAT = "9efd614dc916fcec0bb948c580a8ee32841a55921380df19529bdc44122da2e6"
MODES = ["on.lit", "off.lit", "on.repeat", "off.repeat"]


def digest(data):
    return sha256(data).hexdigest()


def audit_export(src):
    build = json.loads(src.read("native-build.json"))
    assert build["engine"] == BUILD and build["template"] == TEMPLATE
    assert build["delta"] == digest(b"")
    assert build["on"]["index.wasm"] == build["off"]["index.wasm"] == WASM
    assert build["on"]["index.js"] == build["off"]["index.js"]
    assert build["on"]["index.pck"] != build["off"]["index.pck"]
    key = "lights_and_shadows/forward_plus/forward_instance_metadata="
    settings = []
    for arm in ("on", "off"):
        config = src.read(f"staged/{arm}/project.godot").decode()
        value = key + ("true" if arm == "on" else "false")
        assert config.count(key) == config.count(value) == 1
        assert "specialize_single_directional_light=true" in config
        assert "omni_light_texture=true" in config
        settings.append(config.replace(value, key))
        for name in ("main.tscn", "main.gd", "stress.gdshader", "wide.gdshader", "floor.tres"):
            reference = "fixture/" + name if name == "floor.tres" else name
            assert src.read(f"staged/{arm}/{name}") == src.read(reference)
        assert b"SceneForwardClusteredShaderRD/" in src.read(arm + "-export.log")
    assert settings[0] == settings[1]
    return build


def audit_pipeline(src, stage, arm, category):
    assert stage["bits"] == 61
    code = {}
    for kind in ("vertex", "fragment"):
        name = stage[kind]
        assert re.fullmatch("[a-f0-9]{64}", name)
        raw = src.read("wgsl/" + name + ".wgsl")
        assert digest(raw) == name
        code[kind] = raw.decode()
    v, f = code["vertex"], code["fragment"]
    outputs = v.split("struct tint_symbol {")[1].split("}")[0]
    inputs = f.split("@fragment")[1].split("->")[0]
    pattern = r"@location\((\d+)u\)\s+(?:@interpolate\(flat\)\s+)?(\w+)\s*:\s*(\w+(?:<\w+>)?)"
    locations = {0, 1, 3, 10}
    if category != "standard":
        locations |= {2, 4, 5, 6, 15}
    if category == "wide":
        locations |= set(range(16, 28))
    assert sorted(re.findall(pattern, outputs)) == sorted(re.findall(pattern, inputs))
    for part in (outputs, inputs):
        fields = re.findall(pattern, part)
        assert len(fields) == part.count("@location") == len(locations)
        assert {int(x[0]) for x in fields} == locations
        expected = "instance_metadata_interp : vec3<u32>" if arm == "on" else "instance_index_interp : u32"
        assert re.search(r"@location\(10u\) @interpolate\(flat\)\s+" + re.escape(expected), part)
    assert "cluster_omni_offset = cluster_offset;" in f
    flags = "instances.data[instance_index].flags"
    mask = "instances.data[instance_index].layer_mask"
    if arm == "on":
        assert f"instance_metadata_interp = vec3<u32>(instance_index, {flags}, {mask});" in v
        assert all("instance_metadata_interp." + ch in f for ch in "xyz")
        assert flags not in f and mask not in f
    else:
        assert "instance_index_interp = instance_index;" in v
        assert "instance_index = instance_index_interp;" in f and flags in f and mask in f


def med(values):
    return round(median(values), 6)


def timing(rows, reverse, count):
    assert len(rows) == 32
    by_arm = {"off": [], "on": []}
    duplicates = {"off": [], "on": []}
    for i, row in enumerate(rows):
        modes = MODES.copy()
        if reverse != ((i // 4 + 1) % 2 == 0):
            modes.reverse()
        shift = i % 4
        assert list(row) == modes[shift:] + modes[:shift]
        for value in row.values():
            assert isfinite(value) and 0 < value < 10000
            ticks = value * count * 1000 / 65536
            assert abs(ticks - round(ticks)) < 0.000001
        for arm in by_arm:
            a, b = row[arm + ".lit"], row[arm + ".repeat"]
            by_arm[arm].append((a + b) / 2)
            duplicates[arm].append(abs(a - b))
    paired = [round(a - b, 6) for a, b in zip(by_arm["off"], by_arm["on"])]
    off, on = med(by_arm["off"]), med(by_arm["on"])
    return {
        "offUs": off,
        "onUs": on,
        "pairedSavingsUs": med(paired),
        "percent": round(100 * med(paired) / off, 2),
        "repeatSpreadUs": max(med(v) for v in duplicates.values()),
        "fasterRounds": sum(t > 0 for t in paired),
        "slowerRounds": sum(t < 0 for t in paired),
    }


def audit_case(src, case, reverse):
    name = case["feature"]
    category = "wide" if "wide" in name else "custom" if "custom" in name else "standard"
    n = int(name.split("-")[-1])
    tiled = name.startswith("tile")
    instances = 2048 if tiled else 1
    triangles = 2 * n * n * instances
    count = min(256, 16777216 // triangles)
    assert n == case["n"]
    states = case["states"]
    assert set(states) == {"on", "off"}
    assert states["on"]["draws"] == states["off"]["draws"]
    draw = states["on"]["draws"]
    assert (draw["draws"], draw["instances"], draw["triangles"]) == (2 if tiled else 1, instances, triangles)
    assert (draw["width"], draw["height"]) == (2118, 853)
    assert (draw["color"], draw["depth"], draw["depthLoad"]) == ("rgba16float", "depth24plus-stencil8", "load")
    assert draw["originalClear"]["a"] == 0
    for arm, state in states.items():
        assert not state.get("error")
        c = state["checks"]
        assert c["vendor"] == "nvidia" and c["architecture"] == "blackwell" and c["variables"] == 28
        assert c["covered"] == 1274382 and c["flat"] == FLAT
        assert c["count"] == count and c["colors"] > (1000 if category == "standard" else 900000)
        assert re.fullmatch("[0-9a-f]{64}", c["hash"])
        assert c["images"] == {"lit": c["hash"], "repeat": c["hash"]}
        assert len(c["centers"]) == (2 if tiled else 0)
        assert all(re.fullmatch("[0-9a-f]{64}", h) for h in c["centers"])
        assert len(c["stages"]) == 1
        audit_pipeline(src, c["stages"][0], arm, category)
    off, on = [states[a]["checks"] for a in ("off", "on")]
    assert {**off, "stages": on["stages"]} == on
    return {
        "triangles": triangles,
        "instances": instances,
        "material": category,
        "batch": count,
        "tickUs": 65.536 / count,
        "hdr": on["hash"],
        "centers": on["centers"],
        "timing": timing(case["rows"], reverse, count),
    }


def audit_masks(cases):
    for name in cases:
        if "-split-" not in name:
            continue
        single = cases[name]["centers"]
        both = cases[name.replace("-split-", "-")]["centers"]
        assert single[0] == both[0] and single[1] != both[1]
        assert cases[name]["hdr"] != cases[name.replace("-split-", "-")]["hdr"]


def direction(item):
    # Require agreement in both orders, at least 3/4 of rounds and a median
    # larger than the usual duplicate difference and >= one batch tick.
    def signal(session, sign):
        t = item[session]
        wins = t["fasterRounds" if sign == 1 else "slowerRounds"]
        effect = t["pairedSavingsUs"] * sign
        return wins >= 24 and effect > t["repeatSpreadUs"] and effect >= item["tickUs"]

    for sign, label in ((1, "faster"), (-1, "slower")):
        if all(signal(order, sign) for order in ("forward", "reverse")):
            return label
    return "unclear"


DEPTH_CASES = ["single-1", "single-256", "single-512", "custom-512", "wide-256", "wide-512", "tile-wide-split-8"]


def audit_depth(session, control, reverse):
    """Compare native pipelines under their original and fully occluding depth attachments."""
    assert all(session[key] == control[key] for key in ("pinned", "browser", "gpu"))
    expected = DEPTH_CASES[::-1] if reverse else DEPTH_CASES
    assert [c["feature"] for c in session["observations"]] == expected
    states = {c["feature"]: c["states"] for c in control["observations"]}
    blank = set()
    result = {}
    for case in session["observations"]:
        name = case["feature"]
        assert int(name.split("-")[-1]) == case["n"]
        for arm in ("on", "off"):
            state = case["states"][arm]
            checks = state["checks"].copy()
            hidden = checks.pop("occluded")
            assert re.fullmatch("[0-9a-f]{64}", hidden)
            assert hidden not in (checks["hash"], checks["flat"])
            blank.add(hidden)
            assert {**state, "checks": checks} == states[name][arm]
        rows = case["rows"]
        count = checks["count"]
        normalized = [{k.replace("occluded", "repeat"): v for k, v in row.items()} for row in rows]
        timing(normalized, reverse, count)  # Check the clock ticks and the balanced sampling order.
        result[name] = {}
        for condition in ("lit", "occluded"):
            d = [round(r["off." + condition] - r["on." + condition], 6) for r in rows]
            result[name][condition] = {
                "offUs": med(r["off." + condition] for r in rows),
                "onUs": med(r["on." + condition] for r in rows),
                "pairedSavingsUs": med(d),
                "fasterRounds": sum(t > 0 for t in d),
                "slowerRounds": sum(t < 0 for t in d),
            }
    assert len(blank) == 1
    return result, blank.pop()


def measure(src):
    build = audit_export(src)
    results = {}
    sessions = []
    depth = {}
    occluded = set()
    for order in ("forward", "reverse"):
        session = json.loads(src.read("native-" + order + ".json"))
        assert session["pinned"] == build
        assert session["gpu"][0]["deviceString"] == "NVIDIA GeForce RTX 5080"
        assert session["gpu"][0]["driverVersion"] == "32.0.16.1060"
        assert session["browser"] == "159.0.8154.59"
        reverse = order == "reverse"
        cases = session["observations"]
        assert [c["feature"] for c in cases] == (CASES[::-1] if reverse else CASES)
        for case in cases:
            name = case["feature"]
            audited = audit_case(src, case, reverse)
            timings = audited.pop("timing")
            if not reverse:
                results[name] = audited
            else:
                assert audited == {k: v for k, v in results[name].items() if k != "forward"}
            results[name][order] = timings
        sessions.append(session)
        depth[order], blank = audit_depth(json.loads(src.read("depth-" + order + ".json")), session, reverse)
        occluded.add(blank)
    assert len(occluded) == 1
    assert sessions[0]["gpu"] == sessions[1]["gpu"]
    assert {c["feature"]: c["states"] for c in sessions[0]["observations"]} == {
        c["feature"]: c["states"] for c in sessions[1]["observations"]
    }
    audit_masks(results)
    for item in results.values():
        item["direction"] = direction(item)
    return {
        "engine": BUILD,
        "template": TEMPLATE,
        "gpu": sessions[0]["gpu"][0],
        "browser": sessions[0]["browser"],
        "target": [2118, 853],
        "covered": 1274382,
        "roundsPerOrder": 32,
        "counts": {label: sum(c["direction"] == label for c in results.values())
                   for label in ("faster", "slower", "unclear")},
        "cases": results,
        "occludedHdr": occluded.pop(),
        "depthControl": depth,
    }


def main():
    path = ROOT / "evidence.zip"
    with ZipFile(path) as src:
        assert src.testzip() is None
        result = measure(src)
    result["archiveSha256"] = digest(path.read_bytes())
    filename = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        filename.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    elif sys.argv[1:]:
        raise SystemExit("Usage: python verify.py [--write]")
    assert result == json.loads(filename.read_bytes())
    print("Verified", len(result["cases"]), "paired scenes in both orders.", result["counts"])


if __name__ == "__main__":
    main()
