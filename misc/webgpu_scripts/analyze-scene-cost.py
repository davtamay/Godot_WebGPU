#!/usr/bin/env python3
"""Analyze fixed-pose S25 comparisons using measured, matching GPU clock windows."""

import argparse
import importlib
import json
import statistics
import sys
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("report", type=Path)
parser.add_argument("--python-tools", type=Path)
parser.add_argument("--partial", action="store_true")
args = parser.parse_args()
if args.python_tools:
    sys.path.insert(0, str(args.python_tools))
TraceProcessor = importlib.import_module("perfetto.trace_processor").TraceProcessor

report = json.loads(args.report.read_text())
assert report["passed"] or args.partial, report.get("failure")
result = {"source": str(args.report), "complete": report["passed"], "runs": [], "pairs": []}


def clock(events, start, end):
    before = [v for t, v in events if t <= start]
    values = ([before[-1]] if before else [None]) + [v for t, v in events if start < t < end]
    return values[0] if values and None not in values and len(set(values)) == 1 else None


for run in report["runs"]:
    if not run.get("passed"):
        continue
    row = {"index": run["index"], "candidate": run["candidate"], "phases": []}
    with TraceProcessor(trace=str(args.report.parent / run["trace"])) as tp:

        def query(sql):
            return [vars(r) for r in tp.query(sql)]

        row["trace_loss"] = query("""SELECT name,idx,value FROM stats WHERE value>0 AND
            (severity='data_loss' OR name IN ('traced_buf_chunks_overwritten',
            'traced_buf_chunks_discarded','traced_buf_trace_writer_packet_loss'))""")
        tracks = query("SELECT id,name,unit FROM counter_track WHERE type='gpu_frequency'")
        assert len(tracks) == 1 and tracks[0]["unit"] == "kHz", tracks
        events = [
            (r["ts"], int(r["value"] / 1000) if r["value"] > 10000 else int(r["value"]))
            for r in query(f"SELECT ts,value FROM counter WHERE track_id={tracks[0]['id']} ORDER BY ts")
        ]
        for phase in run["phases"]:
            prefix = f"SCENE_COST_{run['index']}_{phase['phase']}"
            marks = query(f"SELECT name,ts FROM slice WHERE name GLOB '{prefix}_*'")
            begin = [m["ts"] for m in marks if m["name"] == prefix + "_begin"]
            end = [m["ts"] for m in marks if m["name"] == prefix + "_end"]
            assert len(begin) == 1 and len(end) == 1, marks
            lo, hi = begin[0], end[0]
            data = {
                "phase": phase["phase"],
                "before": phase["before"],
                "after": phase["after"],
                "gpu_median_ms": statistics.median(s["gpu_ms"] for s in phase["samples"]),
                "gpu_levels_mhz": sorted({v for t, v in events if lo <= t <= hi}),
                "windows": [],
            }
            for second in range(2, int((hi - lo) / 1e9) - 2):
                start, end = lo + second * 1_000_000_000, lo + (second + 1) * 1_000_000_000
                samples = [
                    s
                    for s in phase["samples"]
                    if second * 1000 <= s["page_ms"] - phase["start"]["now"] < (second + 1) * 1000
                ]
                data["windows"].append({
                    "second": second,
                    "mhz": clock(events, start - 250_000_000, end + 250_000_000),
                    "samples": samples,
                })
            row["phases"].append(data)
    result["runs"].append(row)

by_index = {r["index"]: r for r in result["runs"]}
for baseline, candidate in [(0, 1), (3, 2)]:
    if baseline not in by_index or candidate not in by_index:
        continue
    a, b = by_index[baseline], by_index[candidate]
    assert not a["trace_loss"] and not b["trace_loss"], "Trace data loss invalidates comparison"
    for pa, pb in zip(a["phases"], b["phases"]):
        assert pa["phase"] == pb["phase"]
        if any(p[edge]["status"] != 0 for p in (pa, pb) for edge in ("before", "after")):
            result.setdefault("excluded_thermal_pairs", []).append({
                "baseline": baseline,
                "candidate": candidate,
                "phase": pa["phase"],
            })
            continue
        windows = []
        for wa in pa["windows"]:
            wb = next((v for v in pb["windows"] if v["second"] == wa["second"]), None)
            if wb and wa["mhz"] and wa["mhz"] == wb["mhz"] and wa["samples"] and wb["samples"]:
                for s in wa["samples"] + wb["samples"]:
                    assert (
                        s["draws"] == wa["samples"][0]["draws"] and s["primitives"] == wa["samples"][0]["primitives"]
                    ), "Fixed-pose draw workload changed"
                windows.append({
                    "second": wa["second"],
                    "mhz": wa["mhz"],
                    "baseline": [s["gpu_ms"] for s in wa["samples"]],
                    "candidate": [s["gpu_ms"] for s in wb["samples"]],
                })
        if not windows:
            continue
        am = statistics.median(v for w in windows for v in w["baseline"])
        bm = statistics.median(v for w in windows for v in w["candidate"])
        result["pairs"].append({
            "baseline": baseline,
            "candidate": candidate,
            "phase": pa["phase"],
            "matched_seconds": len(windows),
            "baseline_gpu_median_ms": am,
            "candidate_gpu_median_ms": bm,
            "change_percent": 100 * (bm / am - 1),
            "windows": windows,
        })
result["limitations"] = [
    "Static scene rendering cost; not gameplay FPS or loading latency.",
    "Viewport GPU timings are asynchronous. Matching clocks require a 250 ms guard at both edges of each one-second window.",
    "Fixed performance mode does not fix CPU scheduling or eliminate thermal effects. Interpret repeated run pairs, not individual samples, as the repeatability evidence.",
]
destination = args.report.parent / ("analysis.partial.json" if args.partial else "analysis.json")
destination.write_text(json.dumps(result, indent=2))
print(
    json.dumps(
        {
            "output": str(destination),
            "pairs": [{k: v for k, v in p.items() if k != "windows"} for p in result["pairs"]],
        },
        indent=2,
    )
)
