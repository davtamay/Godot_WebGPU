# Claude handoff: S25 sprint and laboratory stutter

Updated 2026-12-11. Start here. This supersedes the older S25 status at the top
of the machine-local `CLAUDE.md` and the older checkpoints' next-action fields.
Historical evidence remains valid within its stated scope.

## Objective and current result

Find and validate a **generic engine-level** fix for sprint/laboratory stutter
in Stormbreak on the Galaxy S25 Ultra. Preserve gameplay, camera logic, assets,
shaders' visual output, High quality, Stress 4x and MSAA 4x. The user explicitly
wants engine fixes, reproducible checkpoints, and continuation by Claude.

The user authorized committing and pushing the relevant work for this handoff.
That supersedes historical "no commit/push" notes. Work is on
`codex/s25-sprint-pacing-20261211`, based on
`c62a394159602feebb3e8f3b72cb4365f6541be9`, remote
`origin` = `davtamay/Godot_WebGPU`. Keep the numbered `[wgpu N]` convention and
`[shared]` tags for shared files. This handoff does not merge into or rewrite
`webgpu-stack`, its backup, or upstream.

**The laboratory stutter is not fixed.** We fixed a real render-bundle cache
invalidation problem and a real unsigned pacing calculation, but physical
testing does not establish that either solves the laboratory cadence. The
newest measured hotspot is the already-merged Forward+ opaque/sky pass.
An occasional long Chrome GPU-service CPU burst is a distinct unresolved issue.

## Read these first

On this Windows machine:

```text
Engine: C:/ws/xr/engine/Godot_WebGPU
Game:   C:/ws/xr/games/stormbreak
W:      C:/Users/davta/work/s25-sprint-20261211
L:      W/gpu-stall/laboratory-comparison
```

`W` and `L` below are explanatory aliases, not environment variables.

| File | What it establishes |
| --- | --- |
| `L/findings.json` | Latest conclusions, limits, measured pass costs and source targets |
| `L/checkpoint.json` | Full latest checkpoint, source hashes and artifact references |
| `L/comparison.json` | Original versus cache-fixed engine on the same route |
| `L/pass-cost-v2/report.json` | Raw physical pass probe; **full run failed** due to late touch |
| `L/pass-cost-v2/sample-validation.json` | Why all 16 forest/laboratory samples are independently usable |
| `L/pass-cost-v2/report-summary.json` | Per-location pass costs, including later excluded samples |
| `W/gpu-stall/checkpoint.json` | Cache bug, verified runtime identity and invalid earlier comparisons |
| `W/checkpoint.json` | Broad history and pointers; consult latest laboratory fields first |
| `W/handoff-20261211/` | Final local regression results, build identity and publication record |

A compact committed evidence index and frozen capture/analysis source are in
`misc/webgpu_scripts/checkpoints/s25-sprint-20261211/`. Large traces, exports,
screenshots and binaries stay in the paths indexed there. Do not confuse the
snapshot with a portable capture product: several scripts intentionally retain
the original machine paths. The live work directory remains the execution root.

## Discoveries and changes

### 1. Render-bundle invalidation: real bug, corrected and verified

Previously every `buffer_free()` advanced the global `resource_epoch`, even
for direct-only transient canvas/geometry buffers. This workload frees about
21 such buffers per frame, invalidating unrelated cached passes.

`drivers/webgpu/rendering_device_driver_webgpu.cpp/.h` now tracks buffer handles
used by real bundles (vertex, index and both indirect paths). Bind-group buffers
are conservatively included. Freeing an unreferenced buffer preserves the epoch;
freeing a referenced buffer still invalidates. Other resource classes retain
their existing conservative invalidation. Entries survive bundle eviction and
are erased before the buffer handle can be reused.

Opt-in `?perfcounters` logs `WGPUBUNDLE_EPOCH diagnostic=references-v2` and reason
counters. Physical `W/gpu-stall/cache-reasons-v2/report.json` verified stable
epoch 7 across 2520 unreferenced frees per 120-frame window, with cache hits
restored. Native lifetime regressions cover churn and recycled handles.
**Cache reuse is proven; laboratory stutter improvement is not.**

### 2. Runtime cache identity: a misleading candidate was caught

An engine-only export copied the original service worker's runtime hash/size.
A warm phone cache consequently served the original WASM under the new URL,
while fresh desktop contexts fetched the new bytes. Those comparisons are invalid.

The verified export has corrected runtime hash, byte count, loader size and
cache version. `misc/webgpu_scripts/check-runtime-manifest.py` checks the pins.
`W/gpu-stall/check-warm-runtime.mjs` reproduced old/new behavior in a warm cache.
Always verify the native marker as well as files; a new URL is insufficient.

