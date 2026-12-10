# Reusable benchmark tooling

`content_runtime/benchmark_probe.gd` is an optional autoload for benchmark
projects. Vendor the exact engine copy and call `start(label, metadata)`,
`set_phase(name)` at semantic scene boundaries, and `finish(outcome)` at the
end of a run. `save_report()` downloads JSON on the web or writes
`user://engine-benchmark.json` natively. The game declares the workload; the
probe owns measurement and reporting.

The probe measures main-loop wall-clock intervals using monotonic ticks,
separately per phase. Histograms use 0.25 ms buckets, 32 named phases plus one
overflow phase, and a final overflow bucket. Quantiles are approximate upper
bounds; overflow reports the observed maximum. Invalid samples are excluded.
Rendering, process, physics, node/resource, buffer and texture counters are
sampled at 4 Hz. Their peaks are sampled maxima, not per-frame maxima or
whole-process memory. Frame intervals do not measure GPU execution or presentation.
The probe separately enables viewport CPU/GPU timing during a run (disable with
`measure_render_time: false`). GPU timestamps arrive asynchronously and zero can
mean unavailable; latest counters must not be attributed to the same interval
without accounting for that delay. Bounded reports retain 2,048 counter samples
and the 64 longest intervals above 33.3 ms with their latest counters. These
separate physics/process, rendering CPU setup and viewport GPU costs when
investigating sustained hitches. Web downloads also include startup transfer
timings, the native page/build, pipeline statistics and driver counters, so a
shared report carries its own load context. Phone observer events carry a visit
identifier and automatically forward benchmark phase markers.
`capture-benchmark.mjs` retains `ENGINE_BENCHMARK_RESULT` messages alongside its
separate browser frame-acquisition measurements.

The phone observer also reads the native loading notice. Project PCK downloads
are awaited outside `Engine.init()`, so their failure may leave initialization
metrics successful and the engine's earlier-bound console callback invisible
to the parent observer. Visible terminal notices now produce `LOAD_ERROR` with
download attempts and resource timings. Progress snapshots preserve evidence
before a page is closed. A retry button reloads the native frame; it does not
bypass failed initialization or change graphics quality.

The imported-texture partitioner follows `.import` remap entries and keeps all
platform variants together. Shared dependencies still require explicit
ownership; arbitrary dependency inference is not implemented. See
`webgpu-content-streaming.md` for hash verification and residency limits.

Validation commands:

```console
python misc/webgpu_scripts/test-benchmark-probe.py PATH_TO_GODOT_EDITOR
node misc/webgpu_scripts/test-benchmark-observer.mjs PLAYWRIGHT_PROJECT_ROOT
python misc/webgpu_scripts/test-partition-content.py
node misc/webgpu_scripts/test-content-store.cjs
python misc/webgpu_scripts/test-stage-benchmark.py
```

Run the actual native export through recording, preparation, gameplay,
streamed-area release/reload and offline restart before publishing a test.
Keep phone measurements separate from desktop touch emulation. Stress levels
should declare actual scene counts and keep resolution, antialiasing, lighting
and effects settings fixed; they are workloads, not automatic quality levels.
