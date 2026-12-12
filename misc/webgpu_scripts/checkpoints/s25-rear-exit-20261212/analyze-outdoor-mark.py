"""Report the engine frame and camera history preceding a player's outdoor lag mark."""
import json
import math
from pathlib import Path
import statistics
import sys


def analyze(data):
    samples = [dict(zip(data["columns"], row, strict=True)) for row in data["rows"]]
    if not samples:
        raise ValueError("No game frames before this mark")
    if not all(a["us"] < b["us"] for a, b in zip(samples, samples[1:])):
        raise ValueError("Frame times are out of order")
    mark = data["marked_us"]
    assert mark - 8_000_000 <= samples[0]["us"] <= samples[-1]["us"] <= mark

    def pitch(r):
        return math.degrees(math.atan2(r["fy"], math.hypot(r["fx"], r["fz"])))

    def place(r):
        x,z = r["px"],r["pz"]
        if z > -34.5:
            return "outside, front"
        if z < -59.5:
            return "outside, rear"
        return "outside, beside building" if abs(x)>11.75 else "within station footprint"

    intervals = []
    for a,b in zip(samples, samples[1:]):
        intervals.append({
            "end_us":b["us"],"end_before_mark_ms":(mark-b["us"])/1000,
            "ms":(b["us"]-a["us"])/1000, "pitch_step_deg":pitch(b)-pitch(a),
            "x":b["px"],"z":b["pz"],"place":place(b),"speed_m_s":b["horizontal_speed"],
            "sprinting":b["sprinting"],"yaw_step_deg":math.degrees(b["yaw"]-a["yaw"]),
            "indoor":b["indoor_framing"],"framing_switch":a["indoor_framing"]!=b["indoor_framing"],
            "ray_changed":a["camera_ray_hit"]!=b["camera_ray_hit"],"blocked":b["content_blocked"]})
    windows = []
    for seconds in (0.75, 2, 8):
        # Only include intervals wholly inside the time window.
        recent = [r for r in intervals if r["end_before_mark_ms"]+r["ms"] <= seconds*1000]
        if not recent:
            continue
        durations=[r["ms"] for r in recent]
        pitches=[r["pitch_step_deg"] for r in recent]
        windows.append({"window_s":seconds,"intervals":len(recent),"sampled_ms":sum(durations),
            "fps":1000*len(durations)/sum(durations),"median_ms":statistics.median(durations),
            "max_ms":max(durations),"over_50_ms":sum(dt>50 for dt in durations),
            "peak_pitch_step_deg":max(map(abs,pitches)),"excess_pitch_travel_deg":sum(map(abs,pitches))-abs(sum(pitches)),
            "yaw_travel_deg":sum(abs(r["yaw_step_deg"]) for r in recent),
            "sprinting_intervals":sum(r["sprinting"] for r in recent),"blocked_intervals":sum(r["blocked"] for r in recent),
            "framing_switches":[r for r in recent if r["framing_switch"]],"camera_ray_changes":sum(r["ray_changed"] for r in recent)})
    counters = {r["counters_us"]:r for r in samples if r["counters_us"] and mark-8_000_000<=r["counters_us"]<=mark}
    return {"rows":len(samples), "mark_delay_since_last_frame_ms":(mark-samples[-1]["us"])/1000,
        "last_place":place(samples[-1]),"last_xz":[samples[-1]["px"],samples[-1]["pz"]],
        "windows":windows,"longest_intervals":sorted(intervals,key=lambda i:-i["ms"])[:4],
        "counter_readings":[{"before_mark_ms":(mark-t)/1000,"gpu_ms":r["gpu_ms"],"viewport_cpu_ms":r["viewport_cpu_ms"],"draws":r["draws"],"primitives":r["primitives"]} for t,r in counters.items()],
        "scope":"Mark timing includes the player's reaction. GPU counters are asynchronous; main-loop intervals and physical display timing can differ."}


if __name__=="__main__":
    result=analyze(json.loads(Path(sys.argv[1]).read_bytes()))
    Path(sys.argv[2]).write_text(json.dumps(result,indent=2)+"\n",encoding="utf8")