Use only these immutable native exports for this comparison, served by the
existing trusted HTTPS server on port 48005:

| Engine | Folder under `C:/ws/xr/testbed/lightcost_scene` | WASM bytes | SHA-256 |
| --- | --- | ---: | --- |
| Original | `stormbreak-pacing-20261211/native` | 31649452 | `4ff2acc447a7be83df01e68ab593449495a51f9f123bd127fada02e9cccbbd2d` |
| Verified cache fix | `stormbreak-bundle-verified-20261211/native` | 31650270 | `cf6cb42466f73c16d2efee5956e5fde229d08d4c387fc512896d43922aa2b4e8` |

The full URLs are in `L/original-v2-config.json` and
`L/cache-fixed-v2-config.json`. Query:
`?touch&stats&quick&stress4&shadowpassmerge=0&perfcounters`.
Do not use `stormbreak-bundles-20261211` or
`stormbreak-bundle-diagnostic-20261211` as the fixed engine; their stale pins
are deliberately preserved as failed evidence.

### 3. Same-route comparison: laboratory cadence is nearly unchanged

Both successful v2 captures use the same 27-second scheduled keyboard route,
High/Stress4/MSAA4, canvas **1614 x 538**, CSS **807 x 269**. They pass input,
visibility, quality, scene-readiness, error and trace-loss checks. This is one
serial instrumented pair, not an uninstrumented ABBA performance acceptance.

| Physical presentation measurement | Original | Cache fix |
| --- | ---: | ---: |
| Laboratory median interval, route 6-10.5 s | 33.283 ms | 33.290 ms |
| Laboratory p95 interval | 66.575 ms | 66.580 ms |
| Laboratory intervals over 50 ms | 17 | 14 |
| Whole-route presented FPS | 45.21 | 48.37 |
| Worst whole-route gap | 133.190 ms | 66.585 ms |

The whole-route difference is not a repeatable speedup claim. Start temperatures
were 35.5/35.9 C, thermal status 0; both ended at thermal status 1. The GPU
frequency trace mixes apparent MHz and kHz values: do not call clocks matched.
Wall-clock scheduled input produces slight position differences.

The original-only 133 ms gap at route 13.28 s contains about 130.9 ms of
`CrGpuMain` running CPU time, while the renderer largely waits. This is not
133 ms of measured hardware GPU execution. There was no pipeline creation
or laboratory retirement at that point. One absence in the candidate does not
prove the burst fixed. See `original-v2/gpu-attribution.json` and
`original-v2/worst-gpu-slices.json`.

### 4. Physical in-pass GPU probe: main cost localized

`profile-render-passes.mjs` timestamps inside actual render passes, avoiding
the starvation gaps that can contaminate broad engine debug-marker intervals.
The latest candidate probe collected 28 samples, four at each of seven route
locations. All readbacks completed without GPU/runtime errors. Before/after:
32.2/34.6 C, unplugged, thermal status 0, same 1614 x 538 canvas.

| Median sampled GPU duration | Forest, 2 s | Lab, 6.5 s | Lab, 8.2 s | Lab, 9.8 s |
| --- | ---: | ---: | ---: | ---: |
| Sum of render passes | 8.258 ms | 16.155 ms | 15.598 ms | 17.367 ms |
| Opaque **and sky together** | 3.998 ms | 8.913 ms | 8.585 ms | 10.060 ms |
| Shadow maps combined | 1.835 ms | 3.572 ms | 3.539 ms | 3.867 ms |

Opaque/sky accounts for about 62-67% of the increase in median render-pass cost.
At 6.5 and 8.2 s, its draw/element counts are below the forest sample, with the
same pipeline IDs and specialization constants. A larger draw count or a newly
selected pipeline does not explain the increase by itself. No content waits.

Scope matters: these are sampled render-pass intervals, excluding compute,
copies and inter-pass gaps. They are not total frame times. The probe is
instrumented and did not fix GPU clocks. It cannot yet identify a specific
shader instruction, isolate lighting from sky, or explain every 67 ms
presentation gap. Do not claim the root mechanism is completely solved.

There was one trusted pointerdown late in the extraction hold. Keep raw
`report.passed=false`. Main findings use all 16 samples at 2/6.5/8.2/9.8 s;
later batches are excluded. Their readbacks necessarily completed before the
next batch at browser time 35476.185 ms because `capture()` refuses overlapping
batches. The touch was at 47836.100 ms, more than 12 seconds later. Sample `at`
is encoder allocation time, **not** completion time. See the validation proof.

