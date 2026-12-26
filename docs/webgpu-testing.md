# WebGPU - Testing

## Local loop

1. Build:   pwsh misc/webgpu_scripts/build-web.ps1        (or build-web.sh)
2. Export a test project to web from a matching editor build.
3. Serve:   python misc/webgpu_scripts/serve.py <export_dir>
   (COOP/COEP headers required or threaded exports fail silently.)
4. Smoke:   node misc/webgpu_scripts/smoke.mjs http://127.0.0.1:8060/index.html out.png
5. Sizes:   bash misc/webgpu_scripts/wasm-size.sh bin
6. Loader:  node misc/webgpu_scripts/loader-smoke.mjs bin
   (run from platform/web after `npm i --no-save playwright`)
7. Device:  node misc/webgpu_scripts/device-check.mjs <devcheck_export_dir>
   (colour cases against native references; the gates export it)
8. Calls:   node misc/webgpu_scripts/webgpu-call-probe.mjs <export_dir|url> [wait_ms]
   names the buffer or texture behind a WebGPU validation error (copy and
   write sizes, row pitch, usage flags) and prints each uncaptured device
   error with the calls just before it. THROTTLE=6 emulates a phone CPU.

Prereqs: emsdk (version pinned to match upstream CI - see
.github/workflows/web-baseline.yml), scons, Python 3, Node 18+ with
`npm i playwright && npx playwright install chromium`, brotli.

## CI stages (grow with the stack; never test ahead of it)

| Stage | Lands with | Gates |
|-------|------------|-------|
| 0 | Patch 00 | Stock web template builds; Linux editor builds; WASM sizes recorded |
| 0.5 | Patches 01-02 | rd leg (use_rendering_device=yes) also builds, incl. the drivers/webgpu scaffold from patch 02; sizes recorded per leg; stock leg size must not move vs the Patch 00 baseline |
| 1 | Patch 03 | Loader smoke in headless Chromium (loader-smoke.mjs): Engine.init() resolves, isWebGPUAvailable exposed, WebGL-fallback warning asserted when no WebGPU device is obtainable, no pageerror |
| 1.5 | Patch 04 | rd leg builds with webgpu=yes: emdawnwebgpu port downloads, compiles, and links; port size cost recorded |
| 2 | Patch 05 | WebGPU probe: _godot_webgpu_probe() runs the full driver path (device import, surface, swap chain, clear, submit) under a software adapter; hard gates = probe rc 0, completed GPU submission, success markers, correct presented pixels, no pageerror or GPU validation error. No retry or missing-device skip; exported-project boot moves to stage 3 |
| 2.5 | Patch 06 | Probe additionally uploads a 64x64 pattern through the staging path (shadow map -> queue write -> buffer-to-texture -> texture-to-texture into the acquired frame); Dawn validates every copy (gpu-error hard gate), strict local pixel check asserts the pattern color |
| 2.7 | Patch 07 | Probe additionally creates a WGSL shader module containing an override (marker hard-gated, Dawn-validated); shader BAKING is verified locally only (tint is not on CI runners) - see the Shader baking section |
| 3 | Patch 08 | Probe drives a full draw through the real path (WGSL container -> shader_create_from_container -> render_pipeline_create -> push constants -> draw): triangle composited over the pattern frame. Hard gates: "triangle OK" marker + rc 0 + no gpu errors; strict local pixels = pattern rgb(230,102,26) at the corner AND triangle rgb(230,51,230) at the center |
| 3.5 | Patch 10 | Probe's triangle set 0 additionally carries a 4-element texture array the WGSL never references: Dawn validates the fanned-out bind group against the fanned-out layout ("uniform set OK" marker hard-gated) |
| 3.7 | Patch 11 | The triangle's color multiplies in a tint from the advanced slice of a dynamic uniform buffer ("dynamic buffer OK" marker hard-gated); a wrong dynamic offset selects the zeroed slice and fails the strict local pixel check |
| 3.8 (now) | Patch 33 | Loader smoke gains the `xr` scenario: with requiresWebXR + navigator.xr present (shimmed when absent), the loader must keep the WebGL driver exactly once (until the engine renders immersive sessions through WebGPU) and expose isWebXRWebGPUAvailable |
| 3.9 | Patch 179 | WebXR glue smoke (glue-smoke.mjs, webxr_fixture): a pack on the stock template inside IWER, an emulated runtime, so a real XRSession runs the JS glue. Hands reach the tracker and follow it, a pinch fires select, a hand survives an input-source swap, the root viewport comes back after the session, no page errors. GL path only: IWER has no XRGPUBinding. Advisory in CI until proven on the Closure-built template. GLUE_BREAK=iterator and =churn put shipped bugs back and must fail, on an unminified template |
| 3.95 | Patch 185 | Frame hygiene (frame-hygiene.mjs, local gates only, needs a real GPU): one warm frame of the mobile export is captured by WebGPU Inspector, injected before any page script, and graded by the inspector's own frame-issue rules. Fails on pipelines, shader modules, buffers, textures or bind groups created mid-frame, fragmented queue.writeBuffer calls, or many submits; other findings are printed only. Skipped when no inspector copy sits at `$GODOT_WEBGPU_TESTBED/vendor/webgpu_inspector-afc6bbe` or `WEBGPU_INSPECTOR_DIR`. `?nowritebatch` as the query makes it fail (fragmented writes), which is how it was shown able to |
| 3.96 | Patch 250 | Device check (device-check.mjs, local gates only, needs a real GPU): the devcheck_fixture project, exported with the single-threaded template, samples its own pixels through WebGPU in 13 cases and compares them with natively rendered references (tolerance 24); a mesh readback must return exact values; any page console error or warning fails. `--quick` skips it. |
| 4 | Patch 11+ | Browser boots exported project; unlit-cube screenshot diff vs goldens (tolerance ~1-2%) |

