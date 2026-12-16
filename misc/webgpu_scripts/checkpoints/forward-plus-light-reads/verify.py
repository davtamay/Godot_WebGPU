"""Validate the archived HDR controls and recompute paired GPU-pass savings."""
from collections import defaultdict
from pathlib import Path
from statistics import median
from zipfile import ZipFile
import json

archive = ZipFile(Path(__file__).with_name("evidence.zip"))
base = "research/cross-engine/light-reads/"

def read(name):
    return json.loads(archive.read(base + name))

def paired(values):
    return round(median(values), 3)

def check_order(run, size):
    cases = defaultdict(list)
    rounds = defaultdict(dict)
    for row in run["rows"]:
        key = row["name"], row["mode"], row["n"]
        assert row["elapsedNs"] > 0 and key not in rounds[row["round"]]
        rounds[row["round"]][key] = row["elapsedNs"] / (1000 * run["batchSize"])
        cases[key].append(row["slot"])
    assert len(rounds) == len(cases) == size
    assert all(len(r) == size for r in rounds.values())
    assert all(sorted(slots) == list(range(size)) for slots in cases.values())
    return list(rounds.values())

for order in ("forward", "reverse"):
    for texture in (False, True):
        run = read(("texture-" if texture else "") + order + ".json")
        rows = check_order(run, 30 if texture else 36)
        godot, pc = (run["info"][n] for n in ("godot", "pcMath"))
        for arm in (godot, pc):
            assert arm["checks"]["invalid"] == arm["checks"]["litMismatch"] == 0
            assert arm["checks"]["covered"] == 1331726
            assert sorted(arm["sweepInfo"]["mapping"]["nativeToFixture"]) == list(range(64))
        for n in run["counts"]:
            gh, ph = (a["sweepInfo"]["hashes"][str(n)] for a in (godot, pc))
            assert gh["ids"] == ph["ids"]
            for arm in (gh, ph):
                for mode in (("pairOnly", "pairTexture", "positionTexture", "colorTexture") if texture else ("pairOnly", "hotFields")):
                    assert arm[mode] == arm["hdr"]
            if not texture:
                assert len({a[k] for a in (gh, ph) for k in ("wide", "texels", "compact")}) == 1
                continue
            def saving(row):
                return row["godot", "sweep", n] - row["godot", "pairTexture", n]
            gap = paired(row["godot", "sweep", n] - row["pcMath", "sweep", n] for row in rows)
            saved = paired(saving(row) for row in rows)
            print(f"Matched equations {order}, {n} lights: {gap:.3f} us gap, {saved:.3f} us saved ({100*saved/gap:.1f}%)")

    native = read("native-" + order + ".json")
    assert len(native["observations"]) == 5
    observed = {}
    for case in native["observations"]:
        n, feature = case["n"], case["feature"]
        off, on = (case["states"][v] for v in ("off", "on"))
        assert off["checks"]["textureLoads"] == [0] and on["checks"]["textureLoads"] == [2]
        assert off["checks"]["hash"] == on["checks"]["hash"]
        observed[n, feature] = on["checks"]["hash"]
        if not feature:
            assert on["checks"]["hash"] == godot["sweepInfo"]["hashes"][str(n)]["hdr"]
            values = case["rows"]
            assert len(values) == 32
            saved = paired(r["off"] - r["on"] for r in values)
            print(f"Compiled export {order}, {n} lights: {saved:.3f} us saved")
        if feature == "move":
            assert on["uploads"]["copies"] > 10
    assert observed[64, "move"] == observed[64, ""]
    assert observed[2, "shadow"] != observed[2, ""]

final = read("final/native-forward.json")
assert len(final["observations"]) == 2
for case in final["observations"]:
    expected = observed[case["n"], case["feature"]]
    assert all(arm["checks"]["hash"] == expected for arm in case["states"].values())
assert len(read("live.json")["results"]) == 12
assert "Access-layout control image mismatch 2" in archive.read(base + "fault.log").decode()
print("All archived image, schedule, export and negative controls passed.")
