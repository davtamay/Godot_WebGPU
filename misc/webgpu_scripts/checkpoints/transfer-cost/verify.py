"""Recompute WebGPU transfer timings and verify the saved run evidence, offline."""

import hashlib
import json
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
BASE = "772b7297d46d6750febac208462291e7892e1572"
W, H = 1614, 650
PIXELS = W * H
EXPECTED = "c6126125dafdd0759002aae25ad1e49b2c571d44fb46f75d04467d8a20a194d9"


def check(ok, desc):
    if not ok:
        raise ValueError(desc)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(files, name):
    return json.loads(files[name + ".json"])


def build(files, tone):
    prefix = "tone/" if tone else ""
    opt = b"environment/tonemapping/skip_destination_load" if tone else b"anti_aliasing/quality/merge_msaa_transparency"
    meta = read(files, prefix + "game-build")
    inv = read(files, prefix + "inventory")
    patch = "tone.patch" if tone else "msaa.patch"
    check(meta["base"] == BASE and sha(files[patch]) == meta["changes"], patch)
    stock = files[prefix + "stock.godot"]
    diff = b"\n" + opt + b"=true"
    check(opt not in stock and stock.replace(b"[rendering]", b"[rendering]" + diff) ==
          files[prefix + "candidate.godot"], "additional project changes")
    for arm in ("stock", "candidate"):
        check(sha(files[prefix + arm + ".godot"]) == meta["project"][arm], "settings digest")
    for k in ("index.js", "index.wasm"):
        check(meta["stock"][k] == meta["candidate"][k], k)
    check(len(inv["common"]) == meta["identical_entries"] == 3172 and
          sha(json.dumps(inv["common"], sort_keys=True).encode()) == meta["entry_hash"], "asset digest")
    check(len(set(inv["project"].values())) == 2 and "project.binary" not in inv["common"], "pack")
    return meta


def route(data, name, arm, manifest, quality):
    cfg, o = data["cfg"], data["o"]
    check(cfg["id"] == name and cfg["arm"] == arm, name + " arm")
    check(not (data["errors"] or o["errors"] or o["gpuErrors"] or o["hidden"]), name + " errors")
    check(o["gpu"][:2] == ["nvidia", "blackwell"] and data["chrome"] == "159.0.8154.59", name + " GPU")
    if manifest:
        check(data["build"] == manifest[arm], name + " export")
    if name.startswith(("guard", "empty")):
        check(o["dim"] == [384, 256], name + " fixture size")
        return
    check(o["dim"] == [W, H], "size")
    ready, = [e["x"] for e in o["events"] if e["k"] == "STORMBREAK_READY"]
    check(ready["engine"] == (BASE if manifest else "261f526df58fe8601381fd89713f8d80cf300ad7"), name + " engine")
    check(ready["fidelity"] == quality, name + " fidelity")


def inventory(data):
    inv = data["o"]["inventory"]
    textures = inv["dict"]
    check(len(inv["list"]) == 7, "stock frames")
    for f in inv["list"]:
        cmds = f["cmds"]
        split, = [i for i, v in enumerate(cmds) if v.get("color") and
                  textures.get(str(v["color"][0][0][0]), [])[:4] == [W, H, "rgba16float", 4] and
                  v["color"][0][1:] == ["clear", "store", None]]
        a, b = cmds[split:split + 2]
        color = b["color"][0]
        check(color[0] == a["color"][0][0] and color[1:3] == ["load", "discard"] and
              textures[str(color[3][0])][:4] == [W, H, "rgba16float", 1], "MSAA resolve")
        d, e = a["depth"], b["depth"]
        check(d[0] == e[0] and textures[str(d[0][0])][:4] == [W, H, "depth24plus-stencil8", 4]
              and d[1:] == ["load", "store", False, "load", "store"]
              and e[1:] == ["load", "discard", False, "load", "discard"], "depth continuity")
        dest = [v["color"][0] for v in cmds if v.get("color") and
                textures.get(str(v["color"][0][0][0]), [])[:4] == [W, H, "rgba8unorm", 1]]
        check(len(dest) == 2 and dest[0] == dest[1] and dest[0][1:] == ["load", "store", None], "LDR target")
    return dict(msaa_store_reload_nominal_bytes=PIXELS * 4 * 2 * (8 + 4), tone_load_bytes=PIXELS * 4,
                ring_destination_bytes=PIXELS * 4 * 48)


