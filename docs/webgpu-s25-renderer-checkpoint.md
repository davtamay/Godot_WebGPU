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
  choose its camera offset. The outdoor S25 event still needs a marked capture.
* With the phone parked at a fixed laboratory view on High / Stress 4x,
  successive timing-enabled windows changed from 55.0 to 30.5 fps and from
  14.81 to 29.82 ms of viewport GPU time. All eight spotlight shadows, SSIL
  and 4x MSAA stayed enabled. Device clocks and physical presentation were
  unmeasured. The dominant pass during this transition remains open.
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

## Independent engine work for Claude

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