Software-adapter Chromium flags (stage 2, recorded when it landed; they are
version-dependent, re-verify on Playwright bumps):
`--enable-unsafe-webgpu --use-angle=swiftshader --use-vulkan=swiftshader --enable-features=Vulkan`.
WebGPU and the compositor must use matching software Vulkan backends. Selecting
only the WebGPU adapter reproduced `A valid external Instance reference no
longer exists` on Linux at submission completion; matching the backends also
restored correct canvas screenshots. The probe waits for GPU completion, checks
errors again after presentation, and fails on a missing device or pixel mismatch.
It does not retry device loss. CI uses software rendering: these are correctness
tests, never performance tests.

## Checking a change in the browser

    node misc/webgpu_scripts/preview-web.mjs <project> [--debug] [--webgl] [--watch]

exports the project without compression, opens it in Chrome and prints one line
of JSON: whether it started and when, the renderer, errors, and the path of a
screenshot. `--debug` needs the debug web template and is the one that reports
errors in running scripts. The file's header lists the other options.

## Shaders missed at run time

    node misc/webgpu_scripts/test-missed-shaders.mjs
    node misc/webgpu_scripts/missed-shaders-smoke.mjs <editor> <debug_template.zip> <release_template.zip>

The first tests the page's list (`webgpu_shaders.missed`) without an engine and
runs in CI. The second exports `missed_shaders_fixture`, whose materials are all
made at run time, plays it, saves the list, exports again and checks the colour
of every material. It needs single-threaded templates (`THREADS=1` for threaded ones),
Tint and a display with Vulkan; SwiftShader draws the pictures.

## Shaders compiled at run time

    python3 misc/webgpu_scripts/shader_module/package.py add <module_build_dir> <template.zip>...
    node misc/webgpu_scripts/shader-fallback-smoke.mjs <editor> <debug_template.zip> <release_template.zip>

The first puts the shader module (`shader_module/build.sh`) into templates of the
commit that is checked out. The second exports `shader_fallback_fixture`, which
has one material of every kind made at run time, on Mobile and on Forward+. It
compares the picture of an export that compiles them with one that baked them,
pixel by pixel, and does so again on a second visit and with the release
template. It holds the module back to see the objects absent and the console
clean, fails on any request for the module without a miss, and breaks the module
in five ways, each of which has to look like an export without it. The browser
reports a phone's limit for values passed between shader stages (16), and one
material needs all of them; a desktop's limit would hide a shader that phones
cannot draw. It takes about
15 minutes on 4 cores and needs what `missed-shaders-smoke.mjs` needs.
`RENDERERS=mobile` runs half of it. Set `THREADS=1` for threaded templates. Run it
with both kinds, and with templates built like the shipped ones
(`use_closure_compiler=yes`): Closure rejects or renames browser APIs it does not
know, which a plain build does not show. `run-local-gates.sh` does not run this
gate, because it builds no debug template and no shader module.

    python3 misc/webgpu_scripts/shader_fallback_phone/pack.py <editor> <release_template.zip> <packed_dir>
    node misc/webgpu_scripts/shader_fallback_phone/play.mjs <packed_dir> [output_dir]