def replay(data, name, arm, msaa, ring, control, reverse):
    cfg, o = data["cfg"], data["o"]
    r = o["replay"]
    burst = 2 if msaa or ring else 3
    batch, rounds = (5, 4) if msaa else (48, 6)
    check(not (o["pending"] or r["errors"] or r["skipped"]), name + " incomplete")
    check(cfg.get("reverse", False) == reverse and cfg.get("control", False) == control and
          (cfg["batch"], cfg["rounds"], cfg["burst"]) == (batch, rounds, burst) and
          cfg["desktop"] == (name == "toneAA"), name + " design")
    times = {x["frame"]: x["times"] for x in r["timed"]}
    check(len(times) == r["count"] == len(r["timed"]) == len(r["checks"]) == burst * 9, "sample count")
    labels = ["two", "one"] if msaa else ["load", "clear"]
    phases = {"forest": [], "laboratory": []}
    for i, c in enumerate(r["checks"]):
        digests = c["digests"]
        check(c["lit"] > 100 and all(len(h) == 64 for h in digests), name + " image")
        if msaa:
            joined = arm == "candidate"
            layout = [["clear", "discard", True]] if joined else [["clear", "store", False], ["load", "discard", True]]
            check(c["joined"] == joined and [x["color"] for x in c["sig"]] == layout and c["prepass"] > 0, "layout")
            check(len(digests) == 7 and c["words"] == PIXELS * 4 and c["invalid"] == 0, "HDR readback")
            check((digests[1] == digests[2]) == (c["diff"] == 0) and (digests[0] == digests[1]) == (c["miss"] == 0)
                  and (len(set(digests[1:])) == 1) == (c["unexpected"] == 0), "HDR mismatch report")
        else:
            check(c["load"] == ("load" if arm == "stock" else "clear") and c["store"] == "store" and
                  c["format"] == "rgba8unorm" and c["labels"] == ["TonemapShaderRD"] and c["draws"] == 1 and
                  c.get("ring", 1) == (batch if ring else 1), "tone map layout")
            check(len(digests) == 5 and len(set(digests)) == 1 and c["diff"] == [0] * 4 and
                  c["bytes"] == PIXELS * 4 and c["edges"] >= 100, "tone map image")
        pair = times.pop(c["frame"])
        order = [k for j in range(rounds) for k in (labels[::-1] if (i + j + reverse) % 2 else labels)]
        check([k for k, _ in pair] == order and all(ns > 0 for _, ns in pair), "timestamp pairs")
        a, b = [sum(ns for k, ns in pair if k == key) for key in labels]
        phases[c["phase"]].append((a, b, a - b, c))
    result = {"timing_control": control, "native": arm}
    for phase, rows in phases.items():
        check(len(rows) == (4 if phase == "forest" else 5) * burst, "phase count")
        a, b, delta, checks = zip(*rows)

        def us(values):
            return round(median(values) / (rounds * batch * 1000), 5)

        p = dict(frames=len(rows), first_us=us(a), second_us=us(b), paired_saving_us=us(delta),
                 second_faster=sum(x > 0 for x in delta))
        if msaa:
            for key in ("variableA", "variableB", "stableDiff", "unexpected", "invalid"):
                p[key] = sum(x[key] for x in checks)
            p["maxSpread"] = max(x["maxSpread"] for x in checks)
        else:
            p["exact_replays"] = 4 * len(checks)
            p["bundled_frames"] = sum(bool(x["bundles"]) for x in checks)
        result[phase] = p
    return result

def motion(data):
    events = data["o"]["events"]
    check(data["cfg"]["desktop"] and data["cfg"]["kind"] == "mission", "mission mode")
    early, final = [e["x"] for e in events if e["k"] == "ENGINE_BENCHMARK_RESULT"]
    done, = [e["x"] for e in events if e["k"] == "STORMBREAK_EVENT" and e["x"]["event"] == "mission_complete"]
    check(final["outcome"]["success"] and done["saved"] == final["outcome"]["saved"] == 6
          and done["seconds"] >= 89.9 and not final["outcome"]["content_wait_seconds"], "unfinished")
    result = dict(saved=done["saved"], seconds=round(done["seconds"], 4), disabled=done["disabled"],
                  content_wait_seconds=final["outcome"]["content_wait_seconds"])
    for key in ("forest", "laboratory", "extraction"):
        p = final["phases"][key]
        check(p["frames"] > 500 and p["mean_ms"] > 0, "empty " + key)
        result[key] = {k: round(p[k], 5) for k in ("frames", "mean_ms", "p99_ms", "max_ms", "over_33_ms")}
    return result


