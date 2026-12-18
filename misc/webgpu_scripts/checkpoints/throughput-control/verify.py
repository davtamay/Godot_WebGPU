"""Recompute the throughput controls and check frame receipts without a browser."""
import bisect
import collections
import hashlib
import json
from pathlib import Path
from statistics import mean, median
import sys
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parent
KEYS = ("arithmetic", "texture")
BANDS = [("forest", 10, 22), ("early", 24.5, 30), ("late", 30.5, 42), ("end", 42, 48), ("exit", 50, 60)]
HASH = "e4e1d40c95212cbf3747b86a855ddd9e7771b61c3ba6ae948be14a67d0d79635"


def need(value, label):
    if not value:
        raise ValueError(label)


def sha(b):
    return hashlib.sha256(b).hexdigest()


def expected_words():
    # Independent CPU calculation of all readback words.
    def step(x):
        x ^= (x << 13) & 0xffffffff
        x ^= x >> 17
        return x ^ ((x << 5) & 0xffffffff)

    source = bytearray(512 * 512 * 4)
    x = 0x6cb915e3
    for i in range(len(source)):
        x = step(x)
        source[i] = x >> 24
    values = []
    for i in (0, 512 * 64 * 16 - 16):
        for j in range(i, i + 16, 4):
            value = int.from_bytes(source[j:j + 4], "little")
            for _ in range(128):
                value = (1664525 * step(value) + 1013904223) & 0xffffffff
            values.append(value)
    for x, y in ((0, 0), (111, 197), (511, 511)):
        acc = [0] * 4
        for i in range(8):
            base = 4 * (((x + 83 * i) % 512) + ((y + 137 * i) % 512) * 512)
            for j in range(4):
                acc[j] += source[base + j] * (2 * i + 1)
        values.append(int.from_bytes(bytes(v % 256 for v in acc), "little"))
    extra = {}
    for mb in (16, 64):
        words = mb * 65536
        extra[mb * 1024 * 1024] = []
        for i in (0, words - 1):
            pos = (i % 32768) * 16
            v = int.from_bytes(source[pos:pos+4], "little") ^ (i * 2654435761) ^ 0xacde192f
            extra[mb * 1024 * 1024].append(v & 0xffffffff)
    return values, extra


EXPECTED, STREAM = expected_words()


def route_clock(data):
    pos = data["positions"]
    t = [p["at"] for p in pos]
    s = [p["seconds"] for p in pos]
    need(len(s) >= 16 and t == sorted(set(t)) and s == sorted(set(s)), "route timestamps")

    def clock(at):
        i = bisect.bisect_right(t, at)
        if i == 0 or i == len(t):
            return -1
        return s[i-1] + (s[i] - s[i-1]) * (at - t[i-1]) / (t[i] - t[i-1])
    return clock


def measure(rows):
    result = {"samples": len(rows), "controlled": sum(bool(x["order"]) for x in rows)}
    for key in ("span", "scene", "lighting", "post", *KEYS, "stream"):
        vals = [r[key] / 1e6 for r in rows if key in r]
        if vals:
            result[key] = {"median_ms": median(vals), "mean_ms": mean(vals), "zero": vals.count(0)}
    for which in (True, False):
        vals = [r["span"] / 1e6 for r in rows if bool(r["order"]) == which]
        if vals:
            result["with_ms" if which else "without_ms"] = median(vals)
    controls = [f for f in rows if f["order"]]
    if controls:
        total = [sum(f[k] for k in f["order"]) / 1e6 for f in controls]
        result["total"] = {"median_ms": median(total), "mean_ms": mean(total), "zero": total.count(0)}
        if "stream" in controls[0]:
            pair = [(f["texture"] + f["stream"]) / 1e6 for f in controls]
            result["texture_plus_stream"] = {
                "median_ms": median(pair), "mean_ms": mean(pair), "zero": pair.count(0),
                "range_ms": [min(pair), max(pair)]}
        result["first"] = dict(collections.Counter(f["order"][0] for f in controls))
    return result


