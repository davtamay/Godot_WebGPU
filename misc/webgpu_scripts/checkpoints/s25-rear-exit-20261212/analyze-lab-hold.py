"""Analyze the seven untouched windows of the original S25 renderer hold."""
import argparse
from hashlib import sha256
import json
from math import dist, isclose
from pathlib import Path
from statistics import median

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path)
parser.add_argument('output', type=Path)
args = parser.parse_args()
source = args.source
data = json.loads(source.read_bytes())
hold = data["hold"]
meta = hold["meta"]
windows = [w for row in hold["rows"] for w in row["windows"]]
starts = data["starts"]
order = [False, True, True, False, True, False, False, True]
initial = windows[0]["before"]
size = meta["browser"]["backing_px"]
assert data["version"] == 1 and data["state"] == "done" and not data["errors"]
assert meta["kind"] == "fixed_laboratory_hold" and meta["engine"] == "58abe1ba3dde203c63107b024b653b51865aa628"
assert (meta["profile"], meta["tier"], meta["caps"]["driver"], meta["caps"]["method"]) == ("Stress 4x", "high", "webgpu", "forward_plus")
assert (meta["measure_s"], meta["settle_s"], size) == (6, 0.6, [1614, 650])
assert [r["base"] for r in hold["rows"]] == [False, True]
assert all(r["feature"] == "viewport_timing" and r["spot"] == "laboratory" for r in hold["rows"])
assert [s["timing"] for s in starts] == [w["value"] for w in windows] == order
assert initial["fidelity"]["msaa"] == 4 and initial["fidelity"]["ssil"] and initial["fidelity"]["spot_shadows"]
assert dist(initial["player"][::2], [3.4, -42.8]) < 0.1
frames = data["frames"]
assert len(frames) == 24
for records in [starts, frames]:
    assert all(a["at"] < b["at"] for a, b in zip(records, records[1:]))
assert all(a["frameNo"] < b["frameNo"] for a, b in zip(frames, frames[1:]))


def frame_metrics(frame):
    passes = frame["passes"]
    assert len(passes) == frame["passCount"] and all(p["ms"] >= 0 for p in passes)
    metrics = {}
    for kind in ["render", "compute"]:
        metrics[kind] = sum(p["ms"] for p in passes if p["kind"] == kind)
        assert isclose(metrics[kind], frame[kind + "Ms"])
    assert isclose(sum(metrics.values()), frame["sumMs"])
    metrics["first_to_last_pass"] = frame["spanMs"]
    hdr, = [p for p in passes if p.get("format") == "rgba16float" and p["size"] == size
            and p["samples"] == 4 and p["colorLoad"] == "clear" and p["depthLoad"] == "load" and not p["colorResolve"]]
    metrics["hdr_scene"] = hdr["ms"]
    for extent in [2048, 4096]:
        metrics[f"depth16_{extent}"] = sum(p["ms"] for p in passes if p.get("format") == "depth16unorm" and p["size"] == [extent, extent])
    compute = max((p for p in passes if p["kind"] == "compute"), key=lambda p: p["ms"])
    metrics["largest_compute"] = compute["ms"]
    return {"frame": frame["frameNo"], "skipped_passes": frame["skippedPasses"], "ms": metrics,
            "hdr_work": {k: hdr[k] for k in ["directDraws", "directElements", "indirectDraws", "bundleIds"]},
            "largest_compute_dispatches": compute["dispatches"]}


timeline = []
inner_frames = {}
for i, (window, start) in enumerate(zip(windows, starts)):
    result = window["result"]
    assert result["frames"] > 0 and result["sampled_ms"] >= 6000 and result["p95_ms"] <= result["max_ms"]
    assert abs(result["frames"] * 1000 / result["sampled_ms"] - result["fps"]) < .001
    assert abs(result["wall_ms"] - result["first_callback_ms"] - result["sampled_ms"]) < .001
    assert result["gpu_ms"] > 0 if window["value"] else result["gpu_ms"] is None
    issues = []
    for key in ["before", "after"]:
        state = window[key]
        browser = state["browser"]
        assert state["lab_ready"] and state["lights"] == state["shadowed_lights"] == 8
        assert state["fidelity"] == initial["fidelity"] and browser["backing_px"] == size
        assert browser["visibility"] == "visible" and browser["visibility_changes"] == initial["browser"]["visibility_changes"]
        assert result["visibility_changes"] == 0 and state["yaw"] == initial["yaw"]
        if browser["inputs"]:
            issues.append(f"{key}: {browser['inputs']} cumulative input events")
        for obj in ["player", "camera"]:
            distance = dist(state[obj], initial[obj])
            if distance >= .02:
                issues.append(f"{key}: {obj} displaced {distance:.2f} m from initial position")
    stop = starts[i + 1]["at"] if i + 1 < len(starts) else float("inf")
    samples = [f for f in frames if start["at"] <= f["at"] < stop]
    assert samples and all(f["skippedPasses"] == (2 if window["value"] else 0) for f in samples)
    # The browser timestamp precedes a 0.6 s settle and a 6 s measurement.
    # Use only the central 1–6 s after the mode switch to keep both boundaries clear.
    central = [frame_metrics(f) for f in samples if 1000 <= f["at"] - start["at"] <= 6000] if not issues else []
    inner_frames[i + 1] = central
    timeline.append({"window": i + 1, "viewport_timing": window["value"], "exclusions": issues,
                     "fps": result["fps"], "viewport_gpu_ms": result["gpu_ms"], "native_samples": len(samples),
                     "central_eligible_frame_ids": [f["frame"] for f in central]})

assert sum(t["native_samples"] for t in timeline) == len(frames)
assert [t["window"] for t in timeline if not t["exclusions"]] == list(range(1, 8))
assert all(len(inner_frames[i]) >= 2 for i in [2, 3])
early, late = inner_frames[2], inner_frames[3]
compare = {}
for key in early[0]["ms"]:
    a, b = [median(f["ms"][key] for f in group) for group in [early, late]]
    compare[key] = {"window_2_ms": a, "window_3_ms": b, "change_ms": b - a}
compute_shapes = [f["largest_compute_dispatches"] for f in early + late]
prior_relative = "../s25-renderer-20261212/s25-fixed-hold-summary.json"
prior_file = Path(__file__).resolve().parent / prior_relative
prior = json.loads(prior_file.read_bytes())["timeline"]
report = {
    "source": source.name, "source_sha256": sha256(source.read_bytes()).hexdigest(),
    "engine": meta["engine"], "profile": meta["profile"], "backing_px": size, "fidelity": initial["fidelity"],
    "scope": "Stationary laboratory hold. Window 8 fails the original untouched and fixed-position controls. All statistics comparing native passes use eligible samples 1–6 seconds after the switch in windows 2 and 3.",
    "timeline": timeline, "adjacent_windows_native_pass_medians": compare,
    "adjacent_window_samples": {"2": early, "3": late},
    "largest_compute_same_pipeline_and_dispatch_dimensions": all(s == compute_shapes[0] for s in compute_shapes),
    "prior_hold": {"file": prior_relative, "windows_2_3": prior[1:3]},
    "limits": "Sparse physical GPU timestamps. Render and compute totals include their listed subgroups. The probe skipped two passes per sampled frame with viewport timing enabled and zero with it disabled. GPU clocks, temperature, shader inputs, pixel coverage and presentation timing were unmeasured. The outdoor gameplay event was not recorded here.",
}
args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf8")
