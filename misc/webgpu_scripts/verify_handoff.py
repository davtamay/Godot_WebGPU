"""Recheck the M698–M730 source suites without the benchmark game or a device."""
import argparse
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
RUNTIME = ROOT / "content_runtime"
JS = """
    test-frame-lookahead.mjs test-shared-inputs.mjs test-prepared-groups.mjs
    test-pipeline-pack.mjs test-ordered-demand.mjs test-pipeline-preparation.mjs
    content_runtime/xr_views/test_projection.mjs
    test-adaptive-startup.mjs test-covered-specializations.mjs test-launch-worker.mjs
    test-menu-guard.mjs test-menu-stream.mjs test-pass-bindings.mjs test-scene-lead.mjs
    test-screen-follow.mjs test-xr-preparation.mjs
    content_runtime/sun_cache/test_sun_cache.mjs content_runtime/test_cadence_probe.cjs
    content_runtime/test_intent_gate.mjs content_runtime/test_screen_cadence.cjs
""".split()
PYTHON = {
    ROOT: "test_sync_render_group_counts",
    RUNTIME: """
        test_preparation_order test_foliage_coverage test_reviewed_fragments test_screen_warm_set
        test_approach_depth test_fully_rough test_repeat_fragments test_screen_follow
        test_single_split test_split_launch_manifest test_xr_output test_xr_variants test_zone_manifest
    """,
    RUNTIME / "lighting": "test_reviewed_lighting",
    RUNTIME / "xr_views": "test_single_lightmap",
    RUNTIME / "caster_prefix": "test_adapter",
    ROOT / "texture_stream": "test_shared_ranges",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--editor", type=Path, help="Also run two headless fixtures with a Godot editor.")
    args = parser.parse_args()
    if not __debug__:
        parser.error("Do not disable assertions.")
    subprocess.run(["node", "--test", "--test-concurrency=1", *JS], cwd=ROOT, check=True)
    for folder, modules in PYTHON.items():
        subprocess.run([sys.executable, "-B", "-m", "unittest", *modules.split()], cwd=folder, check=True)
    subprocess.run([sys.executable, "-B", "test-motion-variants.py"], cwd=ROOT, check=True)
    if args.editor:
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "project.godot").write_text("config_version=5\n", encoding="utf-8")
            for script, marker in (
                ("lighting/test_actor_field.gd", "PASS independent actor layers"),
                ("characters/test_skinned_ensemble.gd", "PASS skinned ensemble"),
            ):
                result = subprocess.run(
                    [args.editor.resolve(), "--headless", "--rendering-method", "mobile", "--path", tmp, "--script", RUNTIME / script],
                    timeout=60, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace",
                )
                print(result.stdout)
                if result.returncode or "ERROR:" in result.stdout or marker not in result.stdout:
                    raise SystemExit(f"Fixture failed: {script}")
    print("Source checks passed. Hardware, performance and release gates require separate validation.")


if __name__ == "__main__":
    main()