def inspect(data, version):
    need(data["version"] == version, "instrumentation digest")
    need(data["complete"] and not data["active"] and not data["errors"] and not data["visibility"], "invalid session")
    m = data["meta"]
    need(m["renderer"] == "forward_plus" and m["quality"] == "high" and m["msaa"] == 4, "rendering path")
    need(m["fidelity"] == data["ready"]["fidelity"]["state"] and m["fidelity"]["scale"] == 1, "fidelity")
    need(m["engine"].startswith("0ee58b21b6") and m["autoplay"] and m["profile"]["name"] == "Showcase", "build")
    outcome = data["summary"]["outcome"]
    need(outcome["route_seconds"] >= 63 and outcome["saved"] == 6 and outcome["content_wait_seconds"] == 0,
         "route end or content wait")
    fixed = data["mode"] == "fixed"
    need(fixed or data["mode"] == "native", "unknown mode")
    frames = data["frames"]
    need(45 <= len(frames) <= 170, "sample count")
    clock = route_clock(data)
    size = data.get("streamBytes")
    need(size is None or size in STREAM, "unknown working set")
    keys = KEYS + (("stream",) if size else ())
    expected = EXPECTED + STREAM.get(size, [])
    counts = dict.fromkeys(keys, 1)
    if fixed:
        need(data["expected"] == expected, "CPU reference")
    previous = 0
    checked = 0
    for i, row in enumerate(frames):
        need(row["frame"] > previous and row["warm"] == (i < 7), "frame sequence")
        previous = row["frame"]
        locked = i - 7
        expect = fixed and (i < 7 or locked % 3 != 2)
        reverse = i % 2 if i < 7 else (locked // 3 + locked % 3) % 2
        order = list(reversed(keys) if reverse else keys) if expect else []
        need(row["counts"] == counts and row["order"] == order, "reference workload drift")
        need(row["span"] > 0 and row["passes"] >= 1, "timers")
        need(sum(row[k] for k in ("scene", "lighting", "post")) <= row["span"], "overlap")
        if expect:
            need(row["check"] == expected, "readback does not match the original inputs")
            checked += 1
            for k in keys:
                t = row[k]
                need(t >= 0, "negative reference interval")
                if i < 5 and k != 'stream':
                    if t < 262144:
                        counts[k] = min(64, counts[k] * (4 if t < 65536 else 2))
                    elif t > 900000:
                        counts[k] = max(1, counts[k] // 2)
        else:
            need(not any(k in row for k in (*keys, "check")), "native measurement")
    metrics = (*keys, "texture_plus_stream", "total") if size else (*keys, "total")
    bands = {}
    for name, start, end in BANDS:
        selected = [f for f in frames if start <= clock(f["at"]) < end and not f["warm"]]
        need(len(selected) >= 4, name + " sample count")
        need(all(f.get("target") == data["size"] + [4] for f in selected), "render dimensions changed")
        bands[name] = measure(selected)
        if fixed:
            need(bands[name]["controlled"] >= 3, name + " missing controls")
            # Keep quantized values in the distribution but suppress ratios for affected tests.
            bands[name]["unresolved"] = [k for k in metrics if bands[name][k]["zero"] > 0]
    # Compare both orders in the two time windows. Report individual order
    # medians for context even when there are too few samples for a ratio.
    by_order = {}
    if fixed:
        for name, start, end in BANDS[1:3]:
            groups = collections.defaultdict(list)
            for row in frames:
                if not row["warm"] and row["order"] and start <= clock(row["at"]) < end:
                    groups[row["order"][0]].append(row)
            by_order[name] = {k: measure(g) for k, g in groups.items()}
    ratios = {}
    for key in ("span", "scene", "lighting", "post", *(metrics if fixed else ())):
        ratios[key] = {}
        for field in ("median_ms", "mean_ms"):
            ref = bands["early"][key][field]
            valid = all(key not in bands[b].get("unresolved", []) for b in ("early", "late"))
            ratios[key][field] = bands["late"][key][field] / ref if valid and ref else None
    times = [r["at"] for r in frames if r["order"] and not r["warm"]]
    span = times[-1] - times[0] if times else None
    total = sum(f[k] for f in frames if f["order"] and not f["warm"] for k in keys) / 1e6
    route = [r for r in frames if not r["warm"] and 10 <= clock(r["at"]) < 60]
    # Exploratory workstation split only. The threshold is not a phone classifier.
    split = {}
    if data["gpu"][0] == "nvidia":
        for label, slow in (("below", False), ("above", True)):
            group = [r for r in route if (r["span"] >= 2000000) == slow]
            if group:
                split[label] = measure(group)
                split[label]["range_ms"] = [fn(r["span"] for r in group) / 1e6 for fn in (min, max)]
                split[label]["by_order"] = {k: measure([r for r in group if r["order"] and r["order"][0] == k])
                                             for k in split[label].get("first", {})}
    next_frames = {}
    # Time from canvas acquisition to the next one. Check the next three intervals
    # because GPU work can be queued ahead. There is no presentation timestamp.
    origin = data["phases"][0]["at"]
    starts = [a / 10 + origin for a, _ in data["intervals"]]
    indices = [min(range(len(starts)), key=lambda i: abs(starts[i] - row["at"])) for row in route]
    offset = median(row["frame"] - i for row, i in zip(route, indices))
    drift = median(starts[i] - row["at"] for row, i in zip(route, indices))
    for flag in (True, False):
        peaks = []
        for row, i in zip(route, indices):
            if bool(row["order"]) != flag:
                continue
            if i + 3 > len(starts) or row["frame"] - i != offset or abs(starts[i] - row["at"] - drift) > 0.25:
                continue
            peaks.append(max(v / 100 for _, v in data["intervals"][i:i + 3]))
        if peaks:
            next_frames["with" if flag else "without"] = {
                "samples": len(peaks), "median_peak_ms": median(peaks), "max_ms": max(peaks),
                "above_33_ms": sum(p > 33.33 for p in peaks)}
    return dict(order_check=by_order, next_three=next_frames, split_at_2_ms=split, gpu=data["gpu"], size=data["size"], frames=len(frames), checked=checked,
                stream_bytes=size, locked=counts if fixed else None, bands=bands, ratios=ratios,
                extra_gpu_ms_per_second=1000 * total / span if span else 0,
                laboratory=data["summary"]["phases"]["laboratory"])


def bands_by_clock(d, readings):
    times = [row[0] for row in readings]
    need(sorted(times) == times and times[0] < d["frames"][0]["at"] < times[-1], "clock sync")
    groups = collections.defaultdict(list)
    clock = route_clock(d)
    for row in d["frames"]:
        t = row["at"]
        i = bisect.bisect_left(times, t)
        if i == 0 or i >= len(times):
            continue
        x, y = readings[i-1:i+1]
        if y[0] - x[0] > 400 or x[2:] != y[2:]:
            continue
        key = f"{x[2]} MHz / {x[3]}"
        if "stream" in row:
            groups[key + " streaming"].append(row)
        if not row["warm"] and 10 <= clock(t) < 60:
            groups[key + " route"].append(row)
    return {key: measure(rows) for key, rows in groups.items()}


def neighbors(data):
    """Group by the independent marker only. Bracket each sample by nearby normal controls."""
    clock = route_clock(data)
    phases = [e["at"] for e in data["phases"]]
    controls = [r for r in data["frames"] if "stream" in r and not r["warm"] and 10 <= clock(r["at"]) < 60]
    fields = ("span", "scene", "lighting", "post", "other")
    deltas = []
    for row in controls:
        if row["texture"] + row["stream"] < 1500000:
            continue
        def eligible(p):
            return (p["texture"] + p["stream"] < 1500000 and
                    abs(p["at"] - row["at"]) <= 2000 and p["target"] == row["target"] and
                    p["passes"] == row["passes"] and
                    bisect.bisect_right(phases, p["at"]) == bisect.bisect_right(phases, row["at"]))
        before = [p for p in controls if p["at"] < row["at"] and eligible(p)]
        after = [p for p in controls if p["at"] > row["at"] and eligible(p)]
        if not before or not after:
            continue
        a, b = before[-1], after[0]
        t = (row["at"] - a["at"]) / (b["at"] - a["at"])
        delta = {k: (row[k] - (a[k] + t * (b[k] - a[k]))) / 1e6 for k in fields[:-1]}
        delta["other"] = delta["span"] - sum(delta[k] for k in fields[1:-1])
        deltas.append(dict(seconds=clock(row["at"]), frames=[a["frame"], row["frame"], b["frame"]], ms=delta))
    sums = {k: sum(x["ms"][k] for x in deltas) for k in fields}
    return dict(pairs=deltas, total_ms=sums, fraction={k: sums[k] / sums["span"] for k in fields[1:]} if sums["span"] else {})


def breakdown(rows):
    sums = {k: sum(r["ms"][k] for r in rows) for k in rows[0]["ms"]}
    return {
        "samples": len(rows), "mean_ms": {k: v / len(rows) for k, v in sums.items()},
        "share": {k: v / sums["span"] for k, v in sums.items() if k != "span"},
    }


def analyze(files):
    manifest = json.loads(files["manifest.json"])
    out = {"asset_hash": manifest["gameAssets"], "runs": {}}
    for name in ["first", "native", "second", "clocks", "memory/clocks", "memory/launcher"]:
        prefix = "memory/" if name.startswith("memory/") else ""
        d = json.loads(files[name+".json"])
        need(d["gpu"] == ["nvidia", "blackwell"], "workstation GPU")
        need(d["size"] == [1614, 650] and d["meta"]["engine"] == manifest["base"], "fixture")
        summary = validate_run(files, d)
        if name.endswith("clocks"):
            summary["by_clock"] = bands_by_clock(d, json.loads(files[prefix+"telemetry.json"]))
        if prefix:
            summary["neighbor_check"] = neighbors(d)
        out["runs"][name] = summary
    rows = [r for v in out["runs"].values() for r in v.get("neighbor_check", {}).get("pairs", [])]
    out["nearby"] = breakdown(rows)
    out["nearby_lab"] = breakdown([r for r in rows if 24.5 <= r["seconds"] < 42])
    return out


def rounded(x):
    if isinstance(x, float):
        return round(x, 6)
    if isinstance(x, dict):
        return {k: rounded(v) for k, v in x.items()}
    if isinstance(x, list):
        return [rounded(v) for v in x]
    return x



def validate_run(files, data):
    version = sha(files["probe.js"] + b"\n" + files["capture.js"])
    version2 = sha(files["memory/probe.js"] + b"\n" + files["memory/capture.js"])
    with_stream = data.get("streamBytes") is not None
    need(data.get("mode") == "fixed" or not with_stream, "mode")
    if with_stream:
        expected = (64 if data["gpu"][0] == "nvidia" else 16) * 1024 * 1024
        need(data["streamBytes"] == expected, "unexpected stream size")
    baseline = json.loads(files["native.json"])["meta"]
    for field in ("engine", "fidelity", "profile", "renderer", "navigation_agents", "route_seconds"):
        need(data["meta"][field] == baseline[field], "mismatched " + field)
    return inspect(data, version2 if with_stream else version)


def load_evidence():
    path = ROOT / "evidence.zip"
    need(sha(path.read_bytes()) == HASH, "archive digest")
    with ZipFile(path) as z:
        files = {n: z.read(n) for n in z.namelist()}
    parent = ROOT.parent / "specular-inputs" / "evidence.zip"
    need(sha(parent.read_bytes()) == "874c61c9aa9c9752fc56c21e2ef350eef771a54611bd7758ff769d752ec69e43", "export checkpoint")
    with ZipFile(parent) as z:
        need(json.loads(files["manifest.json"]) == json.loads(z.read("play-build.json")), "export manifest")
    return files


def self_test(files):
    from copy import deepcopy

    sample = json.loads(files["memory/clocks.json"])
    validate_run(files, sample)
    cases = [
        lambda d: d["frames"][7]["check"].__setitem__(-1, 0),
        lambda d: d["frames"][7]["counts"].update(texture=3),
        lambda d: d["frames"][7]["order"].reverse(),
        lambda d: d["frames"][47].update(target=[640, 480, 4]),
        lambda d: d["meta"]["fidelity"].update(ssil=False),
        lambda d: d["visibility"].append(123),
        lambda d: d["summary"]["outcome"].update(route_seconds=25),
        lambda d: d.update(version="unknown"),
        lambda d: d.update(streamBytes=None),
    ]
    for i, mutate in enumerate(cases):
        changed = deepcopy(sample)
        mutate(changed)
        try:
            validate_run(files, changed)
        except ValueError:
            continue
        raise AssertionError(f"invalid report accepted at case {i}")
    print(f"Rejected {len(cases)} invalid reports.")


def main():
    files = load_evidence()
    if sys.argv[1:2] == ["--report"]:
        data = json.loads(Path(sys.argv[2]).read_bytes())
        need(data["mode"] == "fixed", "expected reference runs")
        print(json.dumps(rounded(validate_run(files, data)), indent=2))
        return
    need(sys.argv[1:] in ([], ["--write"]), "use --report FILE or --write")
    result = rounded(analyze(files))
    self_test(files)
    path = ROOT / "results.json"
    if "--write" in sys.argv:
        path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    need(result == json.loads(path.read_bytes()), "summary mismatch")
    print("Verified all workstation sessions and reference readbacks.")
    for name, r in result["runs"].items():
        print(name, r["frames"], r["checked"], "late / early", r["ratios"]["span"]["median_ms"])


if __name__ == "__main__":
    main()
