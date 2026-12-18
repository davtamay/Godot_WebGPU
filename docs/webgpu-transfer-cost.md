# Full-resolution transfers in WebGPU Forward+

**Decision.** Keep stock rendering enabled. The larger change missed exact HDR parity and neither change produced a repeatable workstation improvement. The [evidence archive](../misc/webgpu_scripts/checkpoints/transfer-cost/evidence.zip) includes both engine patches, harnesses, timing samples, settings, image hashes and build manifests. Neither patch is installed by this checkpoint.

This tests a hypothesis from the [previous S25 investigation](webgpu-route-hitches.md). A store followed by a load can create bandwidth demand. Counting attachment bytes alone cannot tell us how many bytes reach DRAM, whether memory bandwidth is limiting throughput or whether another GPU will behave the same way.

## What the renderer requested

Seven discovery frames from the previous stock export (`261f526df5`) showed the same sequence. Native captures in the new builds verified the two boundaries again. The dimensions were 1614 × 650 at scale 1.

| Boundary | What stock does | Nominal footprint per frame |
| --- | --- | ---: |
| Scene and sky to transparency | Store and reload 4× RGBA16F and 4× depth24plus-stencil8 before resolving color | 100,713,600 bytes |
| Standalone tone map | Load an existing RGBA8 destination, then cover it with an unblended triangle | 4,196,400 bytes |
| Canvas and final blit | Draw the HUD over that image, then sample the result for presentation | Retained |

The first estimate uses 8 bytes of color and an assumed 4 bytes of depth/stencil per sample, in both directions. Actual storage, caching, compression, store elimination and reuse on-chip can change the cost. Neither boundary is an explicit CPU texture upload. The final resolve, depth prepass, shaders, HUD, post effects and presentation were retained. [SSIL history fusion](webgpu-ssil-history.md) was previously tested separately and stayed disabled here.

## Controls

Both experiments used the engine at `772b7297d4` plus one isolated opt-in patch. Stock means the original code path with the switch absent in the same compiled template. Both Windows editors and WebGPU release templates were rebuilt. The game is the Stormbreak High benchmark. Within each pair the JS and WASM hashes matched. All 3,172 pack entries outside `project.binary` were byte-identical. The only project setting added to each staged copy was the corresponding flag. There were 83 differing pack entries **between** the two separately exported experiments. Only compare within each pair.

Chrome 159.0.8154.59 ran headless on the workstation RTX 5080. The pass replays used an Android user agent for the mobile rendering path, except for the single-target timing control which used the desktop user agent. The rotating control used the same Android user agent as both rotating comparisons. All runs used the physical workstation GPU. No phone measurements were made here.

Each real frame supplied the exact render commands, bindings and inputs for both alternatives before submission. Each layout ran first equally often in that frame. The second run also reversed the initial order and captured the other engine layout natively. Independent routes do not have identical frames. Each timed batch has one GPU timestamp interval. We average each arm's batches per frame, subtract candidate time from stock time, then take the median of those paired differences. Positive saves time. Control rows use stock twice in the timed section. Image tests always compare both alternatives, even on the control. Observed timestamps are quantized in 65.536 µs steps. Small fractions of a microsecond below are batch estimates.

## Results

| GPU test | Native path | Forest saving in µs | Laboratory saving in µs |
| --- | --- | ---: | ---: |
| Merge transparency | Stock | −3.277 | −3.277 |
| Merge transparency | Merged | −3.277 | 0.000 |
| Merge control | Stock | 0.000 | 0.000 |
| Tone map, one destination | Stock | −0.683 | −0.228 |
| Tone map, one destination | Clear | +0.228 | 0.000 |
| One destination control | Stock | −0.228 | +0.228 |
| Tone map, rotating | Stock | −0.796 | −0.455 |
| Tone map, rotating | Clear | 0.000 | 0.000 |
| Rotating control | Stock | −0.114 | 0.000 |

### MSAA and transparency

`msaa.patch` appends the transparent draws to the existing color pass, with final resolve and discard. The experimental setting is `rendering/anti_aliasing/quality/merge_msaa_transparency`. The test captured 8 forest and 10 laboratory frames per run. Four alternating rounds per frame timed five repetitions per arm, including identical depth prepass work in both arms.

A first comparison failed, so the follow-up ran each layout three times on the same input and compared all four 16-bit channels of each resolved HDR pixel. The archive includes that failed pilot separately. Across the 36 non-control inputs, **14 laboratory channel comparisons** disagreed even when all three copies within each layout agreed. Some individual repeats of the same layout also varied. The maximum observed channel spread in the two runs was 0.00048828125. This does not establish a perceptible change or isolate the cause of the tiny differences. It fails the requested strict parity check. The performance data alone would also rule out adoption.

