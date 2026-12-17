# Automatic startup preparation

Run `misc/webgpu_scripts/prepare-startup.py` after building a matching editor
and WebGPU release template. It stages the project, records actual pipeline
usage, merges recordings, captures additional startup preparation dependencies,
exports again, and checks replay. Games remain benchmark inputs: no script,
scene, shader, resolution or quality change is required.

The local release gate builds full-feature templates with
`production=yes optimize=size_extra lto=none use_closure_compiler=yes`.
`size_extra` reduces forced inlining; it does not remove engine classes,
renderers or effects. In the measured Emscripten 6.0.12 build, ThinLTO and full
LTO increased the Brotli download size. Measure compressed bytes and runtime
performance when changing this recipe. The CI size baseline keeps its existing
flags; its historical size deltas are not production-template comparisons.

```sh
python misc/webgpu_scripts/prepare-startup.py \
  --project /projects/example --preset Web \
  --editor /build/godot.console.exe --template /build/web-release.zip \
  --engine FULL_40_CHARACTER_BUILD_HASH \
  --profile /profiles/example.json --output /exports/example-new \
  --playwright-root /tools/browser-tests --compression brotli --pwa
```

`--playwright-root` points to a directory with `package.json` and an installed
`playwright` package. Chrome must be installed (or select `CHROME_CHANNEL`).
The editor must have its normal Tint setup, including `GODOT_TINT_PATH` where
needed. The project's Web preset selects threading, shader baking and graphics
settings; supply the matching template. The output directory must not exist and
must be outside the project. The source project is hashed before/after; only the
staged copy gets new pack/key files and export preset overrides. Linked resources
are copied into staging and their resolved paths and content hashes recorded;
cycles are rejected, and no links may remain in staging. Export diagnostics, recordings, intermediate exports
and SHA-256 provenance remain beside the final `export/game.html`.

A coverage profile is an array of named scenarios. Query parameters and actions
are project-specific test data supplied by the project owner. The tool contains
no game logic and does not inject observers into project scripts:

Cover manual touch controls and menu transitions as well as recorded gameplay.
Their canvas pipelines can differ even with identical 3D assets. Replay checks
the driver's synchronous/background compilation-overlap counter when available;
a nonzero value fails preparation rather than publishing an incomplete coverage
recording. Record/prepare passes may discover additional pipelines, but the final
replay must have clean diagnostics.

```json
[
  {
    "name": "default",
    "query": "",
    "viewport": {"width": 1280, "height": 720},
    "duration_ms": 5000,
    "actions": [
      {"type": "key", "key": "Enter"},
      {"type": "wait", "ms": 1500}
    ]
  }
]
```

For scenarios that change render targets during play, you can add
`"record_fallbacks": true` to the scenario object. A temporary fallback shader
can finish compiling after the specialized pipeline has taken over. In that
case a normal recording misses the fallback's first bind. This option lets
the desktop recorder wait for those compiles during the first pass only.
Keep `nocompileskip` out of the scenario query and player URLs. Preparation
and verification use normal scheduling. The option defaults to false.

Extra pipelines add download and startup work. Measure both costs and
exercise the transition on the exported build. See the
[WebGPU motion and fallback tests](webgpu-forward-motion.md).

Supported actions are `key` (Playwright key name), `click`/`tap` (viewport pixel
coordinates), `resize` (width/height), and `wait` (ms). Set `touch: true` for taps.
Actions start after engine preparation finishes; `duration_ms` then captures
additional usage. Include each quality, scene and interaction needed at startup.
This is declared coverage, not automatic exploration: unvisited paths cannot be
inferred. `--timeout` bounds each complete browser scenario (default 240 seconds).

The first pass records pipelines actually bound by render/compute passes or
render bundles. The second pass uses those native keys and the merged pack, then
records successful pipeline creation only until startup completes. This includes
preparation dependencies without recording the initial unseeded warmup set.
The tool collects complete serialized recordings directly through
`__godotWebGPUGetPipelineRecording()`; console copying and manual downloads are
unnecessary. Manual `__godotWebGPUSavePipelinePack()` remains available.

Merging validates engine hashes, device features, canvas formats and object
references. It deduplicates shader/layout/pipeline content and preserves shader
constants, including constants named `m`, `p` or `g`. Incompatible device families
need separate runs/exports. A pack is useful only for its exact engine build;
rebuilds require fresh recording. The editor and template hashes are checked
before exporting, and exported packs must actually replay without errors.

With `--pwa`, verification checks every cache entry against exported bytes and
loads again with the browser context offline. Deploy the normal exported files;
Brotli requires a host that serves `.br` assets with `Content-Encoding: br`.
Gzip uses the loader's supported decompression path. The workflow does not deploy
or overwrite an existing export. A failed/timed-out phase leaves `report.json`
marked `failed`; only a completed replay sets `status: passed`.

The engine retains prepared explicit-layout pipelines for the device lifetime
and reuses matching objects, including requests arriving after early compilation
finishes. Pending asynchronous requests join that compile; failed preparations
fall back to the engine request. Synchronous pending requests cannot wait.
Auto-layout pipelines remain private because their layouts are pipeline-exclusive.
Rendering/readback tests verify reuse with separately created equivalent layouts.

The WebGPU loader passes the fetched WASM Response to the streaming compiler,
preserving browser response metadata used for compiled-code caching. A progress
clone is drained immediately; only `unloadAfterInit: false` retains an unread
reusable branch. Hosts should send `Content-Type: application/wasm`; a wrong MIME
type or client-side Gzip decoding requires a synthetic response and cannot retain
that metadata. Browser caching remains subject to its own policy and host headers.
Persistent filesystem
initialization overlaps the device request, and initialization failures reject
instead of leaving the loader pending. The legacy WebGL/Mono path is unchanged.
WGSL bake compression uses a local Zstd level-15 call, preserving shader bytes and
the existing container format; no global compression settings are changed.