In the scene above everything is there from the start. This one adds ten
materials, a particle system and two skies among them, to a game that already
runs, and fails if one shows the wrong color, shows and vanishes, or leaves
anything in the console, or if the old sky or its light goes before the new one
is there. It plays two screen shapes, takes about eight minutes
(`HEIGHTS=458` plays one, in half the time), and needs a
single-threaded release template. The same folder is the test for a phone (see
[webgpu-shader-fallback.md](webgpu-shader-fallback.md)). Expected colors are in
`page/colors.json`.

The plays use `?nowarm`, because SwiftShader compiles the pipelines in the
background for more than a minute behind the loading screen; the release play does
not.

After a change to the bake's passes, glslang or Tint, `shader_module/verify.mjs`
compares the module with a real bake stage by stage (see
[webgpu-shader-fallback.md](webgpu-shader-fallback.md)).

## Baked shader cache

The editor keeps the WebGPU shaders it bakes (`webgpu_baked_shaders` in its
cache folder, about 100 MB per editor build, removed two weeks after its last
use) and takes them from there in later exports of any project. A result is
found by a hash of the shader's sources, the editor and the translators, so a
change to any of them bakes it again. `GODOT_WEBGPU_NO_BAKE_CACHE=1` neither
reads nor writes it; the local gates set it, to test the baking itself.

## Shader baking (patch 07)

Baking WebGPU shaders needs an external Tint binary (interim until Tint is
vendored). The canonical source is the fork's release assets, built by the
"WebGPU stack - tint builder" workflow from the same Dawn tag the runtime
bindings pin and verified to produce byte-identical baked WGSL:

    gh release download tint-v20261113.214538 -p 'tint-*'  # pick your platform

An optional second pair of tools trims the shaders of a recorded pipeline pack
(`res://webgpu_pipelines.pack`, see webgpu-game-authors.md) to what the game's
recorded settings use: `tint-trim` (the same Tint, able to write SPIR-V) and
`spirv-opt` (SPIRV-Tools), built by the same workflow:

    gh release download webgpu-trim-v20260831.205016  # pick your platform

Put both next to the editor as `tint-trim(.exe)` and `spirv-opt(.exe)`, or
name their folder in GODOT_WEBGPU_TRIM_TOOLS. They only run during an export,
and an export without them works, with the full shaders. A shader they cannot
trim, or whose trimmed version a browser rejects, keeps its full code
(`?notrim` on the page URL uses the full ones throughout).

Set GODOT_TINT_PATH to the downloaded executable - or simply drop it next
to the editor binary (tint.exe / tint), which the baker finds automatically
when the variable is unset. Re-dispatch the workflow
with a new dawn_ref when the emdawnwebgpu pin moves. To build by hand
instead (the same recipe the workflow runs):

    git clone --depth 1 --branch v20250531.224602 https://github.com/google/dawn.git
    cmake -S dawn -B dawn/out -G Ninja -DCMAKE_BUILD_TYPE=Release \
      -DDAWN_FETCH_DEPENDENCIES=ON -DTINT_BUILD_CMD_TOOLS=ON \
      -DTINT_BUILD_SPV_READER=ON -DTINT_BUILD_WGSL_WRITER=ON \
      -DDAWN_BUILD_SAMPLES=OFF -DDAWN_BUILD_TESTS=OFF -DTINT_BUILD_TESTS=OFF
    cmake --build dawn/out --target tint_cmd_tint_cmd

Then set GODOT_TINT_PATH to the tint executable and export a web project
with `shader_baker/enabled` on. The project must set
`rendering/rendering_device/driver.web = "webgpu"` and the editor must run
an RD renderer (baking is inactive under --headless, which uses the dummy
renderer).

Translation coverage (baketest project, mobile renderer, 2026-07-08,
patch 09): ZERO Tint failures; 187 WGSL containers baked into the pck
(container count varies run to run with the requested variant set; the
pre-patch-09 baseline was ~96 with 115 per-stage failures). The patch 09
compatibility passes resolved the failures mechanically -- see the
manifest. Note the two deliberate semantic degradations, both logged in
the pass comments: PointSize writes are stripped (point primitives render
1px on web) and OpMemoryBarrier becomes a Workgroup control barrier
(stronger sync, but Device-scope coherence narrows to the workgroup).

