# S25 renderer checkpoint

The runtime used in these tests is patch 373, `58abe1ba3d`. Its threaded
release WASM has SHA-256 `7c0cc74350302c01547ee8f1203b8a19fc5bac31207e8fa29824c42bf54c71c5`.
Patch 374 adds opt-in profiling tools. The release binary used for play is
identical to the one used for the camera comparison.

## What the S25 showed

* On a clear sprint toward the laboratory, the original camera's peak pitch
  step was 0.219° at 29.9 fps. Following the interpolated player position
  gave 0.020° at 29.3 fps. The player marked the original-camera sprint.
  Stormbreak integrated the existing Godot interpolation API. In normal play
  the player then reported a smooth entrance and mild lag outdoors.
* A desktop outward sprint reproduced a separate framing change on both
  sides of the building. The game uses only the player's z coordinate to
  choose its camera offset. A later S25 mark captured a hitch beyond the
  rear door. The final two seconds included seven intervals over 50 ms.
  The longest was 73.2 ms at 7.5 m/s, 1.22 seconds before the mark. Camera
  framing, collision-ray state and yaw stayed steady over those two seconds.
  The seven asynchronous viewport GPU readings ranged from 15.5 to 17.6 ms.
  They cannot attribute the individual hitch.
* With the phone parked at a fixed laboratory view on High / Stress 4x,
  successive timing-enabled windows changed from 55.0 to 30.5 fps and from
  14.81 to 29.82 ms of viewport GPU time. All eight spotlight shadows, SSIL
  and 4x MSAA stayed enabled. Device clocks and physical presentation were
  unmeasured. A second hold recorded 49.9 to 30.3 fps and 14.6 to 30.9 ms of
  viewport GPU time in the two adjacent timing-enabled windows. Two native
  samples in the middle of each window placed the largest measured increase
  in the full-resolution 4× HDR scene pass (5.1 to 11.4 ms). Total compute
  time also grew (4.4 to 9.3 ms). The first seven windows passed the
  fixed-view checks. Input and movement invalidated the eighth.
* The experimental SSIL and shadow uniform-buffer changes reduced redundant
  commands. The engine that ran first was faster in both physical comparisons.
  The experiment is preserved separately on `codex/s25-lighting-experiment-20261212`.

## Sampling the native passes

The engine's browser tooling can sample the real render and compute passes
between canvas acquisitions. Install the profiler before the game initializes.
For example, a Playwright controller can run the following.

```js
await page.addInitScript(installSceneLightingProfile, { framesOnly: true });
await page.goto(gameUrl);
// Start when the scene is ready and the view has settled.
await page.evaluate(() => window.__godotSceneLighting.start({
    frames: 24, frameIntervalMs: 2100
}));
await page.waitForFunction(() => window.__godotSceneLighting.state === 'done', null, { timeout: 90000 });
const capture = await page.evaluate(() => ({
    errors: window.__godotSceneLighting.errors,
    frames: window.__godotSceneLighting.frames
}));
```

Import `installSceneLightingProfile` from `misc/webgpu_scripts/profile-scene-lighting.mjs`.
The device needs the WebGPU `timestamp-query` feature. Inspect `skippedPasses`
for passes with existing timestamps or captures that exceeded the query budget.
Render records include attachment dimensions and formats, direct draw counts,
indirect draw counts and bundle IDs. Compute records include pipeline IDs and
dispatch dimensions. IDs are local to one page session. GPU timestamps and
JavaScript hooks add overhead. Compare with a run at identical quality and
viewport dimensions with the profiler disabled.

Run the real-browser smoke test with
`node misc/webgpu_scripts/test-scene-frame-profile.mjs PLAYWRIGHT_ROOT`,
where `PLAYWRIGHT_ROOT` contains Playwright and Chrome is installed. The
desktop Stormbreak integration also captured 24 frames across all eight fixed
view windows and recovered the same downloaded data after reload.