WebGPU startup exposes a small diagnostic record at
`window.__godotWebGPUStartup`; the preparation tool automatically saves it for
both initial and offline replay. `marks` uses milliseconds from `performance.now()`
for compilation start/end, instantiation start/end, module readiness, filesystem
initialization, device readiness, pack copying and the main call. `downloads`
records each fetch attempt's start, headers, decoded byte count, body completion
or failure. No per-frame recording or game instrumentation is required.

Compilation starts during download, so its interval includes waiting for bytes.
Compare its end with `downloads[].body_end_ms` and browser Resource Timing
`responseEnd`; do not add these overlapping intervals or call body-consumption
time pure network time. Instantiation is measured separately. `main_returned`
does not mean graphics preparation has finished. A nonempty `wasm_response_url`
confirms response provenance, not a compiled-code cache hit. Compare first visits
and reloads under the same network conditions before reporting a speedup.

`pipeline_preparation` in the startup record includes pack fetch/finish times,
synchronous shader-module and pipeline API call times, and the eight slowest
pipeline preparations. `window.__godotWebGPUPipelineTimings` retains all rows;
the automatic workflow saves them for initial and cached replay. Each row names
the pipeline index in the exported pack, records submission/completion, and
counts matching engine requests with their first request time. Requests include
engine warmups; they are not proof that a pipeline was drawn. Elapsed preparation
includes browser/driver queueing, not just compiler CPU time. Summaries retain
row references so requests made after early compilation remain visible.
These diagnostics preserve parallel submission, descriptors and readiness gates.
Small compile queues regressed the desktop benchmark, so no queue cap is enabled.

If a WASM body is interrupted after its headers arrive, the loader confirms the
read failure through the progress observer and downloads a fresh buffered copy.
The replacement uses the existing four-attempt full-download retry budget; it
does not restart Emscripten, the WebGPU device, or pipeline preparation. Only a
successful compilation reaches instantiation. Invalid WASM, complete-body
compiler errors and instantiation errors are not retried. Normal loads continue
streaming without a buffered copy. Recovery adds temporary memory for the WASM
bytes and exposes `wasm_recovery_start`, `wasm_recovery_download_end`,
`wasm_buffered_compile_start`, `wasm_recovery_mode` and `wasm_recovery_reason` in
the startup record. Interrupted reads remain visible in `downloads` even after
successful recovery. Progress restarts for replacement attempts.

## First usable frame

`misc/webgpu_scripts/startup-sync-timeline.mjs` loads an export in fresh browser
profiles and reports when the engine's loading screen is removed (the first
usable frame), the frame intervals of the next three seconds, the start-up hold
and background compiles, and every pipeline created synchronously while
background compiles ran. For each such create it measures the time the
browser's GPU thread spends on it, from two `onSubmittedWorkDone` promises
issued around the call. `WARM=1` measures a second visit in the same profile;
`THROTTLE=4` slows the CPU as a rough stand-in for a slower device.

```sh
node misc/webgpu_scripts/startup-sync-timeline.mjs /exports/game out.json 3 15
```

Alternate baseline and candidate exports run by run; the desktop spread between
identical cold runs is about 0.2-0.3 s. The tool measures rendered callbacks and
the page's loading screen, not physical display presentation.

## Gameplay benchmark and phone staging

After startup preparation, `capture-benchmark.mjs` runs a declared gameplay
route against the native export, with required console markers and optional
screenshots. A successful rendering-only startup does not establish that the
gameplay route completed. Keep game-specific actions and assertions in the
project's profile; the runner contains no game logic.

```sh
node misc/webgpu_scripts/capture-benchmark.mjs \
  /exports/candidate/export /profiles/mission.json /reports/mission-new /tools/browser-tests
python misc/webgpu_scripts/stage-benchmark.py \
  /exports/candidate /reports/mission-new/report.json /served/candidate-new \
  --title "Engine benchmark" --query touch --forward-prefix GAME_EVENT
```

The benchmark profile has `duration_ms`, optional `query`, `viewport`, `touch`,
ordered `steps`, and a nonempty `expect_console` array of regular expressions.
Steps have `at_ms`, an optional safe `screenshot` basename, and an optional
`action` (`key`, `click`, or `tap`, with the same arguments as startup profiles).
Time starts when native engine readiness completes. Screenshots occur before
the step's input. Missing required markers, browser/GPU errors, request failures
or a deadline fail the report. Partial evidence is preserved on failure.

The runner observes canvas texture acquisition to report frame interval
percentiles and hitch counts. These are instrumented CPU-side acquisition
intervals, not GPU execution time or display presentation measurements. Screenshot
intervals remain included and are listed in `captures`; use a profile without
screenshots for performance comparisons. The local run uses a fresh browser
context with service workers blocked. It does not represent a physical phone.

Phone staging requires both a passed startup workflow and a passed gameplay
report for that same local export. Export hashes must still match. It writes to
a new directory and copies every native export file byte-for-byte. A separate
parent page emits `BENCHMARK_LOAD`, bounded `BENCHMARK_PIPELINES` chunks,
selected `BENCHMARK_EVENT` console lines, errors, and ten-second
`BENCHMARK_FRAMES` batches. The observer changes no engine readiness, rendering
quality, cache policy or game state; frame measurements include observer cost.
Serve the directory with HTTPS, the export's compression headers, and COOP/COEP.
The parent prints diagnostics to its console; collecting them remotely requires
the test host's existing console forwarding. It creates no telemetry endpoint.