def analyze(files):
    msaa, tone = build(files, False), build(files, True)
    a, b = (read(files, prefix + "inventory")["common"] for prefix in ("", "tone/"))
    quality = read(files, "stock1")["o"]["events"][0]["x"]["fidelity"]
    check(quality["tier"] == "high" and quality["state"]["scale"] == 1 and quality["state"]["msaa"] == 4
          and all(quality["state"][k] for k in ("ssil", "ssao", "fog", "glow", "dir_shadows",
                                                 "contact_shadows", "spot_shadows")), "quality")
    out = {"base": BASE, "fidelity": quality, "asset_count": msaa["identical_entries"]}
    out["between_build_pairs_different_entries"] = sum(a.get(k) != b.get(k) for k in a.keys() | b.keys())

    def load(name, manifest, arm="stock"):
        data = read(files, name)
        route(data, name, arm, manifest, quality)
        return data

    out["logical_bytes"] = inventory(load("map", None))
    pilot = load("timingA", msaa)["o"]["replay"]["errors"]
    check(pilot and "Incorrect image" in pilot[0], "missing failed pilot")
    out["failed_pilot_errors"] = len(pilot)
    fixture = read(files, "checks/game-build")
    guards = {}
    cases = ["plain", "screen", "depth", "normal", "taa", "compositor", "single", "back"]
    for arm, name in (("stock", "guardS"), ("candidate", "guardC")):
        g = load(name, fixture, arm)["o"]["guard"]
        check(not g["errors"] and g["status"] == cases and [c["name"] for c in g["cases"]] == cases, "fixture")
        guards[arm] = {c["name"]: [p["hash"] for p in c["passes"] if "hash" in p] for c in g["cases"]}
        check(all(guards[arm].values()), "fixture images")
    out["independent_fixture_differences"] = [k for k in cases if guards["stock"][k] != guards["candidate"][k]]

    for group, names in (("msaa", ["stock1", "joined1", "null1"]),
                         ("tone", ["toneA", "toneB", "toneAA"]),
                         ("ring", ["ringA", "ringB", "ringAA"])):
        out[group] = {}
        for idx, name in enumerate(names):
            arm = "candidate" if idx == 1 else "stock"
            data = load(name, msaa if group == "msaa" else tone, arm)
            out[group][name] = replay(data, name, arm, group == "msaa", group == "ring",
                                      idx == 2, idx == 1 or name == "null1")

    delayed = load("stall", tone, "candidate")["o"]["canary"]
    check(delayed["kicks"] and all(k["sent"] - k["compiled"] >= 1590 for k in delayed["kicks"]), "delay")
    check(not delayed["empty"] and all(p["work"] > 0 for p in delayed["passes"]), "empty LDR pass")
    counts = {"tone": 0, "canvas": 0}
    for p in delayed["passes"]:
        if "TonemapShaderRD" in p["labels"]:
            check(p["load"] == "clear", "tone map load")
            counts["tone"] += 1
        if "CanvasShaderRD" in p["labels"]:
            check(p["load"] == "load", "HUD load")
            counts["canvas"] += 1
    check(min(counts.values()) > 100, "missing LDR passes")
    out["startup"] = dict(labeled_passes=counts, empty_passes=len(delayed["empty"]),
                          acquired_during_delay=len(delayed["gaps"]), requests=len(delayed["kicks"]))
    blank = read(files, "empty-checks/game-build")
    out["empty_pass_rgba"] = {}
    magenta, green, black = [255, 0, 255, 255], [0, 255, 0, 255], [0, 0, 0, 255]
    for arm, name, middle in (("stock", "emptyS", black), ("candidate", "emptyC", magenta)):
        check(blank[arm]["index.wasm"] == tone[arm]["index.wasm"], "empty fixture engine")
        guard = load(name, blank, arm)["o"]["guard"]
        check(not guard["errors"] and guard["cases"] == [
            [i, 64 * 19 * 4, rgba, True] for i, rgba in enumerate((magenta, middle, green))
        ], "empty pass or explicit clear")
        out["empty_pass_rgba"][arm] = middle
    out["mission"] = {k: motion(load(name, tone, k)) for k, name in (("stock", "normalS"), ("candidate", "normalC"))}
    return out


def evidence():
    archive = ROOT / "evidence.zip"
    check(sha(archive.read_bytes()) == EXPECTED, "archive hash")
    with ZipFile(archive) as z:
        return {n: z.read(n) for n in z.namelist()}


if __name__ == "__main__":
    result = analyze(evidence())
    target = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        target.write_bytes((json.dumps(result, indent=2) + "\n").encode())
    else:
        check(result == json.loads(target.read_bytes()), "summary mismatch")
    print("Verified builds, attachment sequence, nine paired GPU runs, startup and both missions.")