The portable analysis and desktop capture live under
`misc/webgpu_scripts/checkpoints/s25-renderer-20261212/`. From that directory
run `node analyze-renderer.mjs desktop-renderer-hold.json summary.json`.
The separate `s25-fixed-hold-summary.json` contains the phone's earlier
viewport timing measurements.

## Rear-exit paired sprint

The paired test follows the original marked route at High / Stress 4x. The
control runs first. Both pages use the patch 373 Wasm and the same Stormbreak
scene pack. The traced page brackets the native main-loop callback registered
with Emscripten and records animation callbacks, canvas acquisition and queue
submission. Slow intervals are divided into wall time inside each boundary.
The paired file includes browser visibility, backing size, player position
and speed. Temperature, physical presentation, and individual shader execution
times remain unmeasured.

The desktop reference ran at the phone's recorded 822 × 1502 backing size.
Both sprints ended within a metre of the player's mark. All 442 traced game
samples matched a native callback. Neither desktop sprint had a frame over
50 ms along the measured rear stretch. Chrome recovered the paired download
after a reload. The original S25 mark and laboratory hold have been analyzed.
The paired S25 download is pending.

From `misc/webgpu_scripts/checkpoints/s25-rear-exit-20261212/`, reproduce the
reference or analyze a returned phone pair using Python 3.10 or later.

```sh
python check-analysis.py
python analyze.py desktop-pair.json replay.json
python analyze.py stormbreak-rear-exit-pacing.json phone-summary.json
```

`desktop-summary.json` is the expected result for the desktop fixture.
The original phone measurements are summarized in `s25-outdoor-mark-summary.json`
and `s25-lab-summary.json`. The corresponding readers take an input capture
and output path as positional arguments. For a phone pair, start with
`paired_conditions`, each run's `conditions`, and
`trace.unambiguous_game_clock_matches`. Compare the control and traced
cadence in `rear_at_speed`. For each hitch inspect `ms_by_boundary` and
`clock_match`. Time outside observed callbacks includes browser scheduling
and other unobserved work. The fixed run order can affect the comparison.

To stage the two pages, supply the native directory from the existing
`stormbreak-outdoor-sprint-v1` benchmark export. The staging script checks the
runtime, glue and scene pack hashes before writing the opt-in pages. The pack
includes the game-side observer whose source is archived as `outdoor_capture.gd`.
Serve the export from the existing WebGPU benchmark server. Open
`rear-exit.html?touch&stress4&fidelity=high&outdoortrace` from its native
directory and select **Run both sprints**, then **Save both results**.
For a desktop browser check, supply the HTTPS base URL of the native directory,
a directory with Playwright installed, and an output directory.

```sh
python stage.py NATIVE_EXPORT_DIR
node check.mjs NATIVE_BASE_URL PLAYWRIGHT_ROOT OUTPUT_DIR
```

## Independent engine work for Claude

Claude is investigating a reported tonemap hitch during cold startup.
Codex's rear-exit capture begins during normal gameplay. The current phone
evidence leaves the cause of the rear-exit hitch open.

Investigate the remaining synchronous pipeline creations during cold startup.
In the patch 373 release gate, recorded-list cold visits still reported two
synchronous creations in Mobile and three in Forward+. Each run reported zero
synchronous scene-pipeline creations. Those counts alone say little about
user-visible latency. Attribute the calls and measure their wall time relative
to the first usable frame before choosing a fix.

Start with `docs/webgpu-startup-tooling.md`, `misc/webgpu_scripts/cold-visit.mjs`
and `misc/webgpu_scripts/run-local-gates.sh`. Compare identical exports,
assets, effects and pipeline coverage. Collect cold and warm baselines, then
alternate baseline and candidate runs. Report first usable frame, blocking
compile time, pending/background work and Brotli bytes. Verify rendered
output and validation errors on Mobile and Forward+, for both threading modes
where supported. Keep the S25 outdoor capture available to the ongoing
investigation.