A separate 384 × 256 fixture exercised plain, screen-reading, depth-reading and normal-reading materials, TAA, a compositor, single-sampling and a return to plain. The independently run TAA images differed. Seven other cases matched. The fixture stayed split even on its plain case, so the live merged-pass evidence comes from the benchmark.

### Tone mapping

`tone.patch` requests `DRAW_IGNORE_COLOR_0` for the standalone single-view WebGPU Forward+ triangle. The experimental setting is `rendering/environment/tonemapping/skip_destination_load`. WebGPU starts the pass with a clear. The output shader still writes all RGBA channels. The driver distinguishes an ignored attachment from an explicit clear so a skipped draw can preserve the previous image. The driver's handling of eligible single-attachment ignore passes is broader than the tone mapper when enabled. This is another reason to keep the patch isolated.

The image test compared the native tone-mapped target before HUD drawing to four replays. Load and clear were each tested over magenta and green with different alpha. Direct and bundled draws were observed. The test inspected all 4,196,400 bytes every time and rejected blank images. All 540 replay images on 135 frames matched their own native images byte for byte, including alpha. This includes controls. Of those frames, 57 used a render bundle.

Each frame had six alternating rounds of 48 passes per arm. The single-target sample has 12 forest and 15 lab frames per run. The rotating sample has 8 forest and 10 lab frames per run. It populates 48 different destinations outside the timing interval, then writes every one once per batch. This increases the nominal destination working set to 201,427,200 bytes while leaving the source bindings and shaders unchanged. It does not force all reads out to DRAM. The result was flat or slightly slower in both phases.

Artificially delaying one asynchronous tone pipeline completion by 1,600 ms produced no empty color pass. No canvas image was acquired during the delay, so that run alone cannot prove behavior with a missing draw. Afterward the harness saw 548 labeled tone passes using clear and 655 labeled canvas passes retaining load. A separate engine fixture deliberately submitted a no-draw pass to a 64 × 19 RGBA8 target using the same WASM. It set magenta, then requested an ignored destination with no draw, then explicitly cleared to green. All 1,216 pixels stayed magenta during the empty pass with the prototype. With the flag off, the same explicit ignore request returned black. Both explicit green clears took effect. The stock tone mapper typically requests a load, so the stock ignore result is a fixture control only.

### Real-time mission

We completed a 90-second desktop Chrome mission for each tone mapper setting without injected GPU timing or replay. A lightweight observer still recorded engine events and queue activity. Both returned all six crew, disabled 64 drones, recorded no content wait and produced zero browser or WebGPU errors. The quality receipts matched, including 4× MSAA, scale 1, SSAO, SSIL, fog, glow, contact shadows, spotlight shadows and directional shadows.

| Phase | Stock mean in ms | Clear mean in ms | Stock p99 in ms | Clear p99 in ms |
| --- | ---: | ---: | ---: | ---: |
| Forest | 18.369 | 18.560 | 20.25 | 20.25 |
| Laboratory | 18.466 | 18.514 | 20.50 | 20.50 |
| Extraction | 18.513 | 18.421 | 21.25 | 21.00 |

These are engine frame intervals from one pair, with stock first. None exceeded 33 ms in these phases. They provide a gameplay check, with insufficient evidence to claim a speed difference. The table does not measure display presentation, and the equality checks cover the indicated attachments on sampled frames only.

## Reproduction and next steps

From the engine root, run the following offline with Python 3. The verifier checks the archive digest and recomputes the [saved results](../misc/webgpu_scripts/checkpoints/transfer-cost/results.json) from the recorded samples and image checks. It does not regenerate GPU output.

```powershell
python misc/webgpu_scripts/checkpoints/transfer-cost/verify.py
python misc/webgpu_scripts/checkpoints/transfer-cost/reject.py
```

For fresh GPU work the [workstation folder](C:/Users/davta/work/perlight-20261214/cross-engine/transfer-cost/CHECKPOINT.md) retains the complete exports and run commands. The archive omits game assets, executables and raw pixels. It includes both source diffs against `772b7297d4`, the exact harnesses, selected event logs, per-frame comparisons, sample pairs, original file hashes and manifests. Rebuilding requires the matching staged game, toolchain and Playwright testbed. Use a separate worktree for each experimental patch. The inventory comes from the older export, and the old failed replay is included for diagnosis only. Failed setup attempts using an unmatched editor/template and an incomplete fixture bake were superseded before measurement.

Do not use these numbers to explain the S25 slowdown or predict mobile savings. If revisiting bandwidth, first measure whether sustained GPU time changes with memory pressure at fixed shader work, clocks and content on the target hardware. Use GPU memory counters where available. Revisit the MSAA change only after establishing a deterministic HDR comparison, including the transparent draw order, depth and stencil state. The measured workstation timing does not justify enabling it.
