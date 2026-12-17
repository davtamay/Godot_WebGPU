# Shared lighting data for WebGPU Forward+

**Keep this setting experimental and off by default.** In 16 paired fixtures the compiled engine change saved opaque GPU time consistently in 12, had an unclear effect in four and produced no consistent slowdown. The benefit was largest on dense geometry. Stormbreak High did not show a repeatable gameplay speedup on this workstation.

![Selected opaque pass results from the previous and current instance metadata comparisons](../misc/webgpu_scripts/checkpoints/draw-shared/comparison.svg)

## How the renderer chooses

The new restart setting is `rendering/lights_and_shadows/forward_plus/specialize_draw_metadata`. The renderer can reuse one copy of the instance flags and visibility layer mask for an opaque draw when its geometry shares a single instance record. This applies to a single object and to MultiMesh, whose transforms can vary while the parent record remains the same. Ordinary auto-batched objects can have different records in one draw. They retain the original lookup. The [earlier vertex experiment](webgpu-instance-metadata-stress.md) takes precedence if both settings are enabled.

The renderer snapshots both 32-bit values when it writes the opaque instance buffer. A shadow list can change the owner's cached flags later in the frame. The snapshot keeps the draw and the instance buffer in agreement. For an eligible specialized pipeline, bit 17 in specialization word 1 selects the snapshot. It travels in the two existing draw words reserved for material baking and previous-frame motion. Neither is needed in that pass. The current transform offset, instance index, slot size and vertex-to-fragment payload are unchanged.

Depth and shadow passes, material baking, transparent draws, simultaneous motion-vector output, multiview, reflection probe rendering, point-size emulation, particles and fallback ubershaders use the original lookup or their existing slot layout. This change does not adjust resolution, material math, precision, lighting, shadows or effects. It is engine-side. The project used for Stormbreak was a benchmark copy.

### Costs and boundaries

* Enabled rendering retains an extra eight bytes per opaque list entry at allocated capacity and copies the two values while filling that list. The changed draw data can also increase push-constant updates. Only eligible draws consume the snapshot.
* A material used for both eligible and ineligible draws may need another specialized pipeline. Both Stormbreak routes created 82 render pipelines per run, including 76 asynchronous creations. The candidate had 20 marked for shared metadata. Other content or devices may behave differently.
* With 2,979 byte-matched game files and 193 shader-cache entries per export, the candidate's pack grew 59,056 bytes and the WASM grew 1,125 bytes. The combined pack, WASM and JavaScript grew 13,974 bytes under gzip level 5. Reusing a staging project initially left 41 extra shader-cache entries. The final comparison used a clean candidate export and verified matched content.
* This test used Chrome 159.0.8154.59 on one RTX 5080. Browser animation intervals and engine main-loop samples cannot establish display presentation timing. Mobile drivers, immersive WebXR, all possible material combinations and full repository CI remain unverified.

## What isolated the useful change

The exploratory replay compared the same frozen pipelines with three fragment lookup strategies. The shared-index diagnostic replaced the interpolated index with the draw's base index only when it was valid. The direct diagnostic read both fields from a private copy of the current draw's constants. The guarded version selected between draw data and instance storage per fragment. The temporary copies and validation work were outside timing. The table shows paired microseconds saved against native replay, with forward / reverse order.

| Fixture | Shared index | Direct values | Per-fragment check |
| --- | ---: | ---: | ---: |
| Standard, two triangles | 0 / 0 | 0.768 / 0.768 | −1.280 / −1.280 |
| Standard, 524,288 | 6.144 / 8.192 | 10.240 / 10.240 | −2.048 / −2.048 |
| Custom, 524,288 | 12.288 / 12.288 | 16.384 / 16.384 | −2.048 / −2.048 |
| Wide, 524,288 | −6.144 / −5.120 | 6.144 / 6.144 | −4.096 / −4.096 |
| Custom MultiMesh, 262,144, half lit | 6.144 / 6.144 | 7.168 / 7.680 | −1.024 / −0.512 |

An intentionally wrong diagnostic forced one layer mask onto a mixed auto-batch. The HDR comparison caught it in both mixed-mask tests and both orders. The actual engine selects direct values at pipeline specialization time and preserves the instance path for repeated draws.

## Compiled comparison