Classes that translate only because the offending declaration was unused
in the attempted variants (rgb10a2 storage images, subpass inputs in
TonemapMobile, VRS builtins) remain untranslatable where actually used --
that is renderer-fallback territory (roadmap patch 11), surfaced at bake
time as a Tint error if a future variant set hits them.

True binding-array USE (lightmap-enabled mobile fragments, particles SDF
collision) translates only via dead-code paths today; the dedicated
flattening patch (roadmap 10) makes those variants real.

Pixel readback policy (updated 2026-12-10):
- drawImage()/2D readback of a WebGPU canvas reads the CURRENT texture,
  which is expired (transparent) once the frame is presented; the presented
  frame is only observable via compositor screenshots.
- Matching SwiftShader backends composite the probe correctly. Pixel assertions
  are mandatory in both CI and local hardware runs; the older advisory policy
  hid presentation failures and has been removed.
- Local hardware verification uses:
  `PROBE_CHANNEL=chrome node misc/webgpu_scripts/loader-smoke.mjs bin probe`
  (clear color rgb(51,153,229) verified exact on 2026-07-08; patch 06 moved
  the asserted color to the uploaded pattern rgb(230,102,26); patch 08 adds
  the drawn triangle rgb(230,51,230) at the canvas center, keeping the
  pattern check at the corner). Re-verify after driver changes to the
  presentation, upload, or draw paths.

## Size policy

Brotli-compressed size is the user-facing number. Flag-off builds must not
move at all vs upstream baseline. Flag-on budget: TBD with maintainers;
record deltas per patch in the manifest.

## Per-pass GPU diagnosis in content exports

When viewport GPU time identifies a GPU bottleneck, pass `--gpu-profile` to
`partition-content.py` to create a separate diagnostic export from the validated
native workflow. It enables Godot's existing `--gpu-profile` command-line option
before startup; engine binaries, pipeline coverage and every resource byte stay
unchanged. The diagnostic mode participates in release identity and is recorded
in the partition and phone staging manifests. Ordinary exports remain unchanged.

Run `capture-benchmark.mjs` on that exact diagnostic export before staging it.
`stage-benchmark.py` requires native profile output and automatically forwards
the profile headers and named pass rows to the phone observer log alongside
`ENGINE_BENCHMARK_PHASE` markers. The header total describes the latest frame;
the pass rows are averages over the preceding reporting interval (about one
second), so they must not be added and compared to that header as if they came
from one frame. Zero timings can mean timestamp queries are unavailable.

This is opt-in attribution tooling, not a performance optimization. Extra
timestamps and stdout reporting add overhead, especially on tile-based GPUs.
Use profiles to locate expensive work, then validate changes using the ordinary
export with profiling disabled and identical rendering settings.

## Held-input routes on a physical browser

A capture profile step can contain `keyboard_route` to schedule held keys on
the device, avoiding SSH/CDP round-trip delays between input events. For example:

```json
{"at_ms": 3000, "keyboard_route": {
  "duration_ms": 6400, "mark_prefix": "sprint",
  "steps": [
    {"at_ms": 0, "action": {"type": "keydown", "code": "ShiftLeft", "key": "Shift"}},
    {"at_ms": 0, "action": {"type": "keydown", "code": "KeyW", "key": "W"}},
    {"at_ms": 6400, "action": {"type": "keyup", "code": "KeyW", "key": "W"}},
    {"at_ms": 6400, "action": {"type": "keyup", "code": "ShiftLeft", "key": "Shift"}}
  ]
}}
```

The route uses synthetic DOM keyboard events through the engine's browser input
handlers. It records actual event times and emits user-timing marks for Android
presentation traces. This is not a deterministic physics-tick replay: validate
the resulting positions, timing drift and scene coverage. Routes release held
keys on completion, interruption or a visibility change. The capture duration
must include the entire route; a route blocks subsequent profile steps until it
finishes. Use identical routes, render targets and quality in paired runs, with
predeclared thermal/power gates and measured GPU clock matching. Keep diagnostic
traces separate from uninstrumented performance validation.