### 5. Other completed work

- `platform/web/web_main.cpp`: check timestamp ordering before unsigned
  subtraction. A tolerated early callback must not masquerade as a huge pause
  and reset pacing. Deterministic native tests pass threaded/nonthreaded gates,
  early/late callbacks, pause recovery, resizing and refresh ratios.
- Fullscreen is opt-in `html/fullscreen_on_first_interaction` /
  `fullscreenOnFirstInteraction`. It requests fullscreen on the first trusted
  primary tap/key after startup, handles denial, cleans up on exit, and does
  not re-enter after the user exits. Page load alone cannot supply activation.
  Browser/editor/production builds passed; **manual S25 confirmation remains
  separate and pending**. Fullscreen changes pixel count: do not mix it into A/B.
- Frame profiler: bounded recording, document guards, movement/phase marks,
  multiple queues, completion-tail draining, explicit loss/error counters and
  `threadTicks` CPU measurements. Queue notification latency is not GPU time.
- Android session no longer writes persistent rotation/timeout settings.
  Reusable held-key routes release keys on completion/interruption/visibility loss.
- The phone-specific owned-tab adapter creates one native Chrome VIEW target,
  attaches by exact target ID, activates it, and only closes that owned target.
  Removed cooling navigation to `about:blank` and repeated launcher intents.
- Stop the trace and close the owned game tab **before** downloading the trace;
  otherwise continued rendering during transfer heats the phone unnecessarily.

## Workflow and device access

Use PowerShell and the existing scripts. No additional subagents. Do not
restart the trusted server, install global engine templates, erase exports,
clear all Chrome tabs/data, or force global phone orientation. Preserve all
pre-existing untracked historical handoffs. No new game changes are needed.

The phone is released to the user; there is no pending capture or readiness
approval. Coordinate a fresh untouched run before driving it again. Ask for
unlocked, unplugged, landscape, Chrome foreground and no playing/touching until
the run finishes. Check actual health rather than relying solely on the reply.

Connection setup is already authorized. Machine-local SSH config:
`C:/Users/davta/work/s25-device-automation-20261210/ssh_config`, alias
`s25-benchmark`, port 8022 through the phone's existing Tailscale connection.
Private identity and known-host files stay local; none is in this handoff commit.

```powershell
& C:/Windows/System32/OpenSSH/ssh.exe `
  -F C:/Users/davta/work/s25-device-automation-20261210/ssh_config `
  -o ConnectTimeout=8 -o BatchMode=yes s25-benchmark 'adb devices -l'
```

Last working Termux ADB serial: **127.0.0.1:43433**. Earlier configs' 42085 is
stale; wireless-debug ports can change. Connect to the displayed debug port,
not the pairing port. Existing Termux pairing worked after `adb connect`.
If SSH disappears, confirm Tailscale and have the user run `sshd`; silent return
is normal. The last host-key change was verified against a fingerprint printed
on the phone before updating the dedicated known-hosts entry. Preserve strict
host-key checking. See `L/connectivity.json` for the verified local history.

Original settings, restored and preserved:
`fixed-to-user-rotation=default`, `user_rotation=0`,
`accelerometer_rotation=1`, `screen_off_timeout=600000`.
The runner owns only its forward/tunnel/tab. Inspect before/after settings and
cleanup errors; do not infer successful cleanup from process exit alone.

`gpu-stall/capture-commands.mjs` is the current physical trace runner;
`gpu-stall/laboratory-comparison/capture-pass-cost.mjs` is the pass probe.
Clone the appropriate JSON config into a **new** output directory and update
the actual serial. Keep route, viewport, query and thermal policy equal in a
pair. Original v2 gates were <=35.5 C before load, <=36.5 C before route,
thermal status 0, unplugged. Preserve failed attempts if a gate is unmet.

Route: sprint W to the laboratory, use E at the power console and crew, then
sprint to extraction and hold. `gpu-stall/extraction-route.json` contains exact
times. Stage 2/crew rallied and z about -89 confirm coverage. This is scheduled
DOM input, not deterministic physics replay. F is pulse and is not used.

## Analysis, build and validation commands

Playwright is installed under `C:/ws/xr/testbed`; the native C++ fixture tests
use local SCons/MSVC. Python Perfetto dependencies are under
`C:/Users/davta/work/s25-shadow-merge-20261210/python-tools`.

