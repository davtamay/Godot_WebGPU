"""Check the archived shader study and recompute paired GPU gaps. No third-party packages."""

from hashlib import sha256
import json
import math
from pathlib import Path
from statistics import median
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
SHA = "1b125fcef5a6ee3ae09e946208292831170a667ebb348a1beea8b9d57eb9feaf"
POINTS = (0, 4, 14)
MAPS = ("wA", "wM", "wR", "wAM", "wAR", "wMR", "wAMR", "tA", "tM", "tR", "tAMR")
FLOW = ("S", "M", "E", "SM", "SE", "ME", "SME", "merged")
ARMS = ("godot", "pc", "pcMath")


def check(test, message):
    if not test:
        raise ValueError(message)


def files():
    path = ROOT / "evidence.zip"
    check(sha256(path.read_bytes()).hexdigest() == SHA, "archive digest")
    with ZipFile(path) as z:
        return {name: z.read(name) for name in z.namelist()}


def delta(rows, a, b):
    return [round(r[a] - r[b], 6) for r in rows]


def paired(rows, a, b):
    return round(median(delta(rows, a, b)), 6)


def inspect_run(data, ref, family, reverse, archive):
    chain = family == "chain"
    edits = MAPS if chain else FLOW
    labels = ["godot.lit", "godot.repeat", "pc.lit", "pcMath.both"]
    if chain:
        labels.append("pcMath.repeatBoth")
    labels.extend("godot." + x for x in edits)
    count = len(labels)
    check(data["labels"] == labels and data["reverse"] == reverse, "arms")
    check(data["harness"] == sha256(archive[family + ".mjs"]).hexdigest(), "harness")
    for k in ("manifest", "sources", "build", "browser"):
        check(data[k] == ref[k], k)
    check(data["build"]["engine"].startswith("79bbe29430"), "fixture engine")
    check([c["n"] for c in data["cases"]] == list(POINTS)[::(-1 if reverse else 1)], "lighting order")
    output = {}
    for case in data["cases"]:
        n, info, rows = case["n"], case["info"], case["rows"]
        check([case["width"], case["height"]] == [2118, 853], "resolution")
        g = info["godot"]["checks"]
        for arm in ARMS:
            actual = info[arm]["checks"]
            expected = ref["anchors"][str(n)][arm]
            for k in ("hash", "both", "shared", "flat", "audit", "source", "flags", "reads", "covered"):
                check(expected[k] == actual[k], arm + " " + k)
            check(actual["covered"] == 1331726 and actual["flat"] == g["flat"] and
                  actual["shared"] == g["shared"], "coverage or common shader")
            check(all(h == actual["hash"] for h in actual["images"].values()), "HDR mismatch")
            draw = info[arm]["draws"]
            check(draw["instances"] == 3 and draw["triangles"] == 26 and draw["color"] == "rgba16float"
                  and draw["depthLoad"] == "load", "native layout")
        check(g["flags"] == [45 if n else 61] and g["reads"] == [2], "specializations")
        check(g["textures"] == [[[4, 4, "rgba8unorm", 1, 6]] * 3], "material views")
        check(set(g["images"]) == {"lit", "repeat", "buffer", *edits}, "image set")
        check(set(g["codesByMode"]) >= set(edits) and
              len(set(g["codesByMode"].values())) == len(g["codesByMode"]), "variants")
        if chain:
            check(g["whitePixels"] == g["covered"] and g["negative"] != g["hash"], "material controls")
        elif n == 0:
            probes = g["gateChecks"]
            check(set(probes) == {"blocked", "baked", "metaltest"}, "gate cases")
            check(probes["blocked"] == probes["baked"] and
                  all(a == b and a != g["hash"] for a, b in probes.values()), "gate controls")
        check(len(rows) == (48 if chain else 24), "round count")
        for i, row in enumerate(rows):
            order = labels[::-1] if reverse != ((i // count + 1) % 2 == 0) else labels
            k = i % count
            check(list(row) == order[k:] + order[:k], "timing order")
            check(all(math.isfinite(t) and t > 0 for t in row.values()), "GPU clock")
        a = "godot.lit"
        out = {
            "medians_us": {k: round(median(r[k] for r in rows), 6) for k in labels[:4]},
            "gap_stock_pc_us": paired(rows, a, "pc.lit"),
            "gap_matched_math_us": paired(rows, a, "pcMath.both"),
            "repeat_abs_median_us": median(map(abs, delta(rows, a, "godot.repeat"))),
            "changes": {},
        }
        for edit in edits:
            b = "godot." + edit
            out["changes"][edit] = {
                "saving_us": paired(rows, a, b),
                "residual_vs_matched_us": paired(rows, b, "pcMath.both"),
                "faster": sum(t > 0 for t in delta(rows, a, b)),
            }
        output[str(n)] = out
    return output


def inspect_stages(data, ref, reverse, archive, family="stages"):
    import struct

    def f16(value):
        val = struct.unpack("<e", struct.pack("<H", value))[0]
        check(math.isfinite(val), "nonfinite sample")
        return val

    check(data["reverse"] == reverse and len(data["cases"]) == 1, "stage runs")
    check(data["harness"] == sha256(archive[family + ".mjs"]).hexdigest(), "stage harness")
    for k in ("manifest", "sources", "build", "browser"):
        check(data[k] == ref[k], k)
    case = data["cases"][0]
    check(case["n"] == 0 and [case["width"], case["height"]] == [2118, 853], "stage frame")
    info, rows = case["info"], case["rows"]
    stages = ("surface", "dfg", "directSun") if family == "stages" else ("diffuse", "specular", "directSun")
    labels = [arm + "." + stage for stage in stages for arm in ("godot", "pcMath")]
    labels.extend(["godot.lit", "pcMath.both", "godot.repeat", "pcMath.bothRepeat"])
    check(labels == data["labels"] and len(rows) == 40, "stage labels")
    for i, row in enumerate(rows):
        order = labels[::-1] if reverse != ((i // 10 + 1) % 2 == 0) else labels
        check(list(row) == order[i % 10:] + order[:i % 10], "stage order")
        check(all(math.isfinite(t) and t > 0 for t in row.values()), "stage clock")
    for arm in ("godot", "pcMath"):
        actual = info[arm]["checks"]
        check(all(actual[k] == v for k, v in ref["anchors"]["0"][arm].items()), "stage baseline")
    output = {}
    for key in (*stages, "full"):
        a, b = ("godot.lit", "pcMath.both") if key == "full" else ("godot." + key, "pcMath." + key)
        item = {"godot_us": median(r[a] for r in rows), "pc_matched_us": median(r[b] for r in rows),
                "paired_gap_us": paired(rows, a, b)}
        if key != "full":
            gd, pc = [info[arm]["checks"]["stages"][key] for arm in ("godot", "pcMath")]
            check(gd["lit"] == pc["lit"] == 1331726 and len(gd["picks"]) == len(pc["picks"])
                  == ((1331726 + 306) // 307) * 4, "sample size")
            diff = [abs(f16(x) - f16(y)) for x, y in zip(gd["picks"], pc["picks"])]
            check(len(set(gd["picks"])) > 2 and len(set(pc["picks"])) > 2, "empty stage")
            item.update(whole_image_equal=gd["hash"] == pc["hash"], sampled_pixels=len(diff) // 4,
                        channels_changed=sum(d != 0 for d in diff), max_error=max(diff),
                        mean_error=round(sum(diff) / len(diff), 9))
        output[key] = item
    output["godot_repeat_us"] = paired(rows, "godot.lit", "godot.repeat")
    output["pc_repeat_us"] = paired(rows, "pcMath.both", "pcMath.bothRepeat")
    return output


def inspect_joint(data, ref, archive):
    check(data["harness"] == sha256(archive["joint.mjs"]).hexdigest(), "combined harness")
    check([c["n"] for c in data["cases"]] == list(POINTS), "combined cases")
    results = {}
    for case in data["cases"]:
        n = str(case["n"])
        g = case["info"]["godot"]["checks"]
        for k in ("hash", "audit", "flat", "source", "flags", "shared", "covered"):
            check(g[k] == ref["anchors"][n]["godot"][k], "combined input")
        check(set(g["images"]) == {"lit", "repeat", "buffer", "Q", "QM", "QSM", "SM"} and
              set(g["images"].values()) == {g["hash"]}, "combined HDR")
        check(set(g["gateChecks"]) == {"inv", "invSM", "invQSM", "invQM"} and
              len(set(g["gateChecks"].values())) == 1 and g["gateChecks"]["inv"] != g["hash"], "excluded HDR")
        labels = ["godot." + k for k in ("lit", "repeat", "Q", "QM", "QSM", "SM", "inv", "invSM", "invQSM", "invQM")]
        rows = case["rows"]
        check(len(rows) == 40 and data["labels"] == labels, "combined timing")
        for i, row in enumerate(rows):
            order = labels[::-1] if i // 10 % 2 else labels
            check(list(row) == order[i % 10:] + order[:i % 10], "combined order")
            check(all(math.isfinite(t) and t > 0 for t in row.values()), "combined clock")
        results[n] = {}
        for b in labels:
            a = "godot.inv" if b.startswith("godot.inv") else "godot.lit"
            d = delta(rows, a, b)
            results[n][b[6:]] = {"saving_us": median(d), "wins": sum(t > 0 for t in d),
                                 "blocks": [median(d[i:i + 10]) for i in range(0, 40, 10)]}
    return results


def analyze(archive):
    ref = json.loads(archive["reference.json"])
    results = {}
    for family in ("chain", "flow"):
        for reverse in (False, True):
            key = family + ("-reverse" if reverse else "-forward")
            results[key] = inspect_run(json.loads(archive[key + ".json"]), ref, family, reverse, archive)
    for reverse in (False, True):
        for family in ("stages", "components"):
            key = family + ("-reverse" if reverse else "-forward")
            results[key] = inspect_stages(json.loads(archive[key + ".json"]), ref, reverse, archive, family)
    results["combined"] = inspect_joint(json.loads(archive["joint-forward.json"]), ref, archive)
    return results


if __name__ == "__main__":
    summary = analyze(files())
    path = ROOT / "results.json"
    if sys.argv[1:] == ["--write"]:
        path.write_bytes((json.dumps(summary, indent=2) + "\n").encode())
    else:
        check(json.loads(path.read_bytes()) == summary, "results")
    print("Verified capture identity, HDR checks, order and paired GPU summaries.")
