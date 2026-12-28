"""Run production-size fixture setup and short deterministic headless captures."""
import argparse
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

SCENES = dict(empty=0, identical=10000, unique=10000, moving=10000, churn=100,
              golf=1, cockpit=1, forest=1000, lights=32, particles=10000)
ROOT = Path(__file__).resolve().parent


def run(dir_path, scene, frames, warmup, telemetry=1, *, expect_fail=False):
    path = Path(dir_path, f"{scene}-{telemetry}.json")
    cmd = ["godot", "--headless", "--path", str(ROOT), "--", f"--scene={scene}",
           f"--warmup={warmup}", f"--frames={frames}", f"--telemetry={telemetry}",
           f"--out={path}", "--build=stock-smoke"]
    process = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    logs = process.stdout + process.stderr
    if expect_fail:
        assert process.returncode == 2 and not path.exists(), logs
        return
    assert process.returncode == 0 and "ERROR:" not in logs, logs
    data = json.loads(path.read_text())
    assert data["schema_version"] == 1 and data["headless"] and not data["xr"]
    assert data["count"] == SCENES[scene] and data["scene"] == scene
    assert data["telemetry"] == bool(telemetry)
    assert len(data["samples"]) == frames and data["driver_windows"] == []
    for index, row in enumerate(data["samples"]):
        assert row["frame"] == index
        assert row["frame_ms"] >= 0 and row["cpu_update_ms"] >= 0
        assert row["gpu_ms"] is None and row["draw_calls"] is None
        if telemetry == 0:
            assert row["memory_bytes"] is None
    print(f"PASS {scene} count={data['count']} frames={frames} telemetry={telemetry}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--save-dir", type=Path)
    parser.add_argument("--frames", type=int, default=8)
    parser.add_argument("--warmup", type=int, default=2)
    args = parser.parse_args()
    with TemporaryDirectory() as tmp:
        directory = args.save_dir or Path(tmp)
        directory.mkdir(exist_ok=True, parents=True)
        for scene in SCENES:
            run(directory, scene, args.frames, args.warmup)
        run(directory, "moving", args.frames, 0, 0)
        run(tmp, "bad-preset", args.frames, 0, expect_fail=True)
        run(tmp, "cockpit", 0, 0, 0, expect_fail=True)
        print("PASS invalid preset and frame count rejected")


if __name__ == "__main__":
    main()