`AndroidBrowserSession` observes Android rotation and screen-timeout settings
but never changes them. The device must already have the required orientation;
the capture rejects a portrait or hidden game instead of forcing a persistent
landscape lock. Keep it visible using the game's normal fullscreen controls or
the user's chosen display settings. Before/after settings and cleanup failures
are recorded, and losing the debugging connection fails the run. This policy
does not undo settings left by an older runner; recover those from that run's
`original_settings` before testing again.

## Frame traces for engine stall attribution

Set `frame_pacing` in a capture profile to opt into the engine tooling's browser
recorder. No native binary, game code, camera behavior or rendering setting is
changed. For a held-input route with `mark_prefix: "INPUT_ROUTE"`, use:

```json
{
  "measure_task_cpu": true,
  "frame_pacing": {
    "track_queue": true,
    "capacity": 12000,
    "mark_prefixes": ["INPUT_ROUTE_"],
    "console_prefixes": ["ENGINE_BENCHMARK_PHASE "]
  }
}
```

The runner saves `frame-trace.json` and `frame-summary.json` alongside its report.
Movement marks retain the browser's monotonic timestamp; optional engine phase
console messages are timestamped at the original console call. The trace records
rendering callback duration, texture acquisition, queue submission, long tasks,
and optional queue-completion notifications. Completion tails are drained for
up to two seconds after capture stops; unresolved observations, failed queries
and every storage overflow are reported. A nonzero loss counter or pending
completion must be carried into the analysis rather than called a complete trace.

Queue completion includes earlier queued work and JavaScript notification delay;
it is not a GPU execution timestamp or physical presentation measurement. A gap
between rendering callbacks can also contain other callbacks or browser work.
Only the browser main realm is instrumented: worker rendering needs its own
instrumentation. Keep these scopes separate when selecting an engine-level fix.

`measure_task_cpu` reports renderer-main-thread task CPU using two CDP metric
snapshots with the `threadTicks` time domain explicitly selected (the default
`timeTicks` domain measures elapsed task time). Compare identical immutable exports and input routes with tracing off
and on, serially in ABBA order. Report the measured overhead and run variation;
do not treat a profiled trace as an uninstrumented speedup measurement.

Run `node misc/webgpu_scripts/test-frame-pacing-profile.mjs` for hook contracts.
`node misc/webgpu_scripts/test-frame-pacing-browser.mjs PLAYWRIGHT_ROOT NEW_DIR`
checks an actual WebGPU workload against independent callback/API timestamps,
an injected 80 ms CPU stall, movement marks, completion associations and identical
readback pixels with tracing off/on. It leaves a standalone trace and ground
truth in the new directory and closes its own browser and loopback server.

Web exports can enable `html/fullscreen_on_first_interaction` (loader option
`fullscreenOnFirstInteraction: true`). The engine requests canvas fullscreen on
the first trusted game tap or key press after startup. Page load alone cannot
satisfy the browser's user-activation requirement. Denial leaves the game in the
browser window; exiting fullscreen does not automatically enter it again. The
option does not lock orientation or change graphics quality. Keep fullscreen
viewport changes separate from frame-pacing comparisons.

Run `node misc/webgpu_scripts/test-fullscreen-startup.mjs` for activation and
cleanup contracts, then `node misc/webgpu_scripts/test-fullscreen-browser.mjs
PLAYWRIGHT_ROOT` for real Chromium touch/key activation and exit behavior.

Run `python misc/webgpu_scripts/test-bundle-buffer-lifetime.py` to exercise the
native bundle replay and invalidation code with direct-only buffer churn,
vertex/index/indirect references, and recycled handles. Bind-group buffers remain
conservative invalidation dependencies. This prevents transient geometry that
never entered a bundle from evicting unrelated cached passes. Use the existing
`?perfcounters` counters to verify cache reuse in a real workload; improved cache
hits alone do not establish reduced physical presentation stalls.

After replacing the engine in a partitioned test export, regenerate the service
worker's runtime hash and byte count as well as the loader's WASM size. Run
`python misc/webgpu_scripts/check-runtime-manifest.py EXPORT_DIR` before testing.
A stale runtime pin can retrieve an older, valid engine from the shared runtime
cache even under a new export URL. Verify with a warm-cache browser session and
a marker emitted by the native candidate; a fresh browser context alone does
not cover this failure.