The two fixture exports use the same new template with the setting off and on. They keep the earlier single-sun specialization and omni texture switches enabled. The diagnostic's unmodified baseline and the new disabled export match for every scene. The 13 fixtures shared with the earlier checkpoint also have identical reference HDR hashes. The previous experiment ran in a separate session.

Each arm renders 1,274,382 covered pixels at 2118 × 853. Each timed batch submits the same opaque pass 32–256 times with its original prepass depth. Each order rotates four batches per round including a repeat for each arm. After four warmup rounds, the analysis averages both observations for each arm in a round, then takes the median of 32 paired differences. The reverse run reverses the scene order and mirrors the batch order. A clear result requires at least 24 rounds in the same direction in each run, a difference at least one timestamp tick per batch and a median effect larger than either arm's typical repeat difference. These are descriptive criteria.

| Selected fixture | Forward saving | Reverse saving | Paired reduction |
| --- | ---: | ---: | ---: |
| Standard, 2 triangles | 0.768 µs | 0.768 µs | 4.35% |
| Standard, 131,072 | 1.536 µs | 1.536 µs | 3.90–3.92% |
| Standard, 524,288 | 9.216 µs | 8.192 µs | 10.60–12.00% |
| Custom, 524,288 | 17.408 µs | 17.408 µs | 11.97–12.06% |
| Wide, 524,288 | 6.144 µs | 6.656 µs | 1.35–1.45% |
| Custom MultiMesh, 262,144, half lit | 7.424 µs | 7.168 µs | 8.43–8.73% |
| 2,048 ordinary objects, mixed masks | 0 µs | 0 µs | Inconclusive |

All paired opaque RGBA16F hashes matched the original frozen image, its replay and the duplicate. The original vertex shader hashes were unchanged. Split masks changed only the expected group of tile-center hashes. The largest saving above is 0.0174 ms in one pass.

## Stormbreak High

Stock used the previous production Web template. The candidate used the patched template with the new setting enabled. A fresh editor import can assign different resource paths and identifiers. The pairing script kept the stock content bytes, substituted the candidate's freshly baked shaders and project settings, then checked every file. The source game and settings for visuals, resolution, AI, physics and camera were unchanged.

Four automatic missions ran in stock, candidate, candidate, stock order. Chrome used a 1614 × 650 canvas with a logical 1787 × 720 viewport. All four missions completed at 90 seconds with all six survivors, 64 drones disabled and zero content wait. No uncaptured GPU errors, device losses, page errors or engine errors were observed. The game’s normal benchmark records main-loop intervals up to route second 64. GPU timing instrumentation and HDR readback were disabled for these runs.

| Run | Forest mean | Lab mean | Lab p99 | Post-warmup max through 64 s | Warmup max |
| --- | ---: | ---: | ---: | ---: | ---: |
| Stock first | 18.43 ms | 18.34 ms | 20.25 ms | 23.58 ms | 3.664 s |
| Enabled second | 18.43 ms | 18.43 ms | 20.50 ms | 29.34 ms | 3.469 s |
| Enabled first | 18.33 ms | 18.38 ms | 20.50 ms | 23.39 ms | 3.518 s |
| Stock second | 18.37 ms | 18.46 ms | 20.75 ms | 23.72 ms | 3.580 s |

No recorded post-warmup main-loop interval exceeded 33.33 ms in either build. On the reverse pair a separate browser animation callback observed the last 26 seconds. Across 1,403 intervals per run, the longest gaps were 19.935 ms enabled and 20.265 ms stock. The forward pair has no interval data for those last 26 seconds. The existing multi-second warmup interval remains a separate concern. Startup work was outside the optimization.

A separate same-frame GPU test replayed the combined opaque and sky pass on 18 forest and 21 laboratory frames per order. It cleared specialization bit 17 on the captured pipelines while keeping the same geometry, depth, constants and scene. The recorder's historical `stock` label means the live **enabled** pipeline here, `generic` disables the optimization and `control` repeats the enabled pipeline. Each sampled frame switched 198–416 draws. All 78 HDR checks matched the original attachment, including the duplicate. Positive savings favor the new path.

| Region | Forward saving | Reverse saving | Typical difference between identical replays |
| --- | ---: | ---: | ---: |
| Forest | −2.048 µs | +2.048 µs | 6.144 / 5.120 µs |
| Laboratory | −2.048 µs | −2.048 µs | 6.144 / 4.096 µs |

The laboratory result is smaller than the repeat variability. This test cannot exclude a small regression. The main-loop differences also changed sign in the second pair. Keep the optimization opt-in and check a project's own workload before enabling it.