For a new trace, use `W/s25-trace/analyze-capture.py RUN_DIR`, then
`W/gpu-stall/summarize-commands.py RUN_DIR`,
`W/gpu-stall/attribute-gpu.py RUN_DIR`, and `L/analyze-phases.py RUN_DIR`.
`L/compare.py` derives the paired report. The analyzer dynamically aligns
browser marks and Perfetto timestamps; do not reuse old hardcoded thread IDs.
Some phase summaries group all Chrome threads by name, so do not treat their
aggregate `CrRendererMain` state totals as one target renderer. Inspect target
thread IDs and the attribution report for CPU claims. Nested Dawn task totals
also must not be added together as disjoint CPU work.

For the pass probe, run `L/summarize-passes.py REPORT_PATH`, then inspect raw
attachments/pipelines before naming a pass. The latest
`L/analyze-laboratory-findings.py` derives the specifically validated pre-touch
subset; it intentionally asserts this run's facts. `L/save-checkpoint.py`
refreshes the checkpoint and top-level pointer. Do not rewrite failed raw reports.

Relevant regressions, all passed again before handoff:

```powershell
python misc/webgpu_scripts/test-web-frame-pacing.py
python misc/webgpu_scripts/test-bundle-buffer-lifetime.py
python misc/webgpu_scripts/test-uniform-set-lifetime.py
node misc/webgpu_scripts/test-keyboard-route.mjs
node misc/webgpu_scripts/test-android-browser-session.mjs
node misc/webgpu_scripts/test-frame-pacing-profile.mjs
node misc/webgpu_scripts/test-fullscreen-startup.mjs
node misc/webgpu_scripts/test-fullscreen-browser.mjs C:/ws/xr/testbed
node misc/webgpu_scripts/test-render-pass-profile.mjs C:/ws/xr/testbed
# NEW_OUTPUT must not already exist:
node misc/webgpu_scripts/test-frame-pacing-browser.mjs C:/ws/xr/testbed NEW_OUTPUT
python misc/webgpu_scripts/check-runtime-manifest.py EXPORT_NATIVE_DIR
& 'C:/Program Files/Git/bin/bash.exe' misc/webgpu_scripts/check-stack.sh
```

Run real GPU tests serially. The frame fixture preserves exact pixels and
detects an injected CPU stall; the pass fixture preserves exact pixels/depth
atlas, bounded readbacks and pre-existing timestamps.

Production native templates already built with Closure for both threading
modes. Handoff verification re-hashed source and template artifacts against
`W/bundle-diagnostic-build/build-manifest.json` (threaded) and
`W/bundle-final-no-build/build-manifest.json` (nonthreaded). Both match. These
binaries were built before the commits and retain the baseline commit string;
their source hashes and `references-v2` marker establish candidate identity.
Flags: `platform=web target=template_release threads=yes|no webgpu=yes
use_closure_compiler=yes production=yes optimize=size_extra lto=none`.
Existing build logs/launchers beside the manifests contain the SDK environment.
Do not rebuild unchanged native code merely to change the embedded revision.

## Recommended continuation

1. Inspect the latest findings and raw pass metadata. The combined pass is
   constructed at `render_forward_clustered.cpp` around lines 2323-2366.
   Spot iteration is in `shaders/forward_clustered/scene_forward_clustered.glsl`
   around 2858; light/shadow implementation in `scene_forward_lights_inc.glsl`
   around 803. These are targets for finer attribution, not proven defects.
2. At a fixed laboratory view, separate the opaque/sky cost attribution and
   include compute plus submission/completion timing. Keep visual output exact
   and measure instrumentation overhead. Resolve GPU clock evidence before
   attributing every time difference to shader work.
3. Implement the smallest generic optimization supported by that evidence.
   Validate exact output and lifetime behavior, then paired physical pacing
   with instrumentation off and unchanged viewport. Do not trade quality for FPS.
4. Keep the 133 ms GPU-service CPU burst investigation distinct. The earlier
   manual 174.75 ms burst correlated with retirement, but the controlled 133 ms
   burst occurred before retirement; ordinary retirement windows were smooth.
5. Save a checkpoint with source/export hashes, settings/thermal state, exact
   route, exclusions, failures and remaining uncertainty after each useful step.

Avoid repeating rejected experiments: directional four-tap overlap and
shadow-pass combining already exist in the base; combining is opt-in and showed
no repeatable pacing win. Keep `shadowpassmerge=0` in this comparison. An earlier
two-frame queue limiter was not a validated fix. Do not claim a camera algorithm
bug from these traces; there is no synchronized video proving the camera jump.

The original user priority is smooth engine behavior, not a better cache-hit
counter. Keep conclusions tied to physical presentation evidence.