## Changes during play

The [motion and fallback follow-up](webgpu-forward-motion.md) tests the corrections separately from these original measurements.

A separate scene switches between one mesh, two auto-batched meshes with different layer masks, swapped masks, changed scale, MultiMesh, shadows, temporal anti-aliasing (TAA) and the original mesh again. We captured ticks 1, 2, 48 and 52 of 16 states with render bundles disabled for inspection. The original template, new template with the setting off and new template with it on produced the same 60 nonempty HDR samples. At the first MultiMesh transition the generic fallback handled the draw before specialization finished. The subsequent masked and restored MultiMesh draws used the new path.

**The four remaining samples failed a visibility check in all three builds.** Switching TAA on changes the framebuffer, and the driver can skip scene draws until a matching pipeline is ready. All three builds only cleared the attachments at those sample points. Waiting for compilation in a desktop diagnostic restored geometry and gave identical color hashes on all 64 samples. The velocity target remained at its clear value in all three even with geometry. The second problem concerns the WebGPU motion-vector output layout. The wait switch is unsafe as a production workaround on devices susceptible to compiler hangs. It is absent from the live mission runs.

With default WebGPU bundle caching and background compilation, a second observation counted direct and indirect draws, including those in cached bundles, across both test orders. All 5,305 observed single-color passes drew geometry. The extra pipeline needed when the same material went from individual to batched drew through the existing fallback. The enabled run completed eight scene color pipeline creations in this fixture versus seven for each control. At the first two-target transition, the original skipped 54 and 56 of 56 draws, and the disabled and enabled builds each skipped 56 twice. Startup and compiler load can vary. These captures measure draw presence, not the duration of a visible interruption. The compiled optimization remains disabled by default.

## Reproduction and limits

The [machine-readable results](../misc/webgpu_scripts/checkpoints/draw-shared/results.json) and [evidence archive](../misc/webgpu_scripts/checkpoints/draw-shared/evidence.zip) contain paired samples, recorded hashes, captured WGSL, export manifests, the engine patch against `ee55363c75`, test harnesses and logs. The archive omits the game, editor, binaries and full framebuffers. The offline verifier checks the hashes and raw measurements and recomputes the summaries. It cannot recover the full images from hashes.

Run from the repository root with Python 3. The first test needs a C++17 compiler and uses the SCons environment on Windows.

```text
python misc/webgpu_scripts/test-forward-draw-metadata.py
python misc/webgpu_scripts/checkpoints/draw-shared/verify.py
```

For fresh captures use new work directories. The harness is specific to this workstation's engine, testbed, Chrome, Playwright, export paths and pinned versions. To repeat with another build, keep its hashes and captures separately. The fixture exports and measurements use the following workflow.

1. Preserve the unmodified Web template and matching editor. In the archived workbench, `stage.py` uses those binaries for the exploratory shader test. Run `node test.mjs` and `node test.mjs --reverse` there. The diagnostic opens a private copy of the draw constants and measures the shader alternatives. It never patches the game or the shipped shader.
2. Rebuild the editor and production template with the engine change using the [resolution build commands](webgpu-resolution-cost.md). In `compiled`, run `python stage.py`, `node native.mjs` and `node native.mjs --reverse`. In `transition`, run `python stage.py`, `python stock.py`, `node original.mjs`, `node transition.mjs`, `node sequence.mjs` and `node sequence.mjs --reverse`. The extra `node wait.mjs` and `node sync.mjs` diagnostic runs use synchronous waits on the workstation only. The browser must expose timestamp queries and support the wide shader through location 27.
3. The local Stormbreak workbench also requires the benchmark source, the stock binaries in `original-bin`, the shared `light-branches/known-order.mjs` helper and the local testbed server and recorder. Run `python stock-game.py`, `python stage-game.py`, `python clean-game.py` and `python align.py`. Run `node game.mjs` in each order for frozen HDR controls. Run `node live.mjs` in each order for the full mission. Use `--reverse` for the second order. Keep GPU measurements serial.

The targeted push-constant overflow, bundle lifetime, uniform-set lifetime, shader dictionary and shader dictionary lifetime tests passed. The project settings XML validated against the engine schema. A mutation that removed the auto-batch guard failed the C++ regression test. The offline audit includes additional negative controls for mismatched images, wrong eligibility, changed quality, missing samples and failed missions.
